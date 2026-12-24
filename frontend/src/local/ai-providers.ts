// The AI providers, asked from the phone itself (backend/app/ai/providers.py and anthropic_provider.py): the same
// requests, the same retries. A request says {key} where the key goes: the Android side puts it in
// (SecretPlugin.java, sync/secret.ts), so no code here ever holds a key.
import { AI } from "../generated/ai.ts";

/** Why a request got no answer: "nokey", "timeout", "network", "blocked", "storage"… (SecretPlugin.java). */
export class SecretError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface SecretRequest {
  /** whose key goes where the headers say {key} */
  name?: string;
  url: string;
  headers: Record<string, string>;
  /** sent as it is; without one it's a GET */
  body?: string;
  timeoutMs: number;
  /** the answer line by line as it arrives (then the returned body is empty) */
  onLine?: (line: string) => void;
}

/** The device's safe place for keys, and the way to use one (sync/secret.ts; tests bring their own). */
export interface Secrets {
  /** it can keep a key: the Android app can, a browser can't */
  secure: boolean;
  keys(): Promise<Record<string, { hint: string; origin: string }>>;
  set(name: string, value: string, url: string): Promise<void>;
  remove(name: string): Promise<void>;
  request(request: SecretRequest): Promise<{ status: number; body: string }>;
}

export interface Provider {
  id: string;
  label: string;
  kind: string;
  key_url: string | null;
  base_url: string | null;
  default_model: string | null;
  models: { fast?: string; smart?: string };
  prices: Record<string, { in?: number; out?: number }>;
}

export type Turn = [role: "user" | "assistant", text: string];

export interface AskRequest {
  system: string;
  prompt: string;
  model: string;
  temperature: number | null;
  schema: Schema | null;
  thinking: string | null;
  timeout: number; // seconds
  history: Turn[];
}

export interface Answer {
  text: string;
  tokensIn: number | null;
  tokensOut: number | null;
}

/** The part of JSON schema that the exported shapes use. */
export interface Schema {
  type: string;
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  default?: unknown;
}

export class ProviderError extends Error {
  readonly status: number | null;
  readonly modelMissing: boolean;
  constructor(message: string, status: number | null = null, modelMissing = false) {
    super(message);
    this.status = status;
    this.modelMissing = modelMissing;
  }
}

// ------------------------------------------------------------------------------------------------ addresses

/** This phone itself or the network at home: the only places plain http may go (as in SecretPlugin.java). */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".local")) return true;
  if (host.startsWith("[")) return /^\[(::1|f[cd][0-9a-f]{2}:[0-9a-f:]+|fe[89ab][0-9a-f]:[0-9a-f:]+)\]$/.test(host);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if (Math.max(a, b, c, d) > 255) return false;
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export function isLocalUrl(address: string | null | undefined): boolean {
  try {
    return isPrivateHost(new URL(address ?? "").hostname);
  } catch {
    return false;
  }
}

/** What's wrong with an address for a custom provider, in plain words; null when it can be used. */
export function addressProblem(address: string): string | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return "The address should start with https://, for example https://openrouter.ai/api/v1";
  }
  if (!/^https?:$/.test(url.protocol) || !url.hostname) return "The address should start with https://, for example https://openrouter.ai/api/v1";
  if (url.username || url.password || url.search || url.hash) return "Leave names, passwords and anything after ? out of the address: the key goes in its own field.";
  if (url.protocol === "http:" && !isPrivateHost(url.hostname)) return "Use an address with https://: plain http is only allowed on your own network.";
  return null;
}

export const originOf = (address: string) => {
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
  } catch {
    return "";
  }
};

// ------------------------------------------------------------------------------------------------ errors in plain words

