import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import { AppError } from "../src/shared";
import { MISSING_API_KEY_MESSAGE } from "../src/shared";
import { ProviderError } from "../src/providers";
import { activeGate } from "../src/providers";
import { completeTurn, generateFilm, parseGenerateRequest, parseTurnRequest, repoSkillsDir } from "./deepseek";
import { openingChatMessages } from "../src/harness";
import { WorkspaceSession } from "./workspace";
import { loadTtsCacheClips, saveTtsCacheClip } from "./tts-cache";
import {
  defaultUserSkillsDir,
  deleteUserSkill,
  listSkills,
  loadSkillTexts,
  readSkillDetail,
  saveUserSkill,
} from "./skills";
import { fetchUrl, testSearch, webSearch } from "./web-search";
import { createProviderStore, defaultConfigDir, type ProviderStore } from "./provider-store";
import { appendMp4Frames, cancelMp4Session, finishMp4Session, startMp4Session } from "./mp4-export";

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const encoded = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(encoded);
}

function readBody(req: IncomingMessage, limit = 131_072): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        fail(new AppError("请求太大了。", 400, "bad_request"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", fail);
  });
}

function statusFor(code: string): number {
  if (code === "bad_request" || code === "bad_url" || code === "missing_api_key") return 400;
  if (code === "not_found") return 404;
  if (code === "keyring") return 502;
  return 500;
}

function sendFailure(res: ServerResponse, error: unknown, store: ProviderStore) {
  if (error instanceof AppError || error instanceof ProviderError) {
    sendJson(res, error instanceof AppError ? error.status : statusFor(error.errorCode), {
      message: error.message,
      error: error.errorCode,
    });
    return;
  }
  const message = error instanceof Error ? error.message : "unknown";
  console.error(store.scrub(message));
  sendJson(res, 500, { message: "生成服务内部错误。", error: "internal" });
}

