import path from "node:path";
import { build, type Plugin } from "vite";

/**
 * 预览 iframe 是 sandbox="allow-scripts"（无 allow-same-origin），源为 null。
 * 外链 <script type="module"> 按 CORS 模式请求，null 源拿不到 Allow-Origin 会被拦，预览就一直是黑的。
 * 所以把 preview 入口连同依赖打成一份 IIFE，内联进 preview.html，不再发外部脚本请求。
 */
export function inlinePreview(root: string): Plugin {
  let pending: Promise<string> | null = null;
  const bundle = () =>
    (pending ??= build({
      configFile: false,
      root,
      logLevel: "error",
      build: {
        write: false,
        minify: true,
        lib: { entry: path.resolve(root, "src/preview.ts"), formats: ["iife"], name: "awbPreview" },
      },
    }).then((result) => {
      const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) =>
        "output" in item ? item.output : [],
      );
      const chunk = outputs.find((item) => item.type === "chunk");
      if (!chunk || chunk.type !== "chunk") throw new Error("预览脚本打包失败");
      return chunk.code;
    }));
  return {
    name: "awb-inline-preview",
    handleHotUpdate() {
      pending = null;
    },
    transformIndexHtml: {
      order: "post",
      async handler(html, ctx) {
        if (path.basename(ctx.filename) !== "preview.html") return html;
        const code = (await bundle()).replace(/<\/script/gi, "<\\/script");
        return html
          .replace(/<script\b[^>]*\bsrc="[^"]*"[^>]*><\/script>\s*/g, "")
          .replace(/<link\b[^>]*\brel="modulepreload"[^>]*>\s*/g, "")
          .replace("</body>", () => `<script>\n${code}</script>\n  </body>`);
      },
    },
  };
}
