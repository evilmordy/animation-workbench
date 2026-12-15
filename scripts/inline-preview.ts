import path from "node:path";
import { build, type Plugin } from "vite";

/**
 * 预览 iframe 是 sandbox="allow-scripts"（无 allow-same-origin），源为 null。
 * 外链 <script type="module"> 按 CORS 模式请求，null 源拿不到 Allow-Origin 会被拦，预览就一直是黑的。
 * 所以把 preview 入口连同依赖打成一份 IIFE，内联进 preview.html，不再发外部脚本请求。
 */
export function inlinePreview(root: string): Plugin {
  const bundles = new Map<string, Promise<string>>();
  const bundle = (entry: string, name: string) => {
    let pending = bundles.get(entry);
    if (!pending) {
      pending = build({
      configFile: false,
      root,
      logLevel: "error",
      build: {
        write: false,
        minify: true,
        lib: { entry: path.resolve(root, entry), formats: ["iife"], name },
      },
    }).then((result) => {
      const outputs = (Array.isArray(result) ? result : [result]).flatMap((item) =>
        "output" in item ? item.output : [],
      );
      const chunk = outputs.find((item) => item.type === "chunk");
      if (!chunk || chunk.type !== "chunk") throw new Error("预览脚本打包失败");
      return chunk.code;
    });
      bundles.set(entry, pending);
    }
    return pending;
  };
  return {
    name: "awb-inline-preview",
    handleHotUpdate() {
      bundles.clear();
    },
    transformIndexHtml: {
      order: "post",
      async handler(html, ctx) {
        const page = path.basename(ctx.filename);
        if (page !== "preview.html" && page !== "capture.html") return html;
        const code = (await bundle(page === "capture.html" ? "src/capture.ts" : "src/preview.ts", "awbPreview")).replace(/<\/script/gi, "<\\/script");
        return html
          .replace(/<script\b[^>]*\bsrc="[^"]*"[^>]*><\/script>\s*/g, "")
          .replace(/<link\b[^>]*\brel="modulepreload"[^>]*>\s*/g, "")
          .replace("</body>", () => `<script>\n${code}</script>\n  </body>`);
      },
    },
  };
}
