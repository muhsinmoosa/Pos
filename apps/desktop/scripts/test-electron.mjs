// Runs the Electron main process's unit tests (electron/*.test.ts) with Node's test runner: esbuild bundles each
// test file (no Electron import) into .test-build/, then `node --test` runs them.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const out = path.join(root, ".test-build");
rmSync(out, { recursive: true, force: true });
const tests = readdirSync(path.join(root, "electron")).filter((f) => f.endsWith(".test.ts"));
await build({
  entryPoints: tests.map((f) => path.join("electron", f)),
  absWorkingDir: root,
  outdir: out,
  outExtension: { ".js": ".cjs" },
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["electron"],
  logLevel: "warning",
});
const files = tests.map((f) => path.join(out, f.replace(/\.ts$/, ".cjs")));
const res = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(res.status ?? 1);
