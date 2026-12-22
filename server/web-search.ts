// 联网搜索与网页读取的网络层（开发服务器）。配置与解析见 src/search.ts；与 src-tauri/src/search.rs 对齐。
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Catalog, SecretMap } from "../src/providers";
import {
  TEST_QUERY,
  clampLimit,
  cleanKind,
  cleanQuery,
  failSearch,
  hasCjk,
  htmlToText,
  normalizeSearchBase,
  parseDuckDuckGo,
  parseProviderResults,
  redactSecret,
  searchAccount,
  statusError,
  truncateChars,
  type FetchResult,
  type SearchHit,
  type SearchResult,
  type SearchTestInput,
} from "../src/search";

const SEARCH_TIMEOUT_MS = 15_000;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 1_500_000;
const MAX_TEXT_CHARS = 12_000;
const MAX_REDIRECTS = 5;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 Htmlcise";

type Reply = { status: number; body: string; location: string | null; contentType: string; truncated: boolean };

async function request(url: string, init: RequestInit, timeoutMs: number): Promise<Reply> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new Error(timedOut ? "请求超时" : "无法连接");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));
      if (done) break;
      if (!value) continue;
      const room = MAX_RESPONSE_BYTES - size;
      if (value.byteLength > room) {
        chunks.push(Buffer.from(value.subarray(0, room)));
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(Buffer.from(value));
      size += value.byteLength;
    }
  }
  return {
    status: response.status,
    body: Buffer.concat(chunks).toString("utf8"),
    location: response.headers.get("location"),
    contentType: response.headers.get("content-type") ?? "",
    truncated,
  };
}

function envOr(name: string, fallback: string): string {
  const v = process.env[name]?.trim().replace(/\/+$/, "");
  return v ? v : fallback;
}

async function duckduckgo(query: string, limit: number): Promise<SearchHit[]> {
  const base = envOr("AWB_SEARCH_DDG_URL", "https://html.duckduckgo.com/html/");
  const reply = await request(
    base,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html", "user-agent": USER_AGENT },
      body: new URLSearchParams({ q: query, kl: hasCjk(query) ? "cn-zh" : "wt-wt" }).toString(),
    },
    SEARCH_TIMEOUT_MS,
  );
  if (reply.status < 200 || reply.status >= 300) throw new Error("DuckDuckGo " + statusError(reply.status));
  return parseDuckDuckGo(reply.body).slice(0, limit);
}

async function wikipedia(query: string, limit: number): Promise<SearchHit[]> {
  const base = hasCjk(query)
    ? envOr("AWB_SEARCH_WIKI_ZH_URL", "https://zh.wikipedia.org")
    : envOr("AWB_SEARCH_WIKI_EN_URL", "https://en.wikipedia.org");
  const url =
    base +
    "/w/api.php?action=query&list=search&format=json&utf8=1&srlimit=" +
    limit +
    "&srprop=snippet&srsearch=" +
    encodeURIComponent(query);
  const reply = await request(url, { method: "GET", headers: { accept: "application/json", "user-agent": USER_AGENT } }, SEARCH_TIMEOUT_MS);
  if (reply.status < 200 || reply.status >= 300) throw new Error("Wikipedia " + statusError(reply.status));
  let value: unknown;
  try {
    value = JSON.parse(reply.body);
  } catch {
    throw new Error("Wikipedia 返回内容不是 JSON");
  }
  const list = (value as { query?: { search?: unknown } })?.query?.search;
  const hits: SearchHit[] = [];
  if (Array.isArray(list)) {
    for (const item of list) {
      const title = typeof item?.title === "string" ? item.title : "";
      if (!title) continue;
      const snippet = typeof item?.snippet === "string" ? item.snippet : "";
      const link = base + "/wiki/" + encodeURIComponent(title.replace(/ /g, "_")).replace(/%2F/g, "/");
      hits.push({
        title,
        url: link,
        snippet: truncateChars(snippet.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim(), 400).text,
      });
    }
  }
  return hits.slice(0, limit);
}

