import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { resolveApiKey } from "./deepseek";
import {
  activateProvider,
  buildChatBody,
  cacheModelsInEngine,
  clearFromEngine,
  createProviderId,
  defaultEngine,
  deleteFromEngine,
  interpretModels,
  interpretTest,
  probeTarget,
  saveProvider,
  scrubText,
  selectModelInEngine,
  toggleFavoriteInEngine,
  toPublic,
  type Catalog,
  type Engine,
  type ModelsResult,
  type ProbeInput,
  type PublicCatalog,
  type SaveInput,
  type SecretMap,
  type TestResult,
} from "../src/providers";
import { ProviderError } from "../src/providers";
import {
  activateTts,
  clearTtsKey,
  createTtsId,
  deleteTts,
  failTts,
  interpretTtsResponse,
  parseTts,
  prepareTtsSynthesize,
  prepareTtsTest,
  saveTts,
  type TtsSaveInput,
  type TtsTestInput,
  type TtsSynthesizeInput,
  type TtsSynthesizeResult,
  type TtsTestResult,
} from "../src/tts";
import {
  activateSearch,
  clearSearchKey,
  createSearchId,
  deleteSearch,
  parseSearch,
  saveSearch,
  type SearchSaveInput,
} from "../src/search";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; timeoutMs: number }) => Promise<{
  status: number;
  body: string;
}>;

export type ProviderStoreOptions = {
  dataDir?: string;
};

const PROBE_TIMEOUT_MS = 20_000;
const CATALOG_FILE = "providers.json";
const SECRETS_FILE = "providers.secrets.enc";
const KEY_FILE = ".providers.key";

export function defaultConfigDir(): string {
  return path.join(homedir(), ".config", "animation-workbench");
}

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

function atomicWritePrivate(filePath: string, data: string | Buffer) {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore on platforms without posix chmod
  }
  renameSync(tmp, filePath);
}

function loadOrCreateMasterKey(dataDir: string): Buffer {
  const keyPath = path.join(dataDir, KEY_FILE);
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath);
    if (raw.length === 32) return raw;
  }
  const key = randomBytes(32);
  atomicWritePrivate(keyPath, key);
  return key;
}

function encryptSecrets(secrets: SecretMap, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plain = Buffer.from(JSON.stringify(secrets), "utf8");
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: encrypted.toString("base64"),
  });
}

function decryptSecrets(raw: string, key: Buffer): SecretMap {
  const parsed = JSON.parse(raw) as { v?: unknown; iv?: unknown; tag?: unknown; data?: unknown };
  if (parsed.v !== 1 || typeof parsed.iv !== "string" || typeof parsed.tag !== "string" || typeof parsed.data !== "string") {
    return {};
  }
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(parsed.iv, "base64"));
  decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(parsed.data, "base64")), decipher.final()]).toString("utf8");
  const obj = JSON.parse(plain) as Record<string, unknown>;
  const out: SecretMap = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && v.trim()) out[k] = v;
  }
  return out;
}

function loadCatalogFromDisk(dataDir: string): Catalog | null {
  const filePath = path.join(dataDir, CATALOG_FILE);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<Catalog>;
    const tts = parseTts(parsed as Record<string, unknown>);
    const search = parseSearch(parsed as Record<string, unknown>);
    const rawProviders = Array.isArray(parsed.providers) ? parsed.providers : [];
    if (rawProviders.length === 0) {
      if (tts.ttsProviders.length === 0 && search.searchProviders.length === 0 && search.webSearchEnabled) return null;
      return { activeId: "", providers: [], favorites: [], recentModels: [], ...tts, ...search };
    }
    const providers = rawProviders
      .filter((p) => p && typeof p.id === "string" && typeof p.baseUrl === "string")
      .map((p) => ({
        id: String(p.id),
        name: typeof p.name === "string" ? p.name : String(p.id),
        baseUrl: String(p.baseUrl),
        model: typeof p.model === "string" ? p.model : "",
        models: Array.isArray(p.models) ? p.models.filter((m): m is string => typeof m === "string") : [],
      }));
    if (providers.length === 0) return null;
    const activeId = typeof parsed.activeId === "string" && providers.some((p) => p.id === parsed.activeId) ? parsed.activeId : "";
    const favorites = Array.isArray(parsed.favorites)
      ? parsed.favorites.filter((r) => r && typeof r.providerId === "string" && typeof r.model === "string")
      : [];
    const recentModels = Array.isArray(parsed.recentModels)
      ? parsed.recentModels.filter((r) => r && typeof r.providerId === "string" && typeof r.model === "string")
      : [];
    return { activeId, providers, favorites, recentModels, ...tts, ...search };
  } catch {
    return null;
  }
}

