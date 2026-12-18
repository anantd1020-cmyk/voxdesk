import io
import importlib.util
import json
import os
import sys
import tempfile
import threading
import urllib.request
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import av
import numpy
from faster_whisper import WhisperModel
from piper_tts import PiperVoice, SynthesisConfig


HOST = "127.0.0.1"
PORT = int(os.environ.get("SPEECH_PORT", "3104"))
DATA_DIR = Path(os.environ.get("SPEECH_DATA_DIR", "data/speech")).resolve()
VOICE_DIR = DATA_DIR / "voices"
SHRADDHA_REFERENCE = VOICE_DIR / "shraddha.mp3"
SHRADDHA_REFERENCE_WAV = VOICE_DIR / "shraddha-prompt.wav"
MODEL_NAME = os.environ.get("WHISPER_MODEL", "base")
VOICE_FILES = {
    "en": "en_US-amy-medium",
    "hi": "hi_IN-priyamvada-medium",
}
VOICE_PATHS = {
    "en": "en/en_US/amy/medium/en_US-amy-medium",
    "hi": "hi/hi_IN/priyamvada/medium/hi_IN-priyamvada-medium",
}
BASE_URL = "https://huggingface.co/rhasspy/piper-voices/resolve/main"
MAX_AUDIO_BYTES = 20 * 1024 * 1024
model_lock = threading.Lock()
voice_lock = threading.Lock()
voice_clone_lock = threading.Lock()
voice_cache = {}
voice_clone_model = None
whisper = None
model_state = "starting"

DATA_DIR.mkdir(parents=True, exist_ok=True)
os.environ.setdefault("HF_HOME", str(DATA_DIR / "model-cache"))


def log(message):
    print(message, file=sys.stderr, flush=True)


def load_whisper():
    global whisper, model_state
    model_state = "loading"
    try:
        whisper = WhisperModel(
            MODEL_NAME,
            device="cpu",
            compute_type="int8",
            download_root=str(DATA_DIR / "whisper"),
            cpu_threads=int(os.environ.get("WHISPER_CPU_THREADS", "2")),
        )
        model_state = "ready"
        log(f"[local speech] Whisper {MODEL_NAME} is ready.")
    except Exception as error:
        model_state = "failed"
        log(f"[local speech] Whisper could not load: {error}")


def send_json(handler, status, payload):
    body = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


def load_voice(language):
    voice_name = VOICE_FILES[language]
    with voice_lock:
        if voice_name in voice_cache:
            return voice_cache[voice_name]

        model_path = VOICE_DIR / f"{voice_name}.onnx"
        config_path = VOICE_DIR / f"{voice_name}.onnx.json"
        VOICE_DIR.mkdir(parents=True, exist_ok=True)
        relative_path = VOICE_PATHS[language]
        for path, suffix in ((model_path, ".onnx"), (config_path, ".onnx.json")):
            if not path.exists():
                url = f"{BASE_URL}/{relative_path}{suffix}?download=true"
                temporary_path = path.with_suffix(path.suffix + ".download")
                try:
                    with urllib.request.urlopen(url, timeout=60) as response, temporary_path.open("wb") as target:
                        while chunk := response.read(1024 * 1024):
                            target.write(chunk)
                    temporary_path.replace(path)
                except Exception:
                    temporary_path.unlink(missing_ok=True)
                    raise

        voice = PiperVoice.load(str(model_path))
        voice_cache[voice_name] = voice
        return voice


def load_voice_clone():
    global voice_clone_model
    reference = prepare_voice_clone_reference()
    with voice_clone_lock:
        if voice_clone_model is not None:
            return voice_clone_model
        if not SHRADDHA_REFERENCE.is_file():
            raise RuntimeError("The local Shraddha reference audio is missing from data/speech/voices.")
        try:
            import torch
            from chatterbox.mtl_tts import ChatterboxMultilingualTTS
        except ImportError as error:
            raise RuntimeError(
                "Local voice-clone dependencies are missing. Install requirements-voice-clone.txt in .venv."
            ) from error

        device = "cuda" if torch.cuda.is_available() else "cpu"
        if device == "cpu":
            torch.set_num_threads(int(os.environ.get("VOICE_CLONE_CPU_THREADS", "2")))
        voice_clone_model = ChatterboxMultilingualTTS.from_pretrained(device=device)
        voice_clone_model.prepare_conditionals(str(reference))
        log(f"[local speech] Chatterbox multilingual clone model loaded on {device}.")
        return voice_clone_model


