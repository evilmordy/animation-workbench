// 轻量新版本提醒：启动时查询 GitHub 最新 Release（12 小时本地缓存），只在发现更高版本时提示，网络错误一律静默。

export const APP_VERSION: string = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "0.0.0";
export const RELEASES_API = "https://api.github.com/repos/evilmordy/animation-workbench/releases/latest";
export const RELEASES_PAGE = "https://github.com/evilmordy/animation-workbench/releases";
const CACHE_KEY = "awb.updateCheck.v1";
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;

export type LatestRelease = { version: string; url: string };

type ParsedVersion = { nums: [number, number, number]; pre: string[] };

function parseVersion(value: string): ParsedVersion | null {
  const match = value.trim().replace(/^[vV]/, "").match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    nums: [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)],
    pre: match[4] ? match[4].split(".") : [],
  };
}

function comparePre(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return a.length === b.length ? 0 : a.length === 0 ? 1 : -1;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    const x = a[i];
    const y = b[i];
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) {
      if (Number(x) !== Number(y)) return Number(x) < Number(y) ? -1 : 1;
    } else if (xn !== yn) {
      return xn ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** latest 是否严格高于 current；接受 v 前缀，预发布低于同号正式版；无法解析时返回 false。 */
export function isNewerVersion(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i];
  }
  return comparePre(a.pre, b.pre) > 0;
}

export function normalizeVersion(value: string): string {
  return value.trim().replace(/^[vV]/, "");
}

type CacheEntry = { checkedAt: number; latest: LatestRelease | null };

function readCache(storage: Storage | undefined, now: number): CacheEntry | null {
  try {
    const raw = storage?.getItem(CACHE_KEY);
    if (!raw) return null;
    const entry = JSON.parse(raw) as CacheEntry;
    if (typeof entry.checkedAt !== "number" || now - entry.checkedAt > CACHE_TTL_MS || entry.checkedAt > now) return null;
    return entry;
  } catch {
    return null;
  }
}

function writeCache(storage: Storage | undefined, entry: CacheEntry) {
  try {
    storage?.setItem(CACHE_KEY, JSON.stringify(entry));
  } catch {
    // 存储不可用时只是不缓存。
  }
}

function readRelease(payload: unknown): LatestRelease | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as { tag_name?: unknown; html_url?: unknown; draft?: unknown };
  if (typeof body.tag_name !== "string" || !body.tag_name.trim() || body.draft === true) return null;
  const url =
    typeof body.html_url === "string" && body.html_url.startsWith(RELEASES_PAGE) ? body.html_url : RELEASES_PAGE + "/latest";
  return { version: normalizeVersion(body.tag_name), url };
}

/**
 * 取得最新 Release。fetcher 负责实际请求（浏览器直接 fetch GitHub，桌面端经 Rust 命令，因 CSP 不允许页面直连外网）。
 * 失败返回 null；force 为 true 时跳过缓存。
 */
export async function fetchLatestRelease(
  fetcher: () => Promise<unknown>,
  options: { force?: boolean; storage?: Storage; now?: number } = {},
): Promise<LatestRelease | null> {
  const now = options.now ?? Date.now();
  const storage = options.storage ?? (typeof localStorage === "undefined" ? undefined : localStorage);
  if (!options.force) {
    const cached = readCache(storage, now);
    if (cached) return cached.latest;
  }
  try {
    const latest = readRelease(await fetcher());
    if (latest) writeCache(storage, { checkedAt: now, latest });
    return latest;
  } catch {
    return null;
  }
}
