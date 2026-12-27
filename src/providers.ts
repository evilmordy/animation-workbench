import { publicTts, type PublicTts, type TtsDraft } from "./tts";
import { publicSearch, type PublicSearch, type SearchDraft } from "./search";
export const PRESET_ID = "deepseek";
export const PRESET_NAME = "DeepSeek";
export const PRESET_MODEL = "deepseek-flash";
export const PRESET_BASE_INPUT = "https://api.deepseek.com";
export const LEGACY_ACCOUNT = "deepseek-api-key";
export const MAX_PROVIDERS = 16;

export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export class ProviderError extends Error {
  readonly errorCode: string;

  constructor(message: string, errorCode: string) {
    super(message);
    this.name = "ProviderError";
    this.errorCode = errorCode;
  }
}

export type NormalizedBase = {
  baseUrl: string;
  chatUrl: string;
  modelsUrl: string;
  local: boolean;
  thinking: boolean;
};

export type ModelRef = {
  providerId: string;
  model: string;
};

export type ProviderDraft = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  models?: string[];
};

export type Catalog = {
  activeId: string;
  providers: ProviderDraft[];
  favorites?: ModelRef[];
  recentModels?: ModelRef[];
  ttsProviders: TtsDraft[];
  activeTtsId: string;
  searchProviders: SearchDraft[];
  activeSearchId: string;
  webSearchEnabled: boolean;
};

export type SecretMap = Record<string, string>;

export type Engine = {
  catalog: Catalog;
  secrets: SecretMap;
};

export type PublicProvider = Omit<ProviderDraft, "models"> & {
  models: string[];
  hasKey: boolean;
  local: boolean;
};

export type PublicCatalog = {
  activeId: string;
  providers: PublicProvider[];
  favorites: ModelRef[];
  recentModels: ModelRef[];
  ttsProviders: PublicTts[];
  activeTtsId: string;
  searchProviders: PublicSearch[];
  activeSearchId: string;
  webSearchEnabled: boolean;
};

export type SaveInput = {
  id?: string;
  name?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  copyKeyFrom?: string;
  activate?: boolean;
};

export type ProbeInput = {
  id?: string;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
};

export type ModelsResult =
  | { ok: true; models: string[]; contextWindows?: Record<string, number> }
  | { ok: false; message: string };

export type TestResult = {
  ok: boolean;
  message: string;
};

export type NetStatus = number | "network" | "timeout";

export function accountFor(id: string): string {
  return `provider:${id}`;
}

export function accountsFor(id: string): string[] {
  const accounts = [accountFor(id)];
  if (id === PRESET_ID) accounts.push(LEGACY_ACCOUNT);
  return accounts;
}

export function charCount(value: string): number {
  return [...value].length;
}

export function hasControl(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function hostIsLocal(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

function hostWantsThinking(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "api.deepseek.com" || host.endsWith(".deepseek.com");
}

function cleanPath(pathname: string): string {
  let path = pathname.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (path === "/") path = "";
  path = path.replace(/\/chat\/completions$/i, "").replace(/\/models$/i, "").replace(/\/+$/, "");
  const segments = path.split("/").filter(Boolean);
  while (
    segments.length >= 2 &&
    segments[segments.length - 1].toLowerCase() === "v1" &&
    segments[segments.length - 2].toLowerCase() === "v1"
  ) {
    segments.pop();
  }
  if (segments.length === 0 || segments[segments.length - 1].toLowerCase() !== "v1") {
    segments.push("v1");
  } else {
    segments[segments.length - 1] = "v1";
  }
  return `/${segments.join("/")}`;
}

export function normalizeBaseUrl(input: string): NormalizedBase {
  const trimmed = input.trim();
  if (!trimmed) throw new ProviderError("需要 Base URL", "bad_request");
  if (trimmed.length > 300 || hasControl(trimmed)) throw new ProviderError("地址格式不对", "bad_url");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ProviderError("地址格式不对", "bad_url");
  }
  const protocol = url.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    throw new ProviderError("只接受 http 或 https", "bad_url");
  }
  if (url.username || url.password || url.search || url.hash || !url.hostname) {
    throw new ProviderError("地址格式不对", "bad_url");
  }
  const path = cleanPath(url.pathname);
  const baseUrl = `${url.origin}${path}`;
  return {
    baseUrl,
    chatUrl: `${baseUrl}/chat/completions`,
    modelsUrl: `${baseUrl}/models`,
    local: hostIsLocal(url.hostname),
    thinking: hostWantsThinking(url.hostname),
  };
}