def prepare_voice_clone_reference():
    with voice_clone_lock:
        if not SHRADDHA_REFERENCE.is_file():
            raise RuntimeError("The local Shraddha reference audio is missing from data/speech/voices.")
        if SHRADDHA_REFERENCE_WAV.exists() and SHRADDHA_REFERENCE_WAV.stat().st_mtime >= SHRADDHA_REFERENCE.stat().st_mtime:
            return SHRADDHA_REFERENCE_WAV
        samples = decode_audio(str(SHRADDHA_REFERENCE))
        samples = samples[:16000 * 10]
        pcm = (numpy.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
        temporary_path = SHRADDHA_REFERENCE_WAV.with_suffix(".wav.tmp")
        with wave.open(str(temporary_path), "wb") as wav_file:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(16000)
            wav_file.writeframes(pcm.tobytes())
        temporary_path.replace(SHRADDHA_REFERENCE_WAV)
        return SHRADDHA_REFERENCE_WAV


def synthesize_voice_clone(text, language, rate):
    model = load_voice_clone()
    with voice_clone_lock:
        generated = model.generate(
            text,
            language_id=language,
        )
        samples = generated.squeeze().detach().cpu().numpy()
        if rate != 1:
            import librosa
            samples = librosa.effects.time_stretch(samples, rate=rate)
        pcm = (numpy.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
        output = io.BytesIO()
        with wave.open(output, "wb") as wav_file:
            wav_file.setnchannels(1)
            wav_file.setsampwidth(2)
            wav_file.setframerate(model.sr)
            wav_file.writeframes(pcm.tobytes())
        return output.getvalue()


def decode_audio(audio_path):
    with av.open(audio_path, mode="r") as container:
        if not container.streams.audio:
            raise ValueError("The recording contains no audio stream.")
        resampler = av.AudioResampler(format="s16", layout="mono", rate=16000)
        frames = []
        for frame in container.decode(audio=0):
            frames.extend(resampler.resample(frame))
        frames.extend(resampler.resample(None))
    samples = [frame.to_ndarray().reshape(-1) for frame in frames]
    if not samples:
        raise ValueError("The recording contains no decodable audio.")
    return numpy.concatenate(samples).astype(numpy.float32) / 32768.0


class SpeechHandler(BaseHTTPRequestHandler):
    def log_message(self, format_string, *args):
        log(f"[local speech] {self.address_string()} {format_string % args}")

    def do_GET(self):
        if urlparse(self.path).path != "/health":
            send_json(self, 404, {"error": "Not found."})
            return
        send_json(self, 200, {
            "state": model_state,
            "transcriptionAvailable": whisper is not None,
            "synthesisAvailable": True,
            "voiceCloneConfigured": SHRADDHA_REFERENCE.is_file(),
            "voiceCloneDependencyAvailable": importlib.util.find_spec("chatterbox") is not None,
            "voiceCloneReady": voice_clone_model is not None,
            "whisperModel": MODEL_NAME,
            "voices": list(VOICE_FILES.values()),
        })

    def do_POST(self):
        route = urlparse(self.path)
        if route.path == "/transcribe":
            self.transcribe(parse_qs(route.query).get("language", [""])[0])
            return
        if route.path == "/synthesize":
            self.synthesize(parse_qs(route.query).get("language", ["en"])[0])
            return
        send_json(self, 404, {"error": "Not found."})

    def read_body(self):
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > MAX_AUDIO_BYTES:
            raise ValueError("Request body must be between 1 byte and 20 MB.")
        return self.rfile.read(length)

    def transcribe(self, language):
        if whisper is None:
            send_json(self, 503, {"error": "Local Whisper is still loading. Wait a moment and try again."})
            return
        if language not in ("", "en", "hi"):
            send_json(self, 400, {"error": "Voice recognition supports English and Hindi."})
            return
        audio_type = self.headers.get("Content-Type", "").split(";", 1)[0].lower()
        extensions = {
            "audio/webm": ".webm",
            "audio/ogg": ".ogg",
            "audio/wav": ".wav",
            "audio/mp4": ".mp4",
            "audio/mpeg": ".mp3",
        }
        extension = extensions.get(audio_type)
        if not extension:
            send_json(self, 415, {"error": "Unsupported audio format."})
            return
        try:
            body = self.read_body()
        except ValueError as error:
            send_json(self, 400, {"error": str(error)})
            return

        temporary_path = None
        try:
            with tempfile.NamedTemporaryFile(suffix=extension, delete=False) as audio_file:
                audio_file.write(body)
                temporary_path = audio_file.name
            audio_data = decode_audio(temporary_path)
            with model_lock:
                segments, info = whisper.transcribe(
                    audio_data,
                    language=language or None,
                    beam_size=1,
                    best_of=1,
                    vad_filter=True,
                    condition_on_previous_text=False,
                    initial_prompt="यह हिंदी में बातचीत है।" if language == "hi" else None,
                )
                text = " ".join(segment.text.strip() for segment in segments).strip()
            if not text:
                send_json(self, 422, {"error": "No speech was detected. Try again closer to the microphone."})
                return
            send_json(self, 200, {"text": text, "language": language or info.language})
        except Exception as error:
            log(f"[local speech] Transcription failed: {error}")
            send_json(self, 502, {"error": "Local transcription failed. Check that the recording is clear and try again."})
        finally:
            if temporary_path:
                Path(temporary_path).unlink(missing_ok=True)

    def synthesize(self, language):
        if language not in VOICE_FILES:
            send_json(self, 400, {"error": "Speech synthesis supports English and Hindi."})
            return
        try:
            body = self.read_body()
            payload = json.loads(body)
        except (ValueError, json.JSONDecodeError) as error:
            send_json(self, 400, {"error": f"Invalid request: {error}"})
            return
        text = str(payload.get("text", "")).strip()
        if not text or len(text) > 4000:
            send_json(self, 400, {"error": "Text must contain 1 to 4,000 characters."})
            return
        try:
            rate = float(payload.get("rate", 1))
        except (TypeError, ValueError):
            send_json(self, 400, {"error": "Speech rate must be a number between 0.75 and 1.25."})
            return
        if not 0.75 <= rate <= 1.25:
            send_json(self, 400, {"error": "Speech rate must be between 0.75 and 1.25."})
            return
        try:
            if payload.get("voice") == "Shraddha (local clone)":
                audio = synthesize_voice_clone(text, language, rate)
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(audio)))
                self.end_headers()
                self.wfile.write(audio)
                return
            voice = load_voice(language)
            output = io.BytesIO()
            with wave.open(output, "wb") as wav_file:
                voice.synthesize_wav(
                    text,
                    wav_file,
                    syn_config=SynthesisConfig(length_scale=1 / rate, sentence_silence=0.18),
                )
            audio = output.getvalue()
            self.send_response(200)
            self.send_header("Content-Type", "audio/wav")
            self.send_header("Content-Length", str(len(audio)))
            self.end_headers()
            self.wfile.write(audio)
        except Exception as error:
            log(f"[local speech] Synthesis failed: {error}")
            message = str(error) if payload.get("voice") == "Shraddha (local clone)" else (
                "Local voice synthesis failed. Check the connection and try again."
            )
            send_json(self, 502, {"error": message})


if __name__ == "__main__":
    log(f"[local speech] Listening on http://{HOST}:{PORT}")
    threading.Thread(target=load_whisper, daemon=True).start()
    ThreadingHTTPServer((HOST, PORT), SpeechHandler).serve_forever()
