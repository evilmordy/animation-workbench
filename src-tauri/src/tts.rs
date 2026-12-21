//! TTS 配置：OpenAI 兼容 POST {base}/audio/speech。
//! 配置与语言大模型共用 providers.json（ttsProviders / activeTtsId），
//! 密钥存在钥匙串 tts-api-key:<id>，与语言大模型的 provider:<id> 不冲突。

use serde::Serialize;
use url::Url;

use crate::error::CommandError;
use crate::providers::{normalize_base_url, Catalog, SecretStore};

const MAX_TTS: usize = 16;
pub const TEST_PHRASE: &str = "你好，这是 Htmlcise 的语音合成测试。";

#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsProvider {
    pub id: String,
    pub name: String,
    #[serde(rename = "baseUrl")]
    pub base_url: String,
    pub model: String,
    pub voice: String,
    pub speed: f64,
    pub response_format: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicTtsProvider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub model: String,
    pub voice: String,
    pub speed: f64,
    pub response_format: String,
    pub has_key: bool,
    pub local: bool,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsSaveInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub voice: String,
    #[serde(default)]
    pub speed: Option<f64>,
    #[serde(default)]
    pub response_format: String,
    #[serde(default)]
    pub api_key: String,
    /// 新建时复制另一条配置的密钥（用于「复制」）。
    #[serde(default)]
    pub copy_key_from: String,
    /// 保存后是否设为当前；缺省时新建的第一条自动成为当前。
    #[serde(default)]
    pub activate: Option<bool>,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsTestInput {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub voice: String,
    #[serde(default)]
    pub speed: Option<f64>,
    #[serde(default)]
    pub response_format: String,
    #[serde(default)]
    pub api_key: String,
}

#[derive(Clone, Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsSynthesizeInput {
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub provider_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsSynthesizeResult {
    pub audio_base64: String,
    pub mime_type: String,
    pub format: String,
    pub byte_length: usize,
    pub elapsed_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsTestResult {
    pub ok: bool,
    pub message: String,
    pub audio_base64: String,
    pub mime_type: String,
    pub bytes: usize,
    pub elapsed_ms: u64,
}

pub struct PlannedTtsSave {
    pub catalog: Catalog,
    pub write_key: Option<(String, String)>,
    pub created: bool,
}

pub struct PreparedTts {
    pub url: String,
    pub key: String,
    pub body: serde_json::Value,
    pub format: String,
}

pub fn tts_account(id: &str) -> String {
    format!("tts-api-key:{id}")
}

pub fn new_tts_id() -> String {
    format!("t{}", &crate::providers::new_id()[1..])
}

fn char_len(value: &str) -> usize {
    value.chars().count()
}

fn has_control(value: &str) -> bool {
    value.chars().any(char::is_control)
}

fn valid_id(id: &str) -> bool {
    let mut chars = id.chars();
    matches!(chars.next(), Some(first) if first.is_ascii_lowercase() || first.is_ascii_digit())
        && char_len(id) <= 40
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
}

/// 接受 x/v1、x/v1/ 和 x/v1/audio/speech，统一成以 /v1 结尾的 Base URL。
pub fn normalize_tts_base_url(input: &str) -> Result<String, CommandError> {
    let trimmed = input.trim();
    let mut stripped = trimmed.trim_end_matches('/').to_string();
    let lower = stripped.to_ascii_lowercase();
    if lower.ends_with("/audio/speech") {
        stripped.truncate(stripped.len() - "/audio/speech".len());
    }
    Ok(normalize_base_url(&stripped)?.base_url)
}

pub fn speech_url(base_url: &str) -> Result<String, CommandError> {
    Ok(format!("{}/audio/speech", normalize_tts_base_url(base_url)?))
}

pub fn is_local_base(base_url: &str) -> bool {
    Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(|h| h.to_ascii_lowercase()))
        .is_some_and(|host| {
            let host = host.trim_matches(|c| c == '[' || c == ']').to_string();
            host == "localhost" || host == "127.0.0.1" || host == "::1"
        })
}

fn clean_speed(speed: Option<f64>) -> Result<f64, CommandError> {
    let value = speed.unwrap_or(1.0);
    if !value.is_finite() || !(0.25..=4.0).contains(&value) {
        return Err(CommandError::new("语速需在 0.25 到 4.0 之间", "bad_request"));
    }
    Ok((value * 100.0).round() / 100.0)
}

