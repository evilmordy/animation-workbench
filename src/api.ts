import type { SkillCatalog, SkillInfo, SkillSource } from "./skills";
import type { CueDraft, GenerateRequest } from "./types";
import { invokeCommand, isDesktop, readFailure } from "./tauri";
import { runAgent, type AgentTools, type ProcessSink } from "./agent";
import type { ChatMessage, TurnResult } from "./agent-protocol";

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
  hasKey: boolean;
  local: boolean;
};

export type ProviderList = {
  activeId: string;
  providers: ProviderInfo[];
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

export type ModelsResult = { ok: true; models: string[] } | { ok: false; message: string };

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
};

function failureMessage(payload: unknown, fallback: string): ApiError {
  const failure = readFailure(payload);
  if (!failure) return new ApiError(fallback, "upstream");
  return new ApiError(failure.message, failure.code);
}

function readResultCues(value: unknown): CueDraft[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  const cues: CueDraft[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as { timeMs?: unknown; title?: unknown };
    if (typeof record.timeMs !== "number" || typeof record.title !== "string") continue;
    cues.push({ timeMs: record.timeMs, title: record.title });
  }
  return cues;
}

function readProvider(value: unknown): ProviderInfo | null {
  if (!value || typeof value !== "object") return null;
  const body = value as {
    id?: unknown;
    name?: unknown;
    baseUrl?: unknown;
    model?: unknown;
    hasKey?: unknown;
    local?: unknown;
  };
  if (typeof body.id !== "string" || typeof body.name !== "string" || typeof body.baseUrl !== "string") return null;
  return {
    id: body.id,
    name: body.name,
    baseUrl: body.baseUrl,
    model: typeof body.model === "string" ? body.model : "",
    hasKey: body.hasKey === true,
    local: body.local === true,
  };
}

export function readProviderList(payload: unknown): ProviderList {
  if (!payload || typeof payload !== "object") throw new ApiError("无法检查", "status");
  const body = payload as { activeId?: unknown; providers?: unknown };
  const providers = Array.isArray(body.providers) ? body.providers.map(readProvider).filter((item) => item !== null) : [];
  return {
    activeId: typeof body.activeId === "string" ? body.activeId : "",
    providers,
  };
}

