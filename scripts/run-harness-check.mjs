import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rawPlugin } from "./esbuild-raw-plugin.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "package.json"));
const requireFromVite = createRequire(require.resolve("vite/package.json"));
const esbuild = requireFromVite("esbuild");
const outfile = path.join(mkdtempSync(path.join(tmpdir(), "awb-harness-")), "harness-check.mjs");

await esbuild.build({
  absWorkingDir: root,
  plugins: [rawPlugin()],
  entryPoints: ["scripts/harness-check.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  logLevel: "silent",
});

const result = spawnSync(process.execPath, [outfile], { cwd: root, stdio: "inherit" });
process.exit(result.status ?? 1);
