// P0 回归：多幕撤销/重做快照、多幕断点/片段定位与写回、多幕复制代码、配音磁盘缓存。
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createCodeHistory,
  restoreProjectSnapshot,
  snapshotProject,
} from "../src/editor-state";
import {
  crossSceneClipMessage,
  formatMultiSceneCode,
  locateSceneForPoint,
  locateScenesForClip,
  replaceSceneCode,
} from "../src/scene-edit";
import { createDefaultProject } from "../src/model";
import { restoreProjectNarration, saveNarrationToDisk, ttsClipHash } from "../src/tts-narration";
import type { TtsProviderInfo } from "../src/api";
import { handleApi } from "../server/plugin";
import { createProviderStore } from "../server/provider-store";
import { WorkspaceSession } from "../server/workspace";
import { loadTtsCacheClips, saveTtsCacheClip } from "../server/tts-cache";
import type { Project, ProjectScene, SubtitleLine } from "../src/types";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error("p0-check failed: " + message);
}

const sceneCode = (label: string) =>
  'const root = document.querySelector("#stage");\n// ' + label + "\n";

function multiProject(): Project {
  const scenes: ProjectScene[] = [
    { id: "scene-1", title: "引入", durationMs: 10_000, code: sceneCode("s1") },
    { id: "scene-2", title: "展开", durationMs: 8_000, code: sceneCode("s2") },
    { id: "scene-3", title: "收尾", durationMs: 6_000, code: sceneCode("s3") },
  ];
  const subtitles: SubtitleLine[] = [
    { id: "sub-1", sceneId: "scene-1", startMs: 120, endMs: 2_000, text: "第一句" },
    { id: "sub-2", sceneId: "scene-2", startMs: 10_120, endMs: 12_000, text: "第二句" },
  ];
  return {
    ...createDefaultProject(),
    code: "",
    durationMs: 24_000,
    scenes,
    subtitles,
    cues: scenes.map((scene, i) => ({ id: "cue-" + i, timeMs: [0, 10_000, 18_000][i]!, title: scene.title })),
  };
}

// ---- P0-1 多幕撤销 / 重做 ----
{
  const history = createCodeHistory();
  const before = multiProject();
  history.push(snapshotProject(before));
  // 模拟一次生成 / 局部修改 / 字幕修改之后的状态
  let after = replaceSceneCode(before, "scene-2", sceneCode("s2-edited"));
  after = { ...after, subtitles: [{ ...after.subtitles![0]!, text: "改过的第一句" }], durationMs: 26_000 };
  after.scenes![2]!.durationMs = 8_000;

  const undone = history.undo(snapshotProject(after));
  assert(undone, "undo returns snapshot");
  const restored = restoreProjectSnapshot(after, undone);
  assert(restored.scenes?.length === 3, "undo restores scenes");
  assert(restored.scenes![1]!.code === sceneCode("s2"), "undo restores scene code");
  assert(restored.scenes![2]!.durationMs === 6_000, "undo restores scene durations");
  assert(restored.subtitles?.length === 2 && restored.subtitles[0]!.text === "第一句", "undo restores subtitles");
  assert(restored.durationMs === 24_000, "undo restores durationMs");
  assert(restored.cues.length === 3, "undo restores cues");
  assert(history.canRedo(), "redo available after undo");

  const redone = history.redo(snapshotProject(restored));
  assert(redone, "redo returns snapshot");
  const again = restoreProjectSnapshot(restored, redone);
  assert(again.scenes![1]!.code === sceneCode("s2-edited"), "redo restores edited scene code");
  assert(again.subtitles![0]!.text === "改过的第一句" && again.durationMs === 26_000, "redo restores subtitles and duration");

  // 深拷贝：改动原对象不影响栈里的快照
  const src = multiProject();
  const h2 = createCodeHistory();
  h2.push(snapshotProject(src));
  src.scenes![0]!.code = "mutated";
  src.subtitles![0]!.text = "mutated";
  const snap = h2.undo()!;
  assert(snap.scenes![0]!.code === sceneCode("s1") && snap.subtitles![0]!.text === "第一句", "snapshot deep clones scenes/subtitles");

  // 从多幕撤销回单文件项目时清掉 scenes
  const single = { ...createDefaultProject(), code: sceneCode("single") };
  const back = restoreProjectSnapshot(multiProject(), snapshotProject(single));
  assert(!back.scenes && !back.subtitles && back.code === sceneCode("single"), "undo back to single-file drops scenes");
}

