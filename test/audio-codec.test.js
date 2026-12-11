import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeMuLaw, encodeMuLaw, muLawWav, pcmWav, wavToMuLaw } from "../audio-codec.js";

test("G.711 mu-law conversion preserves silence and speech polarity", () => {
  assert.equal(encodeMuLaw(0), 0xff);
  assert.equal(decodeMuLaw(0xff), 0);
  assert.ok(decodeMuLaw(encodeMuLaw(12000)) > 0);
  assert.ok(decodeMuLaw(encodeMuLaw(-12000)) < 0);
});

test("PCM WAV wrapper emits mono 8 kHz 16-bit RIFF data", () => {
  const wav = pcmWav(Int16Array.from([0, 1000, -1000]), 8000);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(24), 8000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.deepEqual([wav.readInt16LE(44), wav.readInt16LE(46), wav.readInt16LE(48)], [0, 1000, -1000]);
});

test("Twilio mu-law codec converts local WAV audio to and from 8 kHz", () => {
  const source = pcmWav(Int16Array.from([0, 8000, -8000, 12000]), 8000);
  const encoded = wavToMuLaw(source);
  assert.equal(encoded.length, 4);
  const decoded = muLawWav(encoded);
  assert.equal(decoded.readUInt32LE(24), 8000);
  assert.equal(decoded.readUInt32LE(40), 8);
});
