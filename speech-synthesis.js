export const SHRADDHA_VOICE_LABEL = "Shraddha (local clone)";

export async function synthesizeSpeech({
  text,
  language,
  rate,
  voice,
  speechUrl,
  fetchImpl = fetch,
  onFallback = () => {}
}) {
  const synthesize = async (selectedVoice, timeout) => {
    const response = await fetchImpl(`${speechUrl}/synthesize?language=${language}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, rate, voice: selectedVoice }),
      signal: AbortSignal.timeout(timeout)
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || `Local voice synthesis failed (HTTP ${response.status}).`);
    }
    return Buffer.from(await response.arrayBuffer());
  };

  try {
    return await synthesize(voice, voice === SHRADDHA_VOICE_LABEL ? 8000 : 30000);
  } catch (error) {
    if (voice !== SHRADDHA_VOICE_LABEL) throw error;
    onFallback(error);
    return synthesize("Natural female voice (local)", 30000);
  }
}