// ---- P0-2 多幕断点 / 片段定位 ----
{
  const scenes = multiProject().scenes!;
  const p1 = locateSceneForPoint(scenes, 4_000)!;
  assert(p1.index === 0 && p1.localMs === 4_000, "point in scene 1");
  const p2 = locateSceneForPoint(scenes, 13_500)!;
  assert(p2.index === 1 && p2.localMs === 3_500 && p2.scene.id === "scene-2", "point in scene 2 -> local time");
  const boundary = locateSceneForPoint(scenes, 10_000)!;
  assert(boundary.index === 1 && boundary.localMs === 0, "point on boundary belongs to next scene");
  const tail = locateSceneForPoint(scenes, 24_000)!;
  assert(tail.index === 2 && tail.localMs === 6_000, "point at film end belongs to last scene");

  const c1 = locateScenesForClip(scenes, 11_000, 15_000)!;
  assert(c1.kind === "single" && c1.span.index === 1 && c1.localStartMs === 1_000 && c1.localEndMs === 5_000, "clip inside scene 2 -> local window");
  const cEnd = locateScenesForClip(scenes, 10_000, 18_000)!;
  assert(cEnd.kind === "single" && cEnd.span.index === 1 && cEnd.localStartMs === 0 && cEnd.localEndMs === 8_000, "clip ending at scene end stays in that scene");
  const cross = locateScenesForClip(scenes, 9_000, 12_000)!;
  assert(cross.kind === "cross" && cross.spans.length === 2, "clip crossing boundary rejected");
  if (cross.kind === "cross") {
    const msg = crossSceneClipMessage(cross.spans);
    assert(msg.includes("第 1 幕") && msg.includes("第 2 幕") && msg.includes("跨越"), "cross-scene message names scenes");
  }
  const crossAll = locateScenesForClip(scenes, 1_000, 23_000)!;
  assert(crossAll.kind === "cross" && crossAll.spans.length === 3, "clip spanning three scenes");

  const base = multiProject();
  const written = replaceSceneCode(base, "scene-2", sceneCode("new"));
  assert(written.scenes![1]!.code === sceneCode("new"), "write-back updates target scene");
  assert(written.scenes![0]!.code === sceneCode("s1") && written.scenes![2]!.code === sceneCode("s3"), "write-back leaves other scenes");
  assert(written.code === base.code && written.subtitles === base.subtitles && written.durationMs === base.durationMs, "write-back leaves code/subtitles/duration");
}

// ---- P0-3 多幕复制代码 ----
{
  const text = formatMultiSceneCode(multiProject().scenes!);
  assert(text.includes("// === 第 1 幕：引入 (0s - 10s) ==="), "copy header scene 1");
  assert(text.includes("// === 第 2 幕：展开 (10s - 18s) ==="), "copy header scene 2");
  assert(text.includes("// === 第 3 幕：收尾 (18s - 24s) ==="), "copy header scene 3");
  assert(text.indexOf("// s1") < text.indexOf("// s2") && text.indexOf("// s2") < text.indexOf("// s3"), "copy keeps scene order");
}

// ---- P0-4 配音磁盘缓存（Node 开发服务器） ----
function mockResponse() {
  return {
    statusCode: 0,
    body: "",
    setHeader() {},
    end(payload: string) {
      this.body = payload;
    },
  };
}
function mockRequest(method: string, url: string, body = ""): IncomingMessage {
  const stream = Readable.from(body ? [Buffer.from(body)] : []) as IncomingMessage;
  stream.method = method;
  stream.url = url;
  return stream;
}

const wavBytes = Buffer.from("RIFF0000WAVEfmt fake-audio");
const provider: TtsProviderInfo = {
  id: "tts-1",
  name: "测试",
  baseUrl: "https://tts.example/v1",
  model: "m",
  voice: "v",
  speed: 1,
  responseFormat: "wav",
  hasKey: true,
  local: false,
};

