// 联网搜索配置与结果解析：开发服务器用；与 src-tauri/src/search.rs 行为对齐。
import { ID_PATTERN, charCount, hasControl, containsSecret, ProviderError, type SecretMap } from "./providers";

export const MAX_SEARCH = 16;
export const TEST_QUERY = "HTML5 Canvas";
export const SEARCH_KINDS = ["tavily", "bocha", "brave", "searxng"] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];

export type SearchDraft = { id: string; name: string; kind: SearchKind; baseUrl: string };

export type SearchCatalog = {
  searchProviders: SearchDraft[];
  activeSearchId: string;
  webSearchEnabled: boolean;
};

export type PublicSearch = SearchDraft & { hasKey: boolean };

export type SearchSaveInput = {
  id?: string;
  name?: string;
  kind?: string;
  baseUrl?: string;
  apiKey?: string;
  copyKeyFrom?: string;
  activate?: boolean;
};

export type SearchTestInput = {
  id?: string;
  kind?: string;
  baseUrl?: string;
  apiKey?: string;
  keyless?: boolean;
  query?: string;
};

export type SearchHit = { title: string; url: string; snippet: string };

export type SearchResult = {
  ok: boolean;
  provider: string;
  results: SearchHit[];
  elapsedMs: number;
  error?: string;
  fallbackUsed?: boolean;
};

export type FetchResult = {
  ok: boolean;
  url: string;
  finalUrl: string;
  title: string;
  text: string;
  truncated: boolean;
  elapsedMs: number;
  error?: string;
};

export function searchAccount(id: string): string {
  return "search-api-key:" + id;
}

export function createSearchId(): string {
  return "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function defaultSearchBase(kind: string): string {
  if (kind === "tavily") return "https://api.tavily.com";
  if (kind === "bocha") return "https://api.bochaai.com";
  if (kind === "brave") return "https://api.search.brave.com";
  return "";
}

export function kindLabel(kind: string): string {
  if (kind === "tavily") return "Tavily";
  if (kind === "bocha") return "博查";
  if (kind === "brave") return "Brave";
  if (kind === "searxng") return "SearXNG";
  return "搜索";
}

export function cleanKind(kind: unknown): SearchKind {
  const k = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if ((SEARCH_KINDS as readonly string[]).includes(k)) return k as SearchKind;
  throw new ProviderError("引擎类型只支持 Tavily / 博查 / Brave / SearXNG", "bad_request");
}

export function normalizeSearchBase(kind: string, input: unknown): string {
  let trimmed = (typeof input === "string" ? input.trim() : "").replace(/\/+$/, "");
  if (!trimmed) trimmed = defaultSearchBase(kind);
  if (!trimmed) throw new ProviderError("需要 Base URL（SearXNG 实例地址）", "bad_request");
  if (trimmed.length > 300 || hasControl(trimmed)) throw new ProviderError("地址格式不对", "bad_url");
  const suffixes = kind === "bocha" ? ["/v1/web-search"] : kind === "brave" ? ["/res/v1/web/search"] : ["/search"];
  const lower = trimmed.toLowerCase();
  for (const suffix of suffixes) {
    if (lower.endsWith(suffix)) {
      trimmed = trimmed.slice(0, trimmed.length - suffix.length);
      break;
    }
  }
  trimmed = trimmed.replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ProviderError("地址格式不对", "bad_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ProviderError("只接受 http 或 https", "bad_url");
  if (!url.hostname || url.username || url.password || url.search || url.hash) throw new ProviderError("地址格式不对", "bad_url");
  return trimmed;
}

function hostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "搜索";
  }
}

