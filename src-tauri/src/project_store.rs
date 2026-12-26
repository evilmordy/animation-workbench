use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub const MAX_PROJECT_BYTES: usize = 4_194_304;
pub const MAX_RECENT_WORKSPACES: usize = 5;
pub const WORKSPACE_OUTPUT_DIR: &str = "output";
pub const WORKSPACE_CHAT_DIR: &str = ".htmlcise";
pub const CHAT_SESSION_NAME: &str = "chat.json";
pub const OUTPUT_HTML_NAME: &str = "animation.html";
pub const OUTPUT_SRT_NAME: &str = "subtitles.srt";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOutputSyncStatus {
    pub output_dir: String,
    pub has_html: bool,
    pub has_srt: bool,
}
const AUTOSAVE_NAME: &str = "project.json";
const LAST_WORKSPACE_NAME: &str = "last_workspace.txt";
const RECENT_WORKSPACES_NAME: &str = "recent_workspaces.json";
const MIN_DURATION_MS: i64 = 2_000;
const MAX_DURATION_MS: i64 = 180_000;
const MAX_PROJECT_DURATION_MS: i64 = 3_600_000;

pub fn autosave_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(AUTOSAVE_NAME)
}

pub fn last_workspace_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(LAST_WORKSPACE_NAME)
}

pub fn recent_workspaces_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(RECENT_WORKSPACES_NAME)
}

/// 最小结构校验：不只检查是 object。
/// 空目录没有 project.json 时由调用方新建，不走这里。
pub fn validate_project_json(text: &str) -> Result<(), &'static str> {
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|_| "项目不是合法 JSON")?;
    let obj = value
        .as_object()
        .ok_or("项目必须是 JSON 对象")?;

    match obj.get("version") {
        Some(version) => {
            let ok = version.as_u64() == Some(2)
                || version.as_i64() == Some(2)
                || version.as_f64() == Some(2.0);
            if !ok {
                return Err("项目 version 必须是 2");
            }
        }
        None => return Err("项目缺少 version"),
    }

    match obj.get("durationMs") {
        Some(duration) => {
            let Some(ms) = duration
                .as_i64()
                .or_else(|| duration.as_u64().map(|value| value as i64))
            else {
                return Err("durationMs 必须是整数");
            };
            let has_scenes = obj
                .get("scenes")
                .and_then(|v| v.as_array())
                .is_some_and(|arr| !arr.is_empty());
            let max_ms = if has_scenes { MAX_PROJECT_DURATION_MS } else { MAX_DURATION_MS };
            if ms < MIN_DURATION_MS || ms > max_ms {
                return Err(if has_scenes {
                    "durationMs 超出允许范围（2 秒到 3600 秒）"
                } else {
                    "durationMs 超出允许范围（2 秒到 180 秒）"
                });
            }
        }
        None => return Err("项目缺少 durationMs"),
    }

    if let Some(flag) = obj.get("durationAuto") {
        if !flag.is_boolean() {
            return Err("durationAuto 必须是布尔值");
        }
    }

    for key in ["prompt", "code"] {
        if let Some(value) = obj.get(key) {
            if !value.is_string() {
                return Err(if key == "prompt" {
                    "prompt 必须是字符串"
                } else {
                    "code 必须是字符串"
                });
            }
        }
    }

    for key in ["cues", "breakpoints", "clips", "skills"] {
        if let Some(value) = obj.get(key) {
            if !value.is_array() {
                return Err(match key {
                    "cues" => "cues 必须是数组",
                    "breakpoints" => "breakpoints 必须是数组",
                    "clips" => "clips 必须是数组",
                    _ => "skills 必须是数组",
                });
            }
        }
    }

    Ok(())
}

#[cfg(test)]
pub fn parse_project_json(text: &str) -> Result<(), ()> {
    validate_project_json(text).map_err(|_| ())
}

pub fn read_text(path: &Path) -> io::Result<String> {
    let meta = fs::metadata(path)?;
    if meta.len() > MAX_PROJECT_BYTES as u64 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "too large"));
    }
    let text = fs::read_to_string(path)?;
    if text.len() > MAX_PROJECT_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "too large"));
    }
    Ok(text)
}

