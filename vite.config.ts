import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { deepseekPlugin } from "./server/plugin";

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(fileURLToPath(import.meta.url));

type EsbuildLike = {
  build: (options: {
    entryPoints: string[];
    bundle: boolean;
    format: "iife";
    platform: "browser";
    target: string;
    write: boolean;
    sourcemap: boolean | "inline";
    legalComments: "none";
    absWorkingDir: string;
    logLevel: "silent";
  }) => Promise<{ outputFiles?: Array<{ text: string }> }>;
};

function loadEsbuild(): EsbuildLike {
  const vitePkg = require.resolve("vite/package.json");
  return require(require.resolve("esbuild", { paths: [path.dirname(vitePkg)] })) as EsbuildLike;
}

async function bundlePreview(dev: boolean): Promise<string> {
  const esbuild = loadEsbuild();
  const result = await esbuild.build({
    entryPoints: [path.resolve(root, "src/preview.ts")],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    write: false,
    sourcemap: dev ? "inline" : false,
    legalComments: "none",
    absWorkingDir: root,
    logLevel: "silent",
  });
  return result.outputFiles?.[0]?.text ?? "";
}

function previewRuntimePlugin(): Plugin {
  return {
    name: "preview-runtime",
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url?.split("?")[0] !== "/preview-runtime.js") {
          next();
          return;
        }
        try {
          const code = await bundlePreview(true);
          res.setHeader("Content-Type", "text/javascript; charset=utf-8");
          res.setHeader("Cache-Control", "no-store");
          res.end(code);
        } catch (error) {
          res.statusCode = 500;
          res.end(error instanceof Error ? error.message : "预览脚本失败");
        }
      });
    },
    async generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "preview-runtime.js",
        source: await bundlePreview(false),
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, root, "");
  const tauriDev = Boolean(process.env.TAURI_ENV_PLATFORM);
  return {
    plugins: [previewRuntimePlugin(), deepseekPlugin(env, path.resolve(root, "skills"))],
    clearScreen: false,
    build: {
      rollupOptions: {
        input: {
          main: path.resolve(root, "index.html"),
          preview: path.resolve(root, "preview.html"),
        },
      },
    },
    server: {
      port: 5173,
      strictPort: tauriDev,
      host: tauriDev ? "127.0.0.1" : undefined,
      watch: {
        ignored: ["**/src-tauri/**"],
      },
    },
  };
});
