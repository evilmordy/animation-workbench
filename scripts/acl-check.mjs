// 回归：lib.rs 注册的每个桌面命令都必须出现在 build.rs 的 AppManifest 里，并在 capabilities/default.json 中授权。
// 否则 Tauri 2 会以 ACL 拒绝调用（v1.2.5 起 sync_workspace_outputs / open_output_dir / load_chat_session / save_chat_session 就是这样被静默拒绝的）。
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(root, rel), "utf8");

const lib = read("src-tauri/src/lib.rs");
const handler = lib.slice(lib.indexOf("generate_handler!["));
const registered = [...handler.slice(0, handler.indexOf("]")).matchAll(/commands::([a-z0-9_]+)/g)].map((m) => m[1]);

const build = read("src-tauri/build.rs");
const manifest = new Set([...build.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]));

const caps = JSON.parse(read("src-tauri/capabilities/default.json"));
const allowed = new Set(caps.permissions.filter((p) => typeof p === "string"));

const missingManifest = registered.filter((cmd) => !manifest.has(cmd));
const missingCapability = registered.filter((cmd) => !allowed.has("allow-" + cmd.replace(/_/g, "-")));

if (registered.length === 0) throw new Error("acl-check: no registered commands found");
if (missingManifest.length || missingCapability.length) {
  throw new Error(
    "acl-check failed: missing in build.rs manifest: [" + missingManifest.join(", ") + "]; missing capability: [" + missingCapability.join(", ") + "]",
  );
}
console.log(`acl-check: ${registered.length} registered commands are declared in build.rs and allowed in capabilities`);
