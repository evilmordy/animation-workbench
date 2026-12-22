use std::sync::OnceLock;
use std::time::Duration;

use serde::Serialize;
use crate::error::CommandError;
use crate::providers::{self, NetStatus, NormalizedBase};

const MAX_MESSAGE_CHARS: usize = 4_000_000;
const CHAT_TIMEOUT_SECS: u64 = 1_200;

#[derive(Clone, Debug)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

pub fn validate_messages(messages: &[ChatMessage]) -> Result<(), CommandError> {
    if messages.is_empty()
        || messages
            .iter()
            .any(|message| message.content.trim().is_empty())
        || messages
            .iter()
            .any(|message| !matches!(message.role.as_str(), "system" | "user" | "assistant"))
    {
        return Err(CommandError::new("请求格式不对", "bad_request"));
    }
    let total: usize = messages.iter().map(|message| message.content.len()).sum();
    if total > MAX_MESSAGE_CHARS {
        return Err(CommandError::new("请求太大了", "bad_request"));
    }
    Ok(())
}

pub fn chat_body(model: &str, thinking: bool, messages: &[ChatMessage]) -> serde_json::Value {
    let messages: Vec<serde_json::Value> = messages
        .iter()
        .map(|message| serde_json::json!({ "role": message.role, "content": message.content }))
        .collect();
    let mut body = serde_json::json!({
        "model": model,
        "messages": messages,
        "stream": false
    });
    apply_reasoning(&mut body, thinking, DEFAULT_REASONING_EFFORT);
    body
}

pub const DEFAULT_REASONING_EFFORT: &str = "high";

/// 只接受 off / low / medium / high / max，其余（含缺省）按 high。
pub fn parse_reasoning_effort(value: Option<&serde_json::Value>) -> &'static str {
    match value.and_then(serde_json::Value::as_str) {
        Some("off") => "off",
        Some("low") => "low",
        Some("medium") => "medium",
        Some("high") => "high",
        Some("max") => "max",
        _ => DEFAULT_REASONING_EFFORT,
    }
}

/// thinking 表示服务商支持 thinking 开关。off 时对支持的服务商显式关思考；其余档位透传 reasoning_effort。
pub fn apply_reasoning(body: &mut serde_json::Value, thinking: bool, effort: &str) {
    if effort == "off" {
        if thinking {
            body["thinking"] = serde_json::json!({ "type": "disabled" });
        }
        return;
    }
    if thinking {
        body["thinking"] = serde_json::json!({ "type": "enabled" });
    }
    body["reasoning_effort"] = serde_json::json!(effort);
}

pub fn probe_body(model: &str, thinking: bool) -> serde_json::Value {
    let mut body = serde_json::json!({
        "model": model,
        "messages": [{ "role": "user", "content": "ping" }],
        "stream": false,
        "max_tokens": 1
    });
    if thinking {
        body["thinking"] = serde_json::json!({ "type": "disabled" });
    }
    body
}

pub fn scrub(text: &str, key: &str) -> String {
    let hidden = if key.is_empty() {
        text.to_string()
    } else {
        text.replace(key, "…")
    };
    hidden
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(180)
        .collect()
}

pub fn explain_status(status: u16, detail: &str, key: &str) -> CommandError {
    let detail = scrub(detail, key);
    if status == 401 || status == 403 {
        return CommandError::new("密钥被拒绝", "upstream");
    }
    if status == 429 {
        return CommandError::new("请求过于频繁", "upstream");
    }
    if detail.is_empty() {
        CommandError::new(format!("请求失败（{status}）"), "upstream")
    } else {
        CommandError::new(format!("请求失败：{detail}"), "upstream")
    }
}

