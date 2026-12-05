// A phone, driven by a test on the computer (backend/tests/test_phone_copy.py): run with
//   node frontend/tests/tools/phone-device.ts plan.json
// The plan names where the phone's database is kept between runs and lists steps: receive entries, keep a pack from
// the computer, call the local API, take a snapshot, list what another device lacks. Results are written to plan.results as JSON.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { answer, LocalApiError } from "../../src/local/api.ts";
import { exportBundle, importBundle } from "../../src/local/bundle.ts";
import { deriveKeys, signIn, syncConfigured } from "../../src/local/relay.ts";
import { b64e } from "../../src/sync/crypto.ts";
import { missing, receive, snapshot, versions, type Entry } from "../../src/local/changelog.ts";
import { storePack, type PackName } from "../../src/local/packs.ts";
import { phone } from "../helpers.ts";

interface Step {
  receive?: string;
  call?: [string, string, Record<string, unknown> | null];
  snapshot?: boolean;
  missing?: Record<string, string>;
  versions?: boolean;
  pack?: [PackName, string, string, string]; // name, language, version, file with the body
  importFile?: [string, string | null]; // a sync file and its passphrase
  exportFile?: [string, string | null, string | null]; // where, passphrase, to which device
  relayKeys?: [string, string]; // name, passphrase
  relaySignIn?: [string, string, string]; // address, name, passphrase
  relaySync?: boolean;
  name?: string;
}

interface Plan {
  db: string;
  device: string;
  results: string;
  steps: Step[];
}

const plan = JSON.parse(readFileSync(process.argv[2], "utf-8")) as Plan;
const db = phone(plan.device, existsSync(plan.db) ? new Uint8Array(readFileSync(plan.db)) : undefined);
const results: Record<string, unknown> = {};

for (const [i, step] of plan.steps.entries()) {
  const name = step.name ?? String(i);
  if (step.receive) results[name] = receive(db, JSON.parse(readFileSync(step.receive, "utf-8")) as Entry[]);
  else if (step.call) {
    const [method, path, body] = step.call;
    const url = new URL(path, "http://phone");
    try {
      results[name] = { status: 200, json: await answer(db, method, url.pathname, url.searchParams, body) };
    } catch (error) {
      if (!(error instanceof LocalApiError)) throw error;
      results[name] = { status: error.status, json: { detail: error.message } };
    }
  } else if (step.snapshot) results[name] = snapshot(db);
  else if (step.missing) results[name] = missing(db, step.missing, 100_000).entries;
  else if (step.versions) results[name] = versions(db);
  else if (step.relayKeys) {
    const keys = await deriveKeys(...step.relayKeys);
    results[name] = { account: keys.account, auth: b64e(keys.auth), enc: b64e(keys.enc) };
  } else if (step.relaySignIn) results[name] = await signIn(db, ...step.relaySignIn);
  else if (step.relaySync) results[name] = await syncConfigured(db);
  else if (step.importFile) results[name] = await importBundle(db, new Uint8Array(readFileSync(step.importFile[0])), step.importFile[1]);
  else if (step.exportFile) {
    const [file, passphrase, to] = step.exportFile;
    const { data, entries } = await exportBundle(db, { passphrase, to });
    writeFileSync(file, data);
    results[name] = { entries };
  } else if (step.pack) {
    const [packName, lang, version, file] = step.pack;
    storePack(db, packName, lang, version, JSON.parse(readFileSync(file, "utf-8")));
  }
}

writeFileSync(plan.db, db.export());
writeFileSync(plan.results, JSON.stringify(results));
