import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { pcmWav } from "./audio-codec.js";

const MEET_AUDIO_BRIDGE = `
(() => {
  const state = { context: null, destination: null, queue: [], tracks: new Set(), speaking: false };
  const audioContext = () => {
    if (!state.context) state.context = new AudioContext();
    return state.context;
  };
  const microphone = () => {
    if (!state.destination) state.destination = audioContext().createMediaStreamDestination();
    return state.destination;
  };
  const mediaDevices = navigator.mediaDevices;
  if (mediaDevices?.getUserMedia) {
    const originalGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
    mediaDevices.getUserMedia = async (constraints) => {
      if (!constraints?.audio) return originalGetUserMedia(constraints);
      const tracks = [...microphone().stream.getAudioTracks()];
      if (constraints.video) {
        const video = await originalGetUserMedia({ audio: false, video: constraints.video });
        tracks.push(...video.getVideoTracks());
      }
      await audioContext().resume();
      return new MediaStream(tracks);
    };
  }
  const NativePeerConnection = window.RTCPeerConnection;
  if (NativePeerConnection) {
    window.RTCPeerConnection = new Proxy(NativePeerConnection, {
      construct(target, args, newTarget) {
        const connection = Reflect.construct(target, args, newTarget);
        connection.addEventListener("track", (event) => {
          if (event.track.kind !== "audio" || state.tracks.has(event.track.id)) return;
          state.tracks.add(event.track.id);
          const stream = event.streams[0] || new MediaStream([event.track]);
          const source = audioContext().createMediaStreamSource(stream);
          const processor = audioContext().createScriptProcessor(4096, 1, 1);
          const mute = audioContext().createGain();
          mute.gain.value = 0;
          processor.onaudioprocess = (audioEvent) => {
            if (!state.speaking && state.queue.length < 120) {
              state.queue.push(new Float32Array(audioEvent.inputBuffer.getChannelData(0)));
            }
          };
          source.connect(processor);
          processor.connect(mute);
          mute.connect(audioContext().destination);
        });
        return connection;
      }
    });
  }
  window.__voxdeskMeetAudio = {
    drain() {
      if (state.speaking) {
        state.queue = [];
        return { chunks: [], sampleRate: state.context?.sampleRate || 48000, remoteTracks: state.tracks.size };
      }
      const chunks = state.queue.splice(0).map((chunk) => Array.from(chunk));
      return { chunks, sampleRate: state.context?.sampleRate || 48000, remoteTracks: state.tracks.size };
    },
    async speak(base64Wav) {
      state.speaking = true;
      state.queue = [];
      try {
        const binary = atob(base64Wav);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
        const context = audioContext();
        await context.resume();
        const buffer = await context.decodeAudioData(bytes.buffer);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(microphone());
        source.start();
        await new Promise((resolve) => { source.onended = resolve; });
        return true;
      } finally {
        state.speaking = false;
        state.queue = [];
      }
    }
  };
})();
`;

export function validateMeetUrl(value) {
  try {
    const url = new URL(value);
    const code = url.pathname.replace(/^\/|\/$/g, "");
    if (url.protocol !== "https:" || url.hostname !== "meet.google.com" ||
      url.username || url.password || !/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(code)) {
      return { error: "Enter a Google Meet link such as https://meet.google.com/abc-defg-hij." };
    }
    return { url };
  } catch {
    return { error: "Enter a valid Google Meet link." };
  }
}

export function isDirectlyAddressed(message, agentName) {
  const text = String(message || "").toLocaleLowerCase();
  const names = [String(agentName || "").trim(), String(agentName || "").trim().split(/\s+/)[0]]
    .filter((name) => name.length >= 3);
  if (names.some((name) => new RegExp(`(^|[^\\p{L}\\p{N}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\p{L}\\p{N}]|$)`, "iu").test(text))) {
    return true;
  }
  return /\b(hey|hello|hi)\s+(?:assistant|agent|ai)\b|(?:एआई\s*सहायक|सहायक\s*जी)/iu.test(text);
}

function chromeExecutable(config) {
  const candidates = [
    config.MEET_CHROME_EXECUTABLE,
    path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe")
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate));
}

export class SelfHostedMeetBot {
  constructor({ config = process.env, profilePath, onUtterance, synthesize, onEnded }) {
    this.config = config;
    this.profilePath = profilePath;
    this.onUtterance = onUtterance;
    this.synthesize = synthesize;
    this.onEnded = onEnded;
    this.active = null;
    this.lastStatus = { status: "stopped" };
    this.starting = false;
  }

