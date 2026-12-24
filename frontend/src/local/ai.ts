// AI explanations on the phone, with your own key (backend/app/ai/gateway.py, services/explain.py and api/ai.py): the
// same prompts, checks and answers. Requests go straight from the phone to the provider you chose.
//
// Whose AI answers: this phone's own, when it has a key (or an address that needs none); else the paired computer's,
// as before (NotHere); with neither, the app says how to add a key. Keys stay in the phone's secure storage
// (sync/secret.ts): what's in the database is only the choice of provider and models, which never syncs.
import { AI } from "../generated/ai.ts";
import {
  Adapter, addressProblem, isLocalUrl, originOf, ProviderError, redact, SecretError,
  type Answer, type AskRequest, type Provider, type Schema, type Secrets, type Turn,
} from "./ai-providers.ts";
import type { LocalDb } from "./db.ts";
import { getProfile } from "./engine.ts";
import { catalog, int, LocalApiError, NotHere, putSetting, pyRound, requireLanguage, route, setting, type Body, type Context } from "./router.ts";

const CHOICE = "ai.choice"; // {"provider": "auto" | id, "models": {id: {tier: model}}}
const CUSTOM_SETTING = "ai.custom"; // {"base_url": ..., "model": ...}
const CUSTOM = "custom";
const TIERS = ["fast", "smart"] as const;
type Tier = (typeof TIERS)[number];
type TaskName = keyof typeof AI.tasks;
type PromptName = keyof typeof AI.prompts;
interface Task { tier: string; temperature: number | null; thinking: string | null; timeout: number }

/** No provider can serve this right now: the message says why. */
export class AiOff extends Error {}
/** AI is set up, but no provider answered this time. */
export class AiFailed extends AiOff {
  /** a limit takes longer to pass than a busy moment */
  readonly when: string;
  constructor(message: string, limited = false) {
    super(message);
    this.when = limited ? "later" : "in a moment";
  }
}

/** What went wrong, for the learner: no codes, links or billing advice (the log keeps the provider's own words). */
export function plainError(label: string, error: ProviderError): string {
  if (error.status === 429) return `${label} has reached its limit for now`;
  if (error.status !== null && [500, 502, 503, 504, 529].includes(error.status)) return `${label} is busy right now`;
  const said = error.message.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s/)[0].replace(/\.+$/, "");
  return said.length <= 160 ? said : `${said.slice(0, 159).trimEnd()}…`;
}

// A provider that has reached its limit isn't asked again by itself at every word you tap: it rests, longer each time.
// What you ask for with a button always goes through. (As in backend/app/ai/gateway.py.)
const AUTOMATIC: readonly string[] = ["lookup.context_gloss"];
const REST_FIRST = 60_000;
const REST_MOST = 900_000;
const limits = new WeakMap<object, Map<string, { until: number; rest: number }>>();

interface Choice { provider: string; models: Record<string, Partial<Record<Tier, string>>> }
export interface CallMeta { provider: string; model: string; tokensIn: number | null; tokensOut: number | null; latencyMs: number }

const BASE = AI.providers as unknown as Provider[];
const known = (id: string) => BASE.some((p) => p.id === id);

// ------------------------------------------------------------------------------------------------ prompts and answers

/** Python's string.Template: $name and ${name}, $$ for a dollar sign. */
export function fill(template: string, variables: Record<string, string | number>): string {
  return template.replace(/\$(?:(\$)|(\w+)|\{(\w+)\})/g, (whole, dollar, plain, braced) => {
    if (dollar) return "$";
    const name = (plain ?? braced) as string;
    if (!(name in variables)) throw new Error(`the prompt needs '${name}'`);
    return String(variables[name] ?? whole);
  });
}

