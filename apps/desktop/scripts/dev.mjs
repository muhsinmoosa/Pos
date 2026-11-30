// Dev: Vite dev server for the renderer + esbuild for main/preload + Electron pointed at the dev server.
import { createServer } from "vite";
import { build } from "esbuild";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const electronBin = require("electron");

const server = await createServer({ root, configFile: path.join(root, "vite.config.ts") });
await server.listen();
server.printUrls();
const url = server.resolvedUrls?.local?.[0] ?? "http://localhost:5173/";

await build({
  entryPoints: { main: "electron/main.ts", preload: "electron/preload.ts" },
  absWorkingDir: root,
  outdir: "dist/electron",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron"],
  sourcemap: true,
});

const child = spawn(electronBin, ["."], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, VITE_DEV_SERVER_URL: url },
});
child.on("exit", async (code) => {
  await server.close();
  process.exit(code ?? 0);
});
