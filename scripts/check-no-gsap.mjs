import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function isBannedPackageName(name) {
  const normalized = name.trim().toLowerCase();
  return normalized.includes("gsap") || normalized.includes("greensock");
}

export function animeSpecIsV4(spec) {
  return /^(?:[\^~]|>=)?4\./.test(spec.trim());
}

function packageNameFromPinned(token) {
  const key = token.trim().replace(/^['"]|['"]$/g, "");
  if (!key.includes("@")) return null;
  if (key.startsWith("@")) {
    const slash = key.indexOf("/");
    const at = key.lastIndexOf("@");
    if (slash === -1 || at <= slash) return null;
    return key.slice(0, at);
  }
  const at = key.indexOf("@");
  if (at <= 0) return null;
  return key.slice(0, at);
}

export function auditDependencies({ packageJson, lockText }) {
  const failures = [];
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const name of Object.keys(packageJson[section] ?? {})) {
      if (isBannedPackageName(name)) failures.push(name);
    }
  }
  const anime = packageJson.dependencies?.animejs;
  if (typeof anime !== "string" || !animeSpecIsV4(anime)) {
    failures.push("animejs 必须是 4.x");
  }
  if (!/animejs@4\./.test(lockText)) failures.push("lockfile 里没有 anime.js 4");
  for (const line of lockText.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.endsWith(":")) continue;
    const name = packageNameFromPinned(trimmed.slice(0, -1));
    if (name && isBannedPackageName(name)) failures.push(name);
  }
  return failures;
}

function selfTest() {
  const failures = [];
  const expect = (condition, message) => {
    if (!condition) failures.push(message);
  };
  expect(isBannedPackageName("gsap"), "gsap");
  expect(isBannedPackageName("GSAP"), "GSAP");
  expect(isBannedPackageName("@greensock/core"), "@greensock/core");
  expect(isBannedPackageName("gsap-trial"), "gsap-trial");
  expect(!isBannedPackageName("animejs"), "animejs");
  expect(!isBannedPackageName("@types/node"), "@types/node");
  expect(animeSpecIsV4("^4.5.0") && animeSpecIsV4("4.5.0") && animeSpecIsV4("~4.2.0"), "4.x spec");
  expect(!animeSpecIsV4("^5.0.0") && !animeSpecIsV4(""), "non 4.x spec");
  const dirty = auditDependencies({
    packageJson: { dependencies: { animejs: "^4.5.0", gsap: "^3.12.0" } },
    lockText: "packages:\n  animejs@4.5.0:\n  gsap@3.12.5:\n",
  });
  expect(dirty.some((item) => item.toLowerCase().includes("gsap")), "dirty audit");
  const clean = auditDependencies({
    packageJson: { dependencies: { animejs: "^4.5.0" } },
    lockText: "  animejs@4.5.0:\n  '@types/node@22.10.0':\n",
  });
  expect(clean.length === 0, `clean audit ${clean.join(",")}`);
  if (failures.length) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
  console.log("gsap check self-test ok");
}

function main() {
  const packageJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const lockPath = path.join(root, "pnpm-lock.yaml");
  let lockText = "";
  try {
    lockText = readFileSync(lockPath, "utf8");
  } catch {
    console.error("缺少 pnpm-lock.yaml，请先运行 pnpm install。");
    process.exit(1);
  }
  const failures = auditDependencies({ packageJson, lockText });
  if (failures.length) {
    console.error("依赖检查失败：");
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
}

if (process.argv.includes("--self-test")) selfTest();
main();