async function keylessSearch(
  query: string,
  limit: number,
): Promise<{ provider: string; hits: SearchHit[] | null; error: string; fallback: boolean }> {
  let ddgError = "";
  try {
    const hits = await duckduckgo(query, limit);
    if (hits.length > 0) return { provider: "duckduckgo", hits, error: "", fallback: false };
  } catch (error) {
    ddgError = error instanceof Error ? error.message : "无法连接";
  }
  try {
    const hits = await wikipedia(query, limit);
    if (hits.length > 0) return { provider: "wikipedia", hits, error: "", fallback: true };
    return { provider: ddgError ? "wikipedia" : "duckduckgo", hits: [], error: "", fallback: Boolean(ddgError) };
  } catch (error) {
    const wikiError = error instanceof Error ? error.message : "无法连接";
    if (!ddgError) return { provider: "duckduckgo", hits: [], error: "", fallback: false };
    return { provider: "duckduckgo", hits: null, error: ddgError + "；" + wikiError, fallback: false };
  }
}

type Target = { kind: string; name: string; baseUrl: string; key: string };

function detailOf(body: string): string {
  try {
    const v = JSON.parse(body) as Record<string, unknown>;
    for (const key of ["detail", "message", "msg", "error"]) {
      const item = v[key];
      if (typeof item === "string" && item.trim()) return truncateChars(item.replace(/\s+/g, " ").trim(), 160).text;
      if (item && typeof item === "object" && typeof (item as { message?: unknown }).message === "string") {
        return truncateChars(((item as { message: string }).message).replace(/\s+/g, " ").trim(), 160).text;
      }
    }
  } catch {
    // ignore
  }
  return "";
}

async function providerSearch(target: Target, query: string, limit: number): Promise<SearchHit[]> {
  const base = target.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = { accept: "application/json", "user-agent": USER_AGENT };
  let url = "";
  let init: RequestInit;
  if (target.kind === "tavily") {
    url = base + "/search";
    headers["content-type"] = "application/json";
    if (target.key) headers.authorization = "Bearer " + target.key;
    init = {
      method: "POST",
      headers,
      body: JSON.stringify({ api_key: target.key, query, max_results: limit, search_depth: "basic" }),
    };
  } else if (target.kind === "bocha") {
    url = base + "/v1/web-search";
    headers["content-type"] = "application/json";
    if (target.key) headers.authorization = "Bearer " + target.key;
    init = { method: "POST", headers, body: JSON.stringify({ query, count: limit, summary: true }) };
  } else if (target.kind === "brave") {
    url = base + "/res/v1/web/search?q=" + encodeURIComponent(query) + "&count=" + limit;
    if (target.key) headers["X-Subscription-Token"] = target.key;
    init = { method: "GET", headers };
  } else {
    url = base + "/search?q=" + encodeURIComponent(query) + "&format=json";
    if (target.key) headers.authorization = "Bearer " + target.key;
    init = { method: "GET", headers };
  }
  let reply: Reply;
  try {
    reply = await request(url, init, SEARCH_TIMEOUT_MS);
  } catch (error) {
    throw new Error(redactSecret(error instanceof Error ? error.message : "无法连接", target.key));
  }
  if (reply.status < 200 || reply.status >= 300) {
    const detail = detailOf(reply.body);
    const message = detail ? statusError(reply.status) + "：" + detail : statusError(reply.status);
    throw new Error(redactSecret(message, target.key));
  }
  try {
    return parseProviderResults(target.kind, reply.body).slice(0, limit);
  } catch (error) {
    if (target.kind === "searxng" && reply.body.trimStart().startsWith("<")) {
      throw new Error("SearXNG 返回的是网页而不是 JSON，请确认实例已开启 format=json");
    }
    throw new Error(error instanceof Error ? error.message : "返回格式无法识别");
  }
}

function okResult(provider: string, results: SearchHit[], started: number, extra: Partial<SearchResult> = {}): SearchResult {
  return { ok: true, provider, results, elapsedMs: Date.now() - started, ...extra };
}

