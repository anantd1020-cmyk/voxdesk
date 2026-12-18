import assert from "node:assert/strict";
import { test } from "node:test";
import { SHRADDHA_VOICE_LABEL, synthesizeSpeech } from "../speech-synthesis.js";

test("local synthesis forwards the selected voice to the speech worker", async () => {
  let request;
  const audio = await synthesizeSpeech({
    text: "नमस्ते",
    language: "hi",
    rate: 1,
    voice: SHRADDHA_VOICE_LABEL,
    speechUrl: "http://127.0.0.1:3104",
    fetchImpl: async (url, options) => {
      request = { url: String(url), options };
      return new Response(Buffer.from("RIFF-local-clone"), { status: 200 });
    }
  });

  assert.equal(request.url, "http://127.0.0.1:3104/synthesize?language=hi");
  assert.deepEqual(JSON.parse(request.options.body), {
    text: "नमस्ते",
    rate: 1,
    voice: SHRADDHA_VOICE_LABEL
  });
  assert.equal(audio.toString(), "RIFF-local-clone");
});

test("local synthesis reports the speech worker error", async () => {
  await assert.rejects(
    synthesizeSpeech({
      text: "Hello",
      language: "en",
      rate: 1,
      voice: SHRADDHA_VOICE_LABEL,
      speechUrl: "http://127.0.0.1:3104",
      fetchImpl: async () => new Response(JSON.stringify({ error: "Clone model is not installed." }), {
        status: 503,
        headers: { "content-type": "application/json" }
      })
    }),
    /Clone model is not installed/
  );
});

test("slow Shraddha synthesis falls back to local Piper and reports the fallback", async () => {
  const voices = [];
  let fallbackError;
  const audio = await synthesizeSpeech({
    text: "नमस्ते",
    language: "hi",
    rate: 1,
    voice: SHRADDHA_VOICE_LABEL,
    speechUrl: "http://127.0.0.1:3104",
    fetchImpl: async (url, options) => {
      voices.push(JSON.parse(options.body).voice);
      if (voices.length === 1) throw new Error("Clone synthesis timed out.");
      return new Response(Buffer.from("RIFF-piper"), { status: 200 });
    },
    onFallback: (error) => { fallbackError = error; }
  });

  assert.deepEqual(voices, [SHRADDHA_VOICE_LABEL, "Natural female voice (local)"]);
  assert.match(fallbackError.message, /timed out/);
  assert.equal(audio.toString(), "RIFF-piper");
});