export function parseJson(raw: string): unknown {
  let text = raw.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(text);
  if (fence) text = fence[1];
  if (!/^[{[]/.test(text)) {
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) text = text.slice(start, end + 1);
  }
  return JSON.parse(text);
}

/** The answer in the shape asked for, with what's optional filled in; throws saying what's wrong with it. */
export function conform(shape: Schema, value: unknown, where = "answer"): unknown {
  const wrong = (expected: string) => new Error(`${where} should be ${expected}`);
  switch (shape.type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw wrong("an object");
      const given = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [name, field] of Object.entries(shape.properties ?? {})) {
        if (given[name] !== undefined) out[name] = conform(field, given[name], name);
        else if (shape.required?.includes(name)) throw new Error(`${name} is missing`);
        else out[name] = field.default ?? (field.type === "array" ? [] : null);
      }
      return out;
    }
    case "array":
      if (!Array.isArray(value)) throw wrong("a list");
      return value.map((entry) => conform(shape.items!, entry, where));
    case "integer": {
      const n = typeof value === "string" && value.trim() ? Number(value) : value;
      if (typeof n !== "number" || !Number.isInteger(n)) throw wrong("a whole number");
      return n;
    }
    case "boolean":
      if (typeof value !== "boolean") throw wrong("true or false");
      return value;
    default:
      if (typeof value !== "string") throw wrong("text");
      return value;
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ------------------------------------------------------------------------------------------------ the gateway

const customOf = (db: LocalDb) => {
  const saved = setting<{ base_url?: string; model?: string } | null>(db, CUSTOM_SETTING, null) ?? {};
  return { base_url: String(saved.base_url ?? ""), model: String(saved.model ?? "") };
};

function choiceOf(db: LocalDb): Choice {
  const saved = setting<Partial<Choice> | null>(db, CHOICE, null) ?? {};
  return { provider: saved.provider && known(saved.provider) ? saved.provider : "auto", models: saved.models ?? {} };
}

export class Gateway {
  private readonly db: LocalDb;
  private readonly secrets: Secrets | undefined;
  private readonly keys: Record<string, { hint: string; origin: string }>;
  private readonly providers: Map<string, Provider>;
  private readonly choice: Choice;
  private readonly live: () => boolean;

  private constructor(db: LocalDb, secrets: Secrets | undefined, keys: Record<string, { hint: string; origin: string }>, live: () => boolean) {
    this.db = db;
    this.secrets = secrets;
    this.keys = keys;
    this.live = live;
    this.choice = choiceOf(db);
    const custom = customOf(db);
    this.providers = new Map(
      BASE.map((p) => [
        p.id,
        p.id === CUSTOM
          ? { ...p, base_url: custom.base_url || null, default_model: custom.model || null, models: custom.model ? { fast: custom.model, smart: custom.model } : {} }
          : p,
      ]),
    );
  }

  static async open(db: LocalDb, ctx: Context): Promise<Gateway> {
    const keys = ctx.secrets ? await ctx.secrets.keys().catch(() => ({})) : {};
    return new Gateway(db, ctx.secrets, keys, () => ctx.live?.() !== false);
  }

  hint(id: string): string | null {
    const p = this.providers.get(id);
    const key = this.keys[id];
    // a key is only for the address it was saved for
    return p && key && key.origin === originOf(p.base_url ?? "") ? key.hint : null;
  }

  provider(id: string): Provider | undefined {
    return this.providers.get(id);
  }

  model(id: string, tier: string): string {
    const p = this.providers.get(id)!;
    return this.choice.models[id]?.[tier as Tier] || p.models[tier as Tier] || p.default_model || "";
  }

  /** Why this provider can't be used from here, or null when it can. */
  reason(id: string): string | null {
    const p = this.providers.get(id);
    if (!p || !this.secrets) return "no key on this phone yet";
    if (id === CUSTOM && !p.base_url) return "the other provider has no address yet";
    if (id === CUSTOM && !p.default_model) return "the other provider has no model yet";
    if (!this.hint(id) && !(id === CUSTOM && isLocalUrl(p.base_url))) return `no key for ${p.label} on this phone yet`;
    return null;
  }

  private chain(): string[] {
    const names = this.choice.provider === "auto" ? BASE.map((p) => p.id) : [this.choice.provider];
    return names.filter((id) => this.reason(id) === null);
  }

  /** This phone can ask an AI itself. */
  get usable(): boolean {
    return this.chain().length > 0;
  }

  private offReason(): string {
    if (this.secrets && !this.secrets.secure) return "a browser can't keep a key safely, the Android app can";
    return this.choice.provider === "auto" ? "no key on this phone yet" : this.reason(this.choice.provider) ?? "no key on this phone yet";
  }

  status(task: TaskName = "lookup.context_gloss") {
    const id = this.chain()[0];
    if (!id) return { enabled: false as const, reason: this.offReason(), local_only: false };
    const p = this.providers.get(id)!;
    return {
      enabled: true as const, provider: p.label, provider_id: id, kind: p.kind, model: this.model(id, AI.tasks[task].tier), local_only: false,
    };
  }

  /** Whom to ask, first choice first. */
  private route(): string[] {
    const chain = this.chain();
    if (!chain.length) throw new AiOff(this.offReason());
    return chain;
  }

  adapter(id: string): Adapter {
    return new Adapter(this.providers.get(id)!, this.secrets!, this.hint(id) !== null);
  }

  /** Which providers are resting after reaching their limit (since the app started). */
  private get limits() {
    let mine = limits.get(this.db);
    if (!mine) limits.set(this.db, (mine = new Map()));
    return mine;
  }

  private log(task: string, id: string, model: string, ms: number, answer: Answer | null, error: string | null): void {
    if (!this.live()) return;
    const price = this.providers.get(id)?.prices[model];
    const cost =
      price && answer && answer.tokensIn !== null && answer.tokensOut !== null
        ? pyRound((answer.tokensIn * (price.in ?? 0) + answer.tokensOut * (price.out ?? 0)) / 1_000_000, 6)
        : null;
    this.db.run(
      "INSERT INTO ai_calls (task, kind, provider, model, ok, latency_ms, units_in, units_out, cost_estimate, error) VALUES (?, 'llm', ?, ?, ?, ?, ?, ?, ?, ?)",
      [task, id, model, error === null, ms, answer?.tokensIn ?? null, answer?.tokensOut ?? null, cost, error === null ? null : redact(error).slice(0, 500)],
    );
  }

  /** One request, and once more with the provider's usual model when the chosen one doesn't exist (any more). */
  private async call(task: TaskName, id: string, request: AskRequest, send: (adapter: Adapter, request: AskRequest) => Promise<Answer>) {
    const usual = this.providers.get(id)!.default_model;
    for (;;) {
      const started = Date.now();
      try {
        const answer = await send(this.adapter(id), request);
        this.log(task, id, request.model, Date.now() - started, answer, null);
        this.limits.delete(id);
        return { answer, latencyMs: Date.now() - started };
      } catch (error) {
        const said = error instanceof ProviderError ? error : new ProviderError("something went wrong on the phone");
        this.log(task, id, request.model, Date.now() - started, null, said.message);
        if (said.status === 429) {
          const rest = Math.min(REST_MOST, (this.limits.get(id)?.rest ?? REST_FIRST / 2) * 2);
          this.limits.set(id, { until: Date.now() + rest, rest });
        }
        if (!said.modelMissing || !usual || usual === request.model) throw said;
        request.model = usual;
      }
    }
  }

  private request(task: TaskName, id: string, system: string, prompt: string, schema: Schema | null, history: Turn[]): AskRequest {
    const t = AI.tasks[task] as Task;
    return { system, prompt, model: this.model(id, t.tier), temperature: t.temperature, schema, thinking: t.thinking, timeout: t.timeout, history };
  }

  /** Ask for an answer in a set shape. Answers are kept, so asking the same again costs nothing. */
  async structured<T>(task: TaskName, promptName: PromptName, schemaName: keyof typeof AI.schemas, variables: Record<string, string | number>, cache = true) {
    const prompt = AI.prompts[promptName];
    const shape = AI.schemas[schemaName] as unknown as Schema;
    const errors: string[] = [];
    const failed: ProviderError[] = [];
    for (const id of this.route()) {
      const request = this.request(task, id, fill(prompt.system, variables), fill(prompt.user, variables), shape, []);
      const key = await sha256(JSON.stringify([task, id, request.model, promptName, prompt.version, Object.entries(variables).sort()]));
      const hit = cache ? this.db.value<string>("SELECT response_json FROM ai_cache WHERE key_hash = ?", [key]) : null;
      if (hit !== null) {
        try {
          const result = conform(shape, JSON.parse(hit)) as T;
          this.db.run("UPDATE ai_cache SET hits = hits + 1 WHERE key_hash = ?", [key]);
          return { result, meta: { provider: id, model: request.model, cached: true } };
        } catch {
          // the shape changed since: ask again
        }
      }
      if (cache && AUTOMATIC.includes(task) && Date.now() < (this.limits.get(id)?.until ?? 0)) {
        failed.push(new ProviderError("", 429));
        errors.push(plainError(this.providers.get(id)!.label, failed.at(-1)!));
        continue;
      }
      try {
        const complete = (adapter: Adapter, r: AskRequest) => adapter.complete(r);
        const { answer } = await this.call(task, id, request, complete);
        let result: unknown;
        try {
          result = conform(shape, parseJson(answer.text));
        } catch (error) {
          const why = (error instanceof Error ? error.message : String(error)).slice(0, 300);
          const again = {
            ...request,
            prompt: `${request.prompt}\n\nYour previous reply could not be used (${why}). Reply again with only the JSON object, matching the requested fields exactly.`,
          };
          const second = await this.call(task, id, again, complete);
          try {
            result = conform(shape, parseJson(second.answer.text));
          } catch {
            throw new ProviderError(`${this.providers.get(id)!.label} gave an unusable answer twice`);
          }
        }
        if (cache && this.live()) {
          this.db.run(
            "INSERT INTO ai_cache (key_hash, task, model, response_json) VALUES (?, ?, ?, ?) ON CONFLICT(key_hash) DO UPDATE SET response_json = excluded.response_json",
            [key, task, request.model, JSON.stringify(result)],
          );
        }
        return { result: result as T, meta: { provider: id, model: request.model, cached: false } };
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        failed.push(error);
        errors.push(plainError(this.providers.get(id)!.label, error));
      }
    }
    throw new AiFailed(errors.join("; ") || "no provider answered", failed.length > 0 && failed.every((e) => e.status === 429));
  }

  /** A reply in a conversation, whole or (with `onPiece`) as it's written. Not kept: conversations don't repeat. A
   * provider that fails before its first piece hands over to the next one. */
  async chat(task: TaskName, system: string, history: Turn[], message: string, onPiece?: (piece: string) => void): Promise<{ text: string; meta: CallMeta }> {
    const errors: string[] = [];
    const failed: ProviderError[] = [];
    for (const id of this.route()) {
      const request = this.request(task, id, system, message, null, history);
      let begun = false;
      try {
        const { answer, latencyMs } = await this.call(task, id, request, (adapter, r) =>
          onPiece
            ? adapter.stream(r, (piece) => {
                begun = true;
                onPiece(piece);
              })
            : adapter.complete(r),
        );
        return { text: answer.text.trim(), meta: { provider: id, model: request.model, tokensIn: answer.tokensIn, tokensOut: answer.tokensOut, latencyMs } };
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        failed.push(error);
        errors.push(plainError(this.providers.get(id)!.label, error));
        if (begun) break;
      }
    }
    throw new AiFailed(errors.join("; ") || "no provider answered", failed.length > 0 && failed.every((e) => e.status === 429));
  }
}

/** This phone's AI; a request it can't serve goes to the paired computer when that's in reach. */
export async function phoneAi(db: LocalDb, ctx: Context): Promise<Gateway> {
  const ai = await Gateway.open(db, ctx);
  if (!ai.usable && !ctx.alone && !ctx.unreachable) throw new NotHere("the computer's AI answers");
  return ai;
}

export const languageName = (db: LocalDb, lang: string) =>
  db.value<string>("SELECT name FROM languages WHERE code = ?", [lang]) || catalog.get(lang)?.name || lang;

function said(error: unknown): never {
  if (error instanceof AiFailed) throw new LocalApiError(503, `The AI didn't answer this time (${error.message}). Try again ${error.when}.`);
  if (error instanceof AiOff) throw new LocalApiError(503, `AI explanations are off: ${error.message}`);
  throw error;
}

const text = (body: Body, name: string, max: number, required = true): string => {
  const value = typeof body?.[name] === "string" ? (body[name] as string) : "";
  if ((required && !value.trim()) || value.length > max) {
    throw new LocalApiError(422, value ? "That's too long to explain in one go: pick a shorter sentence." : `'${name}' is missing`);
  }
  return value;
};

// ------------------------------------------------------------------------------------------------ explanations

route("GET", /^\/api\/ai\/status$/, async (db, _m, _q, _b, ctx) => {
  const ai = await phoneAi(db, ctx);
  return { context: ai.status("lookup.context_gloss"), grammar: ai.status("lookup.grammar") };
}, "offline");

const MAX_SENSES = 8;

interface Gloss { meaning: string; sense: number; note: string; translation: string }

route("POST", /^\/api\/ai\/gloss$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, text(body, "lang", 8));
  const [sentence, surface, lemma] = [text(body, "sentence", 1000), text(body, "surface", 100), text(body, "lemma", 200)];
  const ai = await phoneAi(db, ctx);
  const found = await ctx.dictionary?.(lang, [...new Set([lemma, surface])], text(body, "reading", 200, false));
  const senses = [...new Set((found?.entries ?? []).slice(0, 3).flatMap((entry) => entry.glosses.slice(0, 4)))].slice(0, MAX_SENSES);
  const { result, meta } = await ai
    .structured<Gloss>("lookup.context_gloss", "context_gloss", "context_gloss", {
      language: languageName(db, lang), sentence: sentence.trim(), surface, lemma,
      pos: text(body, "pos", 16, false).toLowerCase() || "unknown",
      senses: senses.map((s, i) => `${i}: ${s}`).join("\n") || "(none found)",
    })
    .catch(said);
  return { ...result, fitting_sense: senses[result.sense] ?? null, ...meta };
}, "offline");