export function presetBaseUrl(): string {
  return normalizeBaseUrl(PRESET_BASE_INPUT).baseUrl;
}

// 出厂预设：都是 OpenAI 兼容接口，不带密钥。首次启动不激活任何一项，由用户在设置里选。
// 环境变量只兜底 DeepSeek（见 resolveSecret）。
export const FACTORY_PRESETS: readonly ProviderDraft[] = [
  { id: PRESET_ID, name: PRESET_NAME, baseUrl: PRESET_BASE_INPUT, model: PRESET_MODEL },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/auto" },
  { id: "siliconflow", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", model: "deepseek-ai/DeepSeek-V3" },
];

export function defaultEngine(): Engine {
  return {
    catalog: {
      activeId: "",
      providers: FACTORY_PRESETS.map((preset) => ({
        ...preset,
        baseUrl: normalizeBaseUrl(preset.baseUrl).baseUrl,
        models: preset.model ? [preset.model] : [],
      })),
      favorites: [],
      recentModels: [],
      ttsProviders: [],
      activeTtsId: "",
      searchProviders: [],
      activeSearchId: "",
      webSearchEnabled: true,
    },
    secrets: {},
  };
}

export function resolveSecret(id: string, secrets: SecretMap, envKey: string): string {
  const own = secrets[accountFor(id)]?.trim() ?? "";
  if (own) return own;
  if (id !== PRESET_ID) return "";
  const legacy = secrets[LEGACY_ACCOUNT]?.trim() ?? "";
  if (legacy) return legacy;
  return envKey.trim();
}

function normalizeModelList(models: readonly string[] | undefined, current: string): string[] {
  const out: string[] = [];
  const push = (raw: string) => {
    const clean = raw.trim();
    if (!clean || charCount(clean) > 128 || hasControl(clean)) return;
    if (!out.includes(clean)) out.push(clean);
  };
  if (current) push(current);
  for (const item of models ?? []) {
    if (typeof item === "string") push(item);
  }
  return out.slice(0, 200);
}

function cleanRefs(refs: readonly ModelRef[] | undefined, validIds: Set<string>, cap: number): ModelRef[] {
  const out: ModelRef[] = [];
  for (const ref of refs ?? []) {
    if (!ref || !validIds.has(ref.providerId)) continue;
    const model = ref.model.trim();
    if (!model || charCount(model) > 128 || hasControl(model)) continue;
    if (!out.some((item) => item.providerId === ref.providerId && item.model === model)) {
      out.push({ providerId: ref.providerId, model });
    }
    if (out.length >= cap) break;
  }
  return out;
}

export function toPublic(engine: Engine, envKey: string): PublicCatalog {
  const validIds = new Set(engine.catalog.providers.map((provider) => provider.id));
  return {
    activeId: engine.catalog.activeId,
    providers: engine.catalog.providers.map((provider) => ({
      ...provider,
      models: normalizeModelList(provider.models, provider.model),
      hasKey: Boolean(resolveSecret(provider.id, engine.secrets, envKey)),
      local: normalizeBaseUrl(provider.baseUrl).local,
    })),
    favorites: cleanRefs(engine.catalog.favorites, validIds, 50),
    recentModels: cleanRefs(engine.catalog.recentModels, validIds, 12),
    ttsProviders: publicTts(engine.catalog, engine.secrets),
    activeTtsId: engine.catalog.activeTtsId,
    searchProviders: publicSearch(engine.catalog, engine.secrets),
    activeSearchId: engine.catalog.activeSearchId,
    webSearchEnabled: engine.catalog.webSearchEnabled,
  };
}

export function activeGate(list: PublicCatalog): { ready: boolean; label: string } {
  const active = list.providers.find((provider) => provider.id === list.activeId);
  if (!active || !active.model.trim()) return { ready: false, label: "" };
  const label = active.name.trim() ? `${active.name.trim()} · ${active.model.trim()}` : active.model.trim();
  return { ready: active.hasKey || active.local, label };
}

function hostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "模型";
  }
}

export function containsSecret(value: string, secret: string): boolean {
  return secret.length >= 8 && value.includes(secret);
}

