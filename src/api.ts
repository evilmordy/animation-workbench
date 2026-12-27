import type { SkillCatalog, SkillDetail, SkillInfo, SkillSource } from "./skills";
import type { ModelRef } from "./providers";
import type { CueDraft, GenerateRequest, ProjectScene, SubtitleLine } from "./types";
import { invokeCommand, isDesktop, readFailure } from "./tauri";
import { runAgent, type AgentTools, type ProcessSink } from "./agent";
import { runStage1StepPlanner } from "./step-planner";
import type { ContentPart } from "./agent-protocol";
import { loadReasoningEffort } from "./storage";
import { addCall, emptyRunUsage, parseUsage, type RunUsage } from "./usage";
import type { ChatMessage, TurnResult } from "./agent-protocol";
import { cacheDetectedContextWindows } from "./chat-context";

export class ApiError extends Error {
  readonly errorCode: string;

  constructor(message: string, errorCode: string) {
    super(message);
    this.name = "ApiError";
    this.errorCode = errorCode;
  }
}

export type ProviderInfo = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  models: string[];
  hasKey: boolean;
  local: boolean;
};

export type TtsProviderInfo = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  voice: string;
  speed: number;
  responseFormat: "mp3" | "wav";
  hasKey: boolean;
  local: boolean;
};

export type SearchKind = "tavily" | "bocha" | "brave" | "searxng";

export type SearchProviderInfo = {
  id: string;
  name: string;
  kind: SearchKind;
  baseUrl: string;
  hasKey: boolean;
};

export type ProviderList = {
  activeId: string;
  providers: ProviderInfo[];
  favorites: ModelRef[];
  recentModels: ModelRef[];
  ttsProviders: TtsProviderInfo[];
  activeTtsId: string;
  searchProviders: SearchProviderInfo[];
  activeSearchId: string;
  webSearchEnabled: boolean;
};

export type ProviderInput = {
  id?: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
};

export type ProbeInput = {
  id?: string;
  baseUrl: string;
  model?: string;
  apiKey?: string;
};

export type ModelsResult = { ok: true; models: string[]; contextWindows?: Record<string, number> } | { ok: false; message: string };

export type TestResult = {
  ok: boolean;
  message: string;
};

export type FilmResult = {
  code: string;
  cues: CueDraft[] | null;
  steps: number;
  mode: "create" | "revise" | "revise-clip";
  durationMs?: number;
  scenes?: ProjectScene[];
  subtitles?: SubtitleLine[];
};

// 最近一次 runFilmAgent 的消耗统计；失败或取消时也保留已发生的调用，供界面读取。
let lastRunUsage: RunUsage | null = null;

export function takeLastRunUsage(): RunUsage | null {
  const usage = lastRunUsage;
  lastRunUsage = null;
  return usage;
}

function failureMessage(payload: unknown, fallback: string): ApiError {
  const failure = readFailure(payload);
  if (!failure) return new ApiError(fallback, "upstream");
  return new ApiError(failure.message, failure.code);
}

function readProvider(value: unknown): ProviderInfo | null {
  if (!value || typeof value !== "object") return null;
  const body = value as {
    id?: unknown;
    name?: unknown;
    baseUrl?: unknown;
    model?: unknown;
    models?: unknown;
    hasKey?: unknown;
    local?: unknown;
  };
  if (typeof body.id !== "string" || typeof body.name !== "string" || typeof body.baseUrl !== "string") return null;
  const model = typeof body.model === "string" ? body.model : "";
  const models = Array.isArray(body.models)
    ? body.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
    : model
      ? [model]
      : [];
  return {
    id: body.id,
    name: body.name,
    baseUrl: body.baseUrl,
    model,
    models,
    hasKey: body.hasKey === true,
    local: body.local === true,
  };
}

