// Tells Android what's playing, so an episode plays on with the screen off and the lock screen has its buttons
// (android/.../PlaybackService.java). The sound itself stays with state/audio.ts.
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

import { pause, play, seek, skip, useAudio } from "../state/audio";

interface PlaybackPlugin {
  update(now: { title: string; show: string; playing: boolean; position: number; duration: number; rate: number }): Promise<void>;
  stop(): Promise<void>;
  addListener(event: "action", listener: (pressed: { action: string; position: number }) => void): Promise<PluginListenerHandle>;
}

/** Whether the lock screen's own clock is off by more than this: you moved in the episode. */
const JUMP_MS = 2000;

export async function startPlayback(): Promise<void> {
  const Playback = registerPlugin<PlaybackPlugin>("Playback");
  await Playback.addListener("action", ({ action, position }) => {
    if (action === "play") play();
    else if (action === "pause") pause();
    else if (action === "back") skip(-15_000);
    else if (action === "ahead") skip(15_000);
    else if (action === "seek") seek(position);
  });
  let told: { id: number; playing: boolean; time: number; duration: number; rate: number; at: number } | null = null;
  useAudio.subscribe(({ item, playing, time, duration, rate }) => {
    if (!item) {
      if (told) void Playback.stop().catch(() => undefined);
      told = null;
      return;
    }
    if (!told && !playing) return; // loaded, not started: nothing to show yet
    const expected = told ? told.time + (told.playing ? (Date.now() - told.at) * told.rate : 0) : 0;
    const same = told && told.id === item.id && told.playing === playing && told.duration === duration && told.rate === rate;
    if (same && Math.abs(time - expected) < JUMP_MS) return;
    told = { id: item.id, playing, time, duration, rate, at: Date.now() };
    void Playback.update({ title: item.title, show: item.show ?? "", playing, position: Math.round(time), duration: Math.round(duration), rate }).catch(() => undefined);
  });
}
