import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { deepseekPlugin } from "./server/plugin";
import { inlinePreview } from "./scripts/inline-preview";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, root, "");
  const tauriDev = Boolean(process.env.TAURI_ENV_PLATFORM);
  return {
    plugins: [deepseekPlugin(env, path.resolve(root, "skills")), inlinePreview(root)],
    clearScreen: false,
    build: {
      rollupOptions: {
        input: {
          main: path.resolve(root, "index.html"),
          preview: path.resolve(root, "preview.html"),
          capture: path.resolve(root, "capture.html"),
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