function readTtsProviders(value: unknown): TtsProviderInfo[] {
  if (!Array.isArray(value)) return [];
  const out: TtsProviderInfo[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.baseUrl !== "string" || !rec.id) continue;
    const text = (key: string) => (typeof rec[key] === "string" ? (rec[key] as string) : "");
    out.push({
      id: rec.id,
      name: text("name") || rec.id,
      baseUrl: rec.baseUrl,
      model: text("model"),
      voice: text("voice"),
      speed: typeof rec.speed === "number" && Number.isFinite(rec.speed) ? rec.speed : 1,
      responseFormat: rec.responseFormat === "wav" ? "wav" : "mp3",
      hasKey: rec.hasKey === true,
      local: rec.local === true,
    });
  }
  return out;
}

function readSearchProviders(value: unknown): SearchProviderInfo[] {
  if (!Array.isArray(value)) return [];
  const out: SearchProviderInfo[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id || typeof rec.baseUrl !== "string") continue;
    const kind = rec.kind;
    if (kind !== "tavily" && kind !== "bocha" && kind !== "brave" && kind !== "searxng") continue;
    out.push({
      id: rec.id,
      name: typeof rec.name === "string" && rec.name ? rec.name : rec.id,
      kind,
      baseUrl: rec.baseUrl,
      hasKey: rec.hasKey === true,
    });
  }
  return out;
}

function readModelRefs(value: unknown): ModelRef[] {
  if (!Array.isArray(value)) return [];
  const out: ModelRef[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { providerId?: unknown; model?: unknown };
    if (typeof rec.providerId === "string" && typeof rec.model === "string" && rec.providerId && rec.model) {
      out.push({ providerId: rec.providerId, model: rec.model });
    }
  }
  return out;
}

export function readProviderList(payload: unknown): ProviderList {
  if (!payload || typeof payload !== "object") throw new ApiError("无法检查", "status");
  const body = payload as { activeId?: unknown; providers?: unknown; favorites?: unknown; recentModels?: unknown };
  const providers = Array.isArray(body.providers) ? body.providers.map(readProvider).filter((item) => item !== null) : [];
  const ttsProviders = readTtsProviders((body as { ttsProviders?: unknown }).ttsProviders);
  const rawActiveTts = (body as { activeTtsId?: unknown }).activeTtsId;
  const searchProviders = readSearchProviders((body as { searchProviders?: unknown }).searchProviders);
  const rawActiveSearch = (body as { activeSearchId?: unknown }).activeSearchId;
  return {
    searchProviders,
    activeSearchId:
      typeof rawActiveSearch === "string" && searchProviders.some((item) => item.id === rawActiveSearch) ? rawActiveSearch : "",
    webSearchEnabled: (body as { webSearchEnabled?: unknown }).webSearchEnabled !== false,
    activeId: typeof body.activeId === "string" ? body.activeId : "",
    ttsProviders,
    activeTtsId:
      typeof rawActiveTts === "string" && ttsProviders.some((item) => item.id === rawActiveTts) ? rawActiveTts : "",
    providers,
    favorites: readModelRefs(body.favorites),
    recentModels: readModelRefs(body.recentModels),
  };
}

function readModels(payload: unknown): ModelsResult {
  if (!payload || typeof payload !== "object") return { ok: false, message: "无法获取模型" };
  const body = payload as { ok?: unknown; models?: unknown; contextWindows?: unknown; message?: unknown };
  if (body.ok === true && Array.isArray(body.models)) {
    const contextWindows: Record<string, number> = {};
    if (body.contextWindows && typeof body.contextWindows === "object") {
      for (const [k, v] of Object.entries(body.contextWindows as Record<string, unknown>)) {
        if (typeof v === "number" && Number.isFinite(v) && v >= 1024 && v <= 10_000_000) {
          contextWindows[k] = Math.floor(v);
        }
      }
      if (Object.keys(contextWindows).length > 0) {
        cacheDetectedContextWindows(contextWindows);
      }
    }
    return {
      ok: true,
      models: body.models.filter((item): item is string => typeof item === "string"),
      ...(Object.keys(contextWindows).length > 0 ? { contextWindows } : {}),
    };
  }
  const message = typeof body.message === "string" && body.message.trim() ? body.message : "无法获取模型";
  return { ok: false, message };
}

