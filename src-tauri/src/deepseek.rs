use std::sync::OnceLock;
use std::time::Duration;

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
    if thinking {
        body["thinking"] = serde_json::json!({ "type": "enabled" });
        body["reasoning_effort"] = serde_json::json!("max");
    }
    body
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
        assert_eq!(body["reasoning_effort"], "max");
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