interface Breakdown {
  translation: string;
  literal: string;
  parts: { text: string; gloss: string; role: string }[];
  points: { name: string; explanation: string; level: string }[];
}

route("POST", /^\/api\/ai\/grammar$/, async (db, _m, _q, body, ctx) => {
  const lang = requireLanguage(db, text(body, "lang", 8));
  const sentence = text(body, "sentence", 1000);
  const ai = await phoneAi(db, ctx);
  const { result, meta } = await ai
    .structured<Breakdown>("lookup.grammar", "grammar", "grammar", {
      language: languageName(db, lang), sentence: sentence.trim(), level: getProfile(db, lang)?.level || (lang === "ja" ? "N4" : "B1"),
    })
    .catch(said);
  // only chunks that really occur in the sentence, so the app can underline them
  return { ...result, parts: result.parts.filter((p) => p.text && sentence.includes(p.text)), points: result.points.slice(0, 3), ...meta };
}, "offline");

route("GET", /^\/api\/ai\/usage$/, async (db, _m, query, _b, ctx) => {
  await phoneAi(db, ctx);
  const days = int(query.get("days"), 30, 1, 365);
  const rounded = (cost: unknown) => (cost === null || cost === undefined ? null : pyRound(Number(cost), 4));
  const tasks = db
    .all(
      "SELECT task, COUNT(*) AS calls, SUM(ok) AS ok, SUM(COALESCE(units_in, 0)) AS tin, SUM(COALESCE(units_out, 0)) AS tout, SUM(cost_estimate) AS cost, " +
        "AVG(latency_ms) AS ms FROM ai_calls WHERE created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) GROUP BY task",
      [`-${days} days`],
    )
    .map((r) => ({
      task: String(r.task), calls: Number(r.calls), ok: Number(r.ok ?? 0), tokens_in: Number(r.tin ?? 0), tokens_out: Number(r.tout ?? 0),
      cost: rounded(r.cost), avg_ms: pyRound(Number(r.ms ?? 0)),
    }));
  const costs = tasks.map((t) => t.cost).filter((c): c is number => c !== null);
  return {
    days, tasks, calls: tasks.reduce((sum, t) => sum + t.calls, 0), cost: costs.length ? rounded(costs.reduce((a, b) => a + b, 0)) : null,
    cache_hits: Number(db.value("SELECT COALESCE(SUM(hits), 0) FROM ai_cache")),
  };
}, "offline");