fn content_to_string(content: &serde_json::Value) -> String {
    if let Some(text) = content.as_str() {
        return text.to_string();
    }
    let Some(parts) = content.as_array() else {
        return String::new();
    };
    parts
        .iter()
        .map(|part| {
            if let Some(text) = part.as_str() {
                return text.to_string();
            }
            part.get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub fn extract_message_content(payload: &serde_json::Value) -> Result<String, CommandError> {
    let Some(message) = payload
        .get("choices")
        .and_then(serde_json::Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"))
        .filter(|message| message.is_object())
    else {
        return Err(CommandError::new("没有返回内容", "upstream"));
    };
    if let Some(content) = message.get("content") {
        let text = content_to_string(content).trim().to_string();
        if !text.is_empty() {
            return Ok(text);
        }
    }
    if message
        .get("reasoning_content")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|text| !text.trim().is_empty())
    {
        return Err(CommandError::new("没有返回代码", "upstream"));
    }
    Err(CommandError::new("没有返回代码", "empty_code"))
}

fn json_error_detail(body: &str) -> String {
    serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|value| {
            value
                .get("error")?
                .get("message")?
                .as_str()
                .map(str::to_string)
        })
        .unwrap_or_default()
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(CHAT_TIMEOUT_SECS))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("http client")
    })
}

fn with_auth(builder: reqwest::RequestBuilder, key: &str) -> reqwest::RequestBuilder {
    if key.is_empty() {
        builder
    } else {
        builder.bearer_auth(key)
    }
}

pub enum ProbeFail {
    Timeout,
    Network,
}

pub async fn complete(
    chat_url: &str,
    model: &str,
    key: &str,
    thinking: bool,
    messages: &[ChatMessage],
) -> Result<String, CommandError> {
    validate_messages(messages)?;
    let response = match with_auth(client().post(chat_url), key)
        .json(&chat_body(model, thinking, messages))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) if error.is_timeout() => return Err(CommandError::new("请求超时", "timeout")),
        Err(_) => return Err(CommandError::new("无法连接", "upstream")),
    };
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        return Err(explain_status(
            status.as_u16(),
            &json_error_detail(&body),
            key,
        ));
    }
    let payload = response
        .json::<serde_json::Value>()
        .await
        .map_err(|_| CommandError::new("返回内容无法识别", "upstream"))?;
    extract_message_content(&payload)
}

