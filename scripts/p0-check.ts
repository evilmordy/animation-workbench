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

console.log("p0-check ok");
