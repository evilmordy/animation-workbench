import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { deepseekPlugin } from "./server/plugin";

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, root, "");
  return {
    plugins: [deepseekPlugin(env)],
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
    },
  };
});