{
  const dir = mkdtempSync(path.join(tmpdir(), "awb-p0-tts-"));
  try {
    const hash = "c".repeat(64);
    saveTtsCacheClip(dir, { hash, format: "wav", mimeType: "audio/wav", durationMs: 1500, audioBase64: wavBytes.toString("base64") });
    assert(existsSync(path.join(dir, ".tts-cache", hash + ".wav")), "clip written to .tts-cache");
    const manifest = JSON.parse(readFileSync(path.join(dir, ".tts-cache", "manifest.json"), "utf8")) as { clips: Record<string, { durationMs: number }> };
    assert(manifest.clips[hash]?.durationMs === 1500, "manifest records clip");
    const loaded = loadTtsCacheClips(dir, { hashes: [hash, "d".repeat(64)] });
    assert(loaded.clips.length === 1 && loaded.clips[0]!.audioBase64 === wavBytes.toString("base64"), "load returns cached clip");
    for (const bad of ["../x", "..", "C".repeat(64), "abc", "a/b"]) {
      let threw = false;
      try {
        saveTtsCacheClip(dir, { hash: bad, format: "wav", audioBase64: "AAAA" });
      } catch {
        threw = true;
      }
      assert(threw, "rejects bad hash " + bad);
    }
    assert(loadTtsCacheClips(dir, { hashes: ["../../etc/passwd"] }).clips.length === 0, "load ignores traversal hash");

    // HTTP 路由：保存到工作区目录，再读回
    const ws = new WorkspaceSession(dir);
    const store = createProviderStore({});
    const httpHash = "e".repeat(64);
    const saveRes = mockResponse();
    const saved = await handleApi(
      mockRequest("POST", "/api/tts-cache/save", JSON.stringify({ hash: httpHash, format: "wav", mimeType: "audio/wav", durationMs: 900, audioBase64: wavBytes.toString("base64") })),
      saveRes as unknown as ServerResponse,
      store,
      undefined,
      null,
      ws,
      dir,
    );
    assert(saved && saveRes.statusCode === 200, "http save ok: " + saveRes.body);
    const loadRes = mockResponse();
    await handleApi(
      mockRequest("POST", "/api/tts-cache/load", JSON.stringify({ hashes: [httpHash] })),
      loadRes as unknown as ServerResponse,
      store,
      undefined,
      null,
      ws,
      dir,
    );
    const loadBody = JSON.parse(loadRes.body) as { clips: Array<{ hash: string }> };
    assert(loadRes.statusCode === 200 && loadBody.clips.length === 1 && loadBody.clips[0]!.hash === httpHash, "http load ok");

    // 前端恢复：模拟「刷新页面后」从磁盘按字幕文本取回配音，不调用 TTS 合成接口
    const project = multiProject();
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      const res = mockResponse();
      await handleApi(mockRequest(init?.method ?? "GET", url, String(init?.body ?? "")), res as unknown as ServerResponse, store, undefined, null, ws, dir);
      return new Response(res.body, { status: res.statusCode });
    }) as typeof fetch;
    try {
      await saveNarrationToDisk(provider, [
        { id: "sub-1", text: "第一句", startMs: 120, endMs: 1620, durationMs: 1500, format: "wav", mimeType: "audio/wav", audioBase64: wavBytes.toString("base64") },
      ]);
      const h1 = await ttsClipHash(provider, "第一句");
      assert(existsSync(path.join(dir, ".tts-cache", h1 + ".wav")), "frontend save writes hashed clip");
      const restored = await restoreProjectNarration(project, provider);
      assert(restored.length === 1 && restored[0]!.id === "sub-1", "reload hydrates matching subtitle clip");
      assert(restored[0]!.startMs === 120 && restored[0]!.durationMs === 1500, "hydrated clip keeps aligned timing");
      assert(restored[0]!.audioBase64 === wavBytes.toString("base64"), "hydrated clip carries audio");
      const other = await restoreProjectNarration(project, { ...provider, voice: "other" });
      assert(other.length === 0, "different TTS voice does not reuse cache");
      assert(calls.every((url) => url.startsWith("/api/tts-cache/")), "hydration never calls TTS synthesis: " + calls.join(","));
    } finally {
      globalThis.fetch = realFetch;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- 桌面端回归：load_tts_cache 返回结构必须是 { clips } ----
{
  const commandsRs = readFileSync(path.join(process.cwd(), "src-tauri/src/commands.rs"), "utf8");
  const loadFn = commandsRs.slice(commandsRs.indexOf("pub fn load_tts_cache("));
  const signature = loadFn.slice(0, loadFn.indexOf("{"));
  assert(signature.includes("Result<crate::tts_cache::TtsCacheLoadResponse, CommandError>"), "Rust load_tts_cache returns { clips } response: " + signature);
  assert(!signature.includes("Vec<"), "Rust load_tts_cache must not return a bare array");

  const dir = mkdtempSync(path.join(tmpdir(), "awb-p0-desktop-tts-"));
  const g = globalThis as Record<string, unknown>;
  const hadWindow = "window" in g;
  const prevWindow = g.window;
  const prevTauri = g.isTauri;
  try {
    const project = multiProject();
    const hashes = await Promise.all((project.subtitles ?? []).map((line) => ttsClipHash(provider, line.text)));
    for (const hash of hashes) {
      saveTtsCacheClip(dir, { hash, format: "wav", mimeType: "audio/wav", durationMs: 1500, audioBase64: wavBytes.toString("base64") });
    }
    const diskResponse = loadTtsCacheClips(dir, { hashes });
    assert(!Array.isArray(diskResponse) && Array.isArray(diskResponse.clips) && diskResponse.clips.length === 2, "dev server load shape is { clips }");

    const invoked: string[] = [];
    let responseShape: "object" | "array" = "object";
    g.isTauri = true;
    g.window = {
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args: { input: { hashes: string[] } }) => {
          invoked.push(cmd);
          assert(cmd === "load_tts_cache", "desktop restore only calls load_tts_cache, got " + cmd);
          const loaded = loadTtsCacheClips(dir, { hashes: args.input.hashes });
          // 模拟 IPC 序列化
          const json = JSON.parse(JSON.stringify(loaded)) as { clips: unknown[] };
          return responseShape === "object" ? json : json.clips;
        },
      },
    };
    const restored = await restoreProjectNarration(project, provider);
    assert(restored.length === 2 && restored[0]!.id === "sub-1" && restored[1]!.id === "sub-2", "desktop restart restores both cached clips from { clips }");
    assert(restored.every((clip) => clip.audioBase64 === wavBytes.toString("base64")), "desktop restored clips carry audio");
    responseShape = "array";
    const legacy = await restoreProjectNarration(project, provider);
    assert(legacy.length === 2, "desktop restore also tolerates legacy bare-array response");
    assert(invoked.length === 2, "one load_tts_cache call per restore");
  } finally {
    if (hadWindow) g.window = prevWindow; else delete g.window;
    if (prevTauri === undefined) delete g.isTauri; else g.isTauri = prevTauri;
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---- 桌面端回归：CSP 允许 blob: Worker，Worker 失败时编码器退回主线程 ----
{
  const conf = JSON.parse(readFileSync(path.join(process.cwd(), "src-tauri/tauri.conf.json"), "utf8")) as { app: { security: { csp: string } } };
  const csp = conf.app.security.csp;
  const directive = (name: string) => csp.split(";").map((d) => d.trim()).find((d) => d.split(/\s+/)[0] === name) ?? "";
  assert(directive("worker-src").split(/\s+/).includes("blob:"), "CSP worker-src allows blob: workers: " + csp);
  assert(directive("script-src").split(/\s+/).includes("blob:"), "CSP script-src allows blob: worker scripts: " + csp);

  const { FrameEncoderPool } = await import("../src/frame-encoder");
  type Mode = "ok" | "async-error" | "throw" | "probe-fail" | "frame-error";
  const g = globalThis as Record<string, unknown>;
  const saved = { Worker: g.Worker, OffscreenCanvas: g.OffscreenCanvas, createImageBitmap: g.createImageBitmap, document: g.document };

  class FakeBitmap {
    closed = false;
    constructor(public width: number, public height: number, public label: string) {}
    close() { this.closed = true; }
  }
  const fakeCanvas = (label: string) => ({
    width: 4,
    height: 2,
    label,
    toDataURL: (mime: string) => "data:" + mime + ";base64,MAIN-" + label,
  }) as unknown as HTMLCanvasElement;

  function install(mode: Mode) {
    const stats = { created: 0, terminated: 0, frames: 0 };
    class FakeWorker {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      constructor() {
        stats.created += 1;
        if (mode === "throw") throw new Error("blocked");
        if (mode === "async-error") setTimeout(() => this.onerror?.({ message: "Refused to create a worker from 'blob:...'" }), 0);
      }
      postMessage(data: { probe?: boolean; id?: number; bitmap?: FakeBitmap }) {
        setTimeout(() => {
          if (data.probe) {
            this.onmessage?.({ data: { probe: true, ok: mode !== "probe-fail" } });
            return;
          }
          stats.frames += 1;
          if (mode === "frame-error") this.onmessage?.({ data: { id: data.id, error: "OffscreenCanvas unsupported" } });
          else this.onmessage?.({ data: { id: data.id, dataUrl: "data:image/jpeg;base64,WORKER-" + data.bitmap?.label } });
        }, 0);
      }
      terminate() { stats.terminated += 1; }
    }
    g.Worker = FakeWorker;
    g.OffscreenCanvas = class {};
    g.createImageBitmap = async (canvas: { width: number; height: number; label: string }) => new FakeBitmap(canvas.width, canvas.height, canvas.label);
    g.document = {
      createElement: () => {
        const c = { width: 0, height: 0, drawn: "", getContext: () => ({ drawImage: (b: FakeBitmap) => { c.drawn = b.label; } }), toDataURL: (mime: string) => "data:" + mime + ";base64,FALLBACK-" + c.drawn };
        return c;
      },
    };
    return stats;
  }

  async function encodeTwo(pool: InstanceType<typeof FrameEncoderPool>) {
    const a = await pool.snapshotAndEnqueue(fakeCanvas("A"), "jpeg");
    const b = await pool.snapshotAndEnqueue(fakeCanvas("B"), "jpeg");
    return Promise.all([a, b]);
  }

  try {
    {
      const stats = install("ok");
      const pool = new FrameEncoderPool();
      const out = await encodeTwo(pool);
      assert(out.every((url) => url.includes("WORKER-")) && stats.frames === 2, "healthy worker path encodes in workers: " + out.join(","));
      assert(!pool.usingMainThread, "healthy worker path stays on workers");
      pool.dispose();
    }
    for (const mode of ["async-error", "throw", "probe-fail"] as Mode[]) {
      const stats = install(mode);
      const pool = new FrameEncoderPool();
      const out = await encodeTwo(pool);
      assert(out[0] === "data:image/jpeg;base64,MAIN-A" && out[1] === "data:image/jpeg;base64,MAIN-B", mode + ": falls back to main-thread canvas encoding: " + out.join(","));
      assert(pool.usingMainThread && stats.frames === 0, mode + ": no frames dispatched to broken workers");
      pool.dispose();
    }
    {
      install("frame-error");
      const pool = new FrameEncoderPool();
      const out = await encodeTwo(pool);
      assert(out[0] === "data:image/jpeg;base64,FALLBACK-A" && out[1] === "data:image/jpeg;base64,FALLBACK-B", "worker frame error falls back using kept bitmap: " + out.join(","));
      pool.dispose();
    }
    {
      // 没有 Worker 的环境直接主线程编码
      install("ok");
      g.Worker = undefined;
      const pool = new FrameEncoderPool();
      const out = await encodeTwo(pool);
      assert(out[0] === "data:image/jpeg;base64,MAIN-A", "no Worker support uses main thread");
      pool.dispose();
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete g[key]; else g[key] = value;
    }
  }
}

// ---- 桌面端回归：style-src 不被 Tauri 自动注入 hash 覆盖，预览字幕与开关正常 ----
{
  const conf = JSON.parse(readFileSync(path.join(process.cwd(), "src-tauri/tauri.conf.json"), "utf8")) as {
    app: { security: { csp: string; dangerousDisableAssetCspModification?: string[] | boolean } };
  };
  const csp = conf.app.security.csp;
  const styleDirective = csp.split(";").map((d) => d.trim()).find((d) => d.split(/\s+/)[0] === "style-src") ?? "";
  assert(styleDirective.split(/\s+/).includes("'unsafe-inline'"), "CSP style-src includes 'unsafe-inline': " + csp);
  const disabled = conf.app.security.dangerousDisableAssetCspModification;
  assert(
    Array.isArray(disabled) && disabled.includes("style-src") && !disabled.includes("script-src"),
    "Tauri must disable asset CSP hash injection for style-src only so Shadow DOM <style> works: " + JSON.stringify(disabled),
  );

  const { getActiveSubtitle } = await import("../src/subtitles");
  const { setShowSubtitles } = await import("../src/model");
  const proj = multiProject();
  assert(getActiveSubtitle(proj.subtitles, 800)?.text === "第一句", "subtitle cue 1 active at 800ms");
  assert(getActiveSubtitle(proj.subtitles, 10_800)?.text === "第二句", "subtitle cue 2 active at 10800ms");
  assert(getActiveSubtitle(proj.subtitles, 5_000) === null, "no subtitle active in gap at 5000ms");
  const hidden = setShowSubtitles(proj, false);
  assert(hidden.showSubtitles === false, "subtitle toggle OFF sets showSubtitles=false");
  const shown = setShowSubtitles(hidden, true);
  assert(shown.showSubtitles === true, "subtitle toggle ON restores showSubtitles=true");
}

// ---- 桌面端回归：原生弹窗不使用 blocking_* 阻塞 Tokio 线程 ----
{
  const commandsRs = readFileSync(path.join(process.cwd(), "src-tauri/src/commands.rs"), "utf8");
  assert(!commandsRs.includes("blocking_pick_folder"), "commands.rs must not call blocking_pick_folder");
  assert(!commandsRs.includes("blocking_pick_file"), "commands.rs must not call blocking_pick_file");
  assert(!commandsRs.includes("blocking_save_file"), "commands.rs must not call blocking_save_file");
  assert(commandsRs.includes("acquire_dialog"), "commands.rs must guard native dialogs against re-entrancy");
}

// ---- 跨平台回归：CSP media-src 放行 data: / blob: 音频（macOS WKWebView & Windows WebView2） ----
{
  const conf = JSON.parse(readFileSync(path.join(process.cwd(), "src-tauri/tauri.conf.json"), "utf8")) as {
    app: { security: { csp: string } };
  };
  const csp = conf.app.security.csp;
  const mediaDirective = csp.split(";").map((d) => d.trim()).find((d) => d.split(/\s+/)[0] === "media-src") ?? "";
  const tokens = mediaDirective.split(/\s+/);
  assert(tokens.includes("'self'") && tokens.includes("data:") && tokens.includes("blob:"), "CSP media-src must allow 'self', data:, and blob:: " + csp);
}

// ---- 跨平台回归：mp4.rs 不使用 ffmpeg 9.x 移除的 -filter_complex_script ----
{
  const mp4Rs = readFileSync(path.join(process.cwd(), "src-tauri/src/mp4.rs"), "utf8");
  assert(!mp4Rs.includes("-filter_complex_script"), "mp4.rs must not emit -filter_complex_script");
  assert(mp4Rs.includes("\"-filter_complex\""), "mp4.rs must use standard -filter_complex");
}

// ---- 跨平台回归：桌面端原生剪贴板与原生 SRT 导出命令 + 启动恢复刷新侧栏 ----
{
  const commandsRs = readFileSync(path.join(process.cwd(), "src-tauri/src/commands.rs"), "utf8");
  assert(commandsRs.includes("pub async fn export_subtitles_srt("), "commands.rs must define export_subtitles_srt");
  assert(commandsRs.includes("pub fn write_clipboard("), "commands.rs must define write_clipboard");
  const mainSrc = readFileSync(path.join(process.cwd(), "src/main.ts"), "utf8");
  const bootIdx = mainSrc.indexOf("const restored = await restoreLastWorkspace();");
  assert(bootIdx !== -1, "main.ts must restore last workspace on boot");
  const bootSlice = mainSrc.slice(bootIdx, bootIdx + 1200);
  assert(bootSlice.includes("workspace.refreshBrowser()"), "startup workspace restore must refresh file sidebar");
}

// ---- 跨平台回归：多幕定稿兜底不允许把未完成幕写成 code: "" ----
{
  const { assembleCommittedScenes } = await import("../src/agent");
  const plan = {
    totalDurationMs: 6000,
    scenes: [
      { id: "s1", title: "第一幕", durationMs: 3000, summary: "a" },
      { id: "s2", title: "第二幕", durationMs: 3000, summary: "b" },
    ],
    cues: [],
    subtitles: [],
  };
  const partial = new Map([
    ["s1", { id: "s1", title: "第一幕", durationMs: 3000, code: "return { render() {} };" }],
  ]);
  const resPartial = assembleCommittedScenes(plan, partial);
  assert(!resPartial.ok && resPartial.missingIds.join(",") === "s2", "incomplete multi-scene commit must reject missing s2");

  const emptyCode = new Map([
    ["s1", { id: "s1", title: "第一幕", durationMs: 3000, code: "return { render() {} };" }],
    ["s2", { id: "s2", title: "第二幕", durationMs: 3000, code: "   " }],
  ]);
  const resEmpty = assembleCommittedScenes(plan, emptyCode);
  assert(!resEmpty.ok && resEmpty.missingIds.join(",") === "s2", "multi-scene commit must reject blank scene code");

  const full = new Map([
    ["s1", { id: "s1", title: "第一幕", durationMs: 3000, code: "return { render() {} };" }],
    ["s2", { id: "s2", title: "第二幕", durationMs: 3000, code: "return { render() {} };" }],
  ]);
  const resFull = assembleCommittedScenes(plan, full);
  assert(resFull.ok && resFull.scenes.length === 2, "complete multi-scene commit succeeds");
}


// 回归：MP4 1920×1080 光栅化 SVG 必须使用 1:1 viewBox + CSS transform:scale(2)，防止 WebKitGTK / WKWebView 下画面挤在左上角
{
  const { buildRasterSvg } = await import("../src/frame-encoder");
  const sample = '<div xmlns="http://www.w3.org/1999/xhtml">ok</div>';
  const svg2x = buildRasterSvg(sample, 2, 960, 540);
  assert(svg2x.includes('width="1920" height="1080" viewBox="0 0 1920 1080"'), "2x SVG must match output pixel viewBox");
  assert(svg2x.includes('<foreignObject width="1920" height="1080">'), "2x foreignObject must span full 1920x1080");
  assert(svg2x.includes("transform:scale(2);transform-origin:0 0"), "2x wrapper must scale stage via CSS transform");
  assert(!svg2x.includes('viewBox="0 0 960 540"'), "2x SVG must not rely on viewBox scaling of foreignObject");

  const svg1x = buildRasterSvg(sample, 1, 960, 540);
  assert(svg1x.includes('width="960" height="540" viewBox="0 0 960 540"'), "1x SVG keeps 960x540 viewBox");
  assert(!svg1x.includes("transform:scale("), "1x SVG does not wrap unnecessary scale transform");
}

// 回归：seek 时不能静音回调（muteCallbacks=false），确保 anime.js onUpdate 驱动的动态 SVG/数值更新生效
{
  const { runFilm } = await import("../src/stage-runtime");
  const { buildFilmHtml } = await import("../src/export");
  let updates = 0;
  let lastVal = -1;
  const fakeRoot = { record(v: number) { updates += 1; lastVal = v; } } as unknown as HTMLElement;
  const film = runFilm(
    fakeRoot,
    2000,
    `
      const tl = createTimeline({ autoplay: false });
      const st = { v: 0 };
      tl.add(st, { v: [0, 100], duration: 1000, ease: "linear", onUpdate: () => root.record(st.v) }, 0);
      return tl;
    `,
  );
  film.seek(500);
  assert(updates > 0 && Math.abs(lastVal - 50) < 1, `runFilm.seek must trigger onUpdate (updates=${updates}, lastVal=${lastVal})`);
  film.dispose();

  const html = buildFilmHtml({
    version: 2,
    durationMs: 1000,
    durationAuto: false,
    prompt: "",
    code: "return createTimeline({ autoplay: false });",
    cues: [],
    breakpoints: [],
    clips: [],
    skills: [],
  });
  assert(html.includes("item.seek(time, false)"), "exported HTML must seek with muteCallbacks=false");
  assert(!html.includes("item.seek(time, true)"), "exported HTML must not mute anime.js callbacks on seek");
}

console.log("p0-check ok");