/// 与前端「取消」对齐：用 AtomicBool 协作取消。
/// select! 选中取消后会 drop 掉 `complete` future；reqwest 一般会因此中止 HTTP。
/// 若底层一时掐不断，上游请求仍可能跑完，调用方必须丢弃迟到结果（前端 requestToken 已做）。
pub async fn complete_until(
    chat_url: &str,
    model: &str,
    key: &str,
    thinking: bool,
    messages: &[ChatMessage],
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<String, CommandError> {
    use std::sync::atomic::Ordering;
    tokio::select! {
        biased;
        result = complete(chat_url, model, key, thinking, messages) => result,
        _ = async {
            loop {
                if cancel.load(Ordering::SeqCst) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        } => Err(CommandError::new("已取消", "cancelled")),
    }
}

async fn probe_send(builder: reqwest::RequestBuilder) -> Result<reqwest::Response, ProbeFail> {
    match builder.timeout(Duration::from_secs(20)).send().await {
        Ok(response) => Ok(response),
        Err(error) if error.is_timeout() => Err(ProbeFail::Timeout),
        Err(_) => Err(ProbeFail::Network),
    }
}

pub async fn fetch_models(endpoint: &NormalizedBase, key: &str) -> providers::ModelsResult {
    let response = match probe_send(with_auth(client().get(&endpoint.models_url), key)).await {
        Ok(response) => response,
        Err(ProbeFail::Timeout) => return providers::interpret_models(NetStatus::Timeout, "", key),
        Err(ProbeFail::Network) => return providers::interpret_models(NetStatus::Network, "", key),
    };
    let status = response.status().as_u16();
    let body = match response.bytes().await {
        Ok(bytes) if bytes.len() <= 1_000_000 => String::from_utf8_lossy(&bytes).to_string(),
        _ => String::new(),
    };
    providers::interpret_models(NetStatus::Code(status), &body, key)
}

pub async fn test_connection(endpoint: &NormalizedBase, model: &str, key: &str) -> providers::TestResult {
    let response = match probe_send(
        with_auth(client().post(&endpoint.chat_url), key).json(&probe_body(model, endpoint.thinking)),
    )
    .await
    {
        Ok(response) => response,
        Err(ProbeFail::Timeout) => return providers::interpret_test(NetStatus::Timeout),
        Err(ProbeFail::Network) => return providers::interpret_test(NetStatus::Network),
    };
    providers::interpret_test(NetStatus::Code(response.status().as_u16()))
}

#[cfg(test)]
mod tests {
    use super::{chat_body, explain_status, extract_message_content, probe_body, scrub};
    use crate::providers::PRESET_MODEL;

    #[test]
    fn endpoint_and_body_stay_fixed() {
        assert_eq!(PRESET_MODEL, "deepseek-flash");
        let body = chat_body(
            PRESET_MODEL,
            true,
            &[
                super::ChatMessage {
                    role: "system".to_string(),
                    content: "system".to_string(),
                },
                super::ChatMessage {
                    role: "user".to_string(),
                    content: "user".to_string(),
                },
            ],
        );
        assert_eq!(body["model"], "deepseek-flash");
        assert_eq!(body["stream"], false);
        assert_eq!(body["thinking"]["type"], "enabled");
        assert_eq!(body["reasoning_effort"], "high");
        assert!(body.get("max_tokens").is_none());
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][1]["content"], "user");
        assert!(body.get("authorization").is_none());
        assert!(!body.to_string().contains("sk-secret"));
        let plain = chat_body("other-model", false, &[super::ChatMessage {
            role: "user".to_string(),
            content: "ping".to_string(),
        }]);
        assert!(plain.get("thinking").is_none());
        assert_eq!(plain["model"], "other-model");
        let probe = probe_body("relay-model", false);
        assert_eq!(probe["max_tokens"], 1);
        assert_eq!(probe["messages"][0]["content"], "ping");
        assert!(!probe.to_string().contains("sk-secret"));
    }

    #[test]
    fn scrub_removes_the_key() {
        assert_eq!(scrub("bad sk-secret token", "sk-secret"), "bad … token");
    }

    #[test]
    fn status_errors_do_not_echo_the_key() {
        let error = explain_status(500, "rejected sk-secret now", "sk-secret");
        let json = serde_json::to_string(&error).expect("json");
        assert!(!json.contains("sk-secret"));
        assert!(json.contains("请求失败"));
        assert_eq!(
            explain_status(401, "sk-secret", "sk-secret").to_string(),
            "密钥被拒绝"
        );
        assert_eq!(explain_status(429, "", "").to_string(), "请求过于频繁");
    }

    #[test]
    fn extracts_message_content() {
        let payload = serde_json::json!({
            "choices": [{ "message": { "content": "```js\nreturn root;\n```" } }]
        });
        let text = extract_message_content(&payload).expect("content");
        assert!(text.contains("return root;"));

        let parts = serde_json::json!({
            "choices": [{ "message": { "content": [{ "text": "return root;" }] } }]
        });
        assert_eq!(
            extract_message_content(&parts).expect("parts"),
            "return root;"
        );

        let reasoning = serde_json::json!({
            "choices": [{ "message": { "content": "", "reasoning_content": "thinking" } }]
        });
        let error = extract_message_content(&reasoning).expect_err("reasoning");
        assert_eq!(error.to_string(), "没有返回代码");
        let json = serde_json::to_string(&error).expect("json");
        assert!(json.contains("\"error\":\"upstream\""));
    }
}

// ---- 单轮对话：前端 agent 循环逐轮调用，工具由前端执行。与 server/deepseek.ts 的 completeTurn 对齐。 ----

const TURN_MESSAGE_CHARS: usize = 24_000_000;

fn web_tools() -> Vec<serde_json::Value> {
    serde_json::from_str(include_str!("../../shared/web-tools.json")).expect("valid shared/web-tools.json")
}

