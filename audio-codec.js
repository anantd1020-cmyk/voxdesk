export function decodeMuLaw(value) {
  const sample = (~value) & 0xff;
  const magnitude = ((sample & 0x0f) << 3) + 0x84;
  const decoded = magnitude << ((sample & 0x70) >> 4);
  return sample & 0x80 ? 0x84 - decoded : decoded - 0x84;
}

export function encodeMuLaw(value) {
  const BIAS = 0x84;
  const CLIP = 32635;
  const sample = Math.max(-CLIP, Math.min(CLIP, value));
  const sign = sample < 0 ? 0x80 : 0;
  const magnitude = Math.abs(sample) + BIAS;
  let exponent = 7;
  for (let mask = 0x4000; exponent > 0 && !(magnitude & mask); mask >>= 1) exponent -= 1;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

export function pcmWav(samples, sampleRate) {
  const wav = Buffer.alloc(44 + samples.length * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + samples.length * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples.length * 2, 40);
  for (let index = 0; index < samples.length; index += 1) {
    wav.writeInt16LE(samples[index], 44 + index * 2);
  }
  return wav;
}

export function muLawWav(payload) {
  const samples = Int16Array.from(payload, decodeMuLaw);
  return pcmWav(samples, 8000);
}

export function wavToMuLaw(wav) {
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Speech service returned an invalid WAV file.");
  }
  let format;
  let channels;
  let sampleRate;
  let bitsPerSample;
  let data;
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > wav.length) throw new Error("Speech service returned a truncated WAV file.");
    const chunk = wav.toString("ascii", offset, offset + 4);
    if (chunk === "fmt ") {
      if (size < 16) throw new Error("Speech service returned an invalid WAV format chunk.");
      format = wav.readUInt16LE(start);
      channels = wav.readUInt16LE(start + 2);
      sampleRate = wav.readUInt32LE(start + 4);
      bitsPerSample = wav.readUInt16LE(start + 14);
    } else if (chunk === "data") {
      data = wav.subarray(start, start + size);
    }
    offset = start + size + (size & 1);
  }
  if (format !== 1 || ![1, 2].includes(channels) || bitsPerSample !== 16 || !sampleRate || !data?.length) {
    throw new Error("Speech WAV must contain 16-bit PCM audio.");
  }
  const sourceSamples = [];
  for (let offset = 0; offset + channels * 2 <= data.length; offset += channels * 2) {
    let total = 0;
    for (let channel = 0; channel < channels; channel += 1) {
      total += data.readInt16LE(offset + channel * 2);
    }
    sourceSamples.push(total / channels);
  }
  const outputLength = Math.max(1, Math.floor(sourceSamples.length * 8000 / sampleRate));
  const output = Buffer.alloc(outputLength);
  for (let index = 0; index < outputLength; index += 1) {
    const sourcePosition = index * sampleRate / 8000;
    const low = Math.min(Math.floor(sourcePosition), sourceSamples.length - 1);
    const high = Math.min(low + 1, sourceSamples.length - 1);
    const fraction = sourcePosition - low;
    output[index] = encodeMuLaw(Math.round(sourceSamples[low] * (1 - fraction) + sourceSamples[high] * fraction));
  }
  return output;
}
