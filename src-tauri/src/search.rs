//! 联网搜索与网页读取：双层搜索（免 Key 公开搜索 DuckDuckGo / Wikipedia，或已配置的
//! Tavily / 博查 / Brave / SearXNG）+ 带 SSRF 防护的 fetch_url。
//! 搜索源配置与语言大模型共用 providers.json（searchProviders / activeSearchId / webSearchEnabled），
//! 密钥存在钥匙串 search-api-key:<id>，与 provider:<id>、tts-api-key:<id> 不冲突。

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::time::{Duration, Instant};

use serde::Serialize;
use url::Url;

use crate::error::CommandError;
use crate::providers::{char_len, contains_secret, has_control, valid_id, Catalog, SecretStore};

const MAX_SEARCH: usize = 16;
const SEARCH_TIMEOUT: Duration = Duration::from_secs(15);
const FETCH_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_RESPONSE_BYTES: usize = 1_500_000;
const MAX_TEXT_CHARS: usize = 12_000;
const MAX_SNIPPET_CHARS: usize = 400;
const MAX_REDIRECTS: usize = 5;
const USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 Htmlcise";
pub const TEST_QUERY: &str = "HTML5 Canvas";

pub const KINDS: [&str; 4] = ["tavily", "bocha", "brave", "searxng"];

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchProvider {
    pub id: String,
    pub name: String,
    pub kind: String,
    #[serde(rename = "baseUrl")]
    pub base_url: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSearchProvider {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub has_key: bool,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSaveInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub copy_key_from: String,
    #[serde(default)]
    pub activate: Option<bool>,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTestInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    /// true 时强制测试免 Key 默认搜索。
    #[serde(default)]
    pub keyless: bool,
    #[serde(default)]
    pub query: String,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebSearchInput {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub max_results: Option<usize>,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchUrlInput {
    #[serde(default)]
    pub url: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub ok: bool,
    pub provider: String,
    pub results: Vec<SearchHit>,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_used: Option<bool>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchResult {
    pub ok: bool,
    pub url: String,
    pub final_url: String,
    pub title: String,
    pub text: String,
    pub truncated: bool,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub struct PlannedSearchSave {
    pub catalog: Catalog,
    pub write_key: Option<(String, String)>,
    pub created: bool,
}

pub fn search_account(id: &str) -> String {
    format!("search-api-key:{id}")
}

pub fn new_search_id() -> String {
    format!("s{}", &crate::providers::new_id()[1..])
}

pub fn default_base(kind: &str) -> &'static str {
    match kind {
        "tavily" => "https://api.tavily.com",
        "bocha" => "https://api.bochaai.com",
        "brave" => "https://api.search.brave.com",
        _ => "",
    }
}

fn kind_label(kind: &str) -> &'static str {
    match kind {
        "tavily" => "Tavily",
        "bocha" => "博查",
        "brave" => "Brave",
        "searxng" => "SearXNG",
        _ => "搜索",
    }
}

/// 搜索源 Base URL：只要求 http/https、无账号密码/查询/锚点；保留路径，去掉结尾斜杠和已知接口后缀。
pub fn normalize_search_base(kind: &str, input: &str) -> Result<String, CommandError> {
    let mut trimmed = input.trim().trim_end_matches('/').to_string();
    if trimmed.is_empty() {
        trimmed = default_base(kind).to_string();
    }
    if trimmed.is_empty() {
        return Err(CommandError::new("需要 Base URL（SearXNG 实例地址）", "bad_request"));
    }
    if trimmed.len() > 300 || has_control(&trimmed) {
        return Err(CommandError::new("地址格式不对", "bad_url"));
    }
    let suffixes: &[&str] = match kind {
        "tavily" => &["/search"],
        "bocha" => &["/v1/web-search"],
        "brave" => &["/res/v1/web/search"],
        _ => &["/search"],
    };
    let lower = trimmed.to_ascii_lowercase();
    for suffix in suffixes {
        if lower.ends_with(suffix) {
            trimmed.truncate(trimmed.len() - suffix.len());
            break;
        }
    }
    while trimmed.ends_with('/') {
        trimmed.pop();
    }
    let url = Url::parse(&trimmed).map_err(|_| CommandError::new("地址格式不对", "bad_url"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(CommandError::new("只接受 http 或 https", "bad_url"));
    }
    if url.host_str().is_none() || !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(CommandError::new("地址格式不对", "bad_url"));
    }
    Ok(trimmed)
}

fn host_label(base_url: &str) -> String {
    Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| "搜索".to_string())
}

fn clean_kind(kind: &str) -> Result<String, CommandError> {
    let k = kind.trim().to_ascii_lowercase();
    if KINDS.contains(&k.as_str()) {
        Ok(k)
    } else {
        Err(CommandError::new("引擎类型只支持 Tavily / 博查 / Brave / SearXNG", "bad_request"))
    }
}

/// 从 providers.json 原始 JSON 读出搜索配置；缺字段时默认开启联网、免 Key 搜索。
pub fn parse_search(value: &serde_json::Value) -> (bool, Vec<SearchProvider>, String) {
    let enabled = value.get("webSearchEnabled").and_then(serde_json::Value::as_bool).unwrap_or(true);
    let mut items: Vec<SearchProvider> = Vec::new();
    if let Some(list) = value.get("searchProviders").and_then(serde_json::Value::as_array) {
        for raw in list {
            let text = |key: &str| raw.get(key).and_then(serde_json::Value::as_str).unwrap_or("").trim().to_string();
            let id = text("id");
            if !valid_id(&id) || items.iter().any(|item| item.id == id) {
                continue;
            }
            let Ok(kind) = clean_kind(&text("kind")) else { continue };
            let Ok(base_url) = normalize_search_base(&kind, &text("baseUrl")) else { continue };
            let mut name = text("name");
            if name.is_empty() {
                name = host_label(&base_url);
            }
            if char_len(&name) > 40 || has_control(&name) {
                continue;
            }
            items.push(SearchProvider { id, name, kind, base_url });
            if items.len() >= MAX_SEARCH {
                break;
            }
        }
    }
    let active = value
        .get("activeSearchId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let active = if items.iter().any(|item| item.id == active) { active } else { String::new() };
    (enabled, items, active)
}

fn read_key(store: &dyn SecretStore, id: &str) -> Result<String, CommandError> {
    Ok(store
        .get(&search_account(id))
        .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?
        .map(|v| v.trim().to_string())
        .unwrap_or_default())
}

pub fn to_public(catalog: &Catalog, store: &dyn SecretStore) -> Result<Vec<PublicSearchProvider>, CommandError> {
    let mut out = Vec::new();
    for item in &catalog.search_providers {
        out.push(PublicSearchProvider {
            id: item.id.clone(),
            name: item.name.clone(),
            kind: item.kind.clone(),
            base_url: item.base_url.clone(),
            has_key: !read_key(store, &item.id)?.is_empty(),
        });
    }
    Ok(out)
}

pub fn copied_key(store: &dyn SecretStore, input: &SearchSaveInput) -> Result<Option<String>, CommandError> {
    let from = input.copy_key_from.trim();
    if !input.id.trim().is_empty() || !input.api_key.trim().is_empty() || from.is_empty() {
        return Ok(None);
    }
    let key = read_key(store, from)?;
    Ok(if key.is_empty() { None } else { Some(key) })
}

pub fn prepare_save(catalog: &Catalog, input: &SearchSaveInput, new_id: &str) -> Result<PlannedSearchSave, CommandError> {
    let kind = clean_kind(&input.kind)?;
    let base_url = normalize_search_base(&kind, &input.base_url)?;
    let api_key = input.api_key.trim().to_string();
    if char_len(api_key.trim()) > 512 || has_control(&api_key) {
        return Err(CommandError::new("密钥格式不对", "bad_request"));
    }
    let mut name = input.name.trim().to_string();
    if char_len(&name) > 40 {
        return Err(CommandError::new("名称太长", "bad_request"));
    }
    if name.is_empty() {
        name = format!("{} · {}", kind_label(&kind), host_label(&base_url)).chars().take(40).collect();
    }
    if has_control(&name) {
        return Err(CommandError::new("格式不对", "bad_request"));
    }
    if contains_secret(&name, &api_key) || contains_secret(&base_url, &api_key) {
        return Err(CommandError::new("不能把密钥写进配置", "bad_request"));
    }
    let requested = input.id.trim();
    let exists = catalog.search_providers.iter().any(|item| item.id == requested);
    if !requested.is_empty() && !exists {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    let created = requested.is_empty();
    let id = if created {
        if catalog.search_providers.len() >= MAX_SEARCH {
            return Err(CommandError::new("配置太多了", "bad_request"));
        }
        if !valid_id(new_id) || catalog.search_providers.iter().any(|item| item.id == new_id) {
            return Err(CommandError::new("无法保存", "bad_request"));
        }
        new_id.to_string()
    } else {
        requested.to_string()
    };
    let next = SearchProvider { id: id.clone(), name, kind, base_url };
    let mut search_providers = catalog.search_providers.clone();
    if exists {
        for item in search_providers.iter_mut() {
            if item.id == id {
                *item = next.clone();
            }
        }
    } else {
        search_providers.push(next);
    }
    let activate = input.activate.unwrap_or(false);
    let active_search_id = if activate { id.clone() } else { catalog.active_search_id.clone() };
    Ok(PlannedSearchSave {
        catalog: Catalog {
            search_providers,
            active_search_id,
            ..catalog.clone()
        },
        write_key: if api_key.is_empty() { None } else { Some((search_account(&id), api_key)) },
        created,
    })
}

pub fn write_secret(store: &dyn SecretStore, planned: &PlannedSearchSave) -> Result<(), CommandError> {
    if let Some((account, secret)) = &planned.write_key {
        store
            .put(account, secret)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    }
    Ok(())
}

pub fn rollback_secret(store: &dyn SecretStore, planned: &PlannedSearchSave) {
    if planned.created {
        if let Some((account, _)) = &planned.write_key {
            let _ = store.remove(account);
        }
    }
}

/// 空 id 表示切回免 Key 默认搜索。
pub fn activate(catalog: &Catalog, id: &str) -> Result<Catalog, CommandError> {
    let id = id.trim();
    if !id.is_empty() && !catalog.search_providers.iter().any(|item| item.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    Ok(Catalog {
        active_search_id: id.to_string(),
        ..catalog.clone()
    })
}

pub fn plan_delete(catalog: &Catalog, id: &str) -> Result<Catalog, CommandError> {
    if !catalog.search_providers.iter().any(|item| item.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    Ok(Catalog {
        search_providers: catalog.search_providers.iter().filter(|item| item.id != id).cloned().collect(),
        active_search_id: if catalog.active_search_id == id { String::new() } else { catalog.active_search_id.clone() },
        ..catalog.clone()
    })
}

pub fn remove_secret(store: &dyn SecretStore, id: &str) -> Result<(), CommandError> {
    store
        .remove(&search_account(id))
        .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))
}

pub fn clear_key(catalog: &Catalog, store: &dyn SecretStore, id: &str) -> Result<(), CommandError> {
    if !catalog.search_providers.iter().any(|item| item.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    remove_secret(store, id)
}

pub fn set_enabled(catalog: &Catalog, enabled: bool) -> Catalog {
    Catalog {
        web_search_enabled: enabled,
        ..catalog.clone()
    }
}

// ---------- 文本工具 ----------

fn truncate_chars(value: &str, max: usize) -> (String, bool) {
    if value.chars().count() <= max {
        (value.to_string(), false)
    } else {
        (value.chars().take(max).collect::<String>() + "…", true)
    }
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok());
            if let Some(byte) = hex {
                out.push(byte);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        let c = *byte as char;
        if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '~') {
            out.push(c);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn decode_entities(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        let end = tail[1..].find(';').map(|i| i + 1).filter(|i| *i <= 12);
        let Some(end) = end else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let entity = &tail[1..end];
        let decoded = if let Some(num) = entity.strip_prefix('#') {
            let code = if let Some(hex) = num.strip_prefix(['x', 'X']) {
                u32::from_str_radix(hex, 16).ok()
            } else {
                num.parse::<u32>().ok()
            };
            code.and_then(char::from_u32)
        } else {
            match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                "nbsp" => Some(' '),
                "ensp" | "emsp" | "thinsp" => Some(' '),
                "mdash" => Some('—'),
                "ndash" => Some('–'),
                "hellip" => Some('…'),
                "ldquo" => Some('“'),
                "rdquo" => Some('”'),
                "lsquo" => Some('‘'),
                "rsquo" => Some('’'),
                "middot" => Some('·'),
                "copy" => Some('©'),
                "times" => Some('×'),
                "minus" => Some('−'),
                _ => None,
            }
        };
        match decoded {
            Some(c) => out.push(c),
            None => out.push_str(&tail[..=end]),
        }
        rest = &tail[end + 1..];
    }
    out.push_str(rest);
    out
}

fn collapse_inline(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 去掉标签，保留文本。
fn strip_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

fn find_ci(haystack: &str, needle: &str, from: usize) -> Option<usize> {
    if from > haystack.len() {
        return None;
    }
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() || h.len() < n.len() {
        return None;
    }
    (from..=h.len() - n.len()).find(|&i| h[i..i + n.len()].eq_ignore_ascii_case(n) && haystack.is_char_boundary(i))
}

/// 删除 <tag ...>...</tag> 整块（含内容）。
fn remove_blocks(html: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let close = format!("</{tag}");
    let mut out = String::with_capacity(html.len());
    let mut pos = 0;
    while let Some(start) = find_ci(html, &open, pos) {
        let after = html.as_bytes().get(start + open.len()).copied();
        if !matches!(after, Some(b'>') | Some(b' ') | Some(b'\n') | Some(b'\t') | Some(b'\r') | Some(b'/')) {
            out.push_str(&html[pos..start + open.len()]);
            pos = start + open.len();
            continue;
        }
        out.push_str(&html[pos..start]);
        out.push(' ');
        let Some(tag_end) = html[start..].find('>') else {
            return out;
        };
        let content_start = start + tag_end + 1;
        if html.as_bytes()[start + tag_end - 1] == b'/' {
            pos = content_start;
            continue;
        }
        match find_ci(html, &close, content_start) {
            Some(end) => {
                pos = html[end..].find('>').map(|i| end + i + 1).unwrap_or(html.len());
            }
            None => return out,
        }
    }
    out.push_str(&html[pos..]);
    out
}

fn remove_comments(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        match rest[start + 4..].find("-->") {
            Some(end) => rest = &rest[start + 4 + end + 3..],
            None => return out,
        }
    }
    out.push_str(rest);
    out
}

fn extract_title(html: &str) -> String {
    let Some(start) = find_ci(html, "<title", 0) else { return String::new() };
    let Some(gt) = html[start..].find('>') else { return String::new() };
    let content_start = start + gt + 1;
    let end = find_ci(html, "</title", content_start).unwrap_or(html.len());
    collapse_inline(&decode_entities(&html[content_start..end]))
}

const BLOCK_TAGS: [&str; 22] = [
    "p", "div", "br", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "tr", "table", "section", "article",
    "header", "footer", "blockquote", "pre", "hr", "main",
];

/// HTML → 可读纯文本：去脚本样式、块级标签换行、解码实体、合并空白。返回 (标题, 文本)。
pub fn html_to_text(html: &str) -> (String, String) {
    let title = extract_title(html);
    let mut body = remove_comments(html);
    for tag in ["script", "style", "noscript", "svg", "template", "iframe", "head", "nav", "canvas"] {
        body = remove_blocks(&body, tag);
    }
    let mut out = String::with_capacity(body.len());
    let mut chars = body.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if c != '<' {
            out.push(c);
            continue;
        }
        let Some(rel_end) = body[i..].find('>') else {
            break;
        };
        let tag_src = &body[i + 1..i + rel_end];
        let name: String = tag_src
            .trim_start_matches('/')
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .collect::<String>()
            .to_ascii_lowercase();
        if BLOCK_TAGS.contains(&name.as_str()) {
            out.push('\n');
        } else {
            out.push(' ');
        }
        while let Some(&(j, _)) = chars.peek() {
            if j >= i + rel_end {
                chars.next();
                break;
            }
            chars.next();
        }
    }
    let decoded = decode_entities(&out);
    let mut lines: Vec<String> = Vec::new();
    for line in decoded.lines() {
        let clean = collapse_inline(line);
        if !clean.is_empty() {
            lines.push(clean);
        }
    }
    (title, lines.join("\n"))
}

// ---------- 搜索结果解析 ----------

fn attr_value(tag: &str, attr: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find(attr) {
        let at = from + i;
        let before_ok = at == 0 || !lower.as_bytes()[at - 1].is_ascii_alphanumeric();
        let rest = &tag[at + attr.len()..];
        let rest_trim = rest.trim_start();
        if before_ok && rest_trim.starts_with('=') {
            let value = rest_trim[1..].trim_start();
            let quote = value.chars().next()?;
            if quote == '"' || quote == '\'' {
                let end = value[1..].find(quote)?;
                return Some(value[1..1 + end].to_string());
            }
            let end = value.find(|c: char| c.is_whitespace() || c == '>').unwrap_or(value.len());
            return Some(value[..end].to_string());
        }
        from = at + attr.len();
    }
    None
}

fn class_has(tag: &str, class: &str) -> bool {
    attr_value(tag, "class")
        .map(|c| c.split_whitespace().any(|item| item == class))
        .unwrap_or(false)
}

/// DuckDuckGo 的跳转链接 //duckduckgo.com/l/?uddg=<encoded> 还原为真实地址。
fn unwrap_ddg(href: &str) -> String {
    let href = decode_entities(href.trim());
    let absolute = if href.starts_with("//") { format!("https:{href}") } else { href.clone() };
    if let Ok(url) = Url::parse(&absolute) {
        if url.host_str().is_some_and(|h| h.ends_with("duckduckgo.com")) && url.path().starts_with("/l/") {
            if let Some((_, v)) = url.query_pairs().find(|(k, _)| k == "uddg") {
                return v.into_owned();
            }
        }
    }
    if let Some(i) = href.find("uddg=") {
        let raw = &href[i + 5..];
        let end = raw.find('&').unwrap_or(raw.len());
        return percent_decode(&raw[..end]);
    }
    absolute
}

fn clean_hit(title: &str, url: &str, snippet: &str) -> Option<SearchHit> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return None;
    }
    let title = collapse_inline(&decode_entities(&strip_tags(title)));
    let snippet = truncate_chars(&collapse_inline(&decode_entities(&strip_tags(snippet))), MAX_SNIPPET_CHARS).0;
    Some(SearchHit {
        title: if title.is_empty() { url.clone() } else { title },
        url,
        snippet,
    })
}

/// 解析 DuckDuckGo HTML 版与 Lite 版结果页。
pub fn parse_duckduckgo(html: &str) -> Vec<SearchHit> {
    let mut hits: Vec<SearchHit> = Vec::new();
    // HTML 版：<a class="result__a" href="...">title</a>，摘要在随后的 result__snippet。
    let mut pos = 0;
    while let Some(start) = html[pos..].find("<a ").map(|i| pos + i) {
        let Some(tag_end) = html[start..].find('>').map(|i| start + i) else { break };
        let tag = &html[start..tag_end];
        pos = tag_end + 1;
        if !(class_has(tag, "result__a") || class_has(tag, "result-link")) {
            continue;
        }
        let Some(href) = attr_value(tag, "href") else { continue };
        let close = find_ci(html, "</a", pos).unwrap_or(html.len());
        let title = &html[pos..close];
        // 摘要：到下一个结果链接之前的 result__snippet / result-snippet
        let next_link = html[close..]
            .find("result__a")
            .map(|i| close + i)
            .unwrap_or(html.len());
        let region = &html[close..next_link.max(close)];
        let mut snippet = String::new();
        for marker in ["result__snippet", "result-snippet"] {
            if let Some(m) = region.find(marker) {
                if let Some(gt) = region[m..].find('>') {
                    let s = m + gt + 1;
                    let e = find_ci(region, "</", s).unwrap_or(region.len());
                    // 摘要里可能有嵌套 <b>，取到所在元素结束前的所有文本
                    let container_end = find_ci(region, if marker == "result__snippet" { "</a" } else { "</td" }, s).unwrap_or(e);
                    snippet = region[s..container_end.max(s)].to_string();
                    break;
                }
            }
        }
        let url = unwrap_ddg(&href);
        if url.contains("duckduckgo.com/y.js") {
            continue; // 广告
        }
        if let Some(hit) = clean_hit(title, &url, &snippet) {
            if !hits.iter().any(|h| h.url == hit.url) {
                hits.push(hit);
            }
        }
    }
    hits
}

fn str_field<'a>(value: &'a serde_json::Value, keys: &[&str]) -> &'a str {
    for key in keys {
        if let Some(s) = value.get(*key).and_then(serde_json::Value::as_str) {
            if !s.trim().is_empty() {
                return s;
            }
        }
    }
    ""
}