export function parseSearch(parsed: Record<string, unknown>): SearchCatalog {
  const webSearchEnabled = typeof parsed.webSearchEnabled === "boolean" ? parsed.webSearchEnabled : true;
  const items: SearchDraft[] = [];
  if (Array.isArray(parsed.searchProviders)) {
    for (const raw of parsed.searchProviders) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const text = (key: string) => (typeof rec[key] === "string" ? (rec[key] as string).trim() : "");
      const id = text("id");
      if (!ID_PATTERN.test(id) || items.some((item) => item.id === id)) continue;
      let kind: SearchKind;
      let baseUrl: string;
      try {
        kind = cleanKind(text("kind"));
        baseUrl = normalizeSearchBase(kind, text("baseUrl"));
      } catch {
        continue;
      }
      const name = text("name") || hostLabel(baseUrl);
      if (charCount(name) > 40 || hasControl(name)) continue;
      items.push({ id, name, kind, baseUrl });
      if (items.length >= MAX_SEARCH) break;
    }
  }
  const active = typeof parsed.activeSearchId === "string" ? parsed.activeSearchId.trim() : "";
  return {
    searchProviders: items,
    activeSearchId: items.some((item) => item.id === active) ? active : "",
    webSearchEnabled,
  };
}

export function publicSearch(catalog: SearchCatalog, secrets: SecretMap): PublicSearch[] {
  return catalog.searchProviders.map((item) => ({ ...item, hasKey: Boolean(secrets[searchAccount(item.id)]?.trim()) }));
}

export function saveSearch<C extends SearchCatalog>(
  catalog: C,
  secrets: SecretMap,
  input: SearchSaveInput,
  newId: string,
): { catalog: C; secrets: SecretMap } {
  const kind = cleanKind(input.kind);
  const baseUrl = normalizeSearchBase(kind, input.baseUrl);
  let apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const requested = typeof input.id === "string" ? input.id.trim() : "";
  const copyFrom = typeof input.copyKeyFrom === "string" ? input.copyKeyFrom.trim() : "";
  if (!requested && !apiKey && copyFrom) apiKey = secrets[searchAccount(copyFrom)]?.trim() ?? "";
  if (charCount(apiKey) > 512 || hasControl(apiKey)) throw new ProviderError("密钥格式不对", "bad_request");
  let name = typeof input.name === "string" ? input.name.trim() : "";
  if (charCount(name) > 40) throw new ProviderError("名称太长", "bad_request");
  if (!name) name = [...(kindLabel(kind) + " · " + hostLabel(baseUrl))].slice(0, 40).join("");
  if (hasControl(name)) throw new ProviderError("格式不对", "bad_request");
  if (containsSecret(name, apiKey) || containsSecret(baseUrl, apiKey)) throw new ProviderError("不能把密钥写进配置", "bad_request");
  const exists = catalog.searchProviders.some((item) => item.id === requested);
  if (requested && !exists) throw new ProviderError("没有这个配置", "not_found");
  let id = requested;
  if (!requested) {
    if (catalog.searchProviders.length >= MAX_SEARCH) throw new ProviderError("配置太多了", "bad_request");
    if (!ID_PATTERN.test(newId) || catalog.searchProviders.some((item) => item.id === newId)) {
      throw new ProviderError("无法保存", "bad_request");
    }
    id = newId;
  }
  const next: SearchDraft = { id, name, kind, baseUrl };
  const searchProviders = exists
    ? catalog.searchProviders.map((item) => (item.id === id ? next : item))
    : [...catalog.searchProviders, next];
  const nextSecrets = { ...secrets };
  if (apiKey) nextSecrets[searchAccount(id)] = apiKey;
  return {
    catalog: { ...catalog, searchProviders, activeSearchId: input.activate === true ? id : catalog.activeSearchId },
    secrets: nextSecrets,
  };
}

/** 空 id 表示切回免 Key 默认搜索。 */
export function activateSearch<C extends SearchCatalog>(catalog: C, rawId: string): C {
  const id = rawId.trim();
  if (id && !catalog.searchProviders.some((item) => item.id === id)) throw new ProviderError("没有这个配置", "not_found");
  return { ...catalog, activeSearchId: id };
}

