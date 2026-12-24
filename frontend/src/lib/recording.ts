// What a recording's sound itself tells: when there was a voice, and the pauses in between (local/spoken-match.ts).
import { timing, type Timing } from "../local/spoken-match.ts";

/** Null when the recording can't be read, or no voice stands out in it: then nothing is said about its timing. */
export async function measure(blob: Blob): Promise<Timing | null> {
  let context: AudioContext | null = null;
  try {
    context = new AudioContext();
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    return timing(audio.getChannelData(0), audio.sampleRate);
  } catch {
    return null;
  } finally {
    void context?.close().catch(() => undefined);
  }
}