pub fn parse_provider_results(kind: &str, body: &str) -> Result<Vec<SearchHit>, String> {
    let value: serde_json::Value = serde_json::from_str(body).map_err(|_| "返回内容不是 JSON".to_string())?;
    let (list, title_keys, snippet_keys): (Option<&Vec<serde_json::Value>>, &[&str], &[&str]) = match kind {
        "tavily" => (value.get("results").and_then(|v| v.as_array()), &["title"], &["content"]),
        "bocha" => (
            value.pointer("/data/webPages/value").and_then(|v| v.as_array()),
            &["name"],
            &["summary", "snippet"],
        ),
        "brave" => (
            value.pointer("/web/results").and_then(|v| v.as_array()),
            &["title"],
            &["description"],
        ),
        _ => (value.get("results").and_then(|v| v.as_array()), &["title"], &["content"]),
    };
    let Some(list) = list else {
        // 博查在没有网页结果时可能没有 webPages 字段，视为 0 条。
        if kind == "bocha" && value.get("data").is_some() {
            return Ok(Vec::new());
        }
        if kind == "brave" && value.is_object() {
            return Ok(Vec::new());
        }
        return Err("返回格式无法识别".to_string());
    };
    let mut hits = Vec::new();
    for item in list {
        if let Some(hit) = clean_hit(str_field(item, title_keys), str_field(item, &["url"]), str_field(item, snippet_keys)) {
            hits.push(hit);
        }
    }
    Ok(hits)
}