async function keylessResult(query: string, limit: number, started: number): Promise<SearchResult> {
  const r = await keylessSearch(query, limit);
  if (!r.hits) return failSearch(r.provider, r.error, Date.now() - started);
  return okResult(r.provider, r.hits, started, r.fallback ? { fallbackUsed: true } : {});
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** 面板「测试搜索」：如实报告失败，不回退。 */
export async function testSearch(catalog: Catalog, secrets: SecretMap, input: SearchTestInput): Promise<SearchResult> {
  const started = Date.now();
  let query: string;
  try {
    query = cleanQuery(input.query, TEST_QUERY);
  } catch (error) {
    return failSearch("", messageOf(error, "缺少搜索关键词"), 0);
  }
  const id = (input.id ?? "").trim();
  const keyless = input.keyless === true || (!id && !(input.kind ?? "").trim() && !(input.baseUrl ?? "").trim());
  if (keyless) return keylessResult(query, 3, started);
  const saved = id ? catalog.searchProviders.find((item) => item.id === id) : undefined;
  if (id && !saved) return failSearch("", "没有这个搜索源", 0);
  let kind: string;
  let baseUrl: string;
  try {
    kind = cleanKind((input.kind ?? "").trim() ? input.kind : saved?.kind);
    baseUrl = normalizeSearchBase(kind, (input.baseUrl ?? "").trim() ? input.baseUrl : saved?.baseUrl ?? "");
  } catch (error) {
    return failSearch("", messageOf(error, "配置不对"), 0);
  }
  const key = (input.apiKey ?? "").trim() || (saved ? secrets[searchAccount(saved.id)]?.trim() ?? "" : "");
  if (!key && kind !== "searxng") return failSearch(kind, "还没有填写 API Key", 0);
  try {
    return okResult(kind, await providerSearch({ kind, name: "", baseUrl, key }, query, 3), started);
  } catch (error) {
    return failSearch(kind, messageOf(error, "搜索失败"), Date.now() - started);
  }
}

/** Agent 的 web_search：已配置源失败时回退免 Key 搜索并注明原因。 */
export async function webSearch(
  catalog: Catalog,
  secrets: SecretMap,
  input: { query?: unknown; maxResults?: unknown },
): Promise<SearchResult> {
  const started = Date.now();
  if (!catalog.webSearchEnabled) return failSearch("", "联网搜索已被用户关闭", 0);
  let query: string;
  try {
    query = cleanQuery(input.query);
  } catch (error) {
    return failSearch("", messageOf(error, "缺少搜索关键词"), 0);
  }
  const limit = clampLimit(input.maxResults, 5);
  const active = catalog.searchProviders.find((item) => item.id === catalog.activeSearchId);
  if (!active) return keylessResult(query, limit, started);
  const target: Target = {
    kind: active.kind,
    name: active.name,
    baseUrl: active.baseUrl,
    key: secrets[searchAccount(active.id)]?.trim() ?? "",
  };
  try {
    return okResult(target.name, await providerSearch(target, query, limit), started);
  } catch (error) {
    const reason = target.name + " 失败：" + messageOf(error, "搜索失败");
    const r = await keylessSearch(query, limit);
    if (r.hits) return okResult(r.provider, r.hits, started, { error: reason + "；已改用免 Key 公开搜索", fallbackUsed: true });
    return failSearch(target.name, reason + "；免 Key 搜索也失败：" + r.error, Date.now() - started);
  }
}

// ---------- fetch_url 与 SSRF ----------

function ipv4Blocked(ip: string): boolean {
  const o = ip.split(".").map(Number);
  return (
    o[0] === 0 ||
    o[0] === 127 ||
    o[0] === 10 ||
    (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
    (o[0] === 192 && o[1] === 168) ||
    (o[0] === 169 && o[1] === 254)
  );
}

function expandV6(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  // 末尾的 IPv4 写法（::ffff:127.0.0.1）
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const o = v4[1].split(".").map(Number);
    text = text.slice(0, v4.index) + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 && fill !== 0) return null;
  if (fill < 0) return null;
  const parts = [...head, ...Array(halves.length === 2 ? fill : 0).fill("0"), ...tail].map((h) => parseInt(h || "0", 16));
  return parts.length === 8 && parts.every((n) => Number.isFinite(n)) ? parts : null;
}

export function ipBlocked(ip: string): boolean {
  if (isIP(ip) === 4) return ipv4Blocked(ip);
  const s = expandV6(ip);
  if (!s) return true;
  const mapped = s.slice(0, 5).every((x) => x === 0) && s[5] === 0xffff;
  const compat = s.slice(0, 6).every((x) => x === 0) && !(s[6] === 0 && (s[7] === 0 || s[7] === 1));
  if (mapped || compat) {
    return ipv4Blocked([s[6] >> 8, s[6] & 0xff, s[7] >> 8, s[7] & 0xff].join("."));
  }
  const loopback = s.slice(0, 7).every((x) => x === 0) && s[7] === 1;
  const unspecified = s.every((x) => x === 0);
  return loopback || unspecified || (s[0] & 0xfe00) === 0xfc00 || (s[0] & 0xffc0) === 0xfe80;
}

function blockedName(host: string): boolean {
  const h = host.replace(/\.+$/, "").toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "local" || h.endsWith(".local");
}

export async function checkPublicUrl(url: URL): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("只允许 http 或 https 链接");
  if (url.username || url.password) throw new Error("链接里不能带账号密码");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("链接缺少主机名");
  if (blockedName(host)) throw new Error("不允许访问本机或内网地址");
  if (isIP(host)) {
    if (ipBlocked(host)) throw new Error("不允许访问本机或内网地址");
    return;
  }
  let addrs: { address: string }[];
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    throw new Error("域名解析失败");
  }
  if (addrs.length === 0) throw new Error("域名解析失败");
  if (addrs.some((a) => ipBlocked(a.address))) throw new Error("不允许访问本机或内网地址");
}

