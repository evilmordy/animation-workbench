// TTS 配置：OpenAI 兼容 POST {base}/audio/speech。开发服务器用；与 src-tauri/src/tts.rs 行为对齐。
import { normalizeBaseUrl, ProviderError, type SecretMap } from "./providers";

export const MAX_TTS = 16;
export const TEST_PHRASE = "你好，这是 Htmlcise 的语音合成测试。";
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export type TtsFormat = "mp3" | "wav";

export type TtsDraft = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  voice: string;
  speed: number;
  responseFormat: TtsFormat;
};

export type TtsCatalog = {
  ttsProviders: TtsDraft[];
  activeTtsId: string;
};

export type PublicTts = TtsDraft & { hasKey: boolean; local: boolean };

export type TtsSaveInput = {
  id?: string;
  name?: string;
  baseUrl?: string;
  model?: string;
  voice?: string;
  speed?: number;
  responseFormat?: string;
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

export type TtsSynthesizeInput = {
  text: string;
  providerId?: string;
};

export type TtsSynthesizeResult = {
  audioBase64: string;
  mimeType: string;
  format: TtsFormat;
  byteLength: number;
  elapsedMs: number;
};

export type TtsTestResult = {
  ok: boolean;
  message: string;
  audioBase64: string;
  mimeType: string;
  bytes: number;
  elapsedMs: number;
};

export function ttsAccount(id: string): string {
  return "tts-api-key:" + id;
}

export function createTtsId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return "t" + [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function charCount(value: string): number {
  return [...value].length;
}

function hasControl(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function isLocal(baseUrl: string): boolean {
  try {
    return normalizeBaseUrl(baseUrl).local;
  } catch {
    return false;
  }
}

/** 接受 .../v1、.../v1/ 和 .../v1/audio/speech，统一成以 /v1 结尾的 Base URL。 */
export function normalizeTtsBaseUrl(input: string): string {
  let stripped = input.trim().replace(/\/+$/, "");
  if (/\/audio\/speech$/i.test(stripped)) stripped = stripped.replace(/\/audio\/speech$/i, "");
  return normalizeBaseUrl(stripped).baseUrl;
}

export function speechUrl(baseUrl: string): string {
  return normalizeTtsBaseUrl(baseUrl) + "/audio/speech";
}

function cleanSpeed(speed: unknown): number {
  if (speed === undefined || speed === null) return 1;
  const value = typeof speed === "number" ? speed : Number.NaN;
  if (!Number.isFinite(value) || value < 0.25 || value > 4) {
    throw new ProviderError("语速需在 0.25 到 4.0 之间", "bad_request");
  }
  return Math.round(value * 100) / 100;
}

function cleanFormat(format: unknown): TtsFormat {
  const value = typeof format === "string" ? format.trim().toLowerCase() : "";
  if (!value || value === "mp3") return "mp3";
  if (value === "wav") return "wav";
  throw new ProviderError("音频格式只支持 mp3 或 wav", "bad_request");
}

function cleanText(value: unknown, max: number, tooLong: string): string {
  const clean = typeof value === "string" ? value.trim() : "";
  if (charCount(clean) > max) throw new ProviderError(tooLong, "bad_request");
  if (hasControl(clean)) throw new ProviderError("格式不对", "bad_request");
  return clean;
}

function containsSecret(value: string, secret: string): boolean {
  return charCount(secret) >= 8 && value.includes(secret);
}

function hostLabel(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return "TTS";
  }
}

/** 从 providers.json 原始对象里读出 TTS 配置；坏条目跳过。 */
export function parseTts(parsed: Record<string, unknown>): TtsCatalog {
  const items: TtsDraft[] = [];
  if (Array.isArray(parsed.ttsProviders)) {
    for (const raw of parsed.ttsProviders) {
      if (!raw || typeof raw !== "object") continue;
      const rec = raw as Record<string, unknown>;
      const text = (key: string) => (typeof rec[key] === "string" ? (rec[key] as string).trim() : "");
      const id = text("id");
      if (!ID_PATTERN.test(id) || items.some((item) => item.id === id)) continue;
      let baseUrl: string;
      try {
        baseUrl = normalizeTtsBaseUrl(text("baseUrl"));
      } catch {
        continue;
      }
      const name = text("name") || hostLabel(baseUrl);
      const model = text("model");
      const voice = text("voice");
      if (charCount(name) > 40 || hasControl(name)) continue;
      if (charCount(model) > 128 || charCount(voice) > 128 || hasControl(model) || hasControl(voice)) continue;
      let speed = 1;
      try {
        speed = cleanSpeed(rec.speed);
      } catch {
        speed = 1;
      }
      let responseFormat: TtsFormat = "mp3";
      try {
        responseFormat = cleanFormat(rec.responseFormat);
      } catch {
        responseFormat = "mp3";
      }
      items.push({ id, name, baseUrl, model, voice, speed, responseFormat });
      if (items.length >= MAX_TTS) break;
    }
  }
  const active = typeof parsed.activeTtsId === "string" ? parsed.activeTtsId.trim() : "";
  return { ttsProviders: items, activeTtsId: items.some((item) => item.id === active) ? active : "" };
}

export function publicTts(catalog: TtsCatalog, secrets: SecretMap): PublicTts[] {
  return catalog.ttsProviders.map((item) => ({
    ...item,
    hasKey: Boolean(secrets[ttsAccount(item.id)]?.trim()),
    local: isLocal(item.baseUrl),
  }));
}

export function saveTts<C extends TtsCatalog>(
  catalog: C,
  secrets: SecretMap,
  input: TtsSaveInput,
  newId: string,
): { catalog: C; secrets: SecretMap; created: boolean } {
  const baseUrl = normalizeTtsBaseUrl(typeof input.baseUrl === "string" ? input.baseUrl : "");
  let apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const requested = typeof input.id === "string" ? input.id.trim() : "";
  const copyFrom = typeof input.copyKeyFrom === "string" ? input.copyKeyFrom.trim() : "";
  if (!requested && !apiKey && copyFrom) apiKey = secrets[ttsAccount(copyFrom)]?.trim() ?? "";
  let name = cleanText(input.name, 40, "名称太长");
  if (!name) name = hostLabel(baseUrl).slice(0, 40);
  const model = cleanText(input.model, 128, "模型名太长");
  if (!model) throw new ProviderError("需要模型名", "bad_request");
  const voice = cleanText(input.voice, 128, "音色名太长");
  const speed = cleanSpeed(input.speed);
  const responseFormat = cleanFormat(input.responseFormat);
  for (const value of [name, model, voice, baseUrl]) {
    if (containsSecret(value, apiKey)) throw new ProviderError("不能把密钥写进配置", "bad_request");
  }
  const exists = catalog.ttsProviders.some((item) => item.id === requested);
  if (requested && !exists) throw new ProviderError("没有这个配置", "not_found");
  const created = !requested;
  let id = requested;
  if (created) {
    if (catalog.ttsProviders.length >= MAX_TTS) throw new ProviderError("配置太多了", "bad_request");
    if (!ID_PATTERN.test(newId) || catalog.ttsProviders.some((item) => item.id === newId)) {
      throw new ProviderError("无法保存", "bad_request");
    }
    id = newId;
  }
  const next: TtsDraft = { id, name, baseUrl, model, voice, speed, responseFormat };
  const ttsProviders = exists
    ? catalog.ttsProviders.map((item) => (item.id === id ? next : item))
    : [...catalog.ttsProviders, next];
  const activate = typeof input.activate === "boolean" ? input.activate : created && !catalog.activeTtsId;
  const nextSecrets = { ...secrets };
  if (apiKey) nextSecrets[ttsAccount(id)] = apiKey;
  return {
    catalog: { ...catalog, ttsProviders, activeTtsId: activate ? id : catalog.activeTtsId },
    secrets: nextSecrets,
    created,
  };
}

/** 空 id 表示停用 TTS。 */
export function activateTts<C extends TtsCatalog>(catalog: C, rawId: string): C {
  const id = rawId.trim();
  if (id && !catalog.ttsProviders.some((item) => item.id === id)) {
    throw new ProviderError("没有这个配置", "not_found");
  }
  return { ...catalog, activeTtsId: id };
}

export function deleteTts<C extends TtsCatalog>(catalog: C, secrets: SecretMap, rawId: string): { catalog: C; secrets: SecretMap } {
  const id = rawId.trim();
  if (!catalog.ttsProviders.some((item) => item.id === id)) throw new ProviderError("没有这个配置", "not_found");
  const nextSecrets = { ...secrets };
  delete nextSecrets[ttsAccount(id)];
  return {
    catalog: {
      ...catalog,
      ttsProviders: catalog.ttsProviders.filter((item) => item.id !== id),
      activeTtsId: catalog.activeTtsId === id ? "" : catalog.activeTtsId,
    },
    secrets: nextSecrets,
  };
}

export function clearTtsKey(catalog: TtsCatalog, secrets: SecretMap, rawId: string): SecretMap {
  const id = rawId.trim();
  if (!catalog.ttsProviders.some((item) => item.id === id)) throw new ProviderError("没有这个配置", "not_found");
  const next = { ...secrets };
  delete next[ttsAccount(id)];
  return next;
}

export function prepareTtsTest(
  catalog: TtsCatalog,
  secrets: SecretMap,
  input: TtsTestInput,
): { url: string; key: string; body: Record<string, unknown>; format: TtsFormat } {
  const id = typeof input.id === "string" ? input.id.trim() : "";
  const saved = id ? catalog.ttsProviders.find((item) => item.id === id) : undefined;
  if (id && !saved) throw new ProviderError("没有这个配置", "not_found");
  const pick = (typed: unknown, fallback: string | undefined) =>
    typeof typed === "string" && typed.trim() ? typed.trim() : fallback ?? "";
  const url = speechUrl(pick(input.baseUrl, saved?.baseUrl));
  const model = pick(input.model, saved?.model);
  if (!model) throw new ProviderError("需要模型名", "bad_request");
  const voice = pick(input.voice, saved?.voice);
  const speed = cleanSpeed(typeof input.speed === "number" ? input.speed : saved?.speed);
  const format = cleanFormat(pick(input.responseFormat, saved?.responseFormat));
  const typedKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const key = typedKey || (saved ? secrets[ttsAccount(saved.id)]?.trim() ?? "" : "");
  const body: Record<string, unknown> = { model, input: TEST_PHRASE, response_format: format, speed };
  if (voice) body.voice = voice;
  return { url, key, body, format };
}

function startsWith(bytes: Uint8Array, text: string, offset = 0): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  return true;
}

function looksLikeAudio(bytes: Uint8Array): boolean {
  return (
    startsWith(bytes, "RIFF") ||
    startsWith(bytes, "ID3") ||
    startsWith(bytes, "OggS") ||
    startsWith(bytes, "fLaC") ||
    (bytes.length > 1 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) ||
    startsWith(bytes, "ftyp", 4)
  );
}

function sniffMime(bytes: Uint8Array, contentType: string, format: TtsFormat): string {
  if (startsWith(bytes, "RIFF")) return "audio/wav";
  if (startsWith(bytes, "OggS")) return "audio/ogg";
  if (startsWith(bytes, "fLaC")) return "audio/flac";
  if (startsWith(bytes, "ftyp", 4)) return "audio/mp4";
  const ct = contentType.split(";")[0].trim().toLowerCase();
  if (ct.startsWith("audio/")) return ct;
  return format === "wav" ? "audio/wav" : "audio/mpeg";
}

function errorDetail(bytes: Uint8Array, key: string): string {
  let detail = "";
  try {
    const v = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    const err = v.error;
    const candidate =
      err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : typeof v.message === "string"
          ? v.message
          : typeof v.detail === "string"
            ? v.detail
            : "";
    detail = candidate;
  } catch {
    detail = "";
  }
  if (key) detail = detail.split(key).join("…");
  return detail.split(/\s+/).filter(Boolean).join(" ").slice(0, 120);
}

export function failTts(message: string, elapsedMs: number): TtsTestResult {
  return { ok: false, message, audioBase64: "", mimeType: "", bytes: 0, elapsedMs };
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function interpretTtsResponse(
  status: number,
  contentType: string,
  body: Uint8Array,
  format: TtsFormat,
  key: string,
  elapsedMs: number,
): TtsTestResult {
  if (status < 200 || status >= 300) {
    const base =
      status === 401 || status === 403
        ? "密钥无效或无权限 (" + status + ")"
        : status === 404
          ? "接口不存在 (404)，请检查 Base URL"
          : status === 429
            ? "请求过于频繁 (429)"
            : "合成失败 (" + status + ")";
    const detail = errorDetail(body, key);
    return failTts(detail ? base + "：" + detail : base, elapsedMs);
  }
  if (body.length === 0) return failTts("服务返回了空音频", elapsedMs);
  if ((contentType.toLowerCase().includes("json") || body[0] === 0x7b) && !looksLikeAudio(body)) {
    const detail = errorDetail(body, key);
    return failTts(detail ? "服务返回的不是音频：" + detail : "服务返回的不是音频", elapsedMs);
  }
  return {
    ok: true,
    message: "合成成功",
    audioBase64: toBase64(body),
    mimeType: sniffMime(body, contentType, format),
    bytes: body.length,
    elapsedMs,
  };
}

const MAX_SYNTH_TEXT_CHARS = 2000;

export function prepareTtsSynthesize(
  catalog: TtsCatalog,
  secrets: SecretMap,
  input: TtsSynthesizeInput,
): { url: string; key: string; body: Record<string, unknown>; format: TtsFormat } {
  const text = (input.text ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) throw new ProviderError("配音文本不能为空", "bad_request");
  if (charCount(text) > MAX_SYNTH_TEXT_CHARS) throw new ProviderError("单句配音文本过长", "bad_request");

  const targetId = (input.providerId ?? "").trim() || catalog.activeTtsId.trim();
  if (!targetId) throw new ProviderError("尚未启用 TTS 配置", "bad_request");
  const saved = catalog.ttsProviders.find((item) => item.id === targetId);
  if (!saved) throw new ProviderError("没有这个 TTS 配置", "not_found");

  const url = speechUrl(saved.baseUrl);
  if (!saved.model.trim()) throw new ProviderError("TTS 配置缺少模型名", "bad_request");
  const speed = cleanSpeed(saved.speed);
  const format = cleanFormat(saved.responseFormat);
  const key = (secrets[ttsAccount(saved.id)] ?? "").trim();
  if (!key && !isLocal(saved.baseUrl)) {
    throw new ProviderError("TTS 尚未配置 API Key", "missing_api_key");
  }
  const body: Record<string, unknown> = {
    model: saved.model,
    input: text,
    response_format: format,
    speed,
  };
  if (saved.voice.trim()) body.voice = saved.voice.trim();
  return { url, key, body, format };
}