// ------------------------------------------------------------------------------------------------ choosing a provider
// Always this phone's own: a key typed here is never sent to the computer (api/client.ts makes sure of it too).

async function providers(db: LocalDb, ctx: Context) {
  const ai = await Gateway.open(db, ctx);
  const choice = choiceOf(db);
  const custom = customOf(db);
  const status = ai.status();
  return {
    selected: choice.provider,
    active: status.enabled ? status.provider_id : null,
    local_only: false,
    providers: BASE.map((p) => {
      const hint = ai.hint(p.id);
      const own = ai.provider(p.id)!;
      return {
        id: p.id, label: p.label, kind: p.kind, key_env: null, key_url: p.key_url, has_key: hint !== null, key_hint: hint,
        defaults: Object.fromEntries(TIERS.map((t) => [t, own.models[t] || own.default_model || ""])),
        models: Object.fromEntries(TIERS.map((t) => [t, ai.model(p.id, t)])),
        chosen: choice.models[p.id] ?? {},
        ...(p.id === CUSTOM ? { custom: true, ...custom, local: isLocalUrl(custom.base_url) } : {}),
      };
    }),
    // on a phone: whether it can keep a key, and whether a paired computer's AI steps in without one
    phone: { secure: ctx.secrets?.secure ?? false, computer: !ctx.alone },
  };
}

