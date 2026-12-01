import { resolveApiKey } from "./deepseek";
import {
  buildChatBody,
  clearFromEngine,
  createProviderId,
  defaultEngine,
  deleteFromEngine,
  interpretModels,
  interpretTest,
  probeTarget,
  saveProvider,
  activateProvider,
  scrubText,
  toPublic,
  type Engine,
  type ModelsResult,
  type ProbeInput,
  type PublicCatalog,
  type SaveInput,
  type TestResult,
} from "../src/providers";
import { ProviderError } from "../src/providers";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number }) => Promise<{
  status: number;
  body: string;
}>;

const PROBE_TIMEOUT_MS = 20_000;

async function defaultFetch(url: string, init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number }) {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(init.timeoutMs),
    redirect: "manual",
  });
  const body = await response.text();
  return { status: response.status, body: body.length > 1_000_000 ? "" : body };
}

function authHeaders(key: string): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (key) headers.authorization = `Bearer ${key}`;
  return headers;
}

export class ProviderStore {
  private engine: Engine = defaultEngine();

  constructor(
    private readonly fileEnv: Record<string, string>,
    private readonly fetchImpl: FetchLike = defaultFetch,
  ) {}

  envKey(): string {
    return resolveApiKey(this.fileEnv);
  }

  scrub(text: string): string {
    return scrubText(text, [...Object.values(this.engine.secrets), this.envKey()]);
  }

  view(): PublicCatalog {
    return toPublic(this.engine, this.envKey());
  }

  activeTarget(): { key: string; model: string; chatUrl: string; local: boolean; thinking: boolean } | null {
    const active = this.engine.catalog.providers.find((provider) => provider.id === this.engine.catalog.activeId);
    if (!active) return null;
    const normalized = probeTarget(this.engine, this.envKey(), {
      id: active.id,
      baseUrl: active.baseUrl,
      model: active.model,
    });
    return {
      key: normalized.key,
      model: active.model.trim(),
      chatUrl: normalized.normalized.chatUrl,
      local: normalized.normalized.local,
      thinking: normalized.normalized.thinking,
    };
  }

  save(input: SaveInput): PublicCatalog {
    this.engine = saveProvider(this.engine, input, createProviderId());
    return this.view();
  }

  activate(id: string): PublicCatalog {
    this.engine = activateProvider(this.engine, id);
    return this.view();
  }

  delete(id: string): PublicCatalog {
    this.engine = deleteFromEngine(this.engine, id, (account) => (this.forget(account), "ok"));
    return this.view();
  }

  clearKey(id: string): PublicCatalog {
    this.engine = clearFromEngine(this.engine, id, (account) => (this.forget(account), "ok"));
    return this.view();
  }

  private forget(account: string) {
    delete this.engine.secrets[account];
  }

  async listModels(input: ProbeInput): Promise<ModelsResult> {
    let target;
    try {
      target = probeTarget(this.engine, this.envKey(), input);
    } catch (error) {
      if (error instanceof ProviderError) return { ok: false, message: error.message };
      return { ok: false, message: "无法获取模型" };
    }
    if (!target.key && !target.normalized.local) return { ok: false, message: "需要密钥" };
    try {
      const response = await this.fetchImpl(target.normalized.modelsUrl, {
        method: "GET",
        headers: authHeaders(target.key),
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      return interpretModels(response.status, response.body, target.key);
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return interpretModels(timedOut ? "timeout" : "network", "", target.key);
    }
  }

  async testConnection(input: ProbeInput): Promise<TestResult> {
    let target;
    try {
      target = probeTarget(this.engine, this.envKey(), input);
    } catch (error) {
      if (error instanceof ProviderError) return { ok: false, message: error.message };
      return { ok: false, message: "无法连接" };
    }
    if (!target.model) return { ok: false, message: "需要模型" };
    if (!target.key && !target.normalized.local) return { ok: false, message: "需要密钥" };
    const body = JSON.stringify(
      buildChatBody(target.model, [{ role: "user", content: "ping" }], target.normalized.thinking, 1),
    );
    try {
      const response = await this.fetchImpl(target.normalized.chatUrl, {
        method: "POST",
        headers: { ...authHeaders(target.key), "content-type": "application/json" },
        body,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      return interpretTest(response.status);
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return interpretTest(timedOut ? "timeout" : "network");
    }
  }
}

export function createProviderStore(fileEnv: Record<string, string>, fetchImpl?: FetchLike): ProviderStore {
  return new ProviderStore(fileEnv, fetchImpl);
}