pub fn read_optional(path: &Path) -> io::Result<Option<String>> {
    match read_text(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// 通用原子 JSON 写入：校验大小上限与合法 JSON 语法，适用于 providers.json 等非项目配置。
pub fn write_json_atomic(path: &Path, content: &str) -> io::Result<()> {
    if content.len() > MAX_PROJECT_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "too large"));
    }
    serde_json::from_str::<serde_json::Value>(content)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid json"))?;
    write_bytes_atomic(path, content.as_bytes())
}

/// 项目文件专用原子写入：严格走 `validate_project_json` 校验，只用于 `project.json`。
pub fn write_project_json_atomic(path: &Path, content: &str) -> io::Result<()> {
    if content.len() > MAX_PROJECT_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "too large"));
    }
    validate_project_json(content)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid json"))?;
    write_bytes_atomic(path, content.as_bytes())
}

pub fn write_bytes_atomic(path: &Path, content: &[u8]) -> io::Result<()> {
    if content.len() > MAX_PROJECT_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "too large"));
    }
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let tmp = path.with_extension("tmp");
    let mut file = File::create(&tmp)?;
    file.write_all(content)?;
    file.sync_all()?;
    fs::rename(&tmp, path)?;
    Ok(())
}

pub fn remove_file_if_exists(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

pub fn read_last_workspace(app_data_dir: &Path) -> io::Result<Option<PathBuf>> {
    let path = last_workspace_path(app_data_dir);
    match fs::read_to_string(&path) {
        Ok(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(PathBuf::from(trimmed)))
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub fn write_last_workspace(app_data_dir: &Path, dir: &Path) -> io::Result<()> {
    let path = last_workspace_path(app_data_dir);
    let text = format!("{}\n", dir.display());
    write_bytes_atomic(path.as_path(), text.as_bytes())?;
    push_recent_workspace(app_data_dir, dir)
}

pub fn clear_last_workspace(app_data_dir: &Path) -> io::Result<()> {
    remove_file_if_exists(&last_workspace_path(app_data_dir))
}

pub fn read_recent_workspaces(app_data_dir: &Path) -> io::Result<Vec<PathBuf>> {
    let path = recent_workspaces_path(app_data_dir);
    match fs::read_to_string(&path) {
        Ok(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Ok(Vec::new());
            }
            let value: serde_json::Value = serde_json::from_str(trimmed)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
            let Some(items) = value.as_array() else {
                return Ok(Vec::new());
            };
            let mut out = Vec::new();
            for item in items {
                let Some(raw) = item.as_str() else {
                    continue;
                };
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let candidate = PathBuf::from(trimmed);
                if out.iter().any(|existing| existing == &candidate) {
                    continue;
                }
                out.push(candidate);
                if out.len() >= MAX_RECENT_WORKSPACES {
                    break;
                }
            }
            Ok(out)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    }
}

pub fn write_recent_workspaces(app_data_dir: &Path, dirs: &[PathBuf]) -> io::Result<()> {
    let mut unique = Vec::new();
    for dir in dirs {
        if unique.iter().any(|existing| existing == dir) {
            continue;
        }
        unique.push(dir.clone());
        if unique.len() >= MAX_RECENT_WORKSPACES {
            break;
        }
    }
    let payload: Vec<String> = unique
        .iter()
        .map(|path| path.display().to_string())
        .collect();
    let encoded = serde_json::to_string_pretty(&payload)
        .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
    write_bytes_atomic(recent_workspaces_path(app_data_dir).as_path(), encoded.as_bytes())
}

pub fn push_recent_workspace(app_data_dir: &Path, dir: &Path) -> io::Result<()> {
    let mut recent = read_recent_workspaces(app_data_dir)?;
    recent.retain(|existing| existing != dir);
    recent.insert(0, dir.to_path_buf());
    if recent.len() > MAX_RECENT_WORKSPACES {
        recent.truncate(MAX_RECENT_WORKSPACES);
    }
    write_recent_workspaces(app_data_dir, &recent)
}

pub fn remove_recent_workspace(app_data_dir: &Path, dir: &Path) -> io::Result<()> {
    let mut recent = read_recent_workspaces(app_data_dir)?;
    let before = recent.len();
    recent.retain(|existing| existing != dir);
    if recent.len() == before {
        return Ok(());
    }
    write_recent_workspaces(app_data_dir, &recent)
}


/// 把工作区相对路径解析到 root 之下。拒绝 `..`、绝对路径、盘符与越界。
pub fn resolve_under_root(root: &Path, relative: &str) -> Result<PathBuf, &'static str> {
    let trimmed = relative.trim().replace('\\', "/");
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.starts_with('~') {
        return Err("路径不合法");
    }
    if Path::new(&trimmed).is_absolute() {
        return Err("路径不合法");
    }
    let mut clean = PathBuf::new();
    for part in trimmed.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') {
            return Err("路径不合法");
        }
        clean.push(part);
    }
    if clean.as_os_str().is_empty() {
        return Err("路径不合法");
    }
    let joined = root.join(&clean);
    let root_canon = root.canonicalize().map_err(|_| "无法读取")?;
    if let Ok(canon) = joined.canonicalize() {
        if !canon.starts_with(&root_canon) {
            return Err("路径不合法");
        }
        return Ok(canon);
    }
    if let Some(parent) = joined.parent() {
        if parent.exists() {
            let parent_canon = parent.canonicalize().map_err(|_| "无法读取")?;
            if !parent_canon.starts_with(&root_canon) {
                return Err("路径不合法");
            }
        }
    }
    Ok(joined)
}

