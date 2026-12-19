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

fn unwrap_named_function(code: &str) -> Option<String> {
    let mut rest = code;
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

fn unwrap_arrow_function(code: &str) -> Option<String> {
    let bytes = code.as_bytes();
    let mut index = 0;
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    let start = |word: &str| -> bool {
        code.get(index..).is_some_and(|slice| {
            slice.starts_with(word)
                && slice
                    .as_bytes()
                    .get(word.len())
                    .is_some_and(|byte| byte.is_ascii_whitespace())
        })
    };
    if start("const") {
        index += 5;
    } else if start("let") {
        index += 3;
    } else if start("var") {
        index += 3;
    } else {
        return None;
    }
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if index >= bytes.len() || !(bytes[index].is_ascii_alphabetic() || bytes[index] == b'_' || bytes[index] == b'$') {
        return None;
    }
    index += 1;
    while index < bytes.len()
        && (bytes[index].is_ascii_alphanumeric() || bytes[index] == b'_' || bytes[index] == b'$')
    {
        index += 1;
    }
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'=' {
        return None;
    }
    index += 1;
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if code.get(index..).is_some_and(|slice| slice.starts_with("async")) {
        let after = index + 5;
        if code
            .as_bytes()
            .get(after)
            .is_some_and(|byte| byte.is_ascii_whitespace() || *byte == b'(')
        {
            index = after;
            while index < bytes.len() && bytes[index].is_ascii_whitespace() {
                index += 1;
            }
        }
    }
    if index >= bytes.len() || bytes[index] != b'(' {
        return None;
    }
    let close = code[index..].find(')')?;
    index = index + close + 1;
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if !code.get(index..).is_some_and(|slice| slice.starts_with("=>")) {
        return None;
    }
    index += 2;
    while index < bytes.len() && bytes[index].is_ascii_whitespace() {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'{' {
        return None;
    }
    let body = &code[index + 1..];
    let end = body.rfind('}')?;
    let mut trailing = body[end + 1..].trim();
    if trailing.starts_with(';') {
        trailing = trailing[1..].trim();
    }
    if !trailing.is_empty() {
        return None;
    }
    Some(body[..end].trim().to_string())
}

fn unwrap_function(code: &str) -> String {
    let trimmed = code.trim();
    if let Some(body) = unwrap_named_function(trimmed) {
        return body;
    }
    if let Some(body) = unwrap_arrow_function(trimmed) {
        return body;
    }
    trimmed.to_string()
}

pub fn prepare_code(raw: &str) -> String {
    unwrap_function(&extract_code(raw)).trim().to_string()
}

/// 与前端 finalizeModelCode 对齐的静态校验。桌面端不引入完整 JS 解析器（见 AGENTS.md），
/// 语法靠 check_structure；前端写回前会再跑 `new Function`，因此 Rust 不得放行前端静态必拒的结构。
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

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FilmJsonMeta {
    pub cues: Option<Vec<CueDraft>>,
    pub duration_ms: Option<i64>,
}

fn read_time_ms(value: &serde_json::Value) -> Option<i64> {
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
}

fn parse_cue_items(items: &[serde_json::Value]) -> Vec<CueDraft> {
    let mut cues = Vec::new();
    for item in items {
        if cues.len() >= MAX_CUES {
            break;
        }
        let Some(record) = item.as_object() else {
            continue;
        };
        let Some(time_ms) = record.get("timeMs").and_then(read_time_ms) else {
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
    cues
}

fn read_duration_ms(value: &serde_json::Value) -> Option<i64> {
    let ms = read_time_ms(value)?;
    if (2_000..=180_000).contains(&ms) {
        Some(ms)
    } else {
        None
    }
}

fn parse_film_json(text: &str) -> Option<FilmJsonMeta> {
    let value: serde_json::Value = serde_json::from_str(text.trim()).ok()?;
    if let Some(items) = value.as_array() {
        return Some(FilmJsonMeta {
            cues: Some(parse_cue_items(items)),
            duration_ms: None,
        });
    }
    let record = value.as_object()?;
    let cues = record
        .get("cues")
        .and_then(|value| value.as_array())
        .map(|items| parse_cue_items(items))
        .unwrap_or_default();
    let duration_ms = record.get("durationMs").and_then(read_duration_ms);
    Some(FilmJsonMeta {
        cues: Some(cues),
        duration_ms,
    })
}

fn strip_code_fences(raw: &str) -> String {
    // 按字符扫，避免无围栏回退时把 UTF-8 中文拆成 as char 乱码。
    let mut without = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if index + 2 < chars.len()
            && chars[index] == '`'
            && chars[index + 1] == '`'
            && chars[index + 2] == '`'
        {
            index += 3;
            while index + 2 < chars.len()
                && !(chars[index] == '`' && chars[index + 1] == '`' && chars[index + 2] == '`')
            {
                index += 1;
            }
            if index + 2 < chars.len() {
                index += 3;
            }
            without.push(' ');
            continue;
        }
        without.push(chars[index]);
        index += 1;
    }
    without
}

pub fn extract_film_json(raw: &str) -> FilmJsonMeta {
    for (lang, body) in fence_bodies(raw) {
        if lang == "json" {
            return parse_film_json(&body).unwrap_or_default();
        }
    }
    let trimmed = strip_code_fences(raw);
    let trimmed = trimmed.trim();
    if let (Some(start), Some(end)) = (trimmed.rfind('{'), trimmed.rfind('}')) {
        if end >= start && trimmed[end + 1..].trim().is_empty() {
            if let Some(meta) = parse_film_json(&trimmed[start..=end]) {
                return meta;
            }
        }
    }
    let Some(start) = trimmed.rfind('[') else {
        return FilmJsonMeta::default();
    };
    let Some(end) = trimmed.rfind(']') else {
        return FilmJsonMeta::default();
    };
    if end < start || !trimmed[end + 1..].trim().is_empty() {
        return FilmJsonMeta::default();
    }
    parse_film_json(&trimmed[start..=end]).unwrap_or_default()
}


#[cfg(test)]
pub fn extract_cues(raw: &str) -> Option<Vec<CueDraft>> {
    extract_film_json(raw).cues
}

#[cfg(test)]
mod tests {
    use super::{finalize_code, prepare_code};

    #[test]
    fn extracts_chinese_cues_without_fence() {
        use super::extract_cues;
        let raw = "```js
return tl;
```
[{\"timeMs\":0,\"title\":\"开场动画\"},{\"timeMs\":8000,\"title\":\"推导结束\"}]";
        let cues = extract_cues(raw).expect("cues");
        assert_eq!(cues[0].title, "开场动画");
        assert_eq!(cues[1].title, "推导结束");
    }

    #[test]
    fn unwraps_arrow_like_frontend() {
        let wrapped = "const run = (root) => {\n  root.textContent = \"ok\";\n  return root;\n};";
        let prepared = prepare_code(wrapped);
        assert!(prepared.contains("root.textContent"));
        assert!(!prepared.contains("const run"));
        assert!(finalize_code(wrapped).is_ok());
    }

    #[test]
    fn truncates_cue_title_by_code_points() {
        use super::extract_cues;
        let long: String = "标".repeat(30);
        let raw = format!(
            "```js\nreturn tl;\n```\n[{{\"timeMs\":0,\"title\":\"{long}\"}}]"
        );
        let cues = extract_cues(&raw).expect("cues");
        assert_eq!(cues[0].title.chars().count(), 24);
        assert_eq!(cues[0].title, "标".repeat(24));
    }

    #[test]
    fn parses_object_json_with_duration() {
        use super::extract_film_json;
        let raw = r#"```js
return tl;
```
```json
{"durationMs":90000,"cues":[{"timeMs":0,"title":"开场"},{"timeMs":80000,"title":"收尾"}]}
```"#;
        let meta = extract_film_json(raw);
        assert_eq!(meta.duration_ms, Some(90_000));
        let cues = meta.cues.expect("cues");
        assert_eq!(cues.len(), 2);
        assert_eq!(cues[0].title, "开场");
    }
}