/** Some services quote a key back in their error: never shown and never written down. */
export const redact = (text: string) =>
  text
    .replace(/\b(sk|pk|gsk|key|xai|hf|or)[-_][\w*.-]{6,}/gi, "***")
    .replace(/\bAIza[\w*-]{6,}/g, "***")
    .replace(/\bBearer\s+\S+/gi, "Bearer ***")
    .replace(/([?&](?:key|api_key|token)=)[^&\s"]+/gi, "$1***");

function errorText(body: string): string {
  try {
    const data = JSON.parse(body) as { error?: { message?: unknown } | string } | [{ error?: { message?: unknown } }];
    const error = (Array.isArray(data) ? data[0] : data)?.error;
    if (error && typeof error === "object") return redact(String(error.message ?? "")).slice(0, 300);
    if (error) return redact(String(error)).slice(0, 300);
  } catch {
    // not JSON
  }
  return redact(body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()).slice(0, 300) || "no reason given";
}

function failure(p: Provider, status: number, body: string, model?: string): ProviderError {
  const said = errorText(body);
  if (status === 401 || status === 403 || (status === 400 && /api key not valid|invalid.{0,12}api key/i.test(said))) {
    return new ProviderError(`${p.label}: the API key was not accepted`, status);
  }
  if (status === 404 && model) return new ProviderError(`${p.label}: model '${model}' not found`, status, true);
  if (status === 429) return new ProviderError(`${p.label}: rate limit or credit limit reached; try again later`, status);
  if (status >= 300 && status < 400) return new ProviderError(`${p.label}: this address sends requests elsewhere; use the final one`, status);
  return new ProviderError(`${p.label} ${status}: ${said}`, status);
}

function unreached(p: Provider, error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const code = error instanceof SecretError ? error.code : "network";
  const said: Record<string, string> = {
    nokey: `the key for ${p.label} can't be read any more: paste it again in Settings`,
    timeout: `${p.label} took too long to answer`,
    blocked: `the key for ${p.label} was saved for another address: paste it again in Settings`,
    big: `${p.label} sent an answer that is too long`,
  };
  return new ProviderError(said[code] ?? `couldn't reach ${p.label}: check the internet connection`);
}

// ------------------------------------------------------------------------------------------------ asking

type Json = Record<string, unknown>;
const at = (value: unknown, ...path: (string | number)[]): unknown =>
  path.reduce<unknown>((node, key) => (node && typeof node === "object" ? (node as Record<string | number, unknown>)[key] : undefined), value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const count = (value: unknown): number | null => (typeof value === "number" ? value : null);

function parsed(p: Provider, body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    throw new ProviderError(`${p.label} sent something that isn't an answer: check the address`);
  }
}

/** Claude's structured outputs need every object closed (`additionalProperties: false`). */
export function strictSchema(node: Schema): Json {
  const out: Json = { ...node };
  if (node.items) out.items = strictSchema(node.items);
  if (node.properties) {
    out.properties = Object.fromEntries(Object.entries(node.properties).map(([k, v]) => [k, strictSchema(v)]));
    if (node.type === "object") out.additionalProperties = false;
  }
  return out;
}

const isOpenAi = (p: Provider) => (p.base_url ?? "").includes("api.openai.com");
const base = (p: Provider) => (p.base_url ?? "").replace(/\/+$/, "");

function headersOf(p: Provider, hasKey: boolean): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (p.kind === "anthropic") headers["anthropic-version"] = AI.claude.version;
  if (!hasKey) return headers;
  if (p.kind === "gemini") headers["x-goog-api-key"] = "{key}";
  else headers.Authorization = "Bearer {key}";
  return headers;
}

function geminiBody(req: AskRequest, extras: boolean): Json {
  const gen: Json = {};
  if (req.temperature !== null) gen.temperature = req.temperature;
  if (req.schema) {
    gen.responseMimeType = "application/json";
    if (extras) gen.responseJsonSchema = req.schema;
  }
  if (extras && req.thinking === "off") gen.thinkingConfig = { thinkingBudget: 0 };
  return {
    contents: [...req.history, ["user", req.prompt] as Turn].map(([role, text]) => ({ role: role === "assistant" ? "model" : "user", parts: [{ text }] })),
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    ...(Object.keys(gen).length ? { generationConfig: gen } : {}),
  };
}

function claudeBody(req: AskRequest, level: 0 | 1 | 2): Json {
  const output: Json = {};
  if (req.thinking === "off" && level < 2) output.effort = "low"; // quick look-ups: ask for the least thinking
  if (req.schema && level < 1) output.format = { type: "json_schema", schema: strictSchema(req.schema) };
  return {
    model: req.model,
    max_tokens: AI.claude.max_tokens,
    messages: [...req.history, ["user", req.prompt] as Turn].map(([role, content]) => ({ role, content })),
    ...(req.system ? { system: req.system } : {}),
    ...(Object.keys(output).length ? { output_config: output } : {}),
    // a safety check that declines is answered by another Claude model within the same call
    ...(AI.claude.fallback_models.includes(req.model) ? { fallbacks: "default" } : {}),
    // (temperature is left out: current Claude models reject sampling parameters)
  };
}

function openAiBody(p: Provider, req: AskRequest): Json {
  return {
    model: req.model,
    messages: [
      ...(req.system ? [{ role: "system", content: req.system }] : []),
      ...[...req.history, ["user", req.prompt] as Turn].map(([role, content]) => ({ role, content })),
    ],
    ...(req.temperature !== null ? { temperature: req.temperature } : {}),
    ...(req.thinking === "off" && isOpenAi(p) ? { reasoning_effort: "minimal" } : {}),
    ...(req.schema ? { response_format: { type: "json_schema", json_schema: { name: "result", schema: req.schema } } } : {}),
  };
}

/** One provider with this phone's key for it (if any). */
export class Adapter {
  private readonly p: Provider;
  private readonly secrets: Secrets;
  private readonly hasKey: boolean;

  constructor(p: Provider, secrets: Secrets, hasKey: boolean) {
    this.p = p;
    this.secrets = secrets;
    this.hasKey = hasKey;
  }

  private async send(path: string, body: Json | null, timeout: number, extra: Record<string, string> = {}, onLine?: (line: string) => void) {
    try {
      return await this.secrets.request({
        name: this.hasKey ? this.p.id : undefined,
        url: base(this.p) + path,
        headers: { ...headersOf(this.p, this.hasKey), ...extra },
        body: body ? JSON.stringify(body) : undefined,
        timeoutMs: timeout * 1000,
        onLine,
      });
    } catch (error) {
      throw unreached(this.p, error);
    }
  }

  private claudeHeaders(req: AskRequest): Record<string, string> {
    return AI.claude.fallback_models.includes(req.model) ? { "anthropic-beta": AI.claude.fallback_beta } : {};
  }

  async complete(req: AskRequest): Promise<Answer> {
    const { p } = this;
    if (p.kind === "gemini") {
      const path = `/models/${encodeURIComponent(req.model)}:generateContent`;
      let response = await this.send(path, geminiBody(req, true), req.timeout);
      // some models reject the JSON-schema or thinking settings: ask again without them
      if (response.status === 400 && failure(p, 400, response.body).message.includes(" 400: ")) {
        response = await this.send(path, geminiBody(req, false), req.timeout);
      }
      if (response.status !== 200) throw failure(p, response.status, response.body, req.model);
      const data = parsed(p, response.body);
      const candidate = list(at(data, "candidates"))[0];
      if (!candidate) throw new ProviderError(`${p.label} returned no answer (${String(at(data, "promptFeedback", "blockReason") ?? "no reason given")})`);
      const text = list(at(candidate, "content", "parts")).filter((part) => !at(part, "thought")).map((part) => String(at(part, "text") ?? "")).join("");
      if (!text) throw new ProviderError(`${p.label} returned an empty answer (${String(at(candidate, "finishReason") ?? "unknown")})`);
      return { text, tokensIn: count(at(data, "usageMetadata", "promptTokenCount")), tokensOut: count(at(data, "usageMetadata", "candidatesTokenCount")) };
    }
    if (p.kind === "anthropic") {
      let response = await this.send("/v1/messages", claudeBody(req, 0), req.timeout, this.claudeHeaders(req));
      // a schema, then an effort setting, this model won't take: ask again and rely on the prompt's own instructions
      for (const level of [1, 2] as const) {
        if (response.status !== 400) break;
        if (JSON.stringify(claudeBody(req, level)) === JSON.stringify(claudeBody(req, (level - 1) as 0 | 1))) continue;
        response = await this.send("/v1/messages", claudeBody(req, level), req.timeout, this.claudeHeaders(req));
      }
      if (response.status !== 200) throw failure(p, response.status, response.body, req.model);
      const data = parsed(p, response.body);
      if (at(data, "stop_reason") === "refusal") throw new ProviderError("Claude declined to answer this one");
      const text = list(at(data, "content")).filter((block) => at(block, "type") === "text").map((block) => String(at(block, "text") ?? "")).join("");
      if (!text) throw new ProviderError(`Claude returned an empty answer (${String(at(data, "stop_reason") ?? "unknown")})`);
      return { text, tokensIn: count(at(data, "usage", "input_tokens")), tokensOut: count(at(data, "usage", "output_tokens")) };
    }
    const body = openAiBody(p, req);
    let response = await this.send("/chat/completions", body, req.timeout);
    // models differ in what they accept: drop what the error names, or simplify the JSON request, and ask again
    for (let i = 0; i < 3 && response.status === 400; i++) {
      const said = errorText(response.body);
      const dropped = ["temperature", "reasoning_effort"].find((k) => k in body && said.includes(k));
      if (dropped) delete body[dropped];
      else if (at(body, "response_format", "type") === "json_schema") body.response_format = { type: "json_object" };
      else break;
      response = await this.send("/chat/completions", body, req.timeout);
    }
    if (response.status !== 200) throw failure(p, response.status, response.body, req.model);
    const data = parsed(p, response.body);
    const message = at(data, "choices", 0, "message");
    if (!message) throw new ProviderError(`${p.label} sent something that isn't an answer: check the address`);
    return { text: String(at(message, "content") ?? ""), tokensIn: count(at(data, "usage", "prompt_tokens")), tokensOut: count(at(data, "usage", "completion_tokens")) };
  }

  /** The answer in pieces as it's written (server-sent events). */
  async stream(req: AskRequest, onPiece: (piece: string) => void): Promise<Answer> {
    const { p } = this;
    const out: Answer = { text: "", tokensIn: null, tokensOut: null };
    let failed: ProviderError | null = null;
    const piece = (text: unknown) => {
      if (typeof text !== "string" || !text || failed) return;
      out.text += text;
      onPiece(text);
    };
    const read = (data: unknown) => {
      if (p.kind === "gemini") {
        for (const candidate of list(at(data, "candidates"))) {
          for (const part of list(at(candidate, "content", "parts"))) if (!at(part, "thought")) piece(at(part, "text"));
        }
        out.tokensIn = count(at(data, "usageMetadata", "promptTokenCount")) ?? out.tokensIn;
        out.tokensOut = count(at(data, "usageMetadata", "candidatesTokenCount")) ?? out.tokensOut;
      } else if (p.kind === "anthropic") {
        const type = at(data, "type");
        if (type === "content_block_delta" && at(data, "delta", "type") === "text_delta") piece(at(data, "delta", "text"));
        if (type === "message_start") out.tokensIn = count(at(data, "message", "usage", "input_tokens"));
        if (type === "message_delta") {
          out.tokensIn = count(at(data, "usage", "input_tokens")) ?? out.tokensIn;
          out.tokensOut = count(at(data, "usage", "output_tokens")) ?? out.tokensOut;
          if (at(data, "delta", "stop_reason") === "refusal") failed = new ProviderError("Claude declined to answer this one");
        }
      } else {
        for (const choice of list(at(data, "choices"))) piece(at(choice, "delta", "content"));
      }
      if (at(data, "error")) failed ??= new ProviderError(`${p.label}: ${errorText(JSON.stringify(data))}`);
    };
    const onLine = (line: string) => {
      if (!line.startsWith("data:")) return;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") return;
      try {
        read(JSON.parse(raw));
      } catch {
        // a line that isn't JSON says nothing
      }
    };
    let response;
    if (p.kind === "gemini") {
      response = await this.send(`/models/${encodeURIComponent(req.model)}:streamGenerateContent?alt=sse`, geminiBody(req, true), req.timeout, {}, onLine);
    } else if (p.kind === "anthropic") {
      response = await this.send("/v1/messages", { ...claudeBody({ ...req, schema: null }, 0), stream: true }, req.timeout, this.claudeHeaders(req), onLine);
    } else {
      const body = openAiBody(p, { ...req, schema: null, temperature: isOpenAi(p) ? null : req.temperature }); // newer OpenAI models take only the default
      response = await this.send("/chat/completions", { ...body, stream: true }, req.timeout, {}, onLine);
    }
    if (response.status !== 200) throw failure(p, response.status, response.body, req.model);
    if (failed) throw failed as ProviderError;
    if (!out.text.trim()) throw new ProviderError(`${p.label} returned an empty answer`);
    return out;
  }

  /** The models this key can use, to pick from in Settings. */
  async models(): Promise<string[]> {
    const { p } = this;
    const path = p.kind === "gemini" ? "/models?pageSize=200" : p.kind === "anthropic" ? "/v1/models?limit=1000" : "/models";
    const response = await this.send(path, null, 20);
    if (response.status !== 200) throw failure(p, response.status, response.body);
    const data = parsed(p, response.body);
    if (p.kind === "gemini") {
      return list(at(data, "models"))
        .filter((m) => list(at(m, "supportedGenerationMethods")).includes("generateContent"))
        .map((m) => String(at(m, "name")).replace(/^models\//, ""));
    }
    const ids = list(at(data, "data")).map((m) => at(m, "id")).filter((id): id is string => typeof id === "string" && id !== "");
    if (p.kind === "anthropic") return ids;
    ids.sort();
    if (!isOpenAi(p)) return ids;
    // only chat models: not embeddings, images, speech, moderation
    const skip = ["embedding", "whisper", "tts", "dall-e", "image", "moderation", "audio", "realtime", "transcribe", "search"];
    return ids.filter((id) => /^(gpt-|o1|o3|o4|chatgpt)/.test(id) && !skip.some((s) => id.includes(s)));
  }
}
