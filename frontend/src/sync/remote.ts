// The phone side of sync: talk to the laptop's Wi-Fi listener with encrypted requests.
// On the laptop itself none of this is used (no remote config is stored there).
import { create } from "zustand";

import { hasInternet, onNetworkChange } from "./network";
import { importKey, openEnvelope, seal, type Envelope } from "./crypto";
import type { RpcForm } from "./upload";

export interface RemoteConfig {
  hubs: string[];
  device: string;
  token: string;
  key: string;
  hubName: string;
  hubCopy?: string; // the computer's copy of your data (its change-log device id); older pairings didn't say
  active?: string;
}

interface PairingCode {
  v: number;
  hub: string[];
  device: string;
  token: string;
  key: string;
  name: string;
  copy?: string;
}

const CONFIG = "lingo.remote";

/** Why something the phone can't do itself didn't work: no internet, or only the computer missing. */
export const outOfReach = () =>
  hasInternet()
    ? "This part still needs your computer, which isn't in reach right now. The rest of the app works without it."
    : "There's no internet connection right now.";

/** The computer couldn't be reached (the phone itself may well be online: see network.ts). */
export class OfflineError extends Error {
  constructor() {
    super(outOfReach());
  }
}

export class HubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The link with the computer. Whether there's internet is another matter (network.ts). */
interface SyncState {
  /** null = not known yet; false = the computer can't be reached right now */
  online: boolean | null;
  /** a reachability check is running */
  checking: boolean;
  pending: number;
  lastSync: string | null;
  set: (patch: Partial<Omit<SyncState, "set">>) => void;
}

export const useSyncState = create<SyncState>((set) => ({
  online: null,
  checking: false,
  pending: 0,
  lastSync: null,
  set: (patch) => set(patch),
}));

export function isNativeApp(): boolean {
  const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
  return Boolean(cap?.isNativePlatform?.());
}

export function remoteConfig(): RemoteConfig | null {
  try {
    const raw = window.localStorage.getItem(CONFIG);
    return raw ? (JSON.parse(raw) as RemoteConfig) : null;
  } catch {
    return null;
  }
}

function saveConfig(cfg: RemoteConfig | null) {
  try {
    if (cfg) window.localStorage.setItem(CONFIG, JSON.stringify(cfg));
    else window.localStorage.removeItem(CONFIG);
  } catch {
    // storage unavailable: pairing won't persist
  }
  cachedKey = null;
}

/**
 * Answers saved from a laptop (the page cache and the offline copies of settings and languages) belong to that laptop:
 * pairing with another one, or disconnecting, starts clean so its languages never show up again.
 */
export function forgetLaptopAnswers(): void {
  try {
    for (const key of Object.keys(window.localStorage)) {
      if (key === "lingo.query-cache" || key.startsWith("lingo.cache.")) window.localStorage.removeItem(key);
    }
  } catch {
    // storage unavailable: nothing saved to forget
  }
}

/** The phone is used on its own, with no computer paired (it keeps its own copy: local/phone.ts). */
export function usedAlone(): boolean {
  try {
    return !remoteConfig() && window.localStorage.getItem("lingo.local.standalone") === "1" && window.localStorage.getItem("lingo.local.off") !== "1";
  } catch {
    return false;
  }
}

/** This is a phone (the app, a paired phone's browser, or one used on its own), not the computer's own page. */
export function onPhone(): boolean {
  return isNativeApp() || Boolean(remoteConfig()) || usedAlone();
}

/** Stop syncing with the computer. The phone carries on alone with its own copy (pairing only ever shared it), and
 * pairing again later syncs what changed meanwhile. */
export const disconnect = () => {
  // the computer ends this pairing too, when it's in reach (else it does when this copy pairs again)
  const cfg = remoteConfig();
  if (cfg) void hubCall("/sync/unpair", {}, 4_000, cfg).catch(() => undefined);
  try {
    if (window.localStorage.getItem("lingo.local.off") !== "1") window.localStorage.setItem("lingo.local.standalone", "1");
  } catch {
    // storage unavailable: the first screen offers using the phone alone again
  }
  saveConfig(null);
  forgetLaptopAnswers();
};

let cachedKey: { raw: string; key: CryptoKey } | null = null;
async function keyFor(cfg: RemoteConfig): Promise<CryptoKey> {
  if (!cachedKey || cachedKey.raw !== cfg.key) cachedKey = { raw: cfg.key, key: await importKey(cfg.key) };
  return cachedKey.key;
}