function readTest(payload: unknown): TestResult {
  if (!payload || typeof payload !== "object") return { ok: false, message: "无法连接" };
  const body = payload as { ok?: unknown; message?: unknown };
  const message = typeof body.message === "string" && body.message.trim() ? body.message : body.ok === true ? "连接正常" : "无法连接";
  return { ok: body.ok === true, message };
}

async function providerCommand<T>(
  desktopName: string,
  path: string,
  body: unknown,
  read: (payload: unknown) => T,
  fallback: string,
  desktopArgs?: Record<string, unknown>,
): Promise<T> {
  if (isDesktop()) {
    try {
      const args = desktopArgs ?? (body === undefined ? undefined : { input: body });
      return read(await invokeCommand<unknown>(desktopName, args));
    } catch (error) {
      throw failureMessage(error, fallback);
    }
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(fallback, "network");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, fallback);
  return read(payload);
}

export function fetchProviders(): Promise<ProviderList> {
  return providerCommand("list_providers", "/api/providers", undefined, readProviderList, "无法检查");
}

export function saveProvider(input: ProviderInput): Promise<ProviderList> {
  return providerCommand("save_provider", "/api/providers", input, readProviderList, "无法保存");
}

export function activateProvider(id: string): Promise<ProviderList> {
  return providerCommand("activate_provider", "/api/providers/activate", { id }, readProviderList, "无法保存", { id });
}

export function selectProviderModel(providerId: string, model: string): Promise<ProviderList> {
  return providerCommand(
    "select_model",
    "/api/providers/select",
    { providerId, model },
    readProviderList,
    "无法切换模型",
    { providerId, model },
  );
}

export function toggleFavoriteModel(providerId: string, model: string): Promise<ProviderList> {
  return providerCommand(
    "toggle_favorite_model",
    "/api/providers/favorite",
    { providerId, model },
    readProviderList,
    "无法更新收藏",
    { providerId, model },
  );
}

export function deleteProvider(id: string): Promise<ProviderList> {
  return providerCommand("delete_provider", "/api/providers/delete", { id }, readProviderList, "无法删除", { id });
}

export function clearProviderKey(id: string): Promise<ProviderList> {
  return providerCommand("clear_provider_key", "/api/providers/clear-key", { id }, readProviderList, "钥匙串不可用", { id });
}

export type ProviderSaveInput = ProviderInput & { activate?: boolean; copyKeyFrom?: string };

export function saveProviderConfig(input: ProviderSaveInput): Promise<ProviderList> {
  return providerCommand("save_provider", "/api/providers", input, readProviderList, "无法保存");
}

export type TtsInput = {
  id?: string;
  name: string;
  baseUrl: string;
  model: string;
  voice: string;
  speed: number;
  responseFormat: "mp3" | "wav";
  apiKey?: string;
  copyKeyFrom?: string;
  activate?: boolean;
};

export type TtsTestInput = {
  id?: string;
  baseUrl?: string;
  model?: string;
  voice?: string;
  speed?: number;
  responseFormat?: string;
  apiKey?: string;
};

export type TtsTestResult = {
  ok: boolean;
  message: string;
  audioBase64: string;
  mimeType: string;
  bytes: number;
  elapsedMs: number;
};

function readTtsTest(payload: unknown): TtsTestResult {
  const body = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  return {
    ok: body.ok === true,
    message: typeof body.message === "string" && body.message ? body.message : body.ok === true ? "合成成功" : "无法合成",
    audioBase64: typeof body.audioBase64 === "string" ? body.audioBase64 : "",
    mimeType: typeof body.mimeType === "string" ? body.mimeType : "",
    bytes: typeof body.bytes === "number" ? body.bytes : 0,
    elapsedMs: typeof body.elapsedMs === "number" ? body.elapsedMs : 0,
  };
}