/// 将当前项目的成片 HTML 与 SRT 字幕原子同步到 `<workspace>/output/`。
/// 仅触碰 `output/animation.html` 与 `output/subtitles.srt`，并在某项为空时清理旧文件，避免残留脏数据。
pub fn sync_workspace_outputs_in_dir(
    workspace_dir: &Path,
    html: Option<&str>,
    srt: Option<&str>,
) -> io::Result<WorkspaceOutputSyncStatus> {
    let html = html.filter(|value| !value.trim().is_empty());
    let srt = srt.filter(|value| !value.trim().is_empty());
    let output_dir = workspace_dir.join(WORKSPACE_OUTPUT_DIR);
    let html_path = output_dir.join(OUTPUT_HTML_NAME);
    let srt_path = output_dir.join(OUTPUT_SRT_NAME);

    if html.is_none() && srt.is_none() {
        remove_file_if_exists(&html_path)?;
        remove_file_if_exists(&srt_path)?;
        return Ok(WorkspaceOutputSyncStatus {
            output_dir: output_dir.display().to_string(),
            has_html: false,
            has_srt: false,
        });
    }

    fs::create_dir_all(&output_dir)?;
    if let Some(content) = html {
        write_bytes_atomic(&html_path, content.as_bytes())?;
    } else {
        remove_file_if_exists(&html_path)?;
    }
    if let Some(content) = srt {
        write_bytes_atomic(&srt_path, content.as_bytes())?;
    } else {
        remove_file_if_exists(&srt_path)?;
    }

    Ok(WorkspaceOutputSyncStatus {
        output_dir: output_dir.display().to_string(),
        has_html: html.is_some(),
        has_srt: srt.is_some(),
    })
}


/// 读取工作区对话历史 `<workspace>/.htmlcise/chat.json`；不存在时返回 Ok(None)。
pub fn load_chat_session_in_dir(workspace_dir: &Path) -> io::Result<Option<String>> {
    let path = workspace_dir.join(WORKSPACE_CHAT_DIR).join(CHAT_SESSION_NAME);
    read_optional(&path)
}

/// 原子保存或清理工作区对话历史 `<workspace>/.htmlcise/chat.json`。
/// content 为 None 或空白时删除既有文件（若存在），不主动创建目录。
pub fn save_chat_session_in_dir(
    workspace_dir: &Path,
    content: Option<&str>,
) -> io::Result<bool> {
    let chat_dir = workspace_dir.join(WORKSPACE_CHAT_DIR);
    let path = chat_dir.join(CHAT_SESSION_NAME);
    let trimmed = content.filter(|value| !value.trim().is_empty());
    let Some(body) = trimmed else {
        remove_file_if_exists(&path)?;
        return Ok(true);
    };
    fs::create_dir_all(&chat_dir)?;
    write_bytes_atomic(&path, body.as_bytes())?;
    Ok(true)
}