export function deleteSearch<C extends SearchCatalog>(catalog: C, secrets: SecretMap, rawId: string): { catalog: C; secrets: SecretMap } {
  const id = rawId.trim();
  if (!catalog.searchProviders.some((item) => item.id === id)) throw new ProviderError("没有这个配置", "not_found");
  const nextSecrets = { ...secrets };
  delete nextSecrets[searchAccount(id)];
  return {
    catalog: {
      ...catalog,
      searchProviders: catalog.searchProviders.filter((item) => item.id !== id),
      activeSearchId: catalog.activeSearchId === id ? "" : catalog.activeSearchId,
    },
    secrets: nextSecrets,
  };
}

export function clearSearchKey(catalog: SearchCatalog, secrets: SecretMap, rawId: string): SecretMap {
  const id = rawId.trim();
  if (!catalog.searchProviders.some((item) => item.id === id)) throw new ProviderError("没有这个配置", "not_found");
  const next = { ...secrets };
  delete next[searchAccount(id)];
  return next;
}

// ---------- 文本工具 ----------

export function truncateChars(value: string, max: number): { text: string; cut: boolean } {
  const chars = [...value];
  return chars.length <= max ? { text: value, cut: false } : { text: chars.slice(0, max).join("") + "…", cut: true };
}

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ensp: " ", emsp: " ", thinsp: " ",
  mdash: "—", ndash: "–", hellip: "…", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", middot: "·",
  copy: "©", times: "×", minus: "−",
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      try {
        return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : whole;
      } catch {
        return whole;
      }
    }
    return NAMED[entity.toLowerCase()] ?? whole;
  });
}

const collapse = (value: string) => value.split(/\s+/u).filter(Boolean).join(" ");
const stripTags = (html: string) => html.replace(/<[^>]*>/g, " ");

function removeBlocks(html: string, tag: string): string {
  return html.replace(new RegExp("<" + tag + "(?=[\\s/>])[^>]*>[\\s\\S]*?(?:</" + tag + "\\s*>|$)", "gi"), " ");
}

const BLOCK_TAGS = new Set([
  "p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "section", "article",
  "header", "footer", "blockquote", "pre", "hr", "main",
]);

export function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title/i.exec(html);
  const title = titleMatch ? collapse(decodeEntities(titleMatch[1])) : "";
  let body = html.replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
  for (const tag of ["script", "style", "noscript", "svg", "template", "iframe", "head", "nav", "canvas"]) {
    body = removeBlocks(body, tag);
  }
  body = body.replace(/<\/?([a-z][a-z0-9]*)\b[^>]*>/gi, (_m, name: string) => (BLOCK_TAGS.has(name.toLowerCase()) ? "\n" : " "));
  body = body.replace(/<[^>]*>?/g, " ");
  const text = decodeEntities(body)
    .split(/\r?\n/)
    .map(collapse)
    .filter(Boolean)
    .join("\n");
  return { title, text };
}