export function saveTtsProvider(input: TtsInput): Promise<ProviderList> {
  return providerCommand("save_tts_provider", "/api/tts", input, readProviderList, "无法保存");
}

export function activateTtsProvider(id: string): Promise<ProviderList> {
  return providerCommand("activate_tts_provider", "/api/tts/activate", { id }, readProviderList, "无法切换", { id });
}

export function deleteTtsProvider(id: string): Promise<ProviderList> {
  return providerCommand("delete_tts_provider", "/api/tts/delete", { id }, readProviderList, "无法删除", { id });
}

export function clearTtsKey(id: string): Promise<ProviderList> {
  return providerCommand("clear_tts_key", "/api/tts/clear-key", { id }, readProviderList, "钥匙串不可用", { id });
}

export type TtsSynthesizeResult = {
  audioBase64: string;
  mimeType: string;
  format: "mp3" | "wav";
  byteLength: number;
  elapsedMs: number;
};

function readTtsSynthesize(payload: unknown): TtsSynthesizeResult {
  if (!payload || typeof payload !== "object") throw new ApiError("无法合成语音", "tts_error");
  const body = payload as Record<string, unknown>;
  if (typeof body.audioBase64 !== "string" || !body.audioBase64) {
    throw new ApiError(typeof body.message === "string" && body.message ? body.message : "语音合成返回为空", "tts_error");
  }
  return {
    audioBase64: body.audioBase64,
    mimeType: typeof body.mimeType === "string" && body.mimeType ? body.mimeType : "audio/mpeg",
    format: body.format === "wav" ? "wav" : "mp3",
    byteLength: typeof body.byteLength === "number" ? body.byteLength : 0,
    elapsedMs: typeof body.elapsedMs === "number" ? body.elapsedMs : 0,
  };
}

export function testTtsProvider(input: TtsTestInput): Promise<TtsTestResult> {
  return providerCommand("test_tts_provider", "/api/tts/test", input, readTtsTest, "无法合成");
}

export function synthesizeTts(input: { text: string; providerId?: string }): Promise<TtsSynthesizeResult> {
  return providerCommand("synthesize_tts", "/api/tts/synthesize", input, readTtsSynthesize, "语音合成失败");
}

export type SearchInput = {
  id?: string;
  name?: string;
  kind: string;
  baseUrl: string;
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

export type FetchUrlResult = {
  ok: boolean;
  url: string;
  finalUrl: string;
  title: string;
  text: string;
  truncated: boolean;
  elapsedMs: number;
  error?: string;
};

function readSearchResult(payload: unknown): SearchResult {
  const body = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const results: SearchHit[] = [];
  if (Array.isArray(body.results)) {
    for (const item of body.results) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.url !== "string") continue;
      results.push({
        title: typeof rec.title === "string" ? rec.title : rec.url,
        url: rec.url,
        snippet: typeof rec.snippet === "string" ? rec.snippet : "",
      });
    }
  }
  return {
    ok: body.ok === true,
    provider: typeof body.provider === "string" ? body.provider : "",
    results,
    elapsedMs: typeof body.elapsedMs === "number" ? body.elapsedMs : 0,
    ...(typeof body.error === "string" && body.error ? { error: body.error } : {}),
    ...(body.fallbackUsed === true ? { fallbackUsed: true } : {}),
  };
}

function readFetchResult(payload: unknown): FetchUrlResult {
  const body = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const str = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : "");
  return {
    ok: body.ok === true,
    url: str("url"),
    finalUrl: str("finalUrl"),
    title: str("title"),
    text: str("text"),
    truncated: body.truncated === true,
    elapsedMs: typeof body.elapsedMs === "number" ? body.elapsedMs : 0,
    ...(str("error") ? { error: str("error") } : {}),
  };
}