fn redact(message: String, secret: &str) -> String {
    if contains_secret(&message, secret) || (!secret.is_empty() && message.contains(secret)) {
        message.replace(secret, "…")
    } else {
        message
    }
}

fn status_error(status: u16) -> String {
    match status {
        401 | 403 => format!("密钥无效或无权限 ({status})"),
        429 => "请求过于频繁或额度已用完 (429)".to_string(),
        404 => "接口地址不存在 (404)".to_string(),
        _ => format!("搜索失败 ({status})"),
    }
}

// ---------- 网络 ----------

struct HttpReply {
    status: u16,
    body: String,
    location: Option<String>,
    content_type: String,
    truncated: bool,
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(USER_AGENT)
        .build()
        .map_err(|_| "无法发起请求".to_string())
}

async fn send(request: reqwest::RequestBuilder, cap: usize) -> Result<HttpReply, String> {
    let response = request.send().await.map_err(|error| {
        if error.is_timeout() { "请求超时".to_string() } else { "无法连接".to_string() }
    })?;
    let status = response.status().as_u16();
    let location = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let mut response = response;
    let mut bytes: Vec<u8> = Vec::new();
    let mut truncated = false;
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let room = cap.saturating_sub(bytes.len());
                if chunk.len() > room {
                    bytes.extend_from_slice(&chunk[..room]);
                    truncated = true;
                    break;
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(error) => {
                if bytes.is_empty() {
                    return Err(if error.is_timeout() { "请求超时".to_string() } else { "读取响应失败".to_string() });
                }
                truncated = true;
                break;
            }
        }
    }
    Ok(HttpReply {
        status,
        body: String::from_utf8_lossy(&bytes).into_owned(),
        location,
        content_type,
        truncated,
    })
}