function attrValue(tag: string, attr: string): string | null {
  const m = new RegExp("(?:^|\\s)" + attr + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i").exec(tag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? "";
}

function classHas(tag: string, cls: string): boolean {
  return (attrValue(tag, "class") ?? "").split(/\s+/).includes(cls);
}

function unwrapDdg(href: string): string {
  const decoded = decodeEntities(href.trim());
  const absolute = decoded.startsWith("//") ? "https:" + decoded : decoded;
  try {
    const url = new URL(absolute);
    if (url.hostname.endsWith("duckduckgo.com") && url.pathname.startsWith("/l/")) {
      const target = url.searchParams.get("uddg");
      if (target) return target;
    }
  } catch {
    // fall through
  }
  const i = decoded.indexOf("uddg=");
  if (i >= 0) {
    const raw = decoded.slice(i + 5);
    const end = raw.indexOf("&");
    try {
      return decodeURIComponent((end >= 0 ? raw.slice(0, end) : raw).replace(/\+/g, " "));
    } catch {
      return absolute;
    }
  }
  return absolute;
}

function cleanHit(title: string, url: string, snippet: string): SearchHit | null {
  const cleanUrl = url.trim();
  if (!/^https?:\/\//i.test(cleanUrl)) return null;
  const cleanTitle = collapse(decodeEntities(stripTags(title)));
  return {
    title: cleanTitle || cleanUrl,
    url: cleanUrl,
    snippet: truncateChars(collapse(decodeEntities(stripTags(snippet))), 400).text,
  };
}

export function parseDuckDuckGo(html: string): SearchHit[] {
  const hits: SearchHit[] = [];
  const anchors = [...html.matchAll(/<a\s([^>]*)>([\s\S]*?)<\/a\s*>/gi)];
  for (let i = 0; i < anchors.length; i += 1) {
    const tag = anchors[i][1];
    if (!classHas(tag, "result__a") && !classHas(tag, "result-link")) continue;
    const href = attrValue(tag, "href");
    if (!href) continue;
    const start = (anchors[i].index ?? 0) + anchors[i][0].length;
    let end = html.length;
    for (let j = i + 1; j < anchors.length; j += 1) {
      if (classHas(anchors[j][1], "result__a") || classHas(anchors[j][1], "result-link")) {
        end = anchors[j].index ?? html.length;
        break;
      }
    }
    const region = html.slice(start, end);
    let snippet = "";
    const snip = /class\s*=\s*["'][^"']*result(?:__|-)snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|td|div|span)\s*>/i.exec(region);
    if (snip) snippet = snip[1];
    const url = unwrapDdg(href);
    if (url.includes("duckduckgo.com/y.js")) continue;
    const hit = cleanHit(anchors[i][2], url, snippet);
    if (hit && !hits.some((h) => h.url === hit.url)) hits.push(hit);
  }
  return hits;
}

function field(item: Record<string, unknown>, keys: string[]): string {
  for (const key of keys) {
    const v = item[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

export function parseProviderResults(kind: string, body: string): SearchHit[] {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new Error("返回内容不是 JSON");
  }
  const obj = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const at = (path: string[]): unknown => path.reduce<unknown>((acc, key) => (acc && typeof acc === "object" ? (acc as Record<string, unknown>)[key] : undefined), obj);
  let list: unknown;
  let titleKeys = ["title"];
  let snippetKeys = ["content"];
  if (kind === "bocha") {
    list = at(["data", "webPages", "value"]);
    titleKeys = ["name"];
    snippetKeys = ["summary", "snippet"];
    if (!Array.isArray(list) && obj.data !== undefined) return [];
  } else if (kind === "brave") {
    list = at(["web", "results"]);
    snippetKeys = ["description"];
    if (!Array.isArray(list) && value && typeof value === "object") return [];
  } else {
    list = obj.results;
  }
  if (!Array.isArray(list)) throw new Error("返回格式无法识别");
  const hits: SearchHit[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const hit = cleanHit(field(item, titleKeys), field(item, ["url"]), field(item, snippetKeys));
    if (hit) hits.push(hit);
  }
  return hits;
}

export function statusError(status: number): string {
  if (status === 401 || status === 403) return `密钥无效或无权限 (${status})`;
  if (status === 429) return "请求过于频繁或额度已用完 (429)";
  if (status === 404) return "接口地址不存在 (404)";
  return `搜索失败 (${status})`;
}

export function redactSecret(message: string, secret: string): string {
  return secret ? message.split(secret).join("…") : message;
}

export function failSearch(provider: string, error: string, elapsedMs: number): SearchResult {
  return { ok: false, provider, results: [], elapsedMs, error };
}

export function cleanQuery(query: unknown, fallback = ""): string {
  const q = collapse(typeof query === "string" && query.trim() ? query : fallback);
  if (!q) throw new ProviderError("缺少搜索关键词", "bad_request");
  if (charCount(q) > 400) throw new ProviderError("搜索关键词太长", "bad_request");
  return q;
}

export function clampLimit(value: unknown, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(10, Math.max(1, n));
}

export function hasCjk(text: string): boolean {
  return /[\u4e00-\u9fff]/.test(text);
}
