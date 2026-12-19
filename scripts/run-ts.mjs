import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rawPlugin } from "./esbuild-raw-plugin.mjs";

const entry = process.argv[2];
if (!entry) {
  console.error("Usage: node scripts/run-ts.mjs <entry.ts>");
  process.exit(2);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(root, "package.json"));
const requireFromVite = createRequire(require.resolve("vite/package.json"));
const esbuild = requireFromVite("esbuild");
const outfile = path.join(mkdtempSync(path.join(tmpdir(), "awb-")), path.basename(entry, ".ts") + ".mjs");

await esbuild.build({
  absWorkingDir: root,
  plugins: [rawPlugin()],
  entryPoints: [entry],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile,
  logLevel: "silent",
});

const result = spawnSync(process.execPath, [outfile], { cwd: root, stdio: "inherit" });
process.exit(result.status ?? 1);