export function saveSearchProvider(input: SearchInput): Promise<ProviderList> {
  return providerCommand("save_search_provider", "/api/search", input, readProviderList, "无法保存");
}

export function activateSearchProvider(id: string): Promise<ProviderList> {
  return providerCommand("activate_search_provider", "/api/search/activate", { id }, readProviderList, "无法切换", { id });
}

export function deleteSearchProvider(id: string): Promise<ProviderList> {
  return providerCommand("delete_search_provider", "/api/search/delete", { id }, readProviderList, "无法删除", { id });
}

export function clearSearchKey(id: string): Promise<ProviderList> {
  return providerCommand("clear_search_key", "/api/search/clear-key", { id }, readProviderList, "钥匙串不可用", { id });
}

export function setWebSearchEnabled(enabled: boolean): Promise<ProviderList> {
  return providerCommand("set_web_search_enabled", "/api/search/enabled", { enabled }, readProviderList, "无法保存", { enabled });
}

export function testSearchProvider(input: SearchTestInput): Promise<SearchResult> {
  return providerCommand("test_search_provider", "/api/search/test", input, readSearchResult, "搜索测试失败");
}

export function webSearch(query: string, maxResults?: number): Promise<SearchResult> {
  return providerCommand("web_search", "/api/web/search", { query, maxResults }, readSearchResult, "联网搜索失败");
}

export function fetchUrl(url: string): Promise<FetchUrlResult> {
  return providerCommand("fetch_url", "/api/web/fetch", { url }, readFetchResult, "读取网页失败");
}

export function fetchModels(input: ProbeInput): Promise<ModelsResult> {
  return providerCommand("list_models", "/api/models", input, readModels, "无法获取模型");
}

export function testProvider(input: ProbeInput): Promise<TestResult> {
  return providerCommand("test_provider", "/api/providers/test", input, readTest, "无法连接");
}

function readSkillCatalog(payload: unknown): SkillCatalog {
  if (!payload || typeof payload !== "object") throw new ApiError("无法读取风格", "skills");
  const body = payload as { skills?: unknown; errors?: unknown };
  if (!Array.isArray(body.skills)) throw new ApiError("无法读取风格", "skills");
  const skills: SkillInfo[] = [];
  for (const item of body.skills) {
    if (!item || typeof item !== "object") continue;
    const record = item as { slug?: unknown; name?: unknown; description?: unknown; source?: unknown };
    if (typeof record.slug !== "string" || typeof record.name !== "string" || typeof record.description !== "string") {
      continue;
    }
    const source: SkillSource = record.source === "user" ? "user" : "builtin";
    const editable = (record as { editable?: unknown }).editable === true || source === "user";
    skills.push({ slug: record.slug, name: record.name, description: record.description, source, editable });
  }
  const errors: { slug: string; message: string }[] = [];
  if (Array.isArray(body.errors)) {
    for (const item of body.errors) {
      if (!item || typeof item !== "object") continue;
      const record = item as { slug?: unknown; message?: unknown };
      if (typeof record.message !== "string" || !record.message.trim()) continue;
      errors.push({
        slug: typeof record.slug === "string" ? record.slug : "",
        message: record.message.trim(),
      });
    }
  }
  return { skills, errors };
}

export async function fetchSkills(): Promise<SkillCatalog> {
  return providerCommand("list_skills", "/api/skills", undefined, readSkillCatalog, "无法读取风格");
}

function parseSkillDetail(payload: unknown): SkillDetail {
  if (!payload || typeof payload !== "object") throw new ApiError("无法读取风格正文", "skills");
  const r = payload as Record<string, unknown>;
  if (typeof r.slug !== "string" || typeof r.body !== "string") throw new ApiError("无法读取风格正文", "skills");
  const source: SkillSource = r.source === "user" ? "user" : "builtin";
  return {
    slug: r.slug,
    name: typeof r.name === "string" ? r.name : r.slug,
    description: typeof r.description === "string" ? r.description : "",
    body: r.body,
    source,
    editable: r.editable === true || source === "user",
  };
}

