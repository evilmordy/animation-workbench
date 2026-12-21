import {
  addCall,
  emptyRunUsage,
  formatRunUsage,
  formatSessionUsage,
  mergeRunUsage,
  parseUsage,
} from "../src/usage";
import { fetchLatestRelease, isNewerVersion } from "../src/update-check";
import { ffmpegInstallCommand } from "../src/ffmpeg-hint";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error("usage-check failed: " + message);
}

// usage 解析
const deepseek = parseUsage({ prompt_tokens: 31000, completion_tokens: 11300, total_tokens: 42300, prompt_cache_hit_tokens: 18200, prompt_cache_miss_tokens: 12800 });
assert(deepseek && deepseek.promptTokens === 31000 && deepseek.completionTokens === 11300 && deepseek.totalTokens === 42300 && deepseek.cachedTokens === 18200, "deepseek cache hit");
const openai = parseUsage({ prompt_tokens: 2000, completion_tokens: 300, total_tokens: 2300, prompt_tokens_details: { cached_tokens: 1024 } });
assert(openai && openai.cachedTokens === 1024 && openai.totalTokens === 2300, "openai cached_tokens");
const partial = parseUsage({ prompt_tokens: 10, completion_tokens: 5 });
assert(partial && partial.totalTokens === 15 && partial.cachedTokens === 0, "total derived when missing");
assert(parseUsage(undefined) === null && parseUsage(null) === null && parseUsage("x") === null && parseUsage({}) === null, "missing usage");

// 累计
const run = emptyRunUsage();
addCall(run, deepseek);
addCall(run, openai);
addCall(run, null);
assert(run.calls === 3 && run.usageCalls === 2, "calls counted even without usage");
assert(run.promptTokens === 33000 && run.completionTokens === 11600 && run.totalTokens === 44600 && run.cachedTokens === 19224, "token sums");
run.elapsedMs = 84_000;
assert(
  formatRunUsage(run) === "耗时 1m 24s · 3 次调用 · 44.6k tokens（输入 33.0k / 输出 11.6k，缓存命中 19.2k）",
  "format with cache: " + formatRunUsage(run),
);
const noCache = emptyRunUsage();
addCall(noCache, parseUsage({ prompt_tokens: 500, completion_tokens: 120, total_tokens: 620 }));
noCache.elapsedMs = 8_400;
assert(formatRunUsage(noCache) === "耗时 8s · 1 次调用 · 620 tokens（输入 500 / 输出 120）", "format without cache: " + formatRunUsage(noCache));
const noUsage = emptyRunUsage();
addCall(noUsage, null);
addCall(noUsage, null);
noUsage.elapsedMs = 3_725_000;
assert(formatRunUsage(noUsage) === "耗时 1h 2m 5s · 2 次调用", "format without usage: " + formatRunUsage(noUsage));
const session = emptyRunUsage();
mergeRunUsage(session, run);
mergeRunUsage(session, noCache);
assert(session.calls === 4 && session.totalTokens === 45220 && session.elapsedMs === 92_400, "merge runs");
assert(formatSessionUsage(session, 2) === "本次会话累计 2 次生成 · 4 次调用 · 45.2k tokens", "session format: " + formatSessionUsage(session, 2));

// 版本比较
assert(isNewerVersion("v1.0.1", "1.0.0"), "v prefix newer patch");
assert(isNewerVersion("1.1.0", "v1.0.9"), "minor newer");
assert(isNewerVersion("v2.0.0", "1.99.99"), "major newer");
assert(!isNewerVersion("v1.0.0", "1.0.0"), "same version");
assert(!isNewerVersion("1.0.0", "1.0.1"), "older");
assert(!isNewerVersion("1.0", "1.0.0"), "short equal");
assert(isNewerVersion("1.0.0", "1.0.0-beta.1"), "release newer than prerelease");
assert(!isNewerVersion("1.0.0-beta.1", "1.0.0"), "prerelease not newer than release");
assert(isNewerVersion("1.0.0-beta.2", "1.0.0-beta.1"), "prerelease order");
assert(!isNewerVersion("latest", "1.0.0") && !isNewerVersion("1.0.1", ""), "invalid versions");

// 更新检查缓存
class MemoryStorage {
  map = new Map<string, string>();
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
}
const storage = new MemoryStorage() as unknown as Storage;
let requests: number = 0;
const okFetcher = async () => { requests += 1; return { tag_name: "v1.2.0", html_url: "https://github.com/evilmordy/animation-workbench/releases/tag/v1.2.0" }; };
const t0 = 1_000_000_000;
const first = await fetchLatestRelease(okFetcher, { storage, now: t0 });
const second = await fetchLatestRelease(okFetcher, { storage, now: t0 + 60_000 });
assert(first?.version === "1.2.0" && second?.version === "1.2.0" && Number(requests) === 1, "cache reused within 12h");
await fetchLatestRelease(okFetcher, { storage, now: t0 + 13 * 60 * 60 * 1000 });
assert(Number(requests) === 2, "cache expires after 12h");
await fetchLatestRelease(okFetcher, { storage, now: t0 + 13 * 60 * 60 * 1000, force: true });
assert(Number(requests) === 3, "force skips cache");
const failed = await fetchLatestRelease(async () => { throw new Error("offline"); }, { storage: new MemoryStorage() as unknown as Storage });
assert(failed === null, "network failure is silent");

// ffmpeg 安装命令
assert(ffmpegInstallCommand("未找到 ffmpeg，请先安装后重试（Windows: winget install Gyan.FFmpeg）") === "winget install Gyan.FFmpeg", "windows command");
assert(ffmpegInstallCommand("未找到 ffmpeg，请先安装后重试（macOS: brew install ffmpeg）") === "brew install ffmpeg", "mac command");
assert(ffmpegInstallCommand("未找到 ffmpeg，请先安装后重试（Linux: sudo apt install ffmpeg）") === "sudo apt install ffmpeg", "linux command");
assert(ffmpegInstallCommand("已导出 MP4：film.mp4") === null && ffmpegInstallCommand("ffmpeg 退出异常（1）") === null, "other messages");

console.log("usage-check ok");