  async start({ meetingUrl, agent, sessionId }) {
    if (this.active || this.starting) throw new Error("A Meet agent is already running.");
    const checkedUrl = validateMeetUrl(meetingUrl);
    if (checkedUrl.error) throw new Error(checkedUrl.error);
    const executablePath = chromeExecutable(this.config);
    if (!executablePath) throw new Error("Install Google Chrome or set MEET_CHROME_EXECUTABLE in .env.");
    this.starting = true;
    let context;
    try {
      context = await chromium.launchPersistentContext(this.profilePath, {
        executablePath,
        headless: false,
        args: ["--autoplay-policy=no-user-gesture-required"]
      });
      await context.grantPermissions(["microphone"], { origin: "https://meet.google.com" });
      await context.addInitScript(MEET_AUDIO_BRIDGE);
      const page = await context.newPage();
      await page.goto(checkedUrl.url.toString(), { waitUntil: "domcontentloaded", timeout: 45000 });
      const call = {
        id: sessionId,
        sessionId,
        agent,
        page,
        context,
        meetingUrl: checkedUrl.url.toString(),
        status: "waiting-for-user",
        startedAt: new Date().toISOString(),
        preRoll: [],
        audioFrames: [],
        speechActive: false,
        processing: false,
        polling: false,
        remoteTracks: 0,
        sampleRate: 48000
      };
      this.active = call;
      this.lastStatus = null;
      context.on("close", () => {
        if (this.active === call && !call.ending) {
          this.finish(call, "completed", "The Meet browser window was closed.").catch((error) => {
            console.error(`Meet session cleanup failed: ${error.message}`);
          });
        }
      });
      call.pollTimer = setInterval(() => this.poll(call), 250);
      call.pollTimer.unref?.();
      call.maxTimer = setTimeout(() => this.finish(call, "completed", "Maximum Meet session duration reached."), 2 * 60 * 60 * 1000);
      call.maxTimer.unref?.();
      return this.publicStatus(call);
    } catch (error) {
      await context?.close().catch(() => {});
      throw error;
    } finally {
      this.starting = false;
    }
  }

  publicStatus(call) {
    return {
      id: call.id,
      sessionId: call.sessionId,
      status: call.status,
      meetingUrl: call.meetingUrl,
      startedAt: call.startedAt,
      remoteAudioTracks: call.remoteTracks,
      error: call.error || null
    };
  }

  getStatus() {
    return this.active ? this.publicStatus(this.active) : this.lastStatus || { status: "stopped" };
  }

  async poll(call) {
    if (this.active !== call || call.polling || call.ending) return;
    if (call.page.isClosed()) {
      await this.finish(call, "completed", "The Meet browser tab was closed.");
      return;
    }
    call.polling = true;
    try {
      const audio = await call.page.evaluate(() => window.__voxdeskMeetAudio?.drain() || null);
      if (audio) {
        call.remoteTracks = audio.remoteTracks;
        call.sampleRate = audio.sampleRate;
        if (audio.remoteTracks) call.status = "in-meeting";
        if (!call.processing && audio.chunks.length) this.acceptAudio(call, audio.chunks);
      }
    } catch (error) {
      if (!call.page.isClosed()) {
        console.warn(`Meet audio polling failed: ${error.message}`);
      }
    } finally {
      call.polling = false;
    }
    if (call.page.isClosed() && !call.ending) {
      await this.finish(call, "completed", "The Meet browser window was closed.");
    }
  }

  acceptAudio(call, chunks) {
    for (const chunk of chunks) {
      const samples = Float32Array.from(chunk);
      if (!samples.length) continue;
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      const voiced = Math.sqrt(energy / samples.length) > 0.018;
      if (!call.speechActive) {
        call.preRoll.push(samples);
        if (call.preRoll.length > 4) call.preRoll.shift();
        if (!voiced) continue;
        call.speechActive = true;
        call.audioFrames = [...call.preRoll];
        call.preRoll = [];
      } else {
        call.audioFrames.push(samples);
      }
      if (voiced) {
        clearTimeout(call.silenceTimer);
        call.silenceTimer = setTimeout(() => this.flushAudio(call), 1000);
        call.silenceTimer.unref?.();
      }
      if (call.audioFrames.length >= Math.ceil(15 * call.sampleRate / 4096)) this.flushAudio(call);
    }
  }

  flushAudio(call) {
    clearTimeout(call.silenceTimer);
    if (!call.audioFrames.length || call.processing || call.ending) return;
    const frames = call.audioFrames;
    call.audioFrames = [];
    call.speechActive = false;
    call.processing = true;
    const length = frames.reduce((sum, frame) => sum + frame.length, 0);
    const pcm = new Int16Array(length);
    let offset = 0;
    for (const frame of frames) {
      for (const sample of frame) {
        pcm[offset] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
        offset += 1;
      }
    }
    this.onUtterance(call, pcmWav(pcm, call.sampleRate)).then(async (reply) => {
      if (reply?.answer) await this.speak(call, reply.answer);
      if (reply?.hangup) await this.finish(call, "completed", "The agent was asked to leave the meeting.");
    }).catch(async (error) => {
      console.error(`Meet conversation processing failed: ${error.message}`);
      await this.finish(call, "failed", error.message);
    }).finally(() => {
      call.processing = false;
    });
  }

  async speak(call, text) {
    if (this.active !== call || call.page.isClosed()) return;
    const wav = await this.synthesize(text, call.agent.language, call.agent.voice);
    await call.page.evaluate(async (encodedWav) => {
      if (!window.__voxdeskMeetAudio) throw new Error("Meet audio bridge is not ready.");
      return window.__voxdeskMeetAudio.speak(encodedWav);
    }, wav.toString("base64"));
  }

  async stop() {
    if (!this.active) return this.lastStatus || { status: "stopped" };
    await this.finish(this.active, "completed", "Meet agent stopped by the operator.");
    return this.lastStatus;
  }

  async finish(call, status, error = null) {
    if (call.ending) return;
    call.ending = true;
    call.status = status;
    call.error = error;
    clearInterval(call.pollTimer);
    clearTimeout(call.maxTimer);
    clearTimeout(call.silenceTimer);
    this.active = null;
    this.lastStatus = this.publicStatus(call);
    await call.context.close().catch((closeError) => {
      console.warn(`Could not close the Meet browser: ${closeError.message}`);
    });
    await this.onEnded(call).catch((callbackError) => {
      console.error(`Meet session cleanup failed: ${callbackError.message}`);
    });
  }
}
