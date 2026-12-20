import { readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { handleApi } from "../server/plugin";
import { createProviderStore, type FetchLike } from "../server/provider-store";
import { completeTurn, parseTurnRequest } from "../server/deepseek";
import {
  LEGACY_ACCOUNT,
  PRESET_ID,
  ProviderError,
  accountFor,
  accountsFor,
  activateProvider,
  activeGate,
  clearFromEngine,
  defaultEngine,
  deleteFromEngine,
  interpretModels,
  interpretTest,
  buildChatBody,
  parseReasoningEffort,
  normalizeBaseUrl,
  presetBaseUrl,
  probeTarget,
  resolveSecret,
  saveProvider,
  scrubText,
  toPublic,
  type Engine,
} from "../src/providers";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertNoSecret(value: unknown, secret: string, label: string) {
  assert(!JSON.stringify(value).includes(secret), `${label} leaked`);
}

const SECRET = "sk-provider-secret-value";
const LEGACY = "sk-legacy-keyring-value";
const ENV_KEY = "sk-env-fallback-value";

const expectedBase = "https://api.deepseek.com/v1";
const cases: Array<[string, string, boolean]> = [
  ["https://api.deepseek.com", expectedBase, false],
  ["https://api.deepseek.com/", expectedBase, false],
  ["https://api.deepseek.com/v1", expectedBase, false],
  ["https://api.deepseek.com/v1/", expectedBase, false],
  ["https://api.deepseek.com/v1/v1", expectedBase, false],
  ["https://api.deepseek.com//v1/", expectedBase, false],
  ["https://api.deepseek.com/v1/chat/completions", expectedBase, false],
  ["https://api.deepseek.com/chat/completions", expectedBase, false],
  ["https://api.deepseek.com/v1/models", expectedBase, false],
  ["HTTPS://API.DEEPSEEK.COM/V1", expectedBase, false],
  ["https://openrouter.ai/api/v1/", "https://openrouter.ai/api/v1", false],
  ["http://localhost:11434/v1", "http://localhost:11434/v1", true],
  ["http://127.0.0.1:11434", "http://127.0.0.1:11434/v1", true],
  ["http://[::1]:11434/v1/", "http://[::1]:11434/v1", true],
];

for (const [input, base, local] of cases) {
  const normalized = normalizeBaseUrl(input);
  assert(normalized.baseUrl === base, `base ${input}`);
  assert(normalized.chatUrl === `${base}/chat/completions`, `chat ${input}`);
  assert(normalized.modelsUrl === `${base}/models`, `models ${input}`);
  assert(!normalized.chatUrl.includes("/v1/v1"), `doubled v1 ${input}`);
  assert(!normalized.chatUrl.replace(/^https?:\/\//, "").includes("//"), `double slash ${input}`);
  assert(normalized.local === local, `local ${input}`);
}

assert(normalizeBaseUrl("https://api.deepseek.com").thinking, "deepseek thinking");
assert(!normalizeBaseUrl("https://openrouter.ai/api/v1").thinking, "other thinking");
assert(presetBaseUrl() === expectedBase, "preset base");

const generateBody = buildChatBody("deepseek-flash", [{ role: "user", content: "hi" }], true);
assert((generateBody.thinking as { type?: string } | undefined)?.type === "enabled", "generate thinking on");
assert(generateBody.reasoning_effort === "high", "generate default effort high");
assert(!("max_tokens" in generateBody), "generate has no output cap");
const probeBody = buildChatBody("deepseek-flash", [{ role: "user", content: "ping" }], true, 1);
assert((probeBody.thinking as { type?: string } | undefined)?.type === "disabled", "probe thinking off");
assert(probeBody.max_tokens === 1, "probe max_tokens 1");
const plainBody = buildChatBody("other-model", [{ role: "user", content: "hi" }], false);
assert(!("thinking" in plainBody) && plainBody.reasoning_effort === "high" && !("max_tokens" in plainBody), "plain provider body");

// 思考强度五档：off 关思考；low/medium/high/max 原样透传 reasoning_effort。
const msgs = [{ role: "user", content: "hi" }];
const thinkType = (body: Record<string, unknown>) => (body.thinking as { type?: string } | undefined)?.type;
for (const level of ["low", "medium", "high", "max"] as const) {
  const on = buildChatBody("deepseek-flash", msgs, true, undefined, level);
  assert(thinkType(on) === "enabled" && on.reasoning_effort === level && !("max_tokens" in on), `thinking provider effort ${level}`);
  const plain = buildChatBody("other-model", msgs, false, undefined, level);
  assert(!("thinking" in plain) && plain.reasoning_effort === level, `plain provider effort ${level}`);
}
const offThink = buildChatBody("deepseek-flash", msgs, true, undefined, "off");
assert(thinkType(offThink) === "disabled" && !("reasoning_effort" in offThink), "thinking provider effort off");
const offPlain = buildChatBody("other-model", msgs, false, undefined, "off");
assert(!("thinking" in offPlain) && !("reasoning_effort" in offPlain), "plain provider effort off");
const probeLow = buildChatBody("deepseek-flash", msgs, true, 1, "low");
assert(thinkType(probeLow) === "disabled" && !("reasoning_effort" in probeLow), "probe ignores effort");
assert(parseReasoningEffort("low") === "low" && parseReasoningEffort("off") === "off", "parse effort keeps valid");
assert(parseReasoningEffort("ultra") === "high" && parseReasoningEffort(undefined) === "high", "parse effort falls back to high");
assert(parseTurnRequest({ messages: [{ role: "user", content: "hi" }], tools: true, reasoningEffort: "max" }).reasoningEffort === "max", "turn request carries effort");
assert(parseTurnRequest({ messages: [{ role: "user", content: "hi" }] }).reasoningEffort === "high", "turn request defaults effort");

for (const input of ["ftp://example.com/v1", "file:///tmp/x", "javascript:alert(1)", "http://", "not a url", ""]) {
  let rejected = false;
  try {
    normalizeBaseUrl(input);
  } catch (error) {
    rejected = error instanceof ProviderError && !error.message.includes("sk-");
  }
  assert(rejected, `reject ${input || "empty"}`);
}

let credentialRejected = false;
try {
  normalizeBaseUrl(`https://user:${SECRET}@example.com/v1`);
} catch (error) {
  credentialRejected = error instanceof ProviderError && !error.message.includes(SECRET) && !String(error).includes(SECRET);
}
assert(credentialRejected, "reject credential url without echoing the secret");

let engine = defaultEngine();
assert(engine.catalog.providers[0]?.model === "deepseek-flash", "default model");
assert(resolveSecret(PRESET_ID, { [LEGACY_ACCOUNT]: `  ${LEGACY}  ` }, ENV_KEY) === LEGACY, "legacy wins over env");
assert(resolveSecret(PRESET_ID, { [accountFor(PRESET_ID)]: SECRET, [LEGACY_ACCOUNT]: LEGACY }, ENV_KEY) === SECRET, "own key wins");
assert(resolveSecret(PRESET_ID, {}, `  ${ENV_KEY}  `) === ENV_KEY, "env fallback");
assert(resolveSecret("pabc", {}, ENV_KEY) === "", "env does not leak to other providers");

const legacyEngine: Engine = { ...defaultEngine(), secrets: { [LEGACY_ACCOUNT]: LEGACY } };
const legacyView = toPublic(legacyEngine, "");
assert(legacyView.providers[0]?.hasKey === true, "legacy hasKey");
assertNoSecret(legacyView, LEGACY, "legacy view");
const envView = toPublic(defaultEngine(), ENV_KEY);
assert(envView.providers[0]?.hasKey === true, "env hasKey");
assertNoSecret(envView, ENV_KEY, "env view");
assert(!activeGate(envView).ready && activeGate(envView).label === "", "env does not activate deepseek on first start");
assert(!activeGate(toPublic(defaultEngine(), "")).ready, "empty gate");

engine = saveProvider(engine, { name: "  硅基流动  ", baseUrl: "https://api.siliconflow.cn/v1/", model: "Qwen/Qwen2.5", apiKey: SECRET }, "p1111111111111111");
const saved = engine.catalog.providers.find((provider) => provider.id === "p1111111111111111");
assert(saved?.name === "硅基流动" && saved.baseUrl === "https://api.siliconflow.cn/v1" && saved.model === "Qwen/Qwen2.5", "saved fields");
assert(engine.secrets[accountFor("p1111111111111111")] === SECRET, "secret stored by id");
assert(engine.catalog.activeId === "p1111111111111111", "save activates");
assertNoSecret(toPublic(engine, ""), SECRET, "save view");

engine = saveProvider(engine, { id: "p1111111111111111", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", model: "new-model", apiKey: "   " }, "");
assert(engine.secrets[accountFor("p1111111111111111")] === SECRET, "blank key keeps the old secret");
assert(engine.catalog.providers.find((provider) => provider.id === "p1111111111111111")?.model === "new-model", "edit model");

engine = saveProvider(engine, { id: "p1111111111111111", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", model: "new-model", apiKey: "sk-replaced-secret-value" }, "");
assert(engine.secrets[accountFor("p1111111111111111")] === "sk-replaced-secret-value", "new key overwrites");
assertNoSecret(toPublic(engine, ""), "sk-replaced-secret-value", "overwrite view");

const local = saveProvider(defaultEngine(), { name: "Ollama", baseUrl: "http://localhost:11434/v1", model: "llama3.2", apiKey: "" }, "plocal000000000001");
assert(local.secrets[accountFor("plocal000000000001")] === undefined, "local may omit the key");
assert(toPublic(local, "").providers.find((provider) => provider.id === "plocal000000000001")?.local === true, "local flag");
assert(activeGate(toPublic(local, "")).ready, "local can run without a key");

let removedAccounts: string[] = [];
const deleted = deleteFromEngine(engine, "p1111111111111111", (account) => {
  removedAccounts.push(account);
  return "ok";
});
assert(removedAccounts.join() === accountFor("p1111111111111111"), "delete removes that account");
assert(deleted.secrets[accountFor("p1111111111111111")] === undefined, "secret map dropped");
assert(!deleted.catalog.providers.some((provider) => provider.id === "p1111111111111111"), "provider removed");

const presetWithBoth: Engine = {
  ...defaultEngine(),
  secrets: { [accountFor(PRESET_ID)]: SECRET, [LEGACY_ACCOUNT]: LEGACY },
};
removedAccounts = [];
const presetDeleted = deleteFromEngine(presetWithBoth, PRESET_ID, (account) => {
  removedAccounts.push(account);
  return "ok";
});
assert(removedAccounts.join() === accountsFor(PRESET_ID).join(), "preset delete clears legacy too");
assert(presetDeleted.secrets[LEGACY_ACCOUNT] === undefined, "preset gone");
assert(!presetDeleted.catalog.providers.some((provider) => provider.id === PRESET_ID), "preset removed");
assert(presetDeleted.catalog.activeId === "", "delete keeps unselected active");

const factory = defaultEngine().catalog;
assert(factory.activeId === "", "factory starts with no active provider");
assert(factory.providers.map((provider) => provider.id).join() === "deepseek,openai,openrouter,siliconflow", "factory presets");
assert(
  factory.providers.map((provider) => provider.baseUrl).join() ===
    "https://api.deepseek.com/v1,https://api.openai.com/v1,https://openrouter.ai/api/v1,https://api.siliconflow.cn/v1",
  "factory bases",
);
const factoryEnv = toPublic(defaultEngine(), ENV_KEY);
for (const provider of factoryEnv.providers) {
  assert(provider.hasKey === (provider.id === PRESET_ID), `env only backs up deepseek: ${provider.id}`);
}
for (const id of ["openai", "openrouter", "siliconflow"]) {
  const switched = activateProvider(defaultEngine(), id);
  const target = probeTarget(switched, ENV_KEY, {
    id,
    baseUrl: switched.catalog.providers.find((provider) => provider.id === id)?.baseUrl,
  });
  const expected = factory.providers.find((provider) => provider.id === id)?.baseUrl;
  assert(target.normalized.chatUrl === `${expected}/chat/completions`, `activate ${id} routes to its own url`);
  assert(!target.normalized.thinking, `activate ${id} sends no deepseek thinking`);
  assert(target.key === "", `activate ${id} gets no env key`);
}

let failed = false;
try {
  deleteFromEngine(presetWithBoth, PRESET_ID, () => "error");
} catch (error) {
  failed = error instanceof ProviderError && error.message === "钥匙串不可用" && !error.message.includes(SECRET);
}
assert(failed, "keyring failure aborts delete");
assert(presetWithBoth.secrets[accountFor(PRESET_ID)] === SECRET, "failed delete keeps the secret");
assert(presetWithBoth.catalog.providers.some((provider) => provider.id === PRESET_ID), "failed delete keeps the provider");

const cleared = clearFromEngine(presetWithBoth, PRESET_ID, () => "ok");
assert(cleared.catalog.providers.some((provider) => provider.id === PRESET_ID), "clear keeps the provider");
assert(cleared.secrets[accountFor(PRESET_ID)] === undefined && cleared.secrets[LEGACY_ACCOUNT] === undefined, "clear drops both secrets");
assert(!toPublic(cleared, "").providers[0]?.hasKey, "cleared hasKey");

const models = interpretModels(200, JSON.stringify({ data: [{ id: "b" }, { id: "a" }, { id: "a" }, { id: "" }, { id: "  b  " }, "c", { id: SECRET }] }), SECRET);
assert(models.ok && models.models.join() === "a,b,c", "models deduped and sorted");
assertNoSecret(models, SECRET, "models");

for (const [status, message] of [
  [401, "密钥无效 (401)"],
  [403, "密钥无效 (403)"],
  [404, "不支持模型列表"],
  ["network", "无法连接"],
  ["timeout", "请求超时"],
] as const) {
  const result = interpretModels(status, `nope ${SECRET}`, SECRET);
  assert(!result.ok && result.message === message, `models ${String(status)}`);
  assertNoSecret(result, SECRET, `models ${String(status)}`);
}
const badList = interpretModels(200, `{"data":${SECRET}}`, SECRET);
assert(!badList.ok && badList.message === "无法解析模型列表", "bad models payload");
assertNoSecret(badList, SECRET, "bad models payload");

assert(interpretTest(200).message === "连接正常" && interpretTest(200).ok, "test ok");
assert(interpretTest(401).message === "密钥无效 (401)" && !interpretTest(401).ok, "test 401");
assert(interpretTest(404).message === "模型不存在 (404)", "test 404");
assert(interpretTest("network").message === "无法连接", "test network");
assert(!interpretTest(500).message.includes(SECRET), "test status has no secret");
assert(scrubText(`rejected ${SECRET} now`, [SECRET]) === "rejected … now", "scrub");

type Call = { url: string; method: string; authorization: string; body: string };
const calls: Call[] = [];
const fetchImpl: FetchLike = async (url, init) => {
  calls.push({
    url,
    method: init.method,
    authorization: init.headers.authorization ?? "",
    body: init.body ?? "",
  });
  if (url.endsWith("/models")) {
    if (init.headers.authorization === `Bearer ${SECRET}`) {
      return { status: 200, body: JSON.stringify({ data: [{ id: "zeta" }, { id: "alpha" }] }) };
    }
    return { status: 401, body: JSON.stringify({ error: { message: SECRET } }) };
  }
  if (url.includes("missing-model")) return { status: 404, body: SECRET };
  if (url.includes("down.example")) throw new Error(`connect ${SECRET}`);
  return { status: 200, body: JSON.stringify({ choices: [{ message: { content: SECRET } }] }) };
};

const previousEnv = process.env.DEEPSEEK_API_KEY;
const previousFallback = process.env.AWB_VISION_API_KEY;
delete process.env.DEEPSEEK_API_KEY;
delete process.env.AWB_VISION_API_KEY;
try {
  const store = createProviderStore({ DEEPSEEK_API_KEY: ENV_KEY }, fetchImpl);
  const seeded = store.view();
  assert(seeded.providers[0]?.hasKey === true, "store env hasKey");
  assertNoSecret(seeded, ENV_KEY, "store env view");
  calls.length = 0;
  const listed = await store.listModels({ baseUrl: "https://api.deepseek.com/", apiKey: "" });
  const listedCall = calls[0];
  assert(listedCall?.url === "https://api.deepseek.com/v1/models", "models url");
  assert(listedCall?.authorization === `Bearer ${ENV_KEY}`, "models uses env key");
  assert(!listed.ok && listed.message === "密钥无效 (401)", "env key rejected by mock");
  assertNoSecret(listed, ENV_KEY, "list result");

  const savedView = store.save({
    name: "Relay",
    baseUrl: "https://relay.example/v1/v1/",
    model: "relay-model",
    apiKey: SECRET,
  });
  const relay = savedView.providers.find((provider) => provider.name === "Relay");
  assert(relay && relay.baseUrl === "https://relay.example/v1" && relay.hasKey && savedView.activeId === relay.id, "http save");
  const active = store.activeTarget();
  assert(active?.model === "relay-model" && active.chatUrl === "https://relay.example/v1/chat/completions", "harness target");
  assert(active?.key === SECRET && !JSON.stringify({ model: active?.model, url: active?.chatUrl }).includes(SECRET), "target key stays off the url");
  assertNoSecret(savedView, SECRET, "http save");

  calls.length = 0;
  const fetched = await store.listModels({ id: relay.id, baseUrl: "https://relay.example/v1", apiKey: "" });
  const fetchedCall = calls[0];
  assert(fetched.ok && fetched.models.join() === "alpha,zeta", "stored key lists models");
  assert(fetchedCall?.authorization === `Bearer ${SECRET}`, "stored key sent once");
  assert(!fetchedCall?.body.includes(SECRET), "models body has no key");
  assertNoSecret(fetched, SECRET, "fetched models");

  calls.length = 0;
  const tested = await store.testConnection({ id: relay.id, baseUrl: relay.baseUrl, model: "relay-model", apiKey: "" });
  const testedCall = calls[0];
  assert(tested.ok && tested.message === "连接正常", "test ok through store");
  assert(testedCall?.url === "https://relay.example/v1/chat/completions", "test url");
  assert(testedCall?.authorization === `Bearer ${SECRET}` && testedCall.method === "POST", "test auth");
  const sent = JSON.parse(testedCall?.body ?? "{}") as { model?: string; max_tokens?: number; messages?: unknown[] };
  assert(sent.model === "relay-model" && sent.max_tokens === 1 && sent.messages?.length === 1, "minimal test body");
  assert(!testedCall?.body.includes(SECRET), "test body has no key");
  assertNoSecret(tested, SECRET, "test result");

  calls.length = 0;
  const missing = await store.testConnection({ id: relay.id, baseUrl: "https://relay.example/missing-model/v1", model: "nope", apiKey: "" });
  assert(!missing.ok && missing.message === "模型不存在 (404)", "store 404");
  assertNoSecret(missing, SECRET, "store 404");

  calls.length = 0;
  const offline = await store.testConnection({ baseUrl: "https://down.example/v1", model: "m", apiKey: SECRET });
  assert(!offline.ok && offline.message === "无法连接", "store network");
  assertNoSecret(offline, SECRET, "store network");

  const kept = store.save({ id: relay.id, name: "Relay", baseUrl: relay.baseUrl, model: "relay-model", apiKey: "" });
  assert(kept.providers.find((provider) => provider.id === relay.id)?.hasKey, "blank form key keeps stored key");
  const removed = store.delete(relay.id);
  assert(!removed.providers.some((provider) => provider.id === relay.id), "http delete");
  calls.length = 0;
  const after = await store.listModels({ id: relay.id, baseUrl: relay.baseUrl, apiKey: "" });
  assert(!after.ok && after.message === "没有这个配置", "deleted id cannot use the old key");
  assert(calls.length === 0, "deleted provider makes no request");
  assertNoSecret(removed, SECRET, "delete response");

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
    const stream = Readable.from(body ? [Buffer.from(body)] : []);
    const request = stream as IncomingMessage;
    request.method = method;
    request.url = url;
    return request;
  }
  const boundary = createProviderStore({}, fetchImpl);
  const saveResponse = mockResponse();
  const savedHttp = await handleApi(
    mockRequest("POST", "/api/providers", JSON.stringify({ name: "边界", baseUrl: "https://relay.example/v1", model: "m", apiKey: SECRET })),
    saveResponse as unknown as ServerResponse,
    boundary,
  );
  assert(savedHttp && saveResponse.statusCode === 200, "save status");
  assert(!saveResponse.body.includes(SECRET), "save http body");
  const saveBody = JSON.parse(saveResponse.body) as { providers: Array<{ id: string; hasKey: boolean }> };
  const created = saveBody.providers.find((provider) => provider.hasKey && provider.id !== PRESET_ID);
  assert(created, "created provider");
  const readResponse = mockResponse();
  await handleApi(mockRequest("GET", "/api/providers"), readResponse as unknown as ServerResponse, boundary);
  assert(!readResponse.body.includes(SECRET), "get http body");
  const deleteResponse = mockResponse();
  const deletedHttp = await handleApi(
    mockRequest("POST", "/api/providers/delete", JSON.stringify({ id: created.id })),
    deleteResponse as unknown as ServerResponse,
    boundary,
  );
  assert(deletedHttp && deleteResponse.statusCode === 200, "delete status");
  assert(!deleteResponse.body.includes(SECRET), "delete http body");
  const listedAfter = JSON.parse(deleteResponse.body) as { providers: Array<{ id: string }> };
  assert(!listedAfter.providers.some((provider) => provider.id === created.id), "boundary delete");
} finally {
  if (previousEnv === undefined) delete process.env.DEEPSEEK_API_KEY;
  else process.env.DEEPSEEK_API_KEY = previousEnv;
  if (previousFallback === undefined) delete process.env.AWB_VISION_API_KEY;
  else process.env.AWB_VISION_API_KEY = previousFallback;
}

{
  // 多厂商安全落盘（AES-256-GCM 加密）+ 快速切换 (providerId, model) + 收藏 + 刷新持久化无明文泄漏
  const dir = path.join(tmpdir(), `awb-prov-persist-${Date.now()}`);
  try {
    const s1 = createProviderStore({}, fetchImpl, { dataDir: dir });
    const afterSave = s1.save({
      id: "openai",
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o",
      apiKey: SECRET,
    });
    assertNoSecret(afterSave, SECRET, "persist save view");
    const afterSelect = s1.selectModel("openai", "gpt-4.1-mini");
    assert(afterSelect.activeId === "openai", "selectModel activates provider");
    assert(afterSelect.providers.find((p) => p.id === "openai")?.model === "gpt-4.1-mini", "selectModel updates model");
    assert(afterSelect.recentModels[0]?.model === "gpt-4.1-mini", "selectModel records recent");
    const afterFav = s1.toggleFavorite("openai", "gpt-4.1-mini");
    assert(afterFav.favorites.length === 1, "toggleFavorite adds star");
    assertNoSecret(afterFav, SECRET, "favorite view");

    // 确认落盘文件中不包含明文密钥
    const catalogDisk = readFileSync(path.join(dir, "providers.json"), "utf8");
    const encDisk = readFileSync(path.join(dir, "providers.secrets.enc"), "utf8");
    assert(!catalogDisk.includes(SECRET), "providers.json has no plaintext secret");
    assert(!encDisk.includes(SECRET), "providers.secrets.enc has no plaintext secret");

    // 重新实例加载，验证持久化生效且密钥仍可用
    const s2 = createProviderStore({}, fetchImpl, { dataDir: dir });
    const v2 = s2.view();
    assert(v2.activeId === "openai", "reloaded activeId");
    assert(v2.providers.find((p) => p.id === "openai")?.model === "gpt-4.1-mini", "reloaded model");
    assert(v2.providers.find((p) => p.id === "openai")?.hasKey === true, "reloaded encrypted key works");
    assert(v2.favorites.length === 1 && v2.recentModels[0]?.model === "gpt-4.1-mini", "reloaded favorites & recent");
    assertNoSecret(v2, SECRET, "reloaded view");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

{
  const target = { key: "k", model: "deepseek-flash", chatUrl: "https://upstream.example/v1/chat/completions", local: false, thinking: true };
  const okBody = JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ id: "a", type: "function", function: { name: "commit_draft", arguments: "{}" } }] } }] });
  const original = globalThis.fetch;
  const run = async (responses: (() => Response)[]) => {
    let calls = 0;
    globalThis.fetch = (async () => {
      const next = responses[Math.min(calls, responses.length - 1)]!;
      calls += 1;
      return next();
    }) as typeof fetch;
    try {
      const result = await completeTurn(target, { messages: [{ role: "user", content: "hi" }], tools: true });
      return { calls, result, error: "" };
    } catch (error) {
      return { calls, result: null, error: error instanceof Error ? error.message : String(error) };
    } finally {
      globalThis.fetch = original;
    }
  };
  const retried = await run([() => new Response("<html>bad gateway</html>", { status: 200 }), () => new Response("oops", { status: 503 }), () => new Response(okBody, { status: 200 })]);
  assert(retried.calls === 3 && retried.result?.toolCalls[0]?.name === "commit_draft", "transient non-JSON / 5xx retried then succeeds: " + JSON.stringify(retried.error));
  const denied = await run([() => new Response(JSON.stringify({ error: { message: "bad key" } }), { status: 401 })]);
  assert(denied.calls === 1 && denied.error === "密钥被拒绝", "401 is not retried");
  const exhausted = await run([() => new Response("not json", { status: 200 })]);
  assert(exhausted.calls === 3 && exhausted.error === "返回内容无法识别", "non-JSON gives up after 2 retries");
}

console.log("provider-check ok");