export async function readSkillDetail(slug: string): Promise<SkillDetail> {
  return providerCommand(
    "read_skill",
    "/api/skills?slug=" + encodeURIComponent(slug),
    undefined,
    parseSkillDetail,
    "无法读取风格正文",
    { slug },
  );
}

export async function readSkill(slug: string): Promise<string> {
  const detail = await readSkillDetail(slug);
  return detail.body;
}

export async function saveSkill(input: {
  slug: string;
  description: string;
  body: string;
  allowUpdate: boolean;
}): Promise<SkillDetail> {
  if (isDesktop()) {
    try {
      return parseSkillDetail(await invokeCommand<unknown>("save_skill", input));
    } catch (error) {
      throw failureMessage(error, "无法保存风格 Skill");
    }
  }
  const url = input.allowUpdate ? `/api/skills/${encodeURIComponent(input.slug)}` : "/api/skills";
  let response: Response;
  try {
    response = await fetch(url, {
      method: input.allowUpdate ? "PUT" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        slug: input.slug,
        description: input.description,
        body: input.body,
        overwrite: input.allowUpdate,
      }),
    });
  } catch {
    throw new ApiError("无法保存风格 Skill", "network");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, "无法保存风格 Skill");
  return parseSkillDetail(payload);
}

export async function deleteSkill(slug: string): Promise<void> {
  if (isDesktop()) {
    try {
      await invokeCommand<unknown>("delete_skill", { slug });
      return;
    } catch (error) {
      throw failureMessage(error, "无法删除风格 Skill");
    }
  }
  let response: Response;
  try {
    response = await fetch(`/api/skills/${encodeURIComponent(slug)}`, { method: "DELETE" });
  } catch {
    throw new ApiError("无法删除风格 Skill", "network");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, "无法删除风格 Skill");
}

export function abortFilmRequest() {
  markAgentCancelled();
  if (isDesktop()) {
    // 桌面端尽量真正取消 HTTP；掐不断时上游可能仍跑完，前端 requestToken 会丢弃结果。
    void invokeCommand("cancel_generate").catch(() => undefined);
  }
}

// ---- 前端 agent 循环：准备开场消息、逐轮请求模型、执行工具、校验。浏览器与桌面共用。 ----

let agentCancelled = false;
let turnAbort: AbortController | null = null;

export function markAgentCancelled() {
  agentCancelled = true;
  turnAbort?.abort();
  turnAbort = null;
}

