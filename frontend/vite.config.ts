import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

// a plain script shared with `npm run start` (scripts/build-if-changed.mjs)
import { sourceHash } from "../scripts/build-if-changed.mjs";

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf-8")) as { version: string };

// In development the API runs separately on :8787 (npm run dev at the project root starts both).
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // a build of different source gets a different id, which clears the answers saved in the browser (a new build may
  // shape them differently); building the same source again keeps them, so the app still opens instantly
  define: { __APP_VERSION__: JSON.stringify(`${version}+${(sourceHash as () => string)()}`) },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/api": "http://127.0.0.1:8787" },
    // the phone's own copy of your data runs the backend's migration files (src/local/phone.ts)
    fs: { allow: [".", "../backend/app/db/migrations"] },
  },
  build: { outDir: "dist", emptyOutDir: true },
  // the language store's worker (src/local/langstore.worker.ts) imports SQLite's WebAssembly build: as an ES module,
  // and served as it is (Vite's pre-bundling would lose the .wasm file next to it)
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
});
