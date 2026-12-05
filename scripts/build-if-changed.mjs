// `npm run start` builds the web app only when its source changed since the last build (saving ~8 seconds per start).
// The fingerprint of the source is kept in frontend/dist/.source-hash; `npm run build` always builds.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../frontend/", import.meta.url));
// the phone's own copy of your data carries the backend's migration files (frontend/src/local/phone.ts)
export const INPUTS = [
  "src", "public", "index.html", "vite.config.ts", "tsconfig.json", "package.json", "package-lock.json",
  "../backend/app/db/migrations/main",
];

export function sourceHash() {
  const hash = createHash("sha256");
  const walk = (path) => {
    if (!existsSync(path)) return;
    if (statSync(path).isDirectory()) {
      for (const name of readdirSync(path).sort()) walk(join(path, name));
      return;
    }
    hash.update(relative(root, path).replaceAll("\\", "/"));
    hash.update(readFileSync(path));
  };
  for (const input of INPUTS) walk(join(root, input));
  return hash.digest("hex").slice(0, 16);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const stamp = join(root, "dist", ".source-hash");
  const current = sourceHash();
  if (existsSync(join(root, "dist", "index.html")) && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === current) {
    console.log("Web app unchanged since the last build: not building it again.");
    process.exit(0);
  }
  const result = spawnSync("npm --prefix frontend run build", { stdio: "inherit", shell: true, cwd: join(root, "..") });
  if (result.status !== 0) process.exit(result.status ?? 1);
  writeFileSync(stamp, current);
}