/// 允许用系统打开器打开的工作区文件后缀（前端目前只开成片 HTML）。
pub fn is_openable_workspace_file(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "html" | "htm"
    )
}

#[cfg(test)]
mod tests {
    use super::{
        autosave_path, clear_last_workspace, last_workspace_path, parse_project_json,
        push_recent_workspace, read_last_workspace, read_optional, read_recent_workspaces,
        is_openable_workspace_file, remove_file_if_exists, remove_recent_workspace,
        resolve_under_root, validate_project_json, write_json_atomic, write_last_workspace,
        write_project_json_atomic,
    };
    use std::fs;
    use std::path::Path;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch() -> std::path::PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("awb-store-{nanos}"));
        fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    #[test]
    fn autosave_stays_inside_the_app_directory() {
        let path = autosave_path(std::path::Path::new("/tmp/awb-data"));
        assert_eq!(path, std::path::PathBuf::from("/tmp/awb-data/project.json"));
        assert_eq!(
            last_workspace_path(std::path::Path::new("/tmp/awb-data")),
            std::path::PathBuf::from("/tmp/awb-data/last_workspace.txt")
        );
    }

    #[test]
    fn round_trip_and_reject_non_objects() {
        let dir = scratch();
        let path = autosave_path(&dir);
        assert_eq!(read_optional(&path).expect("missing"), None);
        write_project_json_atomic(&path, r#"{"version":2,"durationMs":12000}"#).expect("write");
        assert_eq!(
            read_optional(&path).expect("read").as_deref(),
            Some(r#"{"version":2,"durationMs":12000}"#)
        );
        assert!(write_project_json_atomic(&path, "[]").is_err());
        assert!(write_project_json_atomic(&path, "not json").is_err());
        assert!(write_project_json_atomic(&path, r#"{"ok":true}"#).is_err());
        assert!(write_project_json_atomic(&path, r#"{"version":1}"#).is_err());
        assert!(parse_project_json(r#"{"version":2,"durationMs":12000}"#).is_ok());
        // 通用 JSON 写入允许非项目配置（如 version: 1 的 providers.json），但仍拒绝非法 JSON
        let cfg_path = dir.join("providers.json");
        write_json_atomic(&cfg_path, r#"{"version":1,"providers":[]}"#).expect("generic json");
        assert_eq!(
            read_optional(&cfg_path).expect("generic read").as_deref(),
            Some(r#"{"version":1,"providers":[]}"#)
        );
        assert!(write_json_atomic(&cfg_path, "not json").is_err());
        remove_file_if_exists(&path).expect("remove");
        assert_eq!(read_optional(&path).expect("gone"), None);
        remove_file_if_exists(&path).expect("remove missing");
        let legacy = r#"{"version":2,"durationMs":12000,"prompt":"","code":"","cues":[],"breakpoints":[]}"#;
        write_project_json_atomic(&path, legacy).expect("legacy");
        assert_eq!(read_optional(&path).expect("legacy read").as_deref(), Some(legacy));
        let with_skills = r#"{"version":2,"durationMs":12000,"skills":["clean-diagram"]}"#;
        write_project_json_atomic(&path, with_skills).expect("skills");
        assert_eq!(
            read_optional(&path).expect("skills read").as_deref(),
            Some(with_skills)
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_common_fields() {
        assert_eq!(
            validate_project_json(r#"{"version":1,"durationMs":12000}"#).unwrap_err(),
            "项目 version 必须是 2"
        );
        assert_eq!(
            validate_project_json(r#"{"version":2}"#).unwrap_err(),
            "项目缺少 durationMs"
        );
        assert_eq!(
            validate_project_json(r#"{"version":2,"durationMs":"12"}"#).unwrap_err(),
            "durationMs 必须是整数"
        );
        assert_eq!(
            validate_project_json(r#"{"version":2,"durationMs":500}"#).unwrap_err(),
            "durationMs 超出允许范围（2 秒到 180 秒）"
        );
        assert_eq!(
            validate_project_json(r#"{"version":2,"durationMs":12000,"prompt":1}"#).unwrap_err(),
            "prompt 必须是字符串"
        );
        assert_eq!(
            validate_project_json(r#"{"version":2,"durationMs":12000,"cues":{}}"#).unwrap_err(),
            "cues 必须是数组"
        );
        assert!(validate_project_json(r#"{"version":2,"durationMs":12000}"#).is_ok());
        assert!(validate_project_json(r#"{"version":2,"durationMs":300000,"scenes":[{"id":"s1"}]}"#).is_ok());
        assert!(validate_project_json(r#"{"version":2,"durationMs":12000,"durationAuto":true}"#).is_ok());
        assert_eq!(
            validate_project_json(r#"{"version":2,"durationMs":12000,"durationAuto":1}"#).unwrap_err(),
            "durationAuto 必须是布尔值"
        );
    }

    #[test]
    fn remembers_last_workspace() {
        let dir = scratch();
        assert_eq!(read_last_workspace(&dir).expect("missing"), None);
        let workspace = dir.join("film");
        fs::create_dir_all(&workspace).expect("workspace");
        write_last_workspace(&dir, &workspace).expect("write");
        assert_eq!(
            read_last_workspace(&dir).expect("read"),
            Some(workspace.clone())
        );
        assert_eq!(
            read_recent_workspaces(&dir).expect("recent"),
            vec![workspace.clone()]
        );
        clear_last_workspace(&dir).expect("clear");
        assert_eq!(read_last_workspace(&dir).expect("cleared"), None);
        assert_eq!(
            read_recent_workspaces(&dir).expect("recent kept"),
            vec![workspace]
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recent_workspaces_keep_five_newest_first() {
        let dir = scratch();
        let mut paths = Vec::new();
        for index in 0..7 {
            let workspace = dir.join(format!("ws{index}"));
            fs::create_dir_all(&workspace).expect("workspace");
            push_recent_workspace(&dir, &workspace).expect("push");
            paths.push(workspace);
        }
        let recent = read_recent_workspaces(&dir).expect("read");
        assert_eq!(recent.len(), 5);
        assert_eq!(recent[0], paths[6]);
        assert_eq!(recent[4], paths[2]);
        remove_recent_workspace(&dir, &paths[6]).expect("remove");
        let recent = read_recent_workspaces(&dir).expect("after remove");
        assert_eq!(recent[0], paths[5]);
        assert_eq!(recent.len(), 4);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_rejects_traversal_and_absolute() {
        let dir = scratch();
        let child = dir.join("assets");
        fs::create_dir_all(&child).expect("assets");
        let ok = resolve_under_root(&dir, "assets/note.txt").expect("rel");
        assert!(ok.ends_with("assets/note.txt") || ok.ends_with("assets\\note.txt"));
        assert_eq!(resolve_under_root(&dir, "../outside.txt").unwrap_err(), "路径不合法");
        assert_eq!(resolve_under_root(&dir, "/etc/passwd").unwrap_err(), "路径不合法");
        assert_eq!(resolve_under_root(&dir, "C:/Windows/notepad.exe").unwrap_err(), "路径不合法");
        assert_eq!(resolve_under_root(&dir, "").unwrap_err(), "路径不合法");
        assert!(is_openable_workspace_file(Path::new("film.html")));
        assert!(is_openable_workspace_file(Path::new("preview.HTM")));
        assert!(!is_openable_workspace_file(Path::new("payload.sh")));
        assert!(!is_openable_workspace_file(Path::new("note.txt")));
    }

    #[test]
    fn sync_workspace_outputs_writes_overwrites_and_cleans_stale_files() {
        use super::{sync_workspace_outputs_in_dir, OUTPUT_HTML_NAME, OUTPUT_SRT_NAME, WORKSPACE_OUTPUT_DIR};

        let dir = scratch();
        let out_dir = dir.join(WORKSPACE_OUTPUT_DIR);
        let html_path = out_dir.join(OUTPUT_HTML_NAME);
        let srt_path = out_dir.join(OUTPUT_SRT_NAME);

        // 0. 两者都为空时，不新建 output/
        let empty = sync_workspace_outputs_in_dir(&dir, None, Some("   ")).expect("empty sync");
        assert!(!out_dir.exists());
        assert!(!empty.has_html);
        assert!(!empty.has_srt);

        // 1. 首次写入 HTML + SRT，自动创建 output/
        let first = sync_workspace_outputs_in_dir(
            &dir,
            Some("<!doctype html><html>v1</html>"),
            Some("1\n00:00:00,000 --> 00:00:02,000\n第一句\n"),
        )
        .expect("first sync");
        assert!(out_dir.is_dir());
        assert!(first.has_html);
        assert!(first.has_srt);
        assert_eq!(fs::read_to_string(&html_path).unwrap(), "<!doctype html><html>v1</html>");
        assert!(fs::read_to_string(&srt_path).unwrap().contains("第一句"));

        // 2. 再次更新干净覆盖
        let second = sync_workspace_outputs_in_dir(
            &dir,
            Some("<!doctype html><html>v2</html>"),
            Some("1\n00:00:00,000 --> 00:00:03,000\n第二句\n"),
        )
        .expect("second sync");
        assert!(second.has_html);
        assert!(second.has_srt);
        assert_eq!(fs::read_to_string(&html_path).unwrap(), "<!doctype html><html>v2</html>");
        assert!(fs::read_to_string(&srt_path).unwrap().contains("第二句"));

        // 3. 关闭字幕或撤销回无字幕状态时，自动删除旧 subtitles.srt，保留 animation.html
        let html_only = sync_workspace_outputs_in_dir(
            &dir,
            Some("<!doctype html><html>v3</html>"),
            None,
        )
        .expect("html only sync");
        assert!(html_only.has_html);
        assert!(!html_only.has_srt);
        assert_eq!(fs::read_to_string(&html_path).unwrap(), "<!doctype html><html>v3</html>");
        assert!(!srt_path.exists());

        // 4. 清空项目时两者皆为空，删除残留 animation.html
        let cleared = sync_workspace_outputs_in_dir(&dir, None, None).expect("clear sync");
        assert!(!cleared.has_html);
        assert!(!cleared.has_srt);
        assert!(!html_path.exists());
        assert!(!srt_path.exists());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn chat_session_saves_loads_overwrites_and_removes_atomically() {
        use super::{
            load_chat_session_in_dir, save_chat_session_in_dir, CHAT_SESSION_NAME,
            WORKSPACE_CHAT_DIR,
        };
        let dir = scratch();
        let chat_dir = dir.join(WORKSPACE_CHAT_DIR);
        let chat_file = chat_dir.join(CHAT_SESSION_NAME);

        // 0. 初始不存在
        assert_eq!(load_chat_session_in_dir(&dir).expect("load empty"), None);
        assert!(save_chat_session_in_dir(&dir, None).expect("clear empty"));
        assert!(!chat_dir.exists());

        // 1. 首次写入，自动创建 .htmlcise/
        let v1 = r#"{"id":"s1","turns":[],"summary":"","summaryUntilTurnId":null,"pinnedConstraints":[]}"#;
        assert!(save_chat_session_in_dir(&dir, Some(v1)).expect("save v1"));
        assert!(chat_file.is_file());
        assert_eq!(load_chat_session_in_dir(&dir).expect("load v1").as_deref(), Some(v1));

        // 2. 原子覆盖
        let v2 = r#"{"id":"s1","turns":[{"id":"t1","role":"user","text":"hello"}],"summary":"","summaryUntilTurnId":null,"pinnedConstraints":["字号 >= 28px"]}"#;
        assert!(save_chat_session_in_dir(&dir, Some(v2)).expect("save v2"));
        assert_eq!(load_chat_session_in_dir(&dir).expect("load v2").as_deref(), Some(v2));

        // 3. 空白或 None 清理文件
        assert!(save_chat_session_in_dir(&dir, Some("   ")).expect("clear blank"));
        assert!(!chat_file.exists());
        assert_eq!(load_chat_session_in_dir(&dir).expect("load cleared"), None);

        let _ = fs::remove_dir_all(dir);
    }
}
