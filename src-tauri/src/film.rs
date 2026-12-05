use serde::{Deserialize, Serialize};

use crate::check::{check_structure, find_banned_library, find_legacy_anime, has_root};

pub const MAX_CODE_CHARS: usize = 1_000_000;
const MAX_CUES: usize = 16;
const MAX_CUE_TITLE: usize = 24;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CueDraft {
    pub time_ms: i64,
    pub title: String,
}

fn fence_bodies(raw: &str) -> Vec<(String, String)> {
    let text = raw.trim_start_matches('\u{feff}');
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut index = 0;
    while index + 3 <= bytes.len() {
        if &bytes[index..index + 3] != b"```" {
            index += 1;
            continue;
        }
        index += 3;
        let lang_start = index;
        while index < bytes.len() && bytes[index] != b'\n' && bytes[index] != b'`' {
            index += 1;
        }
        let lang = text
            .get(lang_start..index)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if index < bytes.len() && bytes[index] == b'\n' {
            index += 1;
        }
        let body_start = index;
        let mut end = None;
        while index + 3 <= bytes.len() {
            if &bytes[index..index + 3] == b"```" {
                end = Some(index);
                index += 3;
                break;
            }
            index += 1;
        }
        let Some(end) = end else {
            break;
        };
        if let Some(body) = text.get(body_start..end) {
            found.push((lang, body.trim().to_string()));
        }
    }
    found
}

pub fn extract_code(raw: &str) -> String {
    let text = raw.trim_start_matches('\u{feff}').trim();
    let mut best = String::new();
    for (lang, body) in fence_bodies(raw) {
        if lang.is_empty() || lang == "js" || lang == "javascript" || lang == "ts" {
            if body.len() > best.len() {
                best = body;
            }
        }
    }
    if best.is_empty() {
        text.to_string()
    } else {
        best
    }
}

fn unwrap_function(code: &str) -> String {
    let trimmed = code.trim();
    let mut rest = trimmed;
    if let Some(stripped) = rest.strip_prefix("export default ") {
        rest = stripped.trim_start();
    }
    if let Some(stripped) = rest.strip_prefix("async ") {
        rest = stripped.trim_start();
    }
    let Some(after) = rest.strip_prefix("function") else {
        return trimmed.to_string();
    };
    let after = after.trim_start();
    let Some(open) = after.find('(') else {
        return trimmed.to_string();
    };
    let Some(close) = after[open..].find(')') else {
        return trimmed.to_string();
    };
    let after_params = after[open + close + 1..].trim_start();
    let Some(body) = after_params.strip_prefix('{') else {
        return trimmed.to_string();
    };
    let Some(end) = body.rfind('}') else {
        return trimmed.to_string();
    };
    if !body[end + 1..].trim().is_empty() {
        return trimmed.to_string();
    }
    body[..end].trim().to_string()
}

pub fn prepare_code(raw: &str) -> String {
    unwrap_function(&extract_code(raw)).trim().to_string()
}

pub fn finalize_code(raw: &str) -> Result<String, String> {
    let code = prepare_code(raw);
    if code.is_empty() {
        return Err("没有返回代码".to_string());
    }
    if code.len() > MAX_CODE_CHARS {
        return Err("代码太长".to_string());
    }
    if let Some(banned) = find_banned_library(&code) {
        return Err(format!("包含禁止的库（{banned}），没有写入"));
    }
    if find_legacy_anime(&code) {
        return Err(
            "使用了旧版 anime API。不要写 anime() 或 anime.timeline()，改用 animate、createTimeline、stagger。"
                .to_string(),
        );
    }
    if let Some(problem) = check_structure(&code) {
        return Err(problem.to_string());
    }
    if !has_root(&code) {
        return Err("没有可用的代码".to_string());
    }
    Ok(code)
}

fn parse_cues(text: &str) -> Option<Vec<CueDraft>> {
    let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    let items = value.as_array()?;
    let mut cues = Vec::new();
    for item in items {
        if cues.len() >= MAX_CUES {
            break;
        }
        let Some(record) = item.as_object() else {
            continue;
        };
        let time_ms = record.get("timeMs").and_then(|value| {
            value.as_i64().or_else(|| {
                value
                    .as_f64()
                    .map(|number| number.round() as i64)
                    .or_else(|| {
                        value
                            .as_str()
                            .and_then(|text| text.parse::<f64>().ok())
                            .map(|number| number.round() as i64)
                    })
            })
        });
        let Some(time_ms) = time_ms else {
            continue;
        };
        let title = record
            .get("title")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() {
            continue;
        }
        cues.push(CueDraft {
            time_ms,
            title: title.chars().take(MAX_CUE_TITLE).collect(),
        });
    }
    Some(cues)
}

pub fn extract_cues(raw: &str) -> Option<Vec<CueDraft>> {
    for (lang, body) in fence_bodies(raw) {
        if lang == "json" {
            return parse_cues(&body);
        }
    }
    let mut without = String::new();
    let mut index = 0;
    let bytes = raw.as_bytes();
    while index < bytes.len() {
        if index + 3 <= bytes.len() && &bytes[index..index + 3] == b"```" {
            index += 3;
            while index + 3 <= bytes.len() && &bytes[index..index + 3] != b"```" {
                index += 1;
            }
            if index + 3 <= bytes.len() {
                index += 3;
            }
            without.push(' ');
            continue;
        }
        without.push(bytes[index] as char);
        index += 1;
    }
    let trimmed = without.trim();
    let start = trimmed.rfind('[')?;
    let end = trimmed.rfind(']')?;
    if end < start || !trimmed[end + 1..].trim().is_empty() {
        return None;
    }
    parse_cues(&trimmed[start..=end])
}