export function saveProvider(engine: Engine, input: SaveInput, newId: string): Engine {
  const base = normalizeBaseUrl(typeof input.baseUrl === "string" ? input.baseUrl : "");
  let apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const copyFrom = typeof input.copyKeyFrom === "string" ? input.copyKeyFrom.trim() : "";
  const requestedId = typeof input.id === "string" ? input.id.trim() : "";
  if (!requestedId && !apiKey && copyFrom) apiKey = resolveSecret(copyFrom, engine.secrets, "");
  let name = typeof input.name === "string" ? input.name.trim() : "";
  if (charCount(name) > 40) throw new ProviderError("名称太长", "bad_request");
  if (!name) name = hostLabel(base.baseUrl).slice(0, 40);
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (charCount(model) > 128) throw new ProviderError("模型名太长", "bad_request");
  if (hasControl(name) || hasControl(model)) throw new ProviderError("格式不对", "bad_request");
  if (containsSecret(name, apiKey) || containsSecret(model, apiKey) || containsSecret(base.baseUrl, apiKey)) {
    throw new ProviderError("不能把密钥写进配置", "bad_request");
  }
  const requested = typeof input.id === "string" ? input.id.trim() : "";
  const existing = requested ? engine.catalog.providers.find((provider) => provider.id === requested) : undefined;
  if (requested && !existing) throw new ProviderError("没有这个配置", "not_found");
  let id = requested;
  if (!id) {
    if (engine.catalog.providers.length >= MAX_PROVIDERS) throw new ProviderError("配置太多了", "bad_request");
    if (!ID_PATTERN.test(newId) || engine.catalog.providers.some((provider) => provider.id === newId)) {
      throw new ProviderError("无法保存", "bad_request");
    }
    id = newId;
  }
  const nextModels = normalizeModelList(existing?.models, model);
  const next: ProviderDraft = { id, name, baseUrl: base.baseUrl, model, models: nextModels };
  const providers = existing
    ? engine.catalog.providers.map((provider) => (provider.id === id ? next : provider))
    : [...engine.catalog.providers, next];
  const secrets = { ...engine.secrets };
  if (apiKey) secrets[accountFor(id)] = apiKey;
  const recentModels = model
    ? [{ providerId: id, model }, ...(engine.catalog.recentModels ?? []).filter((r) => !(r.providerId === id && r.model === model))].slice(0, 12)
    : engine.catalog.recentModels ?? [];
  return {
    catalog: {
      ...engine.catalog,
      // 管理面板保存修改时传 activate=false，只改这一条，不切换当前使用。
      activeId: input.activate === false ? engine.catalog.activeId : id,
      providers,
      favorites: engine.catalog.favorites ?? [],
      recentModels,
    },
    secrets,
  };
}

export function activateProvider(engine: Engine, id: string): Engine {
  const found = engine.catalog.providers.find((provider) => provider.id === id);
  if (!found) {
    throw new ProviderError("没有这个配置", "not_found");
  }
  const recentModels = found.model.trim()
    ? [{ providerId: id, model: found.model.trim() }, ...(engine.catalog.recentModels ?? []).filter((r) => !(r.providerId === id && r.model === found.model.trim()))].slice(0, 12)
    : engine.catalog.recentModels ?? [];
  return { ...engine, catalog: { ...engine.catalog, activeId: id, recentModels } };
}

export function selectModelInEngine(engine: Engine, providerId: string, rawModel: string): Engine {
  const id = providerId.trim();
  const model = rawModel.trim();
  if (!model) throw new ProviderError("需要模型名", "bad_request");
  if (charCount(model) > 128 || hasControl(model)) throw new ProviderError("模型名格式不对", "bad_request");
  const existing = engine.catalog.providers.find((provider) => provider.id === id);
  if (!existing) throw new ProviderError("没有这个配置", "not_found");
  const secret = engine.secrets[accountFor(id)] ?? "";
  if (containsSecret(model, secret)) throw new ProviderError("不能把密钥写进配置", "bad_request");
  const nextModels = normalizeModelList(existing.models, model);
  const providers = engine.catalog.providers.map((provider) =>
    provider.id === id ? { ...provider, model, models: nextModels } : provider,
  );
  const recentModels = [
    { providerId: id, model },
    ...(engine.catalog.recentModels ?? []).filter((r) => !(r.providerId === id && r.model === model)),
  ].slice(0, 12);
  return {
    ...engine,
    catalog: {
      ...engine.catalog,
      activeId: id,
      providers,
      favorites: engine.catalog.favorites ?? [],
      recentModels,
    },
  };
}

export function cacheModelsInEngine(engine: Engine, providerId: string, models: readonly string[]): Engine {
  const id = providerId.trim();
  const existing = engine.catalog.providers.find((provider) => provider.id === id);
  if (!existing) return engine;
  const merged = normalizeModelList([...(existing.models ?? []), ...models], existing.model);
  const providers = engine.catalog.providers.map((provider) =>
    provider.id === id ? { ...provider, models: merged } : provider,
  );
  return { ...engine, catalog: { ...engine.catalog, providers } };
}