function failFetch(url: string, error: string, started: number): FetchResult {
  return { ok: false, url, finalUrl: "", title: "", text: "", truncated: false, elapsedMs: Date.now() - started, error };
}

export async function fetchUrl(catalog: Catalog, rawInput: unknown): Promise<FetchResult> {
  const started = Date.now();
  const raw = typeof rawInput === "string" ? rawInput.trim() : "";
  if (!catalog.webSearchEnabled) return failFetch(raw, "联网搜索已被用户关闭", started);
  if (!raw || raw.length > 2048 || /[\u0000-\u001f]/.test(raw)) return failFetch(raw, "链接格式不对", started);
  let current: URL;
  try {
    current = new URL(raw);
  } catch {
    return failFetch(raw, "链接格式不对", started);
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    try {
      await checkPublicUrl(current);
    } catch (error) {
      return failFetch(raw, messageOf(error, "链接不允许"), started);
    }
    let reply: Reply;
    try {
      reply = await request(
        current.toString(),
        {
          method: "GET",
          headers: {
            "user-agent": USER_AGENT,
            accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
          },
        },
        FETCH_TIMEOUT_MS,
      );
    } catch (error) {
      return failFetch(raw, messageOf(error, "无法连接"), started);
    }
    if (reply.status >= 300 && reply.status < 400) {
      if (!reply.location) return failFetch(raw, `重定向缺少 Location (${reply.status})`, started);
      try {
        current = new URL(reply.location, current);
      } catch {
        return failFetch(raw, "重定向地址不对", started);
      }
      continue;
    }
    if (reply.status < 200 || reply.status >= 300) return failFetch(raw, "网页返回 " + reply.status, started);
    const ctype = reply.contentType.toLowerCase();
    const isHtml = ctype.includes("html") || ctype.includes("xml") || (!ctype && reply.body.trimStart().startsWith("<"));
    const textual = isHtml || ctype.startsWith("text/") || ctype.includes("json") || !ctype;
    if (!textual) return failFetch(raw, "不支持的内容类型：" + ctype.split(";")[0], started);
    const { title, text } = isHtml ? htmlToText(reply.body) : { title: "", text: reply.body };
    const cut = truncateChars(text.trim(), MAX_TEXT_CHARS);
    return {
      ok: true,
      url: raw,
      finalUrl: current.toString(),
      title,
      text: cut.text,
      truncated: cut.cut || reply.truncated,
      elapsedMs: Date.now() - started,
    };
  }
  return failFetch(raw, "重定向次数太多", started);
}
