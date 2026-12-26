// 生成消耗统计：解析 OpenAI 兼容响应里的 usage，按一次生成运行累计调用次数、token 与耗时，并格式化展示。

export type TokenUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
};

export type RunUsage = {
  calls: number;
  usageCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  elapsedMs: number;
  lastPromptTokens?: number;
  lastCachedTokens?: number;
};

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 读取响应 usage：DeepSeek 的 prompt_cache_hit_tokens，或 OpenAI/OpenRouter 的 prompt_tokens_details.cached_tokens。 */
export function parseUsage(value: unknown): TokenUsage | null {
  const usage = record(value);
  if (!usage) return null;
  const prompt = count(usage.prompt_tokens) ?? count(usage.input_tokens);
  const completion = count(usage.completion_tokens) ?? count(usage.output_tokens);
  const total = count(usage.total_tokens);
  if (prompt === null && completion === null && total === null) return null;
  const details = record(usage.prompt_tokens_details) ?? record(usage.input_tokens_details);
  const cached = count(usage.prompt_cache_hit_tokens) ?? count(details?.cached_tokens) ?? 0;
  const promptTokens = prompt ?? Math.max(0, (total ?? 0) - (completion ?? 0));
  const completionTokens = completion ?? Math.max(0, (total ?? 0) - promptTokens);
  return {
    promptTokens,
    completionTokens,
    totalTokens: total ?? promptTokens + completionTokens,
    cachedTokens: cached,
  };
}

export function emptyRunUsage(): RunUsage {
  return { calls: 0, usageCalls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, elapsedMs: 0 };
}

/** 记一次模型调用；usage 缺失时仍计入调用次数。 */
export function addCall(run: RunUsage, usage: TokenUsage | null): void {
  run.calls += 1;
  if (!usage) return;
  run.usageCalls += 1;
  run.promptTokens += usage.promptTokens;
  run.completionTokens += usage.completionTokens;
  run.totalTokens += usage.totalTokens;
  run.cachedTokens += usage.cachedTokens;
  run.lastPromptTokens = usage.promptTokens;
  run.lastCachedTokens = usage.cachedTokens;
}

export function mergeRunUsage(into: RunUsage, part: RunUsage): void {
  into.calls += part.calls;
  into.usageCalls += part.usageCalls;
  into.promptTokens += part.promptTokens;
  into.completionTokens += part.completionTokens;
  into.totalTokens += part.totalTokens;
  into.cachedTokens += part.cachedTokens;
  into.elapsedMs += part.elapsedMs;
  if (typeof part.lastPromptTokens === "number") into.lastPromptTokens = part.lastPromptTokens;
  if (typeof part.lastCachedTokens === "number") into.lastCachedTokens = part.lastCachedTokens;
}

export function formatTokens(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${seconds % 60}s`;
}

export function formatRunUsage(run: RunUsage): string {
  const parts = [`耗时 ${formatElapsed(run.elapsedMs)}`, `${run.calls} 次调用`];
  if (run.usageCalls > 0) {
    const cached = run.cachedTokens > 0 ? `，缓存命中 ${formatTokens(run.cachedTokens)}` : "";
    parts.push(
      `${formatTokens(run.totalTokens)} tokens（输入 ${formatTokens(run.promptTokens)} / 输出 ${formatTokens(run.completionTokens)}${cached}）`,
    );
  }
  return parts.join(" · ");
}

export function formatSessionUsage(session: RunUsage, runs: number): string {
  const tokens = session.usageCalls > 0 ? ` · ${formatTokens(session.totalTokens)} tokens` : "";
  return `本次会话累计 ${runs} 次生成 · ${session.calls} 次调用${tokens}`;
}