/** Rejects after `ms` even when the platform ignores AbortSignal (the Android app's native HTTP may). */
export function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      onTimeout?.();
      reject(new Error("timed out"));
    }, ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function postTo(hub: string, path: string, body: unknown, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const request = fetch(`${hub}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  return withTimeout(request, timeoutMs, () => controller.abort());
}

// ---------------------------------------------------------------- reachability
//
// Away from home a saved Wi-Fi address doesn't refuse the connection, it just never answers. Trying the addresses one
// after another with a long timeout each made every request wait minutes before falling back to what's saved offline.
// Instead every address is asked at once with a short "hello", and the first that answers is used (and remembered for
// a minute). When none answers, the app is offline for a while: requests fail at once, so offline answers show at
// once, while a check runs in the background every half minute, when the device gets a connection, and when the app
// comes back to the foreground.

const PROBE_MS = 3_000; // a reachable computer answers "hello" well within this
const GOOD_FOR_MS = 60_000; // an address that answered is used without asking again for this long
const OFFLINE_FOR_MS = 20_000; // after nothing answered, requests fail at once for this long
const RECHECK_MS = 30_000;

let goodHub: { hub: string; until: number } | null = null;
let offlineUntil = 0;
let resolving: Promise<string | null> | null = null;
let recheckTimer: number | null = null;
const listeners = new Set<(online: boolean) => void>();

/** Called with true when the computer comes back in reach, and false when it's lost. */
export function onReachability(listener: (online: boolean) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The computer's own API answered (true) or couldn't be reached (false): same state and listeners as the phone. */
export function reportReachable(online: boolean) {
  setOnline(online);
}

function setOnline(online: boolean) {
  const before = useSyncState.getState().online;
  useSyncState.getState().set({ online });
  if (before !== online) for (const listener of listeners) listener(online);
}

/** The computer stopped answering (seen by a sync's watchdog): answer from the phone at once from now on. */
export function lostConnection() {
  markOffline();
}

/** Is the computer still answering at this address? A short "hello", for a sync's watchdog. */
export async function stillThere(): Promise<boolean> {
  const hub = goodHub?.hub ?? remoteConfig()?.active;
  if (!hub) return false;
  try {
    await hello(hub);
    return true;
  } catch {
    return false;
  }
}

function markOffline() {
  goodHub = null;
  offlineUntil = Date.now() + OFFLINE_FOR_MS;
  setOnline(false);
  if (recheckTimer === null) recheckTimer = window.setInterval(() => void checkReachability(), RECHECK_MS);
}

function markOnline(hub: string) {
  goodHub = { hub, until: Date.now() + GOOD_FOR_MS };
  offlineUntil = 0;
  if (recheckTimer !== null) {
    window.clearInterval(recheckTimer);
    recheckTimer = null;
  }
  setOnline(true);
}

async function hello(hub: string): Promise<string> {
  const response = await postTo(hub, "/sync/hello", {}, PROBE_MS);
  if (!response.ok) throw new Error(`hello ${response.status}`);
  return hub;
}

/** The first address that answers, asking all of them at once (null when none does). Concurrent callers share one check. */
function resolveHub(cfg: RemoteConfig): Promise<string | null> {
  if (goodHub && goodHub.until > Date.now() && cfg.hubs.includes(goodHub.hub)) return Promise.resolve(goodHub.hub);
  if (resolving) return resolving;
  const hubs = cfg.active ? [cfg.active, ...cfg.hubs.filter((h) => h !== cfg.active)] : cfg.hubs;
  useSyncState.getState().set({ checking: true });
  resolving = (async () => {
    try {
      return await Promise.any(hubs.map(hello));
    } catch {
      return null;
    }
  })().finally(() => {
    resolving = null;
    useSyncState.getState().set({ checking: false });
  });
  return resolving;
}

/** Check now whether the computer is in reach (on reconnect, on return to the app, and by Retry). */
export async function checkReachability(): Promise<boolean> {
  const cfg = remoteConfig();
  if (!cfg) return false;
  goodHub = null;
  const hub = await resolveHub(cfg);
  if (hub) markOnline(hub);
  else markOffline();
  return Boolean(hub);
}

if (typeof window !== "undefined") {
  // the connection came, went or changed (Wi-Fi to mobile data): ask the computer again, whatever the phone says of it
  onNetworkChange(() => {
    if (remoteConfig()) void checkReachability();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && remoteConfig() && useSyncState.getState().online === false) {
      void checkReachability();
    }
  });
}

/**
 * One encrypted call to the computer. When nothing answered in the last moments it fails at once with
 * OfflineError, so the caller can answer from what's saved on the phone instead of waiting.
 */
export async function hubCall<T>(path: string, message: Record<string, unknown>, timeoutMs = 20_000, cfg = remoteConfig()): Promise<T> {
  if (!cfg) throw new HubError(0, "This phone isn't connected to a laptop yet.");
  const pairing = path === "/sync/pair";
  if (!pairing && Date.now() < offlineUntil) throw new OfflineError();
  const key = await keyFor(cfg);
  for (let attempt = 0; attempt < 2; attempt++) {
    const hub = await resolveHub(cfg);
    if (!hub) break;
    let response: Response;
    try {
      const sealed = await seal(key, cfg.device, { ts: Date.now() / 1000, token: cfg.token, ...message });
      response = await postTo(hub, path, { device: cfg.device, ...sealed }, timeoutMs);
    } catch {
      goodHub = null; // it answered hello but not this: ask the addresses again, once
      continue;
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      throw new HubError(response.status, body.error ?? response.statusText);
    }
    const current = remoteConfig();
    if (current && current.device === cfg.device && current.active !== hub) saveConfig({ ...current, active: hub });
    markOnline(hub);
    return openEnvelope<T>(key, cfg.device, (await response.json()) as Envelope);
  }
  if (!pairing) markOffline();
  throw new OfflineError();
}

export interface RpcResult {
  status: number;
  json?: unknown;
  text?: string;
  b64?: string;
  type?: string;
}

export const rpc = (method: string, path: string, query: Record<string, string> | null, body: unknown, timeoutMs = 30_000, contentGid: string | null = null) =>
  hubCall<RpcResult>("/sync/rpc", { method, path, query, body, ...(contentGid ? { content_gid: contentGid } : {}) }, timeoutMs);

/** An upload (a form the computer's API takes as multipart) carried inside one encrypted call, like every other. */
export const rpcForm = (path: string, form: RpcForm, timeoutMs = 180_000) =>
  hubCall<RpcResult>("/sync/rpc", { method: "POST", path, query: null, body: null, form }, timeoutMs);

/** Finish pairing with the text of the QR code shown in the laptop's Settings. */
/** Ask the laptop for its current addresses (home Wi-Fi, Tailscale, your own) and remember any new ones. */
export async function refreshHubs(): Promise<void> {
  const cfg = remoteConfig();
  if (!cfg) return;
  try {
    const { hubs } = await hubCall<{ hubs: string[] }>("/sync/where", {}, 10_000);
    const now = remoteConfig();
    if (!now || !Array.isArray(hubs) || !hubs.length) return;
    const merged = Array.from(new Set([...hubs, ...now.hubs])).slice(0, 8);
    if (merged.join() !== now.hubs.join()) saveConfig({ ...now, hubs: merged });
  } catch {
    // out of reach: try again next time
  }
}

export async function pairWith(code: string, name: string): Promise<RemoteConfig> {
  let parsed: PairingCode;
  try {
    parsed = JSON.parse(code.trim()) as PairingCode;
  } catch {
    throw new HubError(0, "That isn't a Lingo OS pairing code.");
  }
  if (parsed.v !== 1 || !parsed.device || !parsed.token || !parsed.key || !Array.isArray(parsed.hub)) {
    throw new HubError(0, "That isn't a Lingo OS pairing code.");
  }
  const cfg: RemoteConfig = {
    hubs: parsed.hub, device: parsed.device, token: parsed.token, key: parsed.key, hubName: parsed.name,
    ...(parsed.copy ? { hubCopy: parsed.copy } : {}),
  };
  const before = remoteConfig();
  // the pairing this one replaces ends on the computer (it's unknown there when this is another computer)
  await hubCall("/sync/pair", { name, ...(before ? { replaces: before.device } : {}) }, 15_000, cfg);
  if (!before || before.device !== cfg.device) forgetLaptopAnswers();
  // another computer: the phone's own copy starts clean too (a copy used alone before any pairing is kept and joins).
  // The same computer paired again keeps it, with whatever wasn't synced yet.
  const another = before && (before.hubCopy && cfg.hubCopy ? before.hubCopy !== cfg.hubCopy : before.device !== cfg.device);
  if (another) await import("../local/phone").then((m) => m.forget()).catch(() => undefined);
  saveConfig({ ...cfg, active: before?.active ?? cfg.hubs[0] });
  return cfg;
}

/** base64 → object URL, for images and audio fetched through the encrypted channel. */
export function blobUrl(b64: string, type: string): string {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type }));
}