/// 工具列表；web 为 true 时附上 web_search / fetch_url。
fn tools_for(web: bool) -> serde_json::Value {
    let mut tools = agent_tools();
    if web {
        if let Some(list) = tools.as_array_mut() {
            list.extend(web_tools());
        }
    }
    tools
}

fn agent_tools() -> serde_json::Value {
    serde_json::from_str(include_str!("../../shared/agent-tools.json"))
        .expect("valid shared/agent-tools.json")
}

pub fn parse_turn_request(body: &serde_json::Value) -> Result<(Vec<serde_json::Value>, bool, &'static str, bool), CommandError> {
    let bad = || CommandError::new("请求格式不对", "bad_request");
    let items = body.get("messages").and_then(serde_json::Value::as_array).ok_or_else(bad)?;
    if items.is_empty() {
        return Err(bad());
    }
    let mut total = 0usize;
    for item in items {
        let role = item.get("role").and_then(serde_json::Value::as_str).unwrap_or("");
        if !matches!(role, "system" | "user" | "assistant" | "tool") || !item.is_object() {
            return Err(bad());
        }
        total += item.get("content").map(|content| content.to_string().len()).unwrap_or(0);
    }
    if total > TURN_MESSAGE_CHARS {
        return Err(CommandError::new("请求太大了", "bad_request"));
    }
    let tools = body.get("tools").and_then(serde_json::Value::as_bool).unwrap_or(false);
    let web_tools = body.get("webTools").and_then(serde_json::Value::as_bool).unwrap_or(false);
    Ok((items.clone(), tools, parse_reasoning_effort(body.get("reasoningEffort")), web_tools))
}

fn parts_have_image(content: Option<&serde_json::Value>) -> bool {
    content
        .and_then(serde_json::Value::as_array)
        .is_some_and(|parts| parts.iter().any(|part| part.get("type").and_then(serde_json::Value::as_str) == Some("image_url")))
}

fn has_image_parts(messages: &[serde_json::Value]) -> bool {
    messages.iter().any(|message| parts_have_image(message.get("content")))
}

fn has_tool_image_parts(messages: &[serde_json::Value]) -> bool {
    messages.iter().any(|message| {
        message.get("role").and_then(serde_json::Value::as_str) == Some("tool") && parts_have_image(message.get("content"))
    })
}

fn has_reasoning(messages: &[serde_json::Value]) -> bool {
    messages.iter().any(|message| message.get("reasoning_content").is_some())
}

fn content_text(content: Option<&serde_json::Value>) -> String {
    content.map(content_to_string).unwrap_or_default()
}

fn move_tool_images_to_user(messages: &[serde_json::Value]) -> Vec<serde_json::Value> {
    let mut out = Vec::new();
    for message in messages {
        let is_tool = message.get("role").and_then(serde_json::Value::as_str) == Some("tool");
        if !is_tool || !parts_have_image(message.get("content")) {
            out.push(message.clone());
            continue;
        }
        let parts = message.get("content").and_then(serde_json::Value::as_array).cloned().unwrap_or_default();
        let images: Vec<serde_json::Value> = parts
            .iter()
            .filter(|part| part.get("type").and_then(serde_json::Value::as_str) == Some("image_url"))
            .cloned()
            .collect();
        let mut tool = message.clone();
        tool["content"] = serde_json::Value::String(content_text(message.get("content")));
        out.push(tool);
        let mut user_parts = vec![serde_json::json!({ "type": "text", "text": "以上工具返回的截图：" })];
        user_parts.extend(images);
        out.push(serde_json::json!({ "role": "user", "content": user_parts }));
    }
    out
}

fn strip_images(messages: &[serde_json::Value]) -> Vec<serde_json::Value> {
    messages
        .iter()
        .map(|message| {
            if !message.get("content").is_some_and(serde_json::Value::is_array) {
                return message.clone();
            }
            let mut next = message.clone();
            let text = content_text(message.get("content"));
            next["content"] = serde_json::Value::String(if text.is_empty() { "（截图已省略）".to_string() } else { text });
            next
        })
        .collect()
}

