import type { IncomingMessage, ServerResponse } from "node:http";
import type { Connect, Plugin } from "vite";
import { AppError } from "../src/errors";
import { MISSING_API_KEY_MESSAGE } from "../src/messages";
import { DEEPSEEK_MODEL, generateFilm, parseGenerateRequest, resolveApiKey } from "./deepseek";

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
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

export async function handleApi(req: IncomingMessage, res: ServerResponse, key: string): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== "/api/status" && url.pathname !== "/api/generate") return false;

  if (url.pathname === "/api/status") {
    if (req.method !== "GET") {
      sendJson(res, 405, { message: "请求方法不对。", error: "method" });
      return true;
    }
    sendJson(res, 200, { hasApiKey: Boolean(key), model: DEEPSEEK_MODEL });
    return true;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { message: "请求方法不对。", error: "method" });
    return true;
  }
  if (!key) {
    sendJson(res, 400, { message: MISSING_API_KEY_MESSAGE, error: "missing_api_key" });
    return true;
  }

  let raw = "";
  try {
    raw = await readBody(req);
  } catch (error) {
    if (error instanceof AppError) {
      sendJson(res, error.status, { message: error.message, error: error.errorCode });
      return true;
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { message: "请求格式不对。", error: "bad_request" });
    return true;
  }

  try {
    const film = await generateFilm(key, parseGenerateRequest(parsed));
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
    });
  } catch (error) {
    if (error instanceof AppError) {
      sendJson(res, error.status, { message: error.message, error: error.errorCode });
      return true;
    }
    const message = error instanceof Error ? error.message : "unknown";
    console.error(key ? message.replaceAll(key, "…") : message);
    sendJson(res, 500, { message: "生成服务内部错误。", error: "internal" });
  }
  return true;
}

function createMiddleware(key: string): Connect.NextHandleFunction {
  return (req, res, next) => {
    void handleApi(req, res, key)
      .then((handled) => {
        if (!handled) next();
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : "unknown";
        console.error(key ? message.replaceAll(key, "…") : message);
        if (!res.headersSent) {
          sendJson(res, 500, { message: "生成服务内部错误。", error: "internal" });
        }
      });
  };
}

export function deepseekPlugin(fileEnv: Record<string, string>): Plugin {
  const key = resolveApiKey(fileEnv);
  return {
    name: "awb-deepseek",
    configureServer(server) {
      server.middlewares.use(createMiddleware(key));
    },
    configurePreviewServer(server) {
      server.middlewares.use(createMiddleware(key));
    },
  };
}
