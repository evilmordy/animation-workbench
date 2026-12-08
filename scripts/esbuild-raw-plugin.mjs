import fs from "node:fs/promises";
import path from "node:path";

/** Allow `import x from "...?raw"` the same way Vite does. */
export function rawPlugin() {
  return {
    name: "raw-imports",
    setup(build) {
      build.onResolve({ filter: /\?raw$/ }, async (args) => {
        const cleaned = args.path.replace(/\?raw$/, "");
        const result = await build.resolve(cleaned, {
          kind: args.kind,
          resolveDir: args.resolveDir,
          importer: args.importer,
        });
        if (result.errors.length > 0) return { errors: result.errors };
        return { path: result.path, namespace: "raw-file" };
      });
      build.onLoad({ filter: /.*/, namespace: "raw-file" }, async (args) => ({
        contents: await fs.readFile(args.path, "utf8"),
        loader: "text",
        watchFiles: [args.path],
      }));
    },
  };
}

export function withRaw(buildOptions) {
  return {
    ...buildOptions,
    plugins: [...(buildOptions.plugins ?? []), rawPlugin()],
  };
}