export function toggleFavoriteInEngine(engine: Engine, providerId: string, rawModel: string): Engine {
  const id = providerId.trim();
  const model = rawModel.trim();
  if (!model || charCount(model) > 128 || hasControl(model)) {
    throw new ProviderError("模型名格式不对", "bad_request");
  }
  if (!engine.catalog.providers.some((provider) => provider.id === id)) {
    throw new ProviderError("没有这个配置", "not_found");
  }
  const current = engine.catalog.favorites ?? [];
  const exists = current.some((item) => item.providerId === id && item.model === model);
  const favorites = exists
    ? current.filter((item) => !(item.providerId === id && item.model === model))
    : [{ providerId: id, model }, ...current].slice(0, 50);
  return { ...engine, catalog: { ...engine.catalog, favorites } };
}

export function deleteFromEngine(engine: Engine, id: string, remove: (account: string) => "ok" | "error"): Engine {
  if (!engine.catalog.providers.some((provider) => provider.id === id)) {
    throw new ProviderError("没有这个配置", "not_found");
  }
  for (const account of accountsFor(id)) {
    if (remove(account) === "error") throw new ProviderError("钥匙串不可用", "keyring");
  }
  const secrets = { ...engine.secrets };
  for (const account of accountsFor(id)) delete secrets[account];
  const providers = engine.catalog.providers.filter((provider) => provider.id !== id);
  const activeId = engine.catalog.activeId === id ? (providers[0]?.id ?? "") : engine.catalog.activeId;
  const favorites = (engine.catalog.favorites ?? []).filter((item) => item.providerId !== id);
  const recentModels = (engine.catalog.recentModels ?? []).filter((item) => item.providerId !== id);
  return { catalog: { ...engine.catalog, activeId, providers, favorites, recentModels }, secrets };
}

export function clearFromEngine(engine: Engine, id: string, remove: (account: string) => "ok" | "error"): Engine {
  if (!engine.catalog.providers.some((provider) => provider.id === id)) {
    throw new ProviderError("没有这个配置", "not_found");
  }
  for (const account of accountsFor(id)) {
    if (remove(account) === "error") throw new ProviderError("钥匙串不可用", "keyring");
  }
  const secrets = { ...engine.secrets };
  for (const account of accountsFor(id)) delete secrets[account];
  return { ...engine, secrets };
}

export function probeTarget(engine: Engine, envKey: string, input: ProbeInput): {
  key: string;
  normalized: NormalizedBase;
  model: string;
} {
  const normalized = normalizeBaseUrl(typeof input.baseUrl === "string" ? input.baseUrl : "");
  const typed = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  let key = typed;
  const requested = typeof input.id === "string" ? input.id.trim() : "";
  if (!key) {
    if (requested) {
      if (!engine.catalog.providers.some((provider) => provider.id === requested)) {
        throw new ProviderError("没有这个配置", "not_found");
      }
      key = resolveSecret(requested, engine.secrets, envKey);
    } else if (normalized.baseUrl === presetBaseUrl()) {
      key = resolveSecret(PRESET_ID, engine.secrets, envKey);
    }
  }
  return {
    key,
    normalized,
    model: typeof input.model === "string" ? input.model.trim() : "",
  };
}

export function parseModelIds(body: string, key: string): string[] {
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new ProviderError("无法解析模型列表", "bad_response");
  }
  if (!payload || typeof payload !== "object") throw new ProviderError("无法解析模型列表", "bad_response");
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) throw new ProviderError("无法解析模型列表", "bad_response");
  const ids: string[] = [];
  for (const item of data) {
    let id = "";
    if (typeof item === "string") id = item;
    else if (item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string") {
      id = (item as { id: string }).id;
    }
    const trimmed = id.trim();
    if (!trimmed || charCount(trimmed) > 128 || hasControl(trimmed)) continue;
    if (key && trimmed.includes(key)) continue;
    ids.push(trimmed);
  }
  ids.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  const unique: string[] = [];
  for (const id of ids) {
    if (unique[unique.length - 1] !== id) unique.push(id);
  }
  return unique.slice(0, 200);
}

