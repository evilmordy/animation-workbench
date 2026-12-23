//! 配音音频磁盘缓存：项目目录或应用数据目录下的 .tts-cache/ 里保存 <sha256>.<mp3|wav> 与 manifest.json。
//! 文件名只接受 64 位小写十六进制哈希，杜绝路径穿越。

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::project_store::write_bytes_atomic;

pub const TTS_CACHE_DIR: &str = ".tts-cache";
const MANIFEST_NAME: &str = "manifest.json";
pub const MAX_CLIP_BYTES: usize = 24 * 1024 * 1024;
pub const MAX_LOAD_HASHES: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TtsCacheMeta {
    pub format: String,
    pub mime_type: String,
    pub duration_ms: u64,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Manifest {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    clips: BTreeMap<String, TtsCacheMeta>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TtsCacheClip {
    pub hash: String,
    pub format: String,
    pub mime_type: String,
    pub duration_ms: u64,
    pub audio_base64: String,
}

pub fn is_valid_hash(hash: &str) -> bool {
    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn read_manifest(dir: &Path) -> Manifest {
    fs::read_to_string(dir.join(MANIFEST_NAME))
        .ok()
        .and_then(|text| serde_json::from_str::<Manifest>(&text).ok())
        .unwrap_or_default()
}

pub fn save_clip(
    base: &Path,
    hash: &str,
    format: &str,
    mime_type: &str,
    duration_ms: u64,
    audio: &[u8],
) -> Result<(), &'static str> {
    if !is_valid_hash(hash) {
        return Err("bad_hash");
    }
    if format != "mp3" && format != "wav" {
        return Err("bad_format");
    }
    if audio.is_empty() || audio.len() > MAX_CLIP_BYTES {
        return Err("bad_audio");
    }
    let dir = base.join(TTS_CACHE_DIR);
    fs::create_dir_all(&dir).map_err(|_| "io")?;
    write_bytes_atomic(&dir.join(format!("{hash}.{format}")), audio).map_err(|_| "io")?;
    let mut manifest = read_manifest(&dir);
    manifest.version = 1;
    manifest.clips.insert(
        hash.to_string(),
        TtsCacheMeta {
            format: format.to_string(),
            mime_type: if mime_type.trim().is_empty() {
                if format == "wav" { "audio/wav" } else { "audio/mpeg" }.to_string()
            } else {
                mime_type.trim().chars().take(80).collect()
            },
            duration_ms,
        },
    );
    let text = serde_json::to_string_pretty(&manifest).map_err(|_| "io")?;
    write_bytes_atomic(&dir.join(MANIFEST_NAME), text.as_bytes()).map_err(|_| "io")
}

/// `load_tts_cache` 的返回体：与开发服务器 `/api/tts-cache/load` 一致，固定为 `{ clips: [...] }`。
#[derive(Debug, Clone, Serialize)]
pub struct TtsCacheLoadResponse {
    pub clips: Vec<TtsCacheClip>,
}

pub fn load_response(base: &Path, hashes: &[String]) -> TtsCacheLoadResponse {
    TtsCacheLoadResponse {
        clips: load_clips(base, hashes),
    }
}

pub fn load_clips(base: &Path, hashes: &[String]) -> Vec<TtsCacheClip> {
    let dir = base.join(TTS_CACHE_DIR);
    let manifest = read_manifest(&dir);
    let mut out = Vec::new();
    for hash in hashes.iter().take(MAX_LOAD_HASHES) {
        if !is_valid_hash(hash) {
            continue;
        }
        let Some(meta) = manifest.clips.get(hash) else {
            continue;
        };
        if meta.format != "mp3" && meta.format != "wav" {
            continue;
        }
        let path = dir.join(format!("{hash}.{}", meta.format));
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        if bytes.is_empty() || bytes.len() > MAX_CLIP_BYTES {
            continue;
        }
        out.push(TtsCacheClip {
            hash: hash.clone(),
            format: meta.format.clone(),
            mime_type: meta.mime_type.clone(),
            duration_ms: meta.duration_ms,
            audio_base64: crate::commands::encode_base64(&bytes),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("awb-tts-cache-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn saves_and_loads_clips_by_hash() {
        let base = scratch("roundtrip");
        let hash = "a".repeat(64);
        save_clip(&base, &hash, "wav", "audio/wav", 1234, b"RIFFfake").unwrap();
        assert!(base.join(TTS_CACHE_DIR).join(format!("{hash}.wav")).is_file());
        assert!(base.join(TTS_CACHE_DIR).join(MANIFEST_NAME).is_file());
        let loaded = load_clips(&base, &[hash.clone(), "b".repeat(64)]);
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].hash, hash);
        assert_eq!(loaded[0].duration_ms, 1234);
        assert_eq!(loaded[0].format, "wav");
        assert_eq!(loaded[0].audio_base64, crate::commands::encode_base64(b"RIFFfake"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_path_traversal_and_bad_hashes() {
        let base = scratch("traversal");
        let upper = "A".repeat(64);
        for bad in ["../escape", "..", upper.as_str(), "abc", "a/b", ""] {
            assert_eq!(save_clip(&base, bad, "mp3", "audio/mpeg", 1, b"x"), Err("bad_hash"));
        }
        assert_eq!(save_clip(&base, &"a".repeat(64), "ogg", "audio/ogg", 1, b"x"), Err("bad_format"));
        assert!(load_clips(&base, &["../../etc/passwd".to_string()]).is_empty());
        assert!(!base.join(TTS_CACHE_DIR).exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn load_response_serializes_as_clips_object_like_dev_server() {
        let base = scratch("shape");
        let hash = "c".repeat(64);
        save_clip(&base, &hash, "wav", "audio/wav", 1500, b"RIFFfake").unwrap();
        let value = serde_json::to_value(load_response(&base, &[hash.clone(), "d".repeat(64)])).unwrap();
        let obj = value.as_object().expect("response must be an object, not a bare array");
        assert_eq!(obj.len(), 1);
        let clips = obj.get("clips").and_then(|v| v.as_array()).expect("clips array");
        assert_eq!(clips.len(), 1);
        assert_eq!(clips[0]["hash"], hash);
        assert_eq!(clips[0]["durationMs"], 1500);
        assert_eq!(clips[0]["audioBase64"], crate::commands::encode_base64(b"RIFFfake"));
        let empty = serde_json::to_value(load_response(&base, &["e".repeat(64)])).unwrap();
        assert_eq!(empty, serde_json::json!({ "clips": [] }));
        let _ = fs::remove_dir_all(&base);
    }
}