export class ProviderStore {
  private engine: Engine = defaultEngine();
  private readonly dataDir: string | null;

  constructor(
    private readonly fileEnv: Record<string, string>,
    private readonly fetchImpl: FetchLike = defaultFetch,
    options?: ProviderStoreOptions,
  ) {
    this.dataDir = options?.dataDir ?? null;
    if (this.dataDir) this.hydrate(this.dataDir);
  }

  private hydrate(dataDir: string) {
    const diskCatalog = loadCatalogFromDisk(dataDir);
    let secrets: SecretMap = {};
    const secretsPath = path.join(dataDir, SECRETS_FILE);
    if (existsSync(secretsPath)) {
      try {
        const key = loadOrCreateMasterKey(dataDir);
        secrets = decryptSecrets(readFileSync(secretsPath, "utf8"), key);
      } catch {
        secrets = {};
      }
    }
    if (diskCatalog) {
      this.engine = { catalog: diskCatalog, secrets };
    } else if (Object.keys(secrets).length > 0) {
      this.engine = { ...this.engine, secrets };
    }
  }

  private persist() {
    if (!this.dataDir) return;
    try {
      const catalogPath = path.join(this.dataDir, CATALOG_FILE);
      atomicWritePrivate(catalogPath, JSON.stringify({ version: 1, ...this.engine.catalog }, null, 2));
      const key = loadOrCreateMasterKey(this.dataDir);
      const secretsPath = path.join(this.dataDir, SECRETS_FILE);
      atomicWritePrivate(secretsPath, encryptSecrets(this.engine.secrets, key));
    } catch {
      // ignore disk errors to keep in-memory session usable
    }
  }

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
    this.persist();
    return this.view();
  }

  activate(id: string): PublicCatalog {
    this.engine = activateProvider(this.engine, id);
    this.persist();
    return this.view();
  }

  selectModel(providerId: string, model: string): PublicCatalog {
    this.engine = selectModelInEngine(this.engine, providerId, model);
    this.persist();
    return this.view();
  }

  toggleFavorite(providerId: string, model: string): PublicCatalog {
    this.engine = toggleFavoriteInEngine(this.engine, providerId, model);
    this.persist();
    return this.view();
  }

  delete(id: string): PublicCatalog {
    this.engine = deleteFromEngine(this.engine, id, (account) => (this.forget(account), "ok"));
    this.persist();
    return this.view();
  }

  clearKey(id: string): PublicCatalog {
    this.engine = clearFromEngine(this.engine, id, (account) => (this.forget(account), "ok"));
    this.persist();
    return this.view();
  }

  private forget(account: string) {
    delete this.engine.secrets[account];
  }

  saveSearch(input: SearchSaveInput): PublicCatalog {
    const next = saveSearch(this.engine.catalog, this.engine.secrets, input, createSearchId());
    this.engine = { catalog: next.catalog, secrets: next.secrets };
    this.persist();
    return this.view();
  }

  activateSearch(id: string): PublicCatalog {
    this.engine = { ...this.engine, catalog: activateSearch(this.engine.catalog, id) };
    this.persist();
    return this.view();
  }

  deleteSearch(id: string): PublicCatalog {
    const next = deleteSearch(this.engine.catalog, this.engine.secrets, id);
    this.engine = { catalog: next.catalog, secrets: next.secrets };
    this.persist();
    return this.view();
  }

  clearSearchKey(id: string): PublicCatalog {
    this.engine = { ...this.engine, secrets: clearSearchKey(this.engine.catalog, this.engine.secrets, id) };
    this.persist();
    return this.view();
  }

  setWebSearchEnabled(enabled: boolean): PublicCatalog {
    this.engine = { ...this.engine, catalog: { ...this.engine.catalog, webSearchEnabled: enabled } };
    this.persist();
    return this.view();
  }

  searchState(): { catalog: Catalog; secrets: SecretMap } {
    return this.engine;
  }

  ttsSecrets(): string[] {
    return Object.entries(this.engine.secrets)
      .filter(([account]) => account.startsWith("tts-api-key:"))
      .map(([, value]) => value);
  }

  saveTts(input: TtsSaveInput): PublicCatalog {
    const next = saveTts(this.engine.catalog, this.engine.secrets, input, createTtsId());
    this.engine = { catalog: next.catalog, secrets: next.secrets };
    this.persist();
    return this.view();
  }

  activateTts(id: string): PublicCatalog {
    this.engine = { ...this.engine, catalog: activateTts(this.engine.catalog, id) };
    this.persist();
    return this.view();
  }

  deleteTts(id: string): PublicCatalog {
    const next = deleteTts(this.engine.catalog, this.engine.secrets, id);
    this.engine = { catalog: next.catalog, secrets: next.secrets };
    this.persist();
    return this.view();
  }

  clearTtsKey(id: string): PublicCatalog {
    this.engine = { ...this.engine, secrets: clearTtsKey(this.engine.catalog, this.engine.secrets, id) };
    this.persist();
    return this.view();
  }

  private async runTtsRequest(prepared: {
    url: string;
    key: string;
    body: Record<string, unknown>;
    format: "mp3" | "wav";
  }): Promise<TtsTestResult> {
    const started = Date.now();
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (prepared.key) headers.authorization = "Bearer " + prepared.key;
      const response = await fetch(prepared.url, {
        method: "POST",
        headers,
        body: JSON.stringify(prepared.body),
        signal: AbortSignal.timeout(60_000),
        redirect: "manual",
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return interpretTtsResponse(
        response.status,
        response.headers.get("content-type") ?? "",
        bytes,
        prepared.format,
        prepared.key,
        Date.now() - started,
      );
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      return failTts(timedOut ? "请求超时" : "无法连接", Date.now() - started);
    }
  }

  async testTts(input: TtsTestInput): Promise<TtsTestResult> {
    let prepared;
    try {
      prepared = prepareTtsTest(this.engine.catalog, this.engine.secrets, input);
    } catch (error) {
      return failTts(error instanceof ProviderError ? error.message : "无法合成", 0);
    }
    return this.runTtsRequest(prepared);
  }

  async synthesizeTts(input: TtsSynthesizeInput): Promise<TtsSynthesizeResult> {
    const prepared = prepareTtsSynthesize(this.engine.catalog, this.engine.secrets, input);
    const result = await this.runTtsRequest(prepared);
    if (!result.ok || !result.audioBase64) {
      throw new ProviderError(result.message || "语音合成失败", "tts_error");
    }
    return {
      audioBase64: result.audioBase64,
      mimeType: result.mimeType,
      format: prepared.format,
      byteLength: result.bytes,
      elapsedMs: result.elapsedMs,
    };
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
      const result = interpretModels(response.status, response.body, target.key);
      if (result.ok && input.id?.trim()) {
        this.engine = cacheModelsInEngine(this.engine, input.id.trim(), result.models);
        this.persist();
      }
      return result;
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

export function createProviderStore(
  fileEnv: Record<string, string>,
  fetchImpl?: FetchLike,
  options?: ProviderStoreOptions,
): ProviderStore {
  return new ProviderStore(fileEnv, fetchImpl, options);
}