fn strip_reasoning(messages: &[serde_json::Value]) -> Vec<serde_json::Value> {
    messages
        .iter()
        .map(|message| {
            let mut next = message.clone();
            if let Some(map) = next.as_object_mut() {
                map.remove("reasoning_content");
            }
            next
        })
        .collect()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnResult {
    pub ok: bool,
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<TurnToolCall>,
    pub notes: Vec<String>,
    pub tools_disabled: bool,
    pub images_disabled: bool,
    /// 上游响应里的 usage 原样透传（prompt/completion/total_tokens 与缓存命中），前端负责解析与累计。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<serde_json::Value>,
}

pub fn read_model_reply(payload: &serde_json::Value) -> (String, String, Vec<TurnToolCall>) {
    let Some(message) = payload
        .get("choices")
        .and_then(serde_json::Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|choice| choice.get("message"))
        .filter(|message| message.is_object())
    else {
        return (String::new(), String::new(), Vec::new());
    };
    let content = content_text(message.get("content")).trim().to_string();
    let mut reasoning = String::new();
    for key in ["reasoning_content", "reasoning"] {
        match message.get(key) {
            Some(serde_json::Value::String(text)) if !text.trim().is_empty() => {
                reasoning = text.trim().to_string();
                break;
            }
            Some(value) if value.is_object() => {
                if let Some(text) = value.get("content").and_then(serde_json::Value::as_str) {
                    if !text.trim().is_empty() {
                        reasoning = text.trim().to_string();
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    let mut calls = Vec::new();
    if let Some(items) = message.get("tool_calls").and_then(serde_json::Value::as_array) {
        for (index, item) in items.iter().enumerate() {
            let name = item
                .get("function")
                .and_then(|function| function.get("name"))
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            if name.is_empty() {
                continue;
            }
            let id = item
                .get("id")
                .and_then(serde_json::Value::as_str)
                .filter(|id| !id.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("call_{index}"));
            let arguments = match item.get("function").and_then(|function| function.get("arguments")) {
                Some(serde_json::Value::String(text)) => text.clone(),
                Some(value) if value.is_object() => value.to_string(),
                _ => String::new(),
            };
            calls.push(TurnToolCall { id, name: name.to_string(), arguments });
        }
    }
    (content, reasoning, calls)
}

struct Attempt {
    status: u16,
    payload: Option<serde_json::Value>,
    detail: String,
}

async fn post_chat(chat_url: &str, key: &str, body: &serde_json::Value) -> Result<Attempt, CommandError> {
    let response = match with_auth(client().post(chat_url), key).json(body).send().await {
        Ok(response) => response,
        Err(error) if error.is_timeout() => return Err(CommandError::new("请求超时", "timeout")),
        Err(_) => return Err(CommandError::new("无法连接", "upstream")),
    };
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    let payload = serde_json::from_str::<serde_json::Value>(&text).ok();
    let mut detail = payload
        .as_ref()
        .and_then(|value| {
            let error = value.get("error")?;
            if let Some(text) = error.as_str() {
                return Some(text.to_string());
            }
            error
                .get("message")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
                .or_else(|| value.get("message").and_then(serde_json::Value::as_str).map(str::to_string))
        })
        .unwrap_or_default();
    detail = scrub(&detail, key);
    Ok(Attempt { status, payload, detail })
}

fn raise_attempt(attempt: &Attempt) -> CommandError {
    explain_status(attempt.status, &attempt.detail, "")
}

fn short_detail(detail: &str) -> String {
    if detail.is_empty() {
        String::new()
    } else {
        format!("（{}）", detail.chars().take(120).collect::<String>())
    }
}

/// 上游偶发瞬断（非 JSON 响应、5xx、断连）短退避重试；401/403/429、余额不足与超时不重试。
const TRANSIENT_RETRY_DELAYS_MS: [u64; 2] = [1_500, 3_000];

fn is_balance_error(detail: &str) -> bool {
    let lower = detail.to_lowercase();
    ["insufficient", "balance", "quota"].iter().any(|word| lower.contains(word))
        || detail.contains("余额")
        || detail.contains("欠费")
}

fn is_transient_attempt(attempt: &Attempt) -> bool {
    if is_balance_error(&attempt.detail) {
        return false;
    }
    attempt.status >= 500 || ((200..300).contains(&attempt.status) && attempt.payload.is_none())
}

async fn post_chat_retrying(chat_url: &str, key: &str, body: &serde_json::Value) -> Result<Attempt, CommandError> {
    let mut retry = 0usize;
    loop {
        let result = post_chat(chat_url, key, body).await;
        let transient = match &result {
            Ok(attempt) => is_transient_attempt(attempt),
            Err(error) => error.to_string() == "无法连接",
        };
        if !transient || retry >= TRANSIENT_RETRY_DELAYS_MS.len() {
            return result;
        }
        tokio::time::sleep(Duration::from_millis(TRANSIENT_RETRY_DELAYS_MS[retry])).await;
        retry += 1;
    }
}

async fn complete_turn_inner(
    chat_url: &str,
    model: &str,
    key: &str,
    mut messages: Vec<serde_json::Value>,
    want_tools: bool,
    web: bool,
    thinking_supported: bool,
    effort: &str,
) -> Result<TurnResult, CommandError> {
    let mut notes: Vec<String> = Vec::new();
    let mut thinking = true;
    let mut tools = want_tools;
    let mut tools_disabled = false;
    let mut images_disabled = false;
    let mut moved_images = false;
    let mut dropped_reasoning = false;
    for _ in 0..7 {
        let mut body = serde_json::json!({ "model": model, "messages": messages, "stream": false });
        if thinking {
            apply_reasoning(&mut body, thinking_supported, effort);
        }
        if tools {
            body["tools"] = tools_for(web);
            body["tool_choice"] = serde_json::json!("auto");
        }
        let attempt = post_chat_retrying(chat_url, key, &body).await?;
        if (200..300).contains(&attempt.status) {
            let Some(payload) = attempt.payload else {
                return Err(CommandError::new("返回内容无法识别", "upstream"));
            };
            let (content, reasoning, tool_calls) = read_model_reply(&payload);
            let usage = payload.get("usage").filter(|usage| usage.is_object()).cloned();
            return Ok(TurnResult {
                ok: true,
                content,
                reasoning,
                tool_calls,
                notes,
                tools_disabled,
                images_disabled,
                usage,
            });
        }
        if matches!(attempt.status, 401 | 403 | 429) {
            return Err(raise_attempt(&attempt));
        }
        let why = short_detail(&attempt.detail);
        let lower = attempt.detail.to_lowercase();
        let says_images = ["image", "vision", "multimodal"].iter().any(|word| lower.contains(word))
            || attempt.detail.contains("图片")
            || attempt.detail.contains("图像");
        let mentions_reasoning = lower.contains("reasoning");
        // 拒绝原因没提图片，但请求里带着放在 tool 消息里的截图时，先试着把截图挪到 user 消息。
        let mentions_images = says_images
            || (!moved_images && has_tool_image_parts(&messages) && !mentions_reasoning && !thinking);
        if thinking && !says_images && !mentions_reasoning {
            thinking = false;
            notes.push(format!("服务商拒绝了带 thinking 的请求{why}，已去掉 thinking 重试。"));
            continue;
        }
        if !dropped_reasoning && has_reasoning(&messages) && (mentions_reasoning || (!mentions_images && !tools)) {
            dropped_reasoning = true;
            messages = strip_reasoning(&messages);
            notes.push(format!("回传思考内容被拒绝{why}，已去掉回传的思考内容重试。"));
            continue;
        }
        if tools && !mentions_images {
            tools = false;
            tools_disabled = true;
            notes.push(format!("当前模型或服务商不接受工具调用{why}，已退回纯文字流程。"));
            continue;
        }
        if !moved_images && has_tool_image_parts(&messages) {
            moved_images = true;
            messages = move_tool_images_to_user(&messages);
            notes.push(format!("截图放在工具消息里被拒绝{why}，已改放到随后的 user 消息重试。"));
            continue;
        }
        if !images_disabled && has_image_parts(&messages) {
            images_disabled = true;
            messages = strip_images(&messages);
            notes.push(format!("当前模型或服务商不接受图片{why}，已退回纯文字，截图不再发送。"));
            continue;
        }
        return Err(raise_attempt(&attempt));
    }
    Err(CommandError::new("请求失败", "upstream"))
}

pub async fn complete_turn_until(
    chat_url: &str,
    model: &str,
    key: &str,
    messages: Vec<serde_json::Value>,
    tools: bool,
    web: bool,
    thinking_supported: bool,
    effort: &str,
    cancel: &std::sync::atomic::AtomicBool,
) -> Result<TurnResult, CommandError> {
    use std::sync::atomic::Ordering;
    tokio::select! {
        biased;
        result = complete_turn_inner(chat_url, model, key, messages, tools, web, thinking_supported, effort) => result,
        _ = async {
            loop {
                if cancel.load(Ordering::SeqCst) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        } => Err(CommandError::new("已取消", "cancelled")),
    }
}

#[cfg(test)]
mod storyboard_tool_tests {
    use super::agent_tools;

    #[test]
    fn agent_tools_includes_plan_storyboard() {
        let tools = agent_tools();
        let arr = tools.as_array().expect("tools array");
        assert_eq!(arr.len(), 11);
        assert!(arr.iter().any(|t| t["function"]["name"] == "set_script_plan"));
        assert!(arr.iter().any(|t| t["function"]["name"] == "commit_draft"));
        let names: Vec<&str> = arr
            .iter()
            .filter_map(|t| t["function"]["name"].as_str())
            .collect();
        assert_eq!(names[0], "plan_storyboard");
        assert!(names.contains(&"run_draft"));
        assert!(names.contains(&"inspect_layout"));
        assert!(names.contains(&"list_workspace_files"));
        assert!(names.contains(&"read_workspace_file"));
    }
}



#[cfg(test)]
mod reasoning_effort_tests {
    use super::{apply_reasoning, parse_reasoning_effort, parse_turn_request};

    #[test]
    fn five_levels_map_to_request_body() {
        for level in ["low", "medium", "high", "max"] {
            let mut on = serde_json::json!({ "model": "m" });
            apply_reasoning(&mut on, true, level);
            assert_eq!(on["thinking"]["type"], "enabled");
            assert_eq!(on["reasoning_effort"], level);
            let mut plain = serde_json::json!({ "model": "m" });
            apply_reasoning(&mut plain, false, level);
            assert!(plain.get("thinking").is_none());
            assert_eq!(plain["reasoning_effort"], level);
        }
        let mut off = serde_json::json!({ "model": "m" });
        apply_reasoning(&mut off, true, "off");
        assert_eq!(off["thinking"]["type"], "disabled");
        assert!(off.get("reasoning_effort").is_none());
        let mut off_plain = serde_json::json!({ "model": "m" });
        apply_reasoning(&mut off_plain, false, "off");
        assert!(off_plain.get("thinking").is_none());
        assert!(off_plain.get("reasoning_effort").is_none());
    }

    #[test]
    fn turn_request_carries_effort_and_defaults_high() {
        assert_eq!(parse_reasoning_effort(Some(&serde_json::json!("low"))), "low");
        assert_eq!(parse_reasoning_effort(Some(&serde_json::json!("off"))), "off");
        assert_eq!(parse_reasoning_effort(Some(&serde_json::json!("ultra"))), "high");
        assert_eq!(parse_reasoning_effort(None), "high");
        let body = serde_json::json!({ "messages": [{ "role": "user", "content": "hi" }], "tools": true, "reasoningEffort": "max" });
        let (_, tools, effort, _) = parse_turn_request(&body).expect("turn");
        assert!(tools);
        assert_eq!(effort, "max");
        let body = serde_json::json!({ "messages": [{ "role": "user", "content": "hi" }] });
        assert_eq!(parse_turn_request(&body).expect("turn").2, "high");
    }
}