function extractContextLength(item: unknown): number | null {
  if (!item || typeof item !== "object") return null;
  const obj = item as Record<string, unknown>;
  const keys = ["context_length", "max_context_length", "context_window", "input_token_limit", "max_input_tokens"];
  const readObj = (rec: Record<string, unknown>): number | null => {
    for (const k of keys) {
      const v = rec[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 1024 && v <= 10_000_000) {
        return Math.floor(v);
      }
    }
    return null;
  };
  const direct = readObj(obj);
  if (direct !== null) return direct;
  if (obj.top_provider && typeof obj.top_provider === "object") {
    const nested = readObj(obj.top_provider as Record<string, unknown>);
    if (nested !== null) return nested;
  }
  if (obj.limits && typeof obj.limits === "object") {
    const nested = readObj(obj.limits as Record<string, unknown>);
    if (nested !== null) return nested;
  }
  return null;
}

export function parseModelContextWindows(body: string, key: string): Record<string, number> {
  try {
    const parsed = JSON.parse(body) as { data?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.data)) return {};
    const out: Record<string, number> = {};
    for (const item of parsed.data) {
      if (!item || typeof item !== "object") continue;
      const id = typeof (item as { id?: unknown }).id === "string" ? (item as { id: string }).id.trim() : "";
      if (!id || (key && id.includes(key))) continue;
      const ctx = extractContextLength(item);
      if (ctx !== null) out[id] = ctx;
    }
    return out;
  } catch {
    return {};
  }
}

export function interpretModels(status: NetStatus, body: string, key: string): ModelsResult {
  if (status === "timeout") return { ok: false, message: "请求超时" };
  if (status === "network") return { ok: false, message: "无法连接" };
  if (status === 401 || status === 403) return { ok: false, message: `密钥无效 (${status})` };
  if (status === 404) return { ok: false, message: "不支持模型列表" };
  if (status < 200 || status >= 300) return { ok: false, message: `获取失败 (${status})` };
  try {
    const models = parseModelIds(body, key);
    const contextWindows = parseModelContextWindows(body, key);
    return Object.keys(contextWindows).length > 0 ? { ok: true, models, contextWindows } : { ok: true, models };
  } catch (error) {
    if (error instanceof ProviderError && !error.message.includes(key)) {
      return { ok: false, message: error.message };
    }
    return { ok: false, message: "无法解析模型列表" };
  }
}

export function interpretTest(status: NetStatus): TestResult {
  if (status === "timeout") return { ok: false, message: "请求超时" };
  if (status === "network") return { ok: false, message: "无法连接" };
  if (status === 401 || status === 403) return { ok: false, message: `密钥无效 (${status})` };
  if (status === 404) return { ok: false, message: "模型不存在 (404)" };
  if (status >= 200 && status < 300) return { ok: true, message: "连接正常" };
  return { ok: false, message: `连接失败 (${status})` };
}

export function scrubText(text: string, secrets: string[]): string {
  let hidden = text;
  const unique = [...new Set(secrets.map((secret) => secret.trim()).filter((secret) => secret.length >= 4))];
  unique.sort((left, right) => right.length - left.length);
  for (const secret of unique) hidden = hidden.split(secret).join("…");
  return hidden.replace(/\s+/g, " ").trim().slice(0, 180);
}

export const REASONING_EFFORTS = ["off", "low", "medium", "high", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = "high";

export function parseReasoningEffort(value: unknown): ReasoningEffort {
  return typeof value === "string" && (REASONING_EFFORTS as readonly string[]).includes(value)
    ? (value as ReasoningEffort)
    : DEFAULT_REASONING_EFFORT;
}

export function buildChatBody(
  model: string,
  messages: { role: string; content: string }[],
  thinking: boolean,
  maxTokens?: number,
  effort: ReasoningEffort = DEFAULT_REASONING_EFFORT,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages,
    stream: false,
  };
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  if (thinking) {
    // 探测请求会带上很小的 max_tokens，这时关掉思考，避免一次 ping 跑很久。
    // 正式生成不传 max_tokens：思考开到 max，输出上限走接口默认（当前为 128K）。
    if (maxTokens !== undefined) {
      body.thinking = { type: "disabled" };
    } else if (effort === "off") {
      body.thinking = { type: "disabled" };
    } else {
      body.thinking = { type: "enabled" };
      body.reasoning_effort = effort;
    }
  } else if (maxTokens === undefined && effort !== "off") {
    // 不支持 thinking 开关的服务商：只带 reasoning_effort，被拒绝时由调用方回退重试。
    body.reasoning_effort = effort;
  }
  return body;
}

export function createProviderId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `p${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