fn clean_format(format: &str) -> Result<String, CommandError> {
    match format.trim().to_ascii_lowercase().as_str() {
        "" | "mp3" => Ok("mp3".to_string()),
        "wav" => Ok("wav".to_string()),
        _ => Err(CommandError::new("音频格式只支持 mp3 或 wav", "bad_request")),
    }
}

fn clean_text(value: &str, max: usize, too_long: &str) -> Result<String, CommandError> {
    let clean = value.trim();
    if char_len(clean) > max {
        return Err(CommandError::new(too_long, "bad_request"));
    }
    if has_control(clean) {
        return Err(CommandError::new("格式不对", "bad_request"));
    }
    Ok(clean.to_string())
}

fn contains_secret(value: &str, secret: &str) -> bool {
    secret.chars().count() >= 8 && value.contains(secret)
}

fn host_label(base_url: &str) -> String {
    Url::parse(base_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .unwrap_or_else(|| "TTS".to_string())
}

fn read_key(store: &dyn SecretStore, id: &str) -> Result<String, CommandError> {
    Ok(store
        .get(&tts_account(id))
        .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?
        .map(|v| v.trim().to_string())
        .unwrap_or_default())
}

pub fn to_public(catalog: &Catalog, store: &dyn SecretStore) -> Result<Vec<PublicTtsProvider>, CommandError> {
    let mut out = Vec::new();
    for item in &catalog.tts_providers {
        out.push(PublicTtsProvider {
            id: item.id.clone(),
            name: item.name.clone(),
            base_url: item.base_url.clone(),
            model: item.model.clone(),
            voice: item.voice.clone(),
            speed: item.speed,
            response_format: item.response_format.clone(),
            has_key: !read_key(store, &item.id)?.is_empty(),
            local: is_local_base(&item.base_url),
        });
    }
    Ok(out)
}

/// 从 providers.json 的原始 JSON 里读出 TTS 配置；坏条目跳过。
pub fn parse_tts(value: &serde_json::Value) -> (Vec<TtsProvider>, String) {
    let mut items: Vec<TtsProvider> = Vec::new();
    if let Some(list) = value.get("ttsProviders").and_then(serde_json::Value::as_array) {
        for raw in list {
            let text = |key: &str| raw.get(key).and_then(serde_json::Value::as_str).unwrap_or("").trim().to_string();
            let id = text("id");
            if !valid_id(&id) || items.iter().any(|item| item.id == id) {
                continue;
            }
            let Ok(base_url) = normalize_tts_base_url(&text("baseUrl")) else { continue };
            let mut name = text("name");
            if name.is_empty() {
                name = host_label(&base_url);
            }
            if char_len(&name) > 40 || has_control(&name) {
                continue;
            }
            let model = text("model");
            let voice = text("voice");
            if char_len(&model) > 128 || char_len(&voice) > 128 || has_control(&model) || has_control(&voice) {
                continue;
            }
            let speed = clean_speed(raw.get("speed").and_then(serde_json::Value::as_f64)).unwrap_or(1.0);
            let response_format = clean_format(&text("responseFormat")).unwrap_or_else(|_| "mp3".to_string());
            items.push(TtsProvider {
                id,
                name,
                base_url,
                model,
                voice,
                speed,
                response_format,
            });
            if items.len() >= MAX_TTS {
                break;
            }
        }
    }
    let active = value
        .get("activeTtsId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let active = if items.iter().any(|item| item.id == active) { active } else { String::new() };
    (items, active)
}

pub fn prepare_save(catalog: &Catalog, input: &TtsSaveInput, new_id: &str) -> Result<PlannedTtsSave, CommandError> {
    let base_url = normalize_tts_base_url(&input.base_url)?;
    let api_key = input.api_key.trim().to_string();
    let mut name = clean_text(&input.name, 40, "名称太长")?;
    if name.is_empty() {
        name = host_label(&base_url).chars().take(40).collect();
    }
    let model = clean_text(&input.model, 128, "模型名太长")?;
    if model.is_empty() {
        return Err(CommandError::new("需要模型名", "bad_request"));
    }
    let voice = clean_text(&input.voice, 128, "音色名太长")?;
    let speed = clean_speed(input.speed)?;
    let response_format = clean_format(&input.response_format)?;
    for value in [&name, &model, &voice, &base_url] {
        if contains_secret(value, &api_key) {
            return Err(CommandError::new("不能把密钥写进配置", "bad_request"));
        }
    }
    let requested = input.id.trim();
    let exists = catalog.tts_providers.iter().any(|item| item.id == requested);
    if !requested.is_empty() && !exists {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    let created = requested.is_empty();
    let id = if created {
        if catalog.tts_providers.len() >= MAX_TTS {
            return Err(CommandError::new("配置太多了", "bad_request"));
        }
        if !valid_id(new_id) || catalog.tts_providers.iter().any(|item| item.id == new_id) {
            return Err(CommandError::new("无法保存", "bad_request"));
        }
        new_id.to_string()
    } else {
        requested.to_string()
    };
    let next = TtsProvider {
        id: id.clone(),
        name,
        base_url,
        model,
        voice,
        speed,
        response_format,
    };
    let mut tts_providers = catalog.tts_providers.clone();
    if exists {
        for item in tts_providers.iter_mut() {
            if item.id == id {
                *item = next.clone();
            }
        }
    } else {
        tts_providers.push(next);
    }
    let activate = input.activate.unwrap_or(created && catalog.active_tts_id.is_empty());
    let active_tts_id = if activate { id.clone() } else { catalog.active_tts_id.clone() };
    Ok(PlannedTtsSave {
        catalog: Catalog {
            tts_providers,
            active_tts_id,
            ..catalog.clone()
        },
        write_key: if api_key.is_empty() { None } else { Some((tts_account(&id), api_key)) },
        created,
    })
}

/// 新建时若没填密钥但给了 copyKeyFrom，就把来源配置的密钥复制过来。
pub fn copied_key(store: &dyn SecretStore, input: &TtsSaveInput) -> Result<Option<String>, CommandError> {
    let from = input.copy_key_from.trim();
    if !input.id.trim().is_empty() || !input.api_key.trim().is_empty() || from.is_empty() {
        return Ok(None);
    }
    let key = read_key(store, from)?;
    Ok(if key.is_empty() { None } else { Some(key) })
}

pub fn write_secret(store: &dyn SecretStore, planned: &PlannedTtsSave) -> Result<(), CommandError> {
    if let Some((account, secret)) = &planned.write_key {
        store
            .put(account, secret)
            .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))?;
    }
    Ok(())
}

pub fn rollback_secret(store: &dyn SecretStore, planned: &PlannedTtsSave) {
    if planned.created {
        if let Some((account, _)) = &planned.write_key {
            let _ = store.remove(account);
        }
    }
}

/// 空 id 表示停用 TTS。
pub fn activate(catalog: &Catalog, id: &str) -> Result<Catalog, CommandError> {
    let id = id.trim();
    if !id.is_empty() && !catalog.tts_providers.iter().any(|item| item.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    Ok(Catalog {
        active_tts_id: id.to_string(),
        ..catalog.clone()
    })
}

pub fn plan_delete(catalog: &Catalog, id: &str) -> Result<Catalog, CommandError> {
    if !catalog.tts_providers.iter().any(|item| item.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    Ok(Catalog {
        tts_providers: catalog.tts_providers.iter().filter(|item| item.id != id).cloned().collect(),
        active_tts_id: if catalog.active_tts_id == id { String::new() } else { catalog.active_tts_id.clone() },
        ..catalog.clone()
    })
}

pub fn remove_secret(store: &dyn SecretStore, id: &str) -> Result<(), CommandError> {
    store
        .remove(&tts_account(id))
        .map_err(|_| CommandError::new("钥匙串不可用", "keyring"))
}

pub fn clear_key(catalog: &Catalog, store: &dyn SecretStore, id: &str) -> Result<(), CommandError> {
    if !catalog.tts_providers.iter().any(|item| item.id == id) {
        return Err(CommandError::new("没有这个配置", "not_found"));
    }
    remove_secret(store, id)
}

pub fn prepare_test(catalog: &Catalog, store: &dyn SecretStore, input: &TtsTestInput) -> Result<PreparedTts, CommandError> {
    let saved = if input.id.trim().is_empty() {
        None
    } else {
        Some(
            catalog
                .tts_providers
                .iter()
                .find(|item| item.id == input.id.trim())
                .ok_or_else(|| CommandError::new("没有这个配置", "not_found"))?,
        )
    };
    let pick = |typed: &str, saved_value: Option<&str>| {
        if typed.trim().is_empty() { saved_value.unwrap_or("").to_string() } else { typed.trim().to_string() }
    };
    let base = pick(&input.base_url, saved.map(|s| s.base_url.as_str()));
    let url = speech_url(&base)?;
    let model = pick(&input.model, saved.map(|s| s.model.as_str()));
    if model.is_empty() {
        return Err(CommandError::new("需要模型名", "bad_request"));
    }
    let voice = pick(&input.voice, saved.map(|s| s.voice.as_str()));
    let speed = clean_speed(input.speed.or(saved.map(|s| s.speed)))?;
    let format = clean_format(&pick(&input.response_format, saved.map(|s| s.response_format.as_str())))?;
    let key = if !input.api_key.trim().is_empty() {
        input.api_key.trim().to_string()
    } else if let Some(item) = saved {
        read_key(store, &item.id)?
    } else {
        String::new()
    };
    let mut body = serde_json::json!({
        "model": model,
        "input": TEST_PHRASE,
        "response_format": format,
        "speed": speed,
    });
    if !voice.is_empty() {
        body["voice"] = serde_json::Value::String(voice);
    }
    Ok(PreparedTts { url, key, body, format })
}

const MAX_SYNTH_TEXT_CHARS: usize = 2000;

pub fn prepare_synthesize(
    catalog: &Catalog,
    store: &dyn SecretStore,
    input: &TtsSynthesizeInput,
) -> Result<PreparedTts, CommandError> {
    let cleaned_text: String = input
        .text
        .replace(['\r', '\n', '\t'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned_text.is_empty() {
        return Err(CommandError::new("配音文本不能为空", "bad_request"));
    }
    if char_len(&cleaned_text) > MAX_SYNTH_TEXT_CHARS {
        return Err(CommandError::new("单句配音文本过长", "bad_request"));
    }
    let target_id = if input.provider_id.trim().is_empty() {
        catalog.active_tts_id.trim()
    } else {
        input.provider_id.trim()
    };
    if target_id.is_empty() {
        return Err(CommandError::new("尚未启用 TTS 配置", "bad_request"));
    }
    let saved = catalog
        .tts_providers
        .iter()
        .find(|item| item.id == target_id)
        .ok_or_else(|| CommandError::new("没有这个 TTS 配置", "not_found"))?;
    let url = speech_url(&saved.base_url)?;
    if saved.model.trim().is_empty() {
        return Err(CommandError::new("TTS 配置缺少模型名", "bad_request"));
    }
    let speed = clean_speed(Some(saved.speed))?;
    let format = clean_format(&saved.response_format)?;
    let key = read_key(store, &saved.id)?;
    if key.is_empty() && !is_local_base(&saved.base_url) {
        return Err(CommandError::new("TTS 尚未配置 API Key", "missing_api_key"));
    }
    let mut body = serde_json::json!({
        "model": saved.model,
        "input": cleaned_text,
        "response_format": format,
        "speed": speed,
    });
    if !saved.voice.trim().is_empty() {
        body["voice"] = serde_json::Value::String(saved.voice.trim().to_string());
    }
    Ok(PreparedTts { url, key, body, format })
}

pub fn into_synthesize_result(res: TtsTestResult, format: &str) -> Result<TtsSynthesizeResult, CommandError> {
    if !res.ok || res.audio_base64.is_empty() {
        return Err(CommandError::new(
            if res.message.is_empty() { "语音合成失败".to_string() } else { res.message },
            "tts_error",
        ));
    }
    Ok(TtsSynthesizeResult {
        audio_base64: res.audio_base64,
        mime_type: res.mime_type,
        format: format.to_string(),
        byte_length: res.bytes,
        elapsed_ms: res.elapsed_ms,
    })
}

fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

fn looks_like_audio(bytes: &[u8]) -> bool {
    bytes.starts_with(b"RIFF")
        || bytes.starts_with(b"ID3")
        || bytes.starts_with(b"OggS")
        || bytes.starts_with(b"fLaC")
        || (bytes.len() > 1 && bytes[0] == 0xff && (bytes[1] & 0xe0) == 0xe0)
        || (bytes.len() > 8 && &bytes[4..8] == b"ftyp")
}

fn sniff_mime(bytes: &[u8], content_type: &str, format: &str) -> String {
    if bytes.starts_with(b"RIFF") {
        return "audio/wav".to_string();
    }
    if bytes.starts_with(b"OggS") {
        return "audio/ogg".to_string();
    }
    if bytes.starts_with(b"fLaC") {
        return "audio/flac".to_string();
    }
    if bytes.len() > 8 && &bytes[4..8] == b"ftyp" {
        return "audio/mp4".to_string();
    }
    let ct = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if ct.starts_with("audio/") {
        return ct;
    }
    if format == "wav" { "audio/wav".to_string() } else { "audio/mpeg".to_string() }
}

fn error_detail(body: &[u8], key: &str) -> String {
    let text = String::from_utf8_lossy(body);
    let detail = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.get("message"))
                .or_else(|| v.get("detail"))
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let detail = if key.is_empty() { detail } else { detail.replace(key, "…") };
    detail.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(120).collect()
}

pub fn fail_result(message: impl Into<String>, elapsed_ms: u64) -> TtsTestResult {
    TtsTestResult {
        ok: false,
        message: message.into(),
        audio_base64: String::new(),
        mime_type: String::new(),
        bytes: 0,
        elapsed_ms,
    }
}

pub fn interpret_response(
    status: u16,
    content_type: &str,
    body: &[u8],
    format: &str,
    key: &str,
    elapsed_ms: u64,
) -> TtsTestResult {
    if !(200..300).contains(&status) {
        let base = match status {
            401 | 403 => format!("密钥无效或无权限 ({status})"),
            404 => "接口不存在 (404)，请检查 Base URL".to_string(),
            429 => "请求过于频繁 (429)".to_string(),
            _ => format!("合成失败 ({status})"),
        };
        let detail = error_detail(body, key);
        return fail_result(if detail.is_empty() { base } else { format!("{base}：{detail}") }, elapsed_ms);
    }
    let ct = content_type.to_ascii_lowercase();
    if body.is_empty() {
        return fail_result("服务返回了空音频", elapsed_ms);
    }
    if (ct.contains("json") || body.first() == Some(&b'{')) && !looks_like_audio(body) {
        let detail = error_detail(body, key);
        return fail_result(
            if detail.is_empty() { "服务返回的不是音频".to_string() } else { format!("服务返回的不是音频：{detail}") },
            elapsed_ms,
        );
    }
    TtsTestResult {
        ok: true,
        message: "合成成功".to_string(),
        audio_base64: encode_base64(body),
        mime_type: sniff_mime(body, content_type, format),
        bytes: body.len(),
        elapsed_ms,
    }
}

const MAX_AUDIO_BYTES: usize = 20 * 1024 * 1024;

pub async fn synthesize(prepared: &PreparedTts) -> TtsTestResult {
    let started = std::time::Instant::now();
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build();
    let Ok(client) = client else {
        return fail_result("无法发起请求", 0);
    };
    let mut request = client
        .post(&prepared.url)
        .timeout(std::time::Duration::from_secs(60))
        .json(&prepared.body);
    if !prepared.key.is_empty() {
        request = request.bearer_auth(&prepared.key);
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            let ms = started.elapsed().as_millis() as u64;
            return fail_result(if error.is_timeout() { "请求超时" } else { "无法连接" }, ms);
        }
    };
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let body = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(_) => return fail_result("读取音频失败", started.elapsed().as_millis() as u64),
    };
    let ms = started.elapsed().as_millis() as u64;
    if body.len() > MAX_AUDIO_BYTES {
        return fail_result("返回的音频太大", ms);
    }
    interpret_response(status, &content_type, &body, &prepared.format, &prepared.key, ms)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::{catalog_json, default_catalog, parse_catalog};

    #[test]
    fn normalizes_tts_urls() {
        for input in [
            "https://api.openai.com/v1",
            "https://api.openai.com/v1/",
            "https://api.openai.com/v1/audio/speech",
            "https://api.openai.com/v1/audio/speech/",
            "https://api.openai.com",
        ] {
            assert_eq!(normalize_tts_base_url(input).unwrap(), "https://api.openai.com/v1", "{input}");
        }
        assert_eq!(
            speech_url("http://127.0.0.1:8880/v1/audio/speech/").unwrap(),
            "http://127.0.0.1:8880/v1/audio/speech"
        );
        assert_eq!(normalize_tts_base_url("https://example.com/openai/v1").unwrap(), "https://example.com/openai/v1");
        assert!(normalize_tts_base_url("ftp://example.com").is_err());
        assert!(is_local_base("http://127.0.0.1:8880/v1"));
        assert!(!is_local_base("https://api.openai.com/v1"));
    }

    #[test]
    fn old_config_without_tts_fields_loads_cleanly() {
        let raw = r#"{"version":1,"activeId":"deepseek","providers":[{"id":"deepseek","name":"DeepSeek","baseUrl":"https://api.deepseek.com/v1","model":"deepseek-flash","models":["deepseek-flash"]}],"favorites":[],"recentModels":[]}"#;
        let (catalog, _) = parse_catalog(raw).expect("parse");
        assert_eq!(catalog.active_id, "deepseek");
        assert!(catalog.tts_providers.is_empty());
        assert_eq!(catalog.active_tts_id, "");
        let json = catalog_json(&catalog).unwrap();
        assert!(json.contains("\"ttsProviders\":[]"));
        assert!(json.contains("\"activeTtsId\":\"\""));
    }

    #[test]
    fn tts_crud_and_active_switching_roundtrip() {
        let catalog = default_catalog();
        let input = TtsSaveInput {
            name: "本地 Kokoro".into(),
            base_url: "http://127.0.0.1:8880/v1/audio/speech".into(),
            model: "kokoro".into(),
            voice: "zf_xiaobei".into(),
            ..Default::default()
        };
        let first = prepare_save(&catalog, &input, "t0001").unwrap();
        assert!(first.created);
        assert_eq!(first.catalog.active_tts_id, "t0001", "first TTS becomes active");
        assert_eq!(first.catalog.tts_providers[0].base_url, "http://127.0.0.1:8880/v1");
        assert_eq!(first.catalog.tts_providers[0].speed, 1.0);
        assert_eq!(first.catalog.active_id, catalog.active_id, "LLM active untouched");

        let second = prepare_save(
            &first.catalog,
            &TtsSaveInput {
                name: "OpenAI TTS".into(),
                base_url: "https://api.openai.com/v1".into(),
                model: "gpt-4o-mini-tts".into(),
                voice: "alloy".into(),
                api_key: "sk-tts-secret-123".into(),
                ..Default::default()
            },
            "t0002",
        )
        .unwrap();
        assert_eq!(second.catalog.active_tts_id, "t0001", "second add keeps current");
        assert_eq!(second.catalog.tts_providers.len(), 2);

        let edited = prepare_save(
            &second.catalog,
            &TtsSaveInput {
                id: "t0002".into(),
                name: "OpenAI TTS 改".into(),
                base_url: "https://api.openai.com/v1/audio/speech".into(),
                model: "tts-1".into(),
                voice: "nova".into(),
                speed: Some(1.25),
                response_format: "wav".into(),
                ..Default::default()
            },
            "txxxx",
        )
        .unwrap();
        assert_eq!(edited.catalog.tts_providers.len(), 2, "edit updates in place");
        let item = edited.catalog.tts_providers.iter().find(|p| p.id == "t0002").unwrap();
        assert_eq!((item.name.as_str(), item.model.as_str(), item.speed, item.response_format.as_str()), ("OpenAI TTS 改", "tts-1", 1.25, "wav"));

        let switched = activate(&edited.catalog, "t0002").unwrap();
        assert_eq!(switched.active_tts_id, "t0002");
        let disabled = activate(&switched, "").unwrap();
        assert_eq!(disabled.active_tts_id, "");

        let json = catalog_json(&switched).unwrap();
        assert!(!json.contains("sk-tts-secret-123"));
        let (reloaded, _) = parse_catalog(&json).unwrap();
        assert_eq!(reloaded.tts_providers, switched.tts_providers);
        assert_eq!(reloaded.active_tts_id, "t0002");
        assert_eq!(reloaded.providers, switched.providers);

        let deleted = plan_delete(&switched, "t0002").unwrap();
        assert_eq!(deleted.tts_providers.len(), 1);
        assert_eq!(deleted.active_tts_id, "");
        assert!(plan_delete(&deleted, "t0002").is_err());
    }

    #[test]
    fn rejects_bad_tts_input_and_secret_leaks() {
        let catalog = default_catalog();
        let bad_speed = TtsSaveInput {
            base_url: "https://api.openai.com/v1".into(),
            model: "tts-1".into(),
            speed: Some(9.0),
            ..Default::default()
        };
        assert!(prepare_save(&catalog, &bad_speed, "t1").is_err());
        let leak = TtsSaveInput {
            base_url: "https://api.openai.com/v1".into(),
            model: "tts-1".into(),
            name: "x sk-abcdefghijk".into(),
            api_key: "sk-abcdefghijk".into(),
            ..Default::default()
        };
        assert!(prepare_save(&catalog, &leak, "t1").is_err());
        let missing = TtsSaveInput { id: "nope".into(), base_url: "https://a.com".into(), model: "m".into(), ..Default::default() };
        assert!(prepare_save(&catalog, &missing, "t1").is_err());
    }

    #[test]
    fn interprets_audio_and_errors_without_echoing_key() {
        let wav = b"RIFF\x24\x00\x00\x00WAVEfmt ";
        let ok = interpret_response(200, "application/octet-stream", wav, "mp3", "", 12);
        assert!(ok.ok);
        assert_eq!(ok.mime_type, "audio/wav");
        assert_eq!(ok.bytes, wav.len());
        assert_eq!(ok.audio_base64, "UklGRiQAAABXQVZFZm10IA==");
        let mp3 = interpret_response(200, "audio/mpeg", b"ID3\x04", "mp3", "", 1);
        assert_eq!(mp3.mime_type, "audio/mpeg");
        let denied = interpret_response(401, "application/json", br#"{"error":{"message":"bad key sk-tts-secret"}}"#, "mp3", "sk-tts-secret", 3);
        assert!(!denied.ok);
        assert!(denied.message.contains("401"));
        assert!(!denied.message.contains("sk-tts-secret"));
        let json_ok = interpret_response(200, "application/json", br#"{"error":"nope"}"#, "mp3", "", 3);
        assert!(!json_ok.ok);
    }

    #[test]
    fn prepare_synthesize_uses_active_provider_and_validates_text() {
        struct MemStore(std::collections::HashMap<String, String>);
        impl SecretStore for MemStore {
            fn get(&self, account: &str) -> Result<Option<String>, ()> {
                Ok(self.0.get(account).cloned())
            }
            fn put(&self, _account: &str, _secret: &str) -> Result<(), ()> {
                Ok(())
            }
            fn remove(&self, _account: &str) -> Result<(), ()> {
                Ok(())
            }
        }
        let catalog = default_catalog();
        let store = MemStore(std::collections::HashMap::new());
        // No active TTS yet
        assert!(prepare_synthesize(&catalog, &store, &TtsSynthesizeInput {
            text: "你好".into(),
            provider_id: String::new(),
        }).is_err());

        // Add local TTS provider (no key required)
        let saved = prepare_save(
            &catalog,
            &TtsSaveInput {
                name: "本地语音".into(),
                base_url: "http://127.0.0.1:8880/v1".into(),
                model: "kokoro".into(),
                voice: "zf_xiaobei".into(),
                speed: Some(1.1),
                response_format: "wav".into(),
                ..Default::default()
            },
            "tlocal1",
        )
        .unwrap()
        .catalog;
        let prep = prepare_synthesize(&saved, &store, &TtsSynthesizeInput {
            text: "第一句\n第二句".into(),
            provider_id: String::new(),
        })
        .expect("prepare local synth");
        assert_eq!(prep.url, "http://127.0.0.1:8880/v1/audio/speech");
        assert_eq!(prep.format, "wav");
        assert_eq!(prep.body["input"], "第一句 第二句");
        assert_eq!(prep.body["voice"], "zf_xiaobei");
        assert_eq!(prep.body["speed"], 1.1);

        // Blank text rejected
        assert!(prepare_synthesize(&saved, &store, &TtsSynthesizeInput {
            text: "   \n\t ".into(),
            provider_id: String::new(),
        }).is_err());
    }
}