route("GET", /^\/api\/ai\/providers$/, (db, _m, _q, _b, ctx) => providers(db, ctx));

route("PUT", /^\/api\/ai\/choice$/, (db, _m, _q, body, ctx) => {
  const choice = choiceOf(db);
  const check = (id: string) => {
    if (!known(id)) throw new LocalApiError(422, `unknown provider '${id}'`);
  };
  if (typeof body?.provider === "string") {
    if (body.provider !== "auto") check(body.provider);
    choice.provider = body.provider;
  }
  for (const [id, tiers] of Object.entries((body?.models ?? {}) as Record<string, Record<string, string | null>>)) {
    check(id);
    const own = { ...choice.models[id] };
    for (const [tier, model] of Object.entries(tiers)) {
      if (!TIERS.includes(tier as Tier)) throw new LocalApiError(422, `unknown tier '${tier}'`);
      if (model) own[tier as Tier] = String(model).slice(0, 120);
      else delete own[tier as Tier]; // back to the default
    }
    choice.models[id] = own;
  }
  putSetting(db, CHOICE, choice);
  return providers(db, ctx);
});

route("PUT", /^\/api\/ai\/custom$/, async (db, _m, _q, body, ctx) => {
  const baseUrl = String(body?.base_url ?? "").trim().replace(/\/+$/, "").slice(0, 300);
  const model = String(body?.model ?? "").trim().slice(0, 120);
  const problem = baseUrl ? addressProblem(baseUrl) : null;
  if (problem) throw new LocalApiError(422, problem);
  // the key saved for another address never goes to this one
  const key = (await ctx.secrets?.keys().catch(() => null))?.[CUSTOM];
  if (key && key.origin !== originOf(baseUrl)) await ctx.secrets?.remove(CUSTOM);
  putSetting(db, CUSTOM_SETTING, { base_url: baseUrl, model });
  return providers(db, ctx);
});