fn env_or(name: &str, fallback: &str) -> String {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

fn has_cjk(text: &str) -> bool {
    text.chars().any(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

async fn duckduckgo(query: &str, limit: usize) -> Result<Vec<SearchHit>, String> {
    let client = client()?;
    let base = env_or("AWB_SEARCH_DDG_URL", "https://html.duckduckgo.com/html/");
    let reply = send(
        client
            .post(&base)
            .timeout(SEARCH_TIMEOUT)
            .header("accept", "text/html")
            .form(&[("q", query), ("kl", if has_cjk(query) { "cn-zh" } else { "wt-wt" })]),
        MAX_RESPONSE_BYTES,
    )
    .await?;
    if !(200..300).contains(&reply.status) {
        return Err(format!("DuckDuckGo {}", status_error(reply.status)));
    }
    let mut hits = parse_duckduckgo(&reply.body);
    hits.truncate(limit);
    Ok(hits)
}

async fn wikipedia(query: &str, limit: usize) -> Result<Vec<SearchHit>, String> {
    let client = client()?;
    let lang_base = if has_cjk(query) {
        env_or("AWB_SEARCH_WIKI_ZH_URL", "https://zh.wikipedia.org")
    } else {
        env_or("AWB_SEARCH_WIKI_EN_URL", "https://en.wikipedia.org")
    };
    let url = format!(
        "{lang_base}/w/api.php?action=query&list=search&format=json&utf8=1&srlimit={limit}&srprop=snippet&srsearch={}",
        percent_encode(query)
    );
    let reply = send(client.get(&url).timeout(SEARCH_TIMEOUT).header("accept", "application/json"), MAX_RESPONSE_BYTES).await?;
    if !(200..300).contains(&reply.status) {
        return Err(format!("Wikipedia {}", status_error(reply.status)));
    }
    // 搜索接口不带 URL，按标题拼条目地址。
    let value: serde_json::Value = serde_json::from_str(&reply.body).map_err(|_| "Wikipedia 返回内容不是 JSON".to_string())?;
    let mut hits = Vec::new();
    if let Some(list) = value.pointer("/query/search").and_then(|v| v.as_array()) {
        for item in list {
            let title = item.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let snippet = item.get("snippet").and_then(|v| v.as_str()).unwrap_or("");
            let url = format!("{lang_base}/wiki/{}", percent_encode(&title.replace(' ', "_")).replace("%2F", "/"));
            if let Some(hit) = clean_hit(title, &url, snippet) {
                hits.push(hit);
            }
        }
    }
    hits.truncate(limit);
    Ok(hits)
}

/// 免 Key：DuckDuckGo 优先，失败或 0 条时用 Wikipedia 兜底。
async fn keyless_search(query: &str, limit: usize) -> (String, Result<Vec<SearchHit>, String>, bool) {
    let ddg = duckduckgo(query, limit).await;
    if let Ok(hits) = &ddg {
        if !hits.is_empty() {
            return ("duckduckgo".to_string(), Ok(hits.clone()), false);
        }
    }
    match wikipedia(query, limit).await {
        Ok(hits) if !hits.is_empty() => ("wikipedia".to_string(), Ok(hits), true),
        Ok(_) => match ddg {
            Ok(_) => ("duckduckgo".to_string(), Ok(Vec::new()), false),
            Err(_) => ("wikipedia".to_string(), Ok(Vec::new()), true),
        },
        Err(wiki_error) => {
            let message = match ddg {
                Err(ddg_error) => format!("{ddg_error}；{wiki_error}"),
                Ok(_) => wiki_error,
            };
            ("duckduckgo".to_string(), Err(message), false)
        }
    }
}

pub(crate) struct Target {
    kind: String,
    name: String,
    base_url: String,
    key: String,
}

async fn provider_search(target: &Target, query: &str, limit: usize) -> Result<Vec<SearchHit>, String> {
    let client = client()?;
    let base = target.base_url.trim_end_matches('/');
    let request = match target.kind.as_str() {
        "tavily" => {
            let mut body = serde_json::json!({ "query": query, "max_results": limit, "search_depth": "basic" });
            body["api_key"] = serde_json::Value::String(target.key.clone());
            let mut req = client.post(format!("{base}/search")).json(&body);
            if !target.key.is_empty() {
                req = req.bearer_auth(&target.key);
            }
            req
        }
        "bocha" => {
            let body = serde_json::json!({ "query": query, "count": limit, "summary": true });
            let mut req = client.post(format!("{base}/v1/web-search")).json(&body);
            if !target.key.is_empty() {
                req = req.bearer_auth(&target.key);
            }
            req
        }
        "brave" => {
            let mut req = client
                .get(format!("{base}/res/v1/web/search?q={}&count={limit}", percent_encode(query)))
                .header("accept", "application/json");
            if !target.key.is_empty() {
                req = req.header("X-Subscription-Token", target.key.clone());
            }
            req
        }
        _ => {
            let mut req = client
                .get(format!("{base}/search?q={}&format=json", percent_encode(query)))
                .header("accept", "application/json");
            if !target.key.is_empty() {
                req = req.bearer_auth(&target.key);
            }
            req
        }
    };
    let reply = send(request.timeout(SEARCH_TIMEOUT), MAX_RESPONSE_BYTES)
        .await
        .map_err(|e| redact(e, &target.key))?;
    if !(200..300).contains(&reply.status) {
        let detail = serde_json::from_str::<serde_json::Value>(&reply.body)
            .ok()
            .and_then(|v| {
                ["detail", "message", "msg", "error"]
                    .iter()
                    .find_map(|k| match v.get(*k) {
                        Some(serde_json::Value::String(s)) => Some(s.clone()),
                        Some(obj) if obj.is_object() => obj.get("message").and_then(|m| m.as_str()).map(str::to_string),
                        _ => None,
                    })
            })
            .map(|s| truncate_chars(&collapse_inline(&s), 160).0)
            .unwrap_or_default();
        let message = if detail.is_empty() {
            status_error(reply.status)
        } else {
            format!("{}：{}", status_error(reply.status), detail)
        };
        return Err(redact(message, &target.key));
    }
    let mut hits = parse_provider_results(&target.kind, &reply.body).map_err(|e| {
        if target.kind == "searxng" && reply.body.trim_start().starts_with('<') {
            "SearXNG 返回的是网页而不是 JSON，请确认实例已开启 format=json".to_string()
        } else {
            e
        }
    })?;
    hits.truncate(limit);
    Ok(hits)
}

fn clamp_limit(value: Option<usize>, default: usize) -> usize {
    value.unwrap_or(default).clamp(1, 10)
}

fn clean_query(query: &str) -> Result<String, String> {
    let q = collapse_inline(query);
    if q.is_empty() {
        return Err("缺少搜索关键词".to_string());
    }
    if q.chars().count() > 400 {
        return Err("搜索关键词太长".to_string());
    }
    Ok(q)
}

fn fail_search(provider: &str, error: String, elapsed_ms: u64) -> SearchResult {
    SearchResult {
        ok: false,
        provider: provider.to_string(),
        results: Vec::new(),
        elapsed_ms,
        error: Some(error),
        fallback_used: None,
    }
}

fn target_from(catalog: &Catalog, store: &dyn SecretStore, id: &str) -> Result<Target, String> {
    let item = catalog
        .search_providers
        .iter()
        .find(|item| item.id == id)
        .ok_or_else(|| "没有这个搜索源".to_string())?;
    let key = read_key(store, &item.id).map_err(|e| e.to_string())?;
    Ok(Target {
        kind: item.kind.clone(),
        name: item.name.clone(),
        base_url: item.base_url.clone(),
        key,
    })
}

/// 面板里的「测试搜索」：先同步解析出要测的搜索源与密钥（钥匙串引用不能跨 await），如实报告失败，不偷偷回退。
pub(crate) enum TestPlan {
    Keyless { query: String },
    Provider { target: Target, query: String },
    Failed(SearchResult),
}

pub fn plan_test(catalog: &Catalog, store: &dyn SecretStore, input: &SearchTestInput) -> TestPlan {
    let query = match clean_query(if input.query.trim().is_empty() { TEST_QUERY } else { &input.query }) {
        Ok(q) => q,
        Err(e) => return TestPlan::Failed(fail_search("", e, 0)),
    };
    let id = input.id.trim();
    let keyless = input.keyless || (id.is_empty() && input.kind.trim().is_empty() && input.base_url.trim().is_empty());
    if keyless {
        return TestPlan::Keyless { query };
    }
    let saved = if id.is_empty() { None } else { catalog.search_providers.iter().find(|item| item.id == id) };
    if !id.is_empty() && saved.is_none() {
        return TestPlan::Failed(fail_search("", "没有这个搜索源".to_string(), 0));
    }
    let kind = match clean_kind(if input.kind.trim().is_empty() { saved.map(|s| s.kind.as_str()).unwrap_or("") } else { &input.kind }) {
        Ok(k) => k,
        Err(e) => return TestPlan::Failed(fail_search("", e.to_string(), 0)),
    };
    let base_input = if input.base_url.trim().is_empty() { saved.map(|s| s.base_url.as_str()).unwrap_or("") } else { input.base_url.as_str() };
    let base_url = match normalize_search_base(&kind, base_input) {
        Ok(b) => b,
        Err(e) => return TestPlan::Failed(fail_search(&kind, e.to_string(), 0)),
    };
    let key = if !input.api_key.trim().is_empty() {
        input.api_key.trim().to_string()
    } else if let Some(saved) = saved {
        read_key(store, &saved.id).unwrap_or_default()
    } else {
        String::new()
    };
    if key.is_empty() && kind != "searxng" {
        return TestPlan::Failed(fail_search(&kind, "还没有填写 API Key".to_string(), 0));
    }
    TestPlan::Provider { target: Target { kind, name: String::new(), base_url, key }, query }
}

async fn keyless_result(query: &str, limit: usize, started: Instant) -> SearchResult {
    let (provider, result, fallback) = keyless_search(query, limit).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(results) => SearchResult {
            ok: true,
            provider,
            results,
            elapsed_ms,
            error: None,
            fallback_used: if fallback { Some(true) } else { None },
        },
        Err(error) => fail_search(&provider, error, elapsed_ms),
    }
}

pub async fn run_test(plan: TestPlan) -> SearchResult {
    let started = Instant::now();
    match plan {
        TestPlan::Failed(result) => result,
        TestPlan::Keyless { query } => keyless_result(&query, 3, started).await,
        TestPlan::Provider { target, query } => match provider_search(&target, &query, 3).await {
            Ok(results) => SearchResult {
                ok: true,
                provider: target.kind.clone(),
                results,
                elapsed_ms: started.elapsed().as_millis() as u64,
                error: None,
                fallback_used: None,
            },
            Err(error) => fail_search(&target.kind, error, started.elapsed().as_millis() as u64),
        },
    }
}

/// Agent 的 web_search：按当前搜索源执行；已配置的源失败时回退到免 Key 搜索并注明原因。
pub(crate) enum SearchPlan {
    Keyless { query: String, limit: usize },
    Provider { target: Target, query: String, limit: usize },
    Failed(SearchResult),
}

pub fn plan_web_search(catalog: &Catalog, store: &dyn SecretStore, input: &WebSearchInput) -> SearchPlan {
    if !catalog.web_search_enabled {
        return SearchPlan::Failed(fail_search("", "联网搜索已被用户关闭".to_string(), 0));
    }
    let query = match clean_query(&input.query) {
        Ok(q) => q,
        Err(e) => return SearchPlan::Failed(fail_search("", e, 0)),
    };
    let limit = clamp_limit(input.max_results, 5);
    if !catalog.active_search_id.is_empty() {
        return match target_from(catalog, store, &catalog.active_search_id) {
            Ok(target) => SearchPlan::Provider { target, query, limit },
            Err(e) => SearchPlan::Failed(fail_search("", e, 0)),
        };
    }
    SearchPlan::Keyless { query, limit }
}

pub async fn run_web_search(plan: SearchPlan) -> SearchResult {
    let started = Instant::now();
    match plan {
        SearchPlan::Failed(result) => result,
        SearchPlan::Keyless { query, limit } => keyless_result(&query, limit, started).await,
        SearchPlan::Provider { target, query, limit } => match provider_search(&target, &query, limit).await {
            Ok(results) => SearchResult {
                ok: true,
                provider: target.name.clone(),
                results,
                elapsed_ms: started.elapsed().as_millis() as u64,
                error: None,
                fallback_used: None,
            },
            Err(error) => {
                let (provider, fallback, _) = keyless_search(&query, limit).await;
                let elapsed_ms = started.elapsed().as_millis() as u64;
                match fallback {
                    Ok(results) => SearchResult {
                        ok: true,
                        provider,
                        results,
                        elapsed_ms,
                        error: Some(format!("{} 失败：{}；已改用免 Key 公开搜索", target.name, error)),
                        fallback_used: Some(true),
                    },
                    Err(fallback_error) => fail_search(
                        &target.name,
                        format!("{} 失败：{}；免 Key 搜索也失败：{}", target.name, error, fallback_error),
                        elapsed_ms,
                    ),
                }
            }
        },
    }
}

// ---------- fetch_url 与 SSRF ----------

pub fn ip_is_blocked(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => ipv4_blocked(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return ipv4_blocked(mapped);
            }
            if let Some(compat) = ipv4_compatible(v6) {
                return ipv4_blocked(compat);
            }
            v6.is_loopback()
                || v6.is_unspecified()
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

fn ipv4_compatible(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let s = v6.segments();
    if s[..6].iter().all(|x| *x == 0) && !(s[6] == 0 && (s[7] == 0 || s[7] == 1)) {
        Some(Ipv4Addr::new((s[6] >> 8) as u8, s[6] as u8, (s[7] >> 8) as u8, s[7] as u8))
    } else {
        None
    }
}

fn ipv4_blocked(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 0
        || o[0] == 127
        || o[0] == 10
        || (o[0] == 172 && (16..=31).contains(&o[1]))
        || (o[0] == 192 && o[1] == 168)
        || (o[0] == 169 && o[1] == 254)
}

fn host_is_blocked_name(host: &str) -> bool {
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    host == "localhost" || host.ends_with(".localhost") || host == "local" || host.ends_with(".local")
}

/// 校验 URL 并解析主机，返回可用于固定解析的地址；任何内网/本机地址都拒绝。
pub fn check_public_url(url: &Url) -> Result<Vec<std::net::SocketAddr>, String> {
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("只允许 http 或 https 链接".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("链接里不能带账号密码".to_string());
    }
    let Some(host) = url.host_str() else {
        return Err("链接缺少主机名".to_string());
    };
    if host_is_blocked_name(host) {
        return Err("不允许访问本机或内网地址".to_string());
    }
    let literal = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = literal.parse::<IpAddr>() {
        if ip_is_blocked(ip) {
            return Err("不允许访问本机或内网地址".to_string());
        }
    }
    let port = url.port_or_known_default().unwrap_or(80);
    let addrs: Vec<std::net::SocketAddr> = (literal, port)
        .to_socket_addrs()
        .map_err(|_| "域名解析失败".to_string())?
        .collect();
    if addrs.is_empty() {
        return Err("域名解析失败".to_string());
    }
    if addrs.iter().any(|addr| ip_is_blocked(addr.ip())) {
        return Err("不允许访问本机或内网地址".to_string());
    }
    Ok(addrs)
}

fn fail_fetch(url: &str, error: String, elapsed_ms: u64) -> FetchResult {
    FetchResult {
        ok: false,
        url: url.to_string(),
        final_url: String::new(),
        title: String::new(),
        text: String::new(),
        truncated: false,
        elapsed_ms,
        error: Some(error),
    }
}

pub async fn fetch_url(catalog: &Catalog, input: &FetchUrlInput) -> FetchResult {
    let started = Instant::now();
    let ms = |s: Instant| s.elapsed().as_millis() as u64;
    let raw = input.url.trim().to_string();
    if !catalog.web_search_enabled {
        return fail_fetch(&raw, "联网搜索已被用户关闭".to_string(), 0);
    }
    if raw.is_empty() || raw.len() > 2048 || has_control(&raw) {
        return fail_fetch(&raw, "链接格式不对".to_string(), 0);
    }
    let mut current = match Url::parse(&raw) {
        Ok(url) => url,
        Err(_) => return fail_fetch(&raw, "链接格式不对".to_string(), 0),
    };
    for _ in 0..=MAX_REDIRECTS {
        let host = current.host_str().unwrap_or("").trim_start_matches('[').trim_end_matches(']').to_string();
        let addrs = match check_public_url(&current) {
            Ok(addrs) => addrs,
            Err(error) => return fail_fetch(&raw, error, ms(started)),
        };
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .user_agent(USER_AGENT)
            .timeout(FETCH_TIMEOUT);
        if host.parse::<IpAddr>().is_err() {
            // 固定到已检查过的地址，防止检查后 DNS 被改写（DNS rebinding）。
            builder = builder.resolve_to_addrs(&host, &addrs);
        }
        let Ok(client) = builder.build() else {
            return fail_fetch(&raw, "无法发起请求".to_string(), ms(started));
        };
        let reply = match send(
            client
                .get(current.clone())
                .header("accept", "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5")
                .header("accept-language", "zh-CN,zh;q=0.9,en;q=0.8"),
            MAX_RESPONSE_BYTES,
        )
        .await
        {
            Ok(reply) => reply,
            Err(error) => return fail_fetch(&raw, error, ms(started)),
        };
        if (300..400).contains(&reply.status) {
            let Some(location) = reply.location else {
                return fail_fetch(&raw, format!("重定向缺少 Location ({})", reply.status), ms(started));
            };
            current = match current.join(&location) {
                Ok(next) => next,
                Err(_) => return fail_fetch(&raw, "重定向地址不对".to_string(), ms(started)),
            };
            continue;
        }
        if !(200..300).contains(&reply.status) {
            return fail_fetch(&raw, format!("网页返回 {}", reply.status), ms(started));
        }
        let ctype = reply.content_type.to_ascii_lowercase();
        let is_html = ctype.contains("html") || ctype.contains("xml") || (ctype.is_empty() && reply.body.trim_start().starts_with('<'));
        let textual = is_html || ctype.starts_with("text/") || ctype.contains("json") || ctype.is_empty();
        if !textual {
            return fail_fetch(&raw, format!("不支持的内容类型：{}", ctype.split(';').next().unwrap_or("")), ms(started));
        }
        let (title, text) = if is_html {
            html_to_text(&reply.body)
        } else {
            (String::new(), reply.body.clone())
        };
        let (text, cut) = truncate_chars(text.trim(), MAX_TEXT_CHARS);
        return FetchResult {
            ok: true,
            url: raw.clone(),
            final_url: current.to_string(),
            title,
            text,
            truncated: cut || reply.truncated,
            elapsed_ms: ms(started),
            error: None,
        };
    }
    fail_fetch(&raw, "重定向次数太多".to_string(), ms(started))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::{catalog_json, default_catalog, parse_catalog};

    #[test]
    fn old_providers_json_without_search_fields_defaults_to_keyless_enabled() {
        let text = r#"{"version":1,"activeId":"deepseek","providers":[{"id":"deepseek","name":"DeepSeek","baseUrl":"https://api.deepseek.com/v1","model":"deepseek-chat"}],"ttsProviders":[{"id":"t1","name":"本地","baseUrl":"http://127.0.0.1:8880/v1","model":"kokoro","voice":"zf","speed":1,"responseFormat":"mp3"}],"activeTtsId":"t1"}"#;
        let (catalog, _) = parse_catalog(text).expect("parse");
        assert!(catalog.web_search_enabled);
        assert!(catalog.search_providers.is_empty());
        assert_eq!(catalog.active_search_id, "");
        assert_eq!(catalog.active_tts_id, "t1");
        assert_eq!(catalog.providers.len(), 1);
        let json = catalog_json(&catalog).unwrap();
        assert!(json.contains("\"webSearchEnabled\":true"));
        // 再读回来保持一致；显式关闭也会保留
        let (again, _) = parse_catalog(&json).unwrap();
        assert!(again.web_search_enabled);
        let (off, _) = parse_catalog(&json.replace("\"webSearchEnabled\":true", "\"webSearchEnabled\":false")).unwrap();
        assert!(!off.web_search_enabled);
    }

    #[test]
    fn search_config_roundtrip_and_bad_entries_skipped() {
        let text = r#"{"providers":[],"searchProviders":[
          {"id":"s1","name":"博查","kind":"bocha","baseUrl":"https://api.bochaai.com/v1/web-search"},
          {"id":"s2","name":"坏的","kind":"google","baseUrl":"https://x"},
          {"id":"s3","name":"SearXNG","kind":"searxng","baseUrl":"http://127.0.0.1:8080/"}
        ],"activeSearchId":"s3"}"#;
        let (catalog, _) = parse_catalog(text).expect("parse");
        assert_eq!(catalog.search_providers.len(), 2);
        assert_eq!(catalog.search_providers[0].base_url, "https://api.bochaai.com");
        assert_eq!(catalog.search_providers[1].base_url, "http://127.0.0.1:8080");
        assert_eq!(catalog.active_search_id, "s3");
        let deleted = plan_delete(&catalog, "s3").unwrap();
        assert_eq!(deleted.active_search_id, "", "删除当前搜索源后回到免 Key");
        assert_eq!(activate(&catalog, "").unwrap().active_search_id, "");
        assert!(activate(&catalog, "nope").is_err());
    }

    #[test]
    fn save_search_keeps_secrets_separate_and_rejects_secret_in_name() {
        let catalog = default_catalog();
        let planned = prepare_save(
            &catalog,
            &SearchSaveInput {
                name: "Tavily".into(),
                kind: "tavily".into(),
                base_url: "".into(),
                api_key: "tvly-secret-123456".into(),
                activate: Some(true),
                ..Default::default()
            },
            "sabc1",
        )
        .unwrap();
        assert_eq!(planned.catalog.search_providers[0].base_url, "https://api.tavily.com");
        assert_eq!(planned.catalog.active_search_id, "sabc1");
        assert_eq!(planned.write_key.as_ref().unwrap().0, "search-api-key:sabc1");
        assert!(!catalog_json(&planned.catalog).unwrap().contains("tvly-secret"));
        assert!(prepare_save(
            &catalog,
            &SearchSaveInput {
                name: "tvly-secret-123456".into(),
                kind: "tavily".into(),
                api_key: "tvly-secret-123456".into(),
                ..Default::default()
            },
            "sabc2",
        )
        .is_err());
        // 保存语言大模型 / TTS 不会丢掉搜索配置
        let llm = crate::providers::prepare_save(
            &planned.catalog,
            &crate::providers::SaveInput { base_url: "https://api.deepseek.com".into(), model: "m".into(), activate: Some(false), ..Default::default() },
            "pnew1",
        )
        .unwrap();
        assert_eq!(llm.catalog.search_providers.len(), 1);
    }

    #[test]
    fn ssrf_blocks_local_and_private_addresses() {
        for raw in [
            "http://localhost/",
            "http://localhost:1420/api",
            "http://foo.local/",
            "http://127.0.0.1/",
            "http://127.8.8.8/",
            "http://10.0.0.1/",
            "http://172.16.0.1/",
            "http://172.31.255.255/",
            "http://192.168.1.1/",
            "http://169.254.169.254/latest/meta-data",
            "http://0.0.0.0/",
            "http://[::1]/",
            "http://[fc00::1]/",
            "http://[fd12::1]/",
            "http://[fe80::1]/",
            "http://[::ffff:127.0.0.1]/",
            "file:///etc/passwd",
            "ftp://example.com/",
        ] {
            let url = Url::parse(raw).unwrap();
            assert!(check_public_url(&url).is_err(), "{raw} 应被拒绝");
        }
        for raw in ["http://8.8.8.8/", "https://[2606:4700:4700::1111]/", "http://1.1.1.1:8080/"] {
            assert!(check_public_url(&Url::parse(raw).unwrap()).is_ok(), "{raw} 应允许");
        }
        assert!(!ip_is_blocked("172.15.0.1".parse().unwrap()));
        assert!(!ip_is_blocked("192.167.0.1".parse().unwrap()));
    }

    #[test]
    fn html_to_text_extracts_title_and_readable_text() {
        let html = "<html><head><title>Canvas &amp; 动画</title><style>p{color:red}</style><script>alert('<p>x</p>')</script></head><body><nav>导航</nav><h1>标题</h1><p>第一段 &lt;b&gt; 文字 &#20320;&#x597d;</p><svg><text>svg文字</text></svg><noscript>nos</noscript><!-- 注释 --><div>第二段</div></body></html>";
        let (title, text) = html_to_text(html);
        assert_eq!(title, "Canvas & 动画");
        assert!(text.contains("标题"));
        assert!(text.contains("第一段 <b> 文字 你好"), "{text}");
        assert!(text.contains("第二段"));
        for bad in ["alert", "color:red", "svg文字", "nos", "注释", "导航"] {
            assert!(!text.contains(bad), "{bad} 应被去掉: {text}");
        }
        assert!(text.find("标题").unwrap() < text.find("第二段").unwrap());
    }

    #[test]
    fn parses_duckduckgo_html_and_unwraps_redirects() {
        let html = r#"<div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdeveloper.mozilla.org%2Fen%2DUS%2Fdocs%2FWeb%2FAPI%2FCanvas_API&amp;rut=abc">Canvas API - <b>MDN</b></a>
        <a class="result__snippet" href="x">The <b>Canvas API</b> provides a means &amp; more</a></div>
        <div class="result"><a class="result__a" href="https://example.com/direct">Direct</a><a class="result__snippet">Second snippet</a></div>"#;
        let hits = parse_duckduckgo(html);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].url, "https://developer.mozilla.org/en-US/docs/Web/API/Canvas_API");
        assert_eq!(hits[0].title, "Canvas API - MDN");
        assert_eq!(hits[0].snippet, "The Canvas API provides a means & more");
        assert_eq!(hits[1].url, "https://example.com/direct");
        let lite = r#"<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa" class='result-link'>Lite 标题</a></td></tr><tr><td class='result-snippet'>Lite 摘要</td>"#;
        let hits = parse_duckduckgo(lite);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].url, "https://example.org/a");
        assert_eq!(hits[0].snippet, "Lite 摘要");
    }

    #[test]
    fn parses_configured_provider_responses() {
        let tavily = r#"{"results":[{"title":"T1","url":"https://a.example/","content":"C1"}]}"#;
        let hits = parse_provider_results("tavily", tavily).unwrap();
        assert_eq!(hits[0].snippet, "C1");
        let bocha = r#"{"code":200,"data":{"webPages":{"value":[{"name":"B1","url":"https://b.example/","snippet":"short","summary":"long summary"}]}}}"#;
        let hits = parse_provider_results("bocha", bocha).unwrap();
        assert_eq!(hits[0].title, "B1");
        assert_eq!(hits[0].snippet, "long summary");
        let brave = r#"{"web":{"results":[{"title":"R1","url":"https://c.example/","description":"D1"}]}}"#;
        assert_eq!(parse_provider_results("brave", brave).unwrap()[0].snippet, "D1");
        let searx = r#"{"results":[{"title":"S1","url":"https://d.example/","content":"SC"}]}"#;
        assert_eq!(parse_provider_results("searxng", searx).unwrap()[0].title, "S1");
        assert!(parse_provider_results("searxng", "<html>not json</html>").is_err());
    }

    #[test]
    fn redacts_search_keys_from_errors() {
        assert_eq!(redact("bad key tvly-abcdef".into(), "tvly-abcdef"), "bad key …");
        assert!(!status_error(401).contains("tvly"));
    }
}
