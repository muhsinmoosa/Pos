// Bundles the Electron main and preload scripts (CommonJS, as sandboxed preloads require).
import { build, context } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const watch = process.argv.includes("--watch");

const options = {
  entryPoints: { main: "electron/main.ts", preload: "electron/preload.ts" },
  absWorkingDir: root,
  outdir: "dist/electron",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron"],
  sourcemap: true,
  logLevel: "info",
};

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
} else {
  await build(options);
}