function readModels(payload: unknown): ModelsResult {
  if (!payload || typeof payload !== "object") return { ok: false, message: "无法获取模型" };
  const body = payload as { ok?: unknown; models?: unknown; message?: unknown };
  if (body.ok === true && Array.isArray(body.models)) {
    return { ok: true, models: body.models.filter((item): item is string => typeof item === "string") };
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

async function providerCommand<T>(desktopName: string, path: string, body: unknown, read: (payload: unknown) => T, fallback: string): Promise<T> {
  if (isDesktop()) {
    try {
      const args = body === undefined ? undefined : { input: body };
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
  if (isDesktop()) {
    return invokeCommand<unknown>("activate_provider", { id }).then(readProviderList, (error: unknown) => {
      throw failureMessage(error, "无法保存");
    });
  }
  return providerCommand("activate_provider", "/api/providers/activate", { id }, readProviderList, "无法保存");
}

export function deleteProvider(id: string): Promise<ProviderList> {
  if (isDesktop()) {
    return invokeCommand<unknown>("delete_provider", { id }).then(readProviderList, (error: unknown) => {
      throw failureMessage(error, "无法删除");
    });
  }
  return providerCommand("delete_provider", "/api/providers/delete", { id }, readProviderList, "无法删除");
}

export function clearProviderKey(id: string): Promise<ProviderList> {
  if (isDesktop()) {
    return invokeCommand<unknown>("clear_provider_key", { id }).then(readProviderList, (error: unknown) => {
      throw failureMessage(error, "钥匙串不可用");
    });
  }
  return providerCommand("clear_provider_key", "/api/providers/clear-key", { id }, readProviderList, "钥匙串不可用");
}

export function fetchModels(input: ProbeInput): Promise<ModelsResult> {
  return providerCommand("list_models", "/api/models", input, readModels, "无法获取模型");
}

export function testProvider(input: ProbeInput): Promise<TestResult> {
  return providerCommand("test_provider", "/api/providers/test", input, readTest, "无法连接");
}

function readFilmResult(payload: unknown): FilmResult {
  if (!payload || typeof payload !== "object") throw new ApiError("没有返回代码", "bad_response");
  const body = payload as {
    ok?: unknown;
    code?: unknown;
    cues?: unknown;
    steps?: unknown;
    mode?: unknown;
    message?: unknown;
    durationMs?: unknown;
  };
  if (body.ok === false) {
    const message = typeof body.message === "string" && body.message.trim() ? body.message : "生成失败";
    throw new ApiError(message, "harness");
  }
  if (typeof body.code !== "string") throw new ApiError("没有返回代码", "bad_response");
  const steps = typeof body.steps === "number" && Number.isFinite(body.steps) && body.steps > 0 ? Math.round(body.steps) : 1;
  const mode = body.mode === "revise" || body.mode === "revise-clip" ? body.mode : "create";
  const durationMs =
    typeof body.durationMs === "number" && Number.isFinite(body.durationMs) ? Math.round(body.durationMs) : undefined;
  return {
    code: body.code,
    cues: readResultCues(body.cues),
    steps,
    mode,
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

async function requestFilmDesktop(input: GenerateRequest): Promise<FilmResult> {
  try {
    return readFilmResult(await invokeCommand<unknown>("generate", { request: input }));
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const failure = readFailure(error);
    if (failure?.code === "cancelled") throw new ApiError(failure.message || "已取消", "cancelled");
    throw failureMessage(error, "无法连接生成服务");
  }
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
    skills.push({ slug: record.slug, name: record.name, description: record.description, source });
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
  if (isDesktop()) {
    try {
      return readSkillCatalog(await invokeCommand<unknown>("list_skills"));
    } catch (error) {
      throw failureMessage(error, "无法读取风格");
    }
  }
  let response: Response;
  try {
    response = await fetch("/api/skills");
  } catch {
    throw new ApiError("无法读取风格", "network");
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, "无法读取风格");
  return readSkillCatalog(payload);
}

export async function fetchSkillsDir(): Promise<string> {
  try {
    const payload = await invokeCommand<unknown>("skills_dir");
    if (!payload || typeof payload !== "object") throw new ApiError("无法读取风格目录", "skills");
    const dir = (payload as { path?: unknown }).path;
    if (typeof dir !== "string" || !dir.trim()) throw new ApiError("无法读取风格目录", "skills");
    return dir;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw failureMessage(error, "无法读取风格目录");
  }
}

let filmAbort: AbortController | null = null;

export function abortFilmRequest() {
  markAgentCancelled();
  filmAbort?.abort();
  filmAbort = null;
  if (isDesktop()) {
    // 桌面端尽量真正取消 HTTP；掐不断时上游可能仍跑完，前端 requestToken 会丢弃结果。
    void invokeCommand("cancel_generate").catch(() => undefined);
  }
}

export async function requestFilm(input: GenerateRequest): Promise<FilmResult> {
  if (isDesktop()) return requestFilmDesktop(input);
  abortFilmRequest();
  const controller = new AbortController();
  filmAbort = controller;
  let response: Response;
  try {
    response = await fetch("/api/generate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) throw new ApiError("已取消", "cancelled");
    throw new ApiError("无法连接生成服务", "network");
  } finally {
    if (filmAbort === controller) filmAbort = null;
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureMessage(payload, "生成失败");
  return readFilmResult(payload);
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
  };
}

export async function runFilmAgent(
  input: GenerateRequest,
  tools: AgentTools,
  sink: ProcessSink,
): Promise<FilmResult> {
  agentCancelled = false;
  const opening = readOpening(await agentCall({ phase: "prepare", request: input }));
  const result = await runAgent(
    input,
    async (turn) => {
      const reply = readTurn(await agentCall({ phase: "turn", messages: turn.messages, tools: turn.tools }));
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
  };
}