route("PUT", /^\/api\/ai\/keys$/, async (db, _m, _q, body, ctx) => {
  const id = String(body?.provider ?? "");
  if (!known(id)) throw new LocalApiError(422, `unknown provider '${id}'`);
  const key = String(body?.key ?? "").trim();
  if (!ctx.secrets?.secure) throw new LocalApiError(409, "A browser can't keep a key safely, so keys can only be added in the Android app.");
  if (key && (key.length < 12 || key.length > 400 || /[^\x21-\x7e]/.test(key))) {
    throw new LocalApiError(422, "That doesn't look like an API key: paste it again without spaces.");
  }
  const address = id === CUSTOM ? customOf(db).base_url : BASE.find((p) => p.id === id)!.base_url ?? "";
  if (key && !address) throw new LocalApiError(422, "Save the address first: a key is only ever sent to the address it's for.");
  try {
    if (key) await ctx.secrets.set(id, key, address);
    else await ctx.secrets.remove(id);
  } catch (error) {
    if (!(error instanceof SecretError)) throw new LocalApiError(500, "The key couldn't be saved."); // (never the cause: it could quote the key)
    throw new LocalApiError(500, `${key ? "The key wasn't saved" : "The key wasn't removed"}: this phone's secure storage didn't work. Try again.`);
  }
  return providers(db, ctx);
});

route("GET", /^\/api\/ai\/models$/, async (db, _m, query, _b, ctx) => {
  const id = query.get("provider") ?? "";
  if (!known(id)) throw new LocalApiError(422, `unknown provider '${id}'`);
  const ai = await Gateway.open(db, ctx);
  const reason = ai.reason(id);
  if (reason) throw new LocalApiError(409, reason);
  try {
    return { provider: id, models: await ai.adapter(id).models() };
  } catch (error) {
    if (error instanceof ProviderError) throw new LocalApiError(502, error.message);
    throw error;
  }
});

/** One tiny call to check that the key and the model work. */
route("POST", /^\/api\/ai\/test$/, async (db, _m, _q, _b, ctx) => {
  const ai = await Gateway.open(db, ctx);
  const { result, meta } = await ai.structured<{ ok: boolean }>("lookup.context_gloss", "ping", "ping", { word: "Hallo" }, false).catch(said);
  return { ok: result.ok, ...meta };
});