async function readJson(req: IncomingMessage, res: ServerResponse, limit?: number): Promise<unknown | undefined> {
  let raw = "";
  try {
    raw = await readBody(req, limit);
  } catch (error) {
    if (error instanceof AppError) {
      sendJson(res, error.status, { message: error.message, error: error.errorCode });
      return undefined;
    }
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch {
    sendJson(res, 400, { message: "请求格式不对。", error: "bad_request" });
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function textField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

const PROVIDER_PATHS = new Set([
  "/api/providers",
  "/api/providers/activate",
  "/api/providers/select",
  "/api/providers/favorite",
  "/api/providers/delete",
  "/api/providers/clear-key",
  "/api/models",
  "/api/providers/test",
  "/api/tts",
  "/api/tts/activate",
  "/api/tts/delete",
  "/api/tts/clear-key",
  "/api/tts/test",
  "/api/tts/synthesize",
  "/api/search",
  "/api/search/activate",
  "/api/search/delete",
  "/api/search/clear-key",
  "/api/search/enabled",
  "/api/search/test",
  "/api/web/search",
  "/api/web/fetch",
]);

const MP4_PATHS = new Set([
  "/api/export/mp4/start",
  "/api/export/mp4/frames",
  "/api/export/mp4/finish",
  "/api/export/mp4/cancel",
]);

const TTS_CACHE_PATHS = new Set(["/api/tts-cache/save", "/api/tts-cache/load"]);

const WORKSPACE_PATHS = new Set([
  "/api/workspace/info",
  "/api/workspace/open",
  "/api/workspace/files",
  "/api/workspace/read",
]);

export async function handleApi(
  req: IncomingMessage,
  res: ServerResponse,
  store: ProviderStore,
  skillsDir = repoSkillsDir(),
  userSkillsDir: string | null = defaultUserSkillsDir(),
  workspace = new WorkspaceSession(),
  cacheConfigDir = defaultConfigDir(),
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const path = url.pathname;
  const isSkillRoute = path === "/api/skills" || path.startsWith("/api/skills/");
  if (
    path !== "/api/status" &&
    path !== "/api/generate" &&
    !isSkillRoute &&
    !PROVIDER_PATHS.has(path) &&
    !MP4_PATHS.has(path) &&
    !WORKSPACE_PATHS.has(path) &&
    !TTS_CACHE_PATHS.has(path)
  ) {
    return false;
  }

  if (TTS_CACHE_PATHS.has(path)) {
    if (req.method !== "POST") {
      sendJson(res, 405, { message: "请求方法不对。", error: "method" });
      return true;
    }
    const raw = await readJson(req, res, 36 * 1024 * 1024);
    if (raw === undefined) return true;
    const body = asRecord(raw);
    try {
      const base = workspace.info().path ?? cacheConfigDir;
      if (path === "/api/tts-cache/save") sendJson(res, 200, saveTtsCacheClip(base, body));
      else sendJson(res, 200, loadTtsCacheClips(base, body));
    } catch (error) {
      sendFailure(res, error, store);
    }
    return true;
  }

  if (WORKSPACE_PATHS.has(path)) {
    try {
      if (path === "/api/workspace/info") {
        if (req.method !== "GET") {
          sendJson(res, 405, { message: "请求方法不对。", error: "method" });
          return true;
        }
        sendJson(res, 200, workspace.info());
        return true;
      }
      if (path === "/api/workspace/files") {
        if (req.method !== "GET") {
          sendJson(res, 405, { message: "请求方法不对。", error: "method" });
          return true;
        }
        sendJson(res, 200, workspace.listFiles());
        return true;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { message: "请求方法不对。", error: "method" });
        return true;
      }
      const raw = await readJson(req, res, 65_536);
      if (raw === undefined) return true;
      const body = asRecord(raw);
      if (path === "/api/workspace/open") {
        sendJson(res, 200, workspace.open(textField(body, "dir")));
        return true;
      }
      sendJson(res, 200, await workspace.readFile(textField(body, "path")));
      return true;
    } catch (error) {
      sendFailure(res, error, store);
      return true;
    }
  }

  if (MP4_PATHS.has(path)) {
    if (req.method !== "POST") {
      sendJson(res, 405, { message: "请求方法不对。", error: "method" });
      return true;
    }
    const limit =
      path === "/api/export/mp4/frames" || path === "/api/export/mp4/finish"
        ? 48 * 1024 * 1024
        : 65_536;
    const raw = await readJson(req, res, limit);
    if (raw === undefined) return true;
    const body = asRecord(raw);
    try {
      if (path === "/api/export/mp4/start") {
        sendJson(res, 200, await startMp4Session(body));
      } else if (path === "/api/export/mp4/frames") {
        sendJson(res, 200, await appendMp4Frames(body));
      } else if (path === "/api/export/mp4/cancel") {
        sendJson(res, 200, cancelMp4Session(body));
      } else {
        const mp4 = await finishMp4Session(body);
        res.statusCode = 200;
        res.setHeader("content-type", "video/mp4");
        res.setHeader("content-disposition", 'attachment; filename="animation.mp4"');
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-length", String(mp4.length));
        res.end(mp4);
      }
    } catch (error) {
      sendFailure(res, error, store);
    }
    return true;
  }

  if (isSkillRoute) {
    try {
      if (path === "/api/skills" && req.method === "GET") {
        const slug = url.searchParams.get("slug")?.trim() ?? "";
        if (slug) {
          sendJson(res, 200, await readSkillDetail(skillsDir, userSkillsDir, slug));
        } else {
          sendJson(res, 200, await listSkills(skillsDir, userSkillsDir));
        }
        return true;
      }
      if (!userSkillsDir) throw new AppError("未配置用户 Skill 目录", 500, "skills");
      if (path === "/api/skills" && req.method === "POST") {
        const raw = await readJson(req, res, 131_072);
        if (raw === undefined) return true;
        const body = asRecord(raw);
        const saved = await saveUserSkill(userSkillsDir, skillsDir, {
          slug: textField(body, "slug"),
          description: textField(body, "description"),
          body: textField(body, "body"),
          allowUpdate: body.overwrite === true,
        });
        sendJson(res, 200, saved);
        return true;
      }
      if (path.startsWith("/api/skills/")) {
        const slug = decodeURIComponent(path.slice("/api/skills/".length));
        if (req.method === "PUT") {
          const raw = await readJson(req, res, 131_072);
          if (raw === undefined) return true;
          const body = asRecord(raw);
          const saved = await saveUserSkill(userSkillsDir, skillsDir, {
            slug,
            description: textField(body, "description"),
            body: textField(body, "body"),
            allowUpdate: true,
          });
          sendJson(res, 200, saved);
          return true;
        }
        if (req.method === "DELETE") {
          sendJson(res, 200, await deleteUserSkill(userSkillsDir, skillsDir, slug));
          return true;
        }
      }
      sendJson(res, 405, { message: "请求方法不对。", error: "method" });
    } catch (error) {
      sendFailure(res, error, store);
    }
    return true;
  }

  if (path === "/api/status") {
    if (req.method !== "GET") {
      sendJson(res, 405, { message: "请求方法不对。", error: "method" });
      return true;
    }
    const view = store.view();
    const gate = activeGate(view);
    const active = view.providers.find((provider) => provider.id === view.activeId);
    sendJson(res, 200, {
      hasApiKey: gate.ready,
      model: active?.model ?? "",
      activeId: view.activeId,
    });
    return true;
  }

  if (path === "/api/providers" && req.method === "GET") {
    sendJson(res, 200, store.view());
    return true;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { message: "请求方法不对。", error: "method" });
    return true;
  }

  if (path === "/api/generate") {
    const target = store.activeTarget();
    if (!target || !target.model.trim()) {
      sendJson(res, 400, { message: "未配置模型", error: "missing_api_key" });
      return true;
    }
    if (!target.key && !target.local) {
      sendJson(res, 400, { message: MISSING_API_KEY_MESSAGE, error: "missing_api_key" });
      return true;
    }
    const parsed = await readJson(req, res, 32_000_000);
    if (parsed === undefined) return true;
    const phase = parsed && typeof parsed === "object" ? (parsed as { phase?: unknown }).phase : undefined;
    if (phase === "prepare" || phase === "turn") {
      try {
        if (phase === "turn") {
          sendJson(res, 200, { ok: true, ...(await completeTurn(target, parseTurnRequest(parsed), [target.key])) });
          return true;
        }
        const input = parseGenerateRequest((parsed as { request?: unknown }).request);
        const loaded = await loadSkillTexts(skillsDir, userSkillsDir, input.skills ?? []);
        if (!loaded.ok) throw new AppError(loaded.message, 400, "bad_request");
        sendJson(res, 200, { ok: true, messages: openingChatMessages(input, loaded.skills) });
      } catch (error) {
        sendFailure(res, error, store);
      }
      return true;
    }
    try {
      const film = await generateFilm(target, parseGenerateRequest(parsed), [target.key], skillsDir);
      if (!film.ok) {
        sendJson(res, 422, {
          ok: false,
          message: film.message,
          error: "harness",
          steps: film.steps,
          mode: film.mode,
        });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        code: film.code,
        cues: film.cues,
        steps: film.steps,
        mode: film.mode,
        ...(typeof film.durationMs === "number" ? { durationMs: film.durationMs } : {}),
      });
    } catch (error) {
      sendFailure(res, error, store);
    }
    return true;
  }

  const parsed = await readJson(req, res);
  if (parsed === undefined) return true;
  const body = asRecord(parsed);
  try {
    if (path === "/api/providers") {
      sendJson(res, 200, store.save({
        id: textField(body, "id"),
        name: textField(body, "name"),
        baseUrl: textField(body, "baseUrl"),
        model: textField(body, "model"),
        apiKey: textField(body, "apiKey"),
        copyKeyFrom: textField(body, "copyKeyFrom"),
        activate: typeof body.activate === "boolean" ? body.activate : undefined,
      }));
      return true;
    }
    if (path === "/api/providers/activate") {
      sendJson(res, 200, store.activate(textField(body, "id")));
      return true;
    }
    if (path === "/api/providers/select") {
      sendJson(res, 200, store.selectModel(textField(body, "providerId"), textField(body, "model")));
      return true;
    }
    if (path === "/api/providers/favorite") {
      sendJson(res, 200, store.toggleFavorite(textField(body, "providerId"), textField(body, "model")));
      return true;
    }
    if (path === "/api/providers/delete") {
      sendJson(res, 200, store.delete(textField(body, "id")));
      return true;
    }
    if (path === "/api/providers/clear-key") {
      sendJson(res, 200, store.clearKey(textField(body, "id")));
      return true;
    }
    if (path.startsWith("/api/search") || path.startsWith("/api/web/")) {
      if (path === "/api/search") {
        sendJson(res, 200, store.saveSearch({
          id: textField(body, "id"),
          name: textField(body, "name"),
          kind: textField(body, "kind"),
          baseUrl: textField(body, "baseUrl"),
          apiKey: textField(body, "apiKey"),
          copyKeyFrom: textField(body, "copyKeyFrom"),
          activate: typeof body.activate === "boolean" ? body.activate : undefined,
        }));
      } else if (path === "/api/search/activate") {
        sendJson(res, 200, store.activateSearch(textField(body, "id")));
      } else if (path === "/api/search/delete") {
        sendJson(res, 200, store.deleteSearch(textField(body, "id")));
      } else if (path === "/api/search/clear-key") {
        sendJson(res, 200, store.clearSearchKey(textField(body, "id")));
      } else if (path === "/api/search/enabled") {
        sendJson(res, 200, store.setWebSearchEnabled(body.enabled !== false));
      } else {
        const state = store.searchState();
        if (path === "/api/search/test") {
          sendJson(res, 200, await testSearch(state.catalog, state.secrets, {
            id: textField(body, "id"),
            kind: textField(body, "kind"),
            baseUrl: textField(body, "baseUrl"),
            apiKey: textField(body, "apiKey"),
            keyless: body.keyless === true,
            query: textField(body, "query"),
          }));
        } else if (path === "/api/web/search") {
          sendJson(res, 200, await webSearch(state.catalog, state.secrets, { query: body.query, maxResults: body.maxResults }));
        } else {
          sendJson(res, 200, await fetchUrl(state.catalog, body.url));
        }
      }
      return true;
    }
    if (path.startsWith("/api/tts")) {
      if (path === "/api/tts") {
        const speed = typeof body.speed === "number" ? body.speed : undefined;
        sendJson(res, 200, store.saveTts({
          id: textField(body, "id"),
          name: textField(body, "name"),
          baseUrl: textField(body, "baseUrl"),
          model: textField(body, "model"),
          voice: textField(body, "voice"),
          speed,
          responseFormat: textField(body, "responseFormat"),
          apiKey: textField(body, "apiKey"),
          copyKeyFrom: textField(body, "copyKeyFrom"),
          activate: typeof body.activate === "boolean" ? body.activate : undefined,
        }));
      } else if (path === "/api/tts/activate") {
        sendJson(res, 200, store.activateTts(textField(body, "id")));
      } else if (path === "/api/tts/delete") {
        sendJson(res, 200, store.deleteTts(textField(body, "id")));
      } else if (path === "/api/tts/clear-key") {
        sendJson(res, 200, store.clearTtsKey(textField(body, "id")));
      } else if (path === "/api/tts/synthesize") {
        sendJson(
          res,
          200,
          await store.synthesizeTts({
            text: textField(body, "text"),
            providerId: textField(body, "providerId"),
          }),
        );
      } else {
        sendJson(res, 200, await store.testTts({
          id: textField(body, "id"),
          baseUrl: textField(body, "baseUrl"),
          model: textField(body, "model"),
          voice: textField(body, "voice"),
          speed: typeof body.speed === "number" ? body.speed : undefined,
          responseFormat: textField(body, "responseFormat"),
          apiKey: textField(body, "apiKey"),
        }));
      }
      return true;
    }
    const probe = {
      id: textField(body, "id"),
      baseUrl: textField(body, "baseUrl"),
      model: textField(body, "model"),
      apiKey: textField(body, "apiKey"),
    };
    if (path === "/api/models") {
      sendJson(res, 200, await store.listModels(probe));
      return true;
    }
    sendJson(res, 200, await store.testConnection(probe));
  } catch (error) {
    sendFailure(res, error, store);
  }
  return true;
}

function createMiddleware(
  store: ProviderStore,
  skillsDir: string,
  workspace: WorkspaceSession,
  configDir: string,
): Connect.NextHandleFunction {
  return (req, res, next) => {
    void handleApi(req, res, store, skillsDir, defaultUserSkillsDir(), workspace, configDir)
      .then((handled) => {
        if (!handled) next();
      })
      .catch((error: unknown) => {
        sendFailure(res, error, store);
      });
  };
}

export function deepseekPlugin(fileEnv: Record<string, string>, skillsDir = repoSkillsDir()): Plugin {
  const configDir = fileEnv.AWB_CONFIG_DIR?.trim() || defaultConfigDir();
  const store = createProviderStore(fileEnv, undefined, { dataDir: configDir });
  const workspace = new WorkspaceSession(fileEnv.AWB_WORKSPACE_DIR);
  return {
    name: "awb-deepseek",
    configureServer(server) {
      server.middlewares.use(createMiddleware(store, skillsDir, workspace, configDir));
    },
    configurePreviewServer(server) {
      server.middlewares.use(createMiddleware(store, skillsDir, workspace, configDir));
    },
  };
}