async function agentCall(body: Record<string, unknown>): Promise<unknown> {
  if (agentCancelled) throw new ApiError("已取消", "cancelled");
  if (isDesktop()) {
    try {
      return await invokeCommand<unknown>("generate", { request: body });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const failure = readFailure(error);
      if (failure?.code === "cancelled") throw new ApiError(failure.message || "已取消", "cancelled");
      throw failureMessage(error, "无法连接生成服务");
    }
  }
  const controller = new AbortController();
  turnAbort = controller;
  let response: Response;
  try {
    response = await fetch("/api/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted || agentCancelled) throw new ApiError("已取消", "cancelled");
    throw new ApiError("无法连接生成服务", "network");
  } finally {
    if (turnAbort === controller) turnAbort = null;
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, "生成失败");
  return payload;
}

function readOpening(payload: unknown): ChatMessage[] {
  const messages = payload && typeof payload === "object" ? (payload as { messages?: unknown }).messages : null;
  if (!Array.isArray(messages) || messages.length === 0) throw new ApiError("没有返回内容", "bad_response");
  return messages as ChatMessage[];
}

function readTurn(payload: unknown): TurnResult {
  const body = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
  const toolCalls: TurnResult["toolCalls"] = [];
  if (Array.isArray(body.toolCalls)) {
    for (const item of body.toolCalls) {
      if (!item || typeof item !== "object") continue;
      const call = item as { id?: unknown; name?: unknown; arguments?: unknown };
      if (typeof call.name !== "string") continue;
      toolCalls.push({
        id: typeof call.id === "string" ? call.id : "",
        name: call.name,
        arguments: typeof call.arguments === "string" ? call.arguments : "",
      });
    }
  }
  return {
    content: typeof body.content === "string" ? body.content : "",
    reasoning: typeof body.reasoning === "string" ? body.reasoning : "",
    toolCalls,
    notes: Array.isArray(body.notes) ? body.notes.filter((note): note is string => typeof note === "string") : [],
    toolsDisabled: body.toolsDisabled === true,
    imagesDisabled: body.imagesDisabled === true,
    ...(body.usage && typeof body.usage === "object" ? { usage: body.usage } : {}),
  };
}

export type OpeningBuilder = (
  preparedSystemPrompt: string,
  preparedUserContent?: ChatMessage["content"],
) => ChatMessage[];

export async function runFilmAgent(
  input: GenerateRequest,
  tools: AgentTools,
  sink: ProcessSink,
  buildOpening?: OpeningBuilder,
): Promise<FilmResult> {
  agentCancelled = false;
  const startedAt = Date.now();
  const usage = emptyRunUsage();
  lastRunUsage = usage;
  try {
    return await runFilmAgentInner(input, tools, sink, usage, buildOpening);
  } finally {
    usage.elapsedMs = Date.now() - startedAt;
  }
}

async function runFilmAgentInner(
  input: GenerateRequest,
  tools: AgentTools,
  sink: ProcessSink,
  usage: RunUsage,
  buildOpening?: OpeningBuilder,
): Promise<FilmResult> {
  const prepared = readOpening(await agentCall({ phase: "prepare", request: input }));
  const sysMsg = prepared.find((m) => m.role === "system" && typeof m.content === "string");
  const userMsg = prepared.find((m) => m.role === "user");
  const baseOpening =
    buildOpening && sysMsg && typeof sysMsg.content === "string"
      ? buildOpening(sysMsg.content, userMsg?.content)
      : prepared;
  const preparedUserText =
    userMsg && typeof userMsg.content === "string"
      ? userMsg.content
      : userMsg && Array.isArray(userMsg.content)
        ? userMsg.content
            .filter((part): part is Extract<ContentPart, { type: "text" }> => part.type === "text")
            .map((part) => part.text)
            .join("\n")
        : undefined;
  const stage1 = await runStage1StepPlanner(
    input,
    baseOpening,
    async (req) => {
      const reply = readTurn(
        await agentCall({
          phase: "turn",
          messages: req.messages,
          tools: false,
          webTools: false,
          reasoningEffort: loadReasoningEffort(),
        }),
      );
      addCall(usage, parseUsage(reply.usage));
      if (agentCancelled) throw new ApiError("已取消", "cancelled");
      return reply;
    },
    preparedUserText,
    (note) => sink.note(note),
  );
  const opening = stage1.opening;
  const result = await runAgent(
    input,
    async (turn) => {
      const reply = readTurn(
        await agentCall({
          phase: "turn",
          messages: turn.messages,
          tools: turn.tools,
          webTools: turn.webTools === true,
          reasoningEffort: loadReasoningEffort(),
        }),
      );
      addCall(usage, parseUsage(reply.usage));
      if (agentCancelled) throw new ApiError("已取消", "cancelled");
      return reply;
    },
    [],
    tools,
    sink,
    opening,
  );
  if (!result.ok) throw new ApiError(result.message, "harness");
  return {
    code: result.code,
    cues: result.cues,
    steps: result.steps,
    mode: result.mode,
    ...(typeof result.durationMs === "number" ? { durationMs: result.durationMs } : {}),
    ...(result.scenes ? { scenes: result.scenes } : {}),
    ...(result.subtitles ? { subtitles: result.subtitles } : {}),
  };
}
