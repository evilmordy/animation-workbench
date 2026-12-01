use std::sync::OnceLock;
use std::time::Duration;

use crate::error::CommandError;

pub const MODEL: &str = "deepseek-flash";
pub const URL: &str = "https://api.deepseek.com/chat/completions";

const MAX_MESSAGE_CHARS: usize = 400_000;
const MAX_TOKENS: u32 = 8192;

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

pub fn chat_body(messages: &[ChatMessage]) -> serde_json::Value {
    let messages: Vec<serde_json::Value> = messages
        .iter()
        .map(|message| serde_json::json!({ "role": message.role, "content": message.content }))
        .collect();
    serde_json::json!({
        "model": MODEL,
        "messages": messages,
        "thinking": { "type": "disabled" },
        "stream": false,
        "max_tokens": MAX_TOKENS
    })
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
            .timeout(Duration::from_secs(90))
            .build()
            .expect("http client")
    })
}

pub async fn complete(key: &str, messages: &[ChatMessage]) -> Result<String, CommandError> {
    validate_messages(messages)?;
    let response = match client()
        .post(URL)
        .bearer_auth(key)
        .json(&chat_body(messages))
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

#[cfg(test)]
mod tests {
    use super::{chat_body, explain_status, extract_message_content, scrub, MODEL, URL};

    #[test]
    fn endpoint_and_body_stay_fixed() {
        assert_eq!(MODEL, "deepseek-flash");
        assert_eq!(URL, "https://api.deepseek.com/chat/completions");
        let body = chat_body(&[
            super::ChatMessage {
                role: "system".to_string(),
                content: "system".to_string(),
            },
            super::ChatMessage {
                role: "user".to_string(),
                content: "user".to_string(),
            },
        ]);
        assert_eq!(body["model"], "deepseek-flash");
        assert_eq!(body["stream"], false);
        assert_eq!(body["thinking"]["type"], "disabled");
        assert_eq!(body["max_tokens"], 8192);
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][1]["content"], "user");
        assert!(body.get("authorization").is_none());
        assert!(!body.to_string().contains("sk-secret"));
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
