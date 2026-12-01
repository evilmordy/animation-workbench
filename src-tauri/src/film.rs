use serde::{Deserialize, Serialize};

use crate::check::{check_structure, find_banned_library, find_legacy_anime, has_root};
use crate::syntax::function_body_syntax;

pub const MAX_CODE_CHARS: usize = 50_000;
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
    if let Some(body) = unwrap_function_body(trimmed) {
        return body;
    }
    unwrap_arrow_body(trimmed).unwrap_or_else(|| trimmed.to_string())
}

fn unwrap_function_body(trimmed: &str) -> Option<String> {
    let mut rest = trimmed;
    if let Some(stripped) = rest.strip_prefix("export default ") {
        rest = stripped.trim_start();
    }
    if let Some(stripped) = rest.strip_prefix("async ") {
        rest = stripped.trim_start();
    }
    let after = rest.strip_prefix("function")?.trim_start();
    let open = after.find('(')?;
    let close = after[open..].find(')')?;
    let after_params = after[open + close + 1..].trim_start();
    let body = after_params.strip_prefix('{')?;
    let end = body.rfind('}')?;
    if !body[end + 1..].trim().is_empty() {
        return None;
    }
    Some(body[..end].trim().to_string())
}

fn unwrap_arrow_body(trimmed: &str) -> Option<String> {
    let mut index = skip_ws(trimmed, 0);
    let keyword = ["const", "let", "var"]
        .into_iter()
        .find(|keyword| keyword_at(trimmed, index, keyword))?;
    index = skip_ws(trimmed, index + keyword.len());
    let ident = ident_at(trimmed, index)?;
    index = skip_ws(trimmed, ident);
    if trimmed.as_bytes().get(index) != Some(&b'=') {
        return None;
    }
    index = skip_ws(trimmed, index + 1);
    if keyword_at(trimmed, index, "async") {
        index = skip_ws(trimmed, index + "async".len());
    }
    if trimmed.as_bytes().get(index) != Some(&b'(') {
        return None;
    }
    index += 1;
    while index < trimmed.len() && trimmed.as_bytes()[index] != b')' {
        index += 1;
    }
    if trimmed.as_bytes().get(index) != Some(&b')') {
        return None;
    }
    index = skip_ws(trimmed, index + 1);
    if !trimmed[index..].starts_with("=>") {
        return None;
    }
    index = skip_ws(trimmed, index + 2);
    let body = trimmed[index..].strip_prefix('{')?;
    let end = body.rfind('}')?;
    let tail = body[end + 1..].trim();
    if !tail.is_empty() && tail != ";" {
        return None;
    }
    Some(body[..end].trim().to_string())
}

fn keyword_at(text: &str, index: usize, keyword: &str) -> bool {
    let Some(rest) = text.get(index..) else {
        return false;
    };
    let Some(stripped) = rest.strip_prefix(keyword) else {
        return false;
    };
    stripped
        .chars()
        .next()
        .is_none_or(|char| !char.is_ascii_alphanumeric() && char != '_' && char != '$')
}

fn ident_at(text: &str, index: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let start = *bytes.get(index)?;
    if !(start.is_ascii_alphanumeric() || start == b'_') {
        return None;
    }
    let mut end = index + 1;
    while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_') {
        end += 1;
    }
    Some(end)
}

fn skip_ws(text: &str, mut index: usize) -> usize {
    while let Some(char) = text.get(index..).and_then(|rest| rest.chars().next()) {
        if !char.is_whitespace() {
            break;
        }
        index += char.len_utf8();
    }
    index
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
    if let Some(problem) = function_body_syntax(&code) {
        return Err(problem.to_string());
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
    while index < raw.len() {
        if raw[index..].starts_with("```") {
            index += 3;
            if let Some(end) = raw[index..].find("```") {
                index += end + 3;
            } else {
                index = raw.len();
            }
            without.push(' ');
            continue;
        }
        let Some(char) = raw[index..].chars().next() else {
            break;
        };
        without.push(char);
        index += char.len_utf8();
    }
    let trimmed = without.trim();
    let start = trimmed.rfind('[')?;
    let end = trimmed.rfind(']')?;
    if end < start || !trimmed[end + 1..].trim().is_empty() {
        return None;
    }
    parse_cues(&trimmed[start..=end])
}

#[cfg(test)]
mod tests {
    use super::{extract_cues, finalize_code, prepare_code};

    #[test]
    fn unwraps_arrows_and_rejects_top_level_await() {
        assert_eq!(
            prepare_code("function segment(root) {\n  return root;\n}"),
            "return root;"
        );
        assert_eq!(
            prepare_code("const play = (root) => {\n  return root;\n};"),
            "return root;"
        );
        assert_eq!(
            prepare_code("const play = async (root) => {\n  return root;\n}"),
            "return root;"
        );
        let wrapped = "const play = async (root) => {\n  await animate(root, { opacity: 1 });\n  return root;\n};";
        let error = finalize_code(wrapped).expect_err("await");
        assert!(error.contains("await"), "{error}");
        assert!(finalize_code("const run = async () => { await 1 };\nreturn root;").is_ok());
    }

    #[test]
    fn unfenced_chinese_cues_keep_their_characters() {
        let raw = "说明\n[{\"timeMs\":0,\"title\":\"开场标题\"}]";
        let cues = extract_cues(raw).expect("cues");
        assert_eq!(cues[0].title, "开场标题");
        let fenced = "```js\nconst title = \"开场\";\nreturn root;\n```\n[{\"timeMs\":800,\"title\":\"中文分镜\"}]";
        let after_code = extract_cues(fenced).expect("after code");
        assert_eq!(after_code[0].time_ms, 800);
        assert_eq!(after_code[0].title, "中文分镜");
    }
}
