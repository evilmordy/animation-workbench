use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::Manager;
use tauri::path::BaseDirectory;

use crate::error::CommandError;

pub const MAX_SKILLS: usize = 8;
pub const MAX_SKILL_SLUG_CHARS: usize = 64;
pub const MAX_SKILL_FILE_BYTES: usize = 32_768;
pub const MAX_SKILL_DESCRIPTION_CHARS: usize = 1_024;
pub const MAX_SKILL_INJECT_CHARS: usize = 24_000;

pub const SKILL_NAME_INVALID: &str = "风格 Skill 名称不合法";
pub const SKILL_TOO_MANY: &str = "风格 Skill 太多";
pub const SKILL_TOO_LARGE: &str = "风格 Skill 太大";
pub const SKILL_DIR_MISSING: &str = "找不到内置风格目录";

const SKILL_FILE: &str = "SKILL.md";

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SkillSource {
    Builtin,
    User,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub source: SkillSource,
    pub editable: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillDetail {
    pub slug: String,
    pub name: String,
    pub description: String,
    pub body: String,
    pub source: SkillSource,
    pub editable: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillIssue {
    pub slug: String,
    pub message: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SkillCatalog {
    pub skills: Vec<SkillInfo>,
    pub errors: Vec<SkillIssue>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkillText {
    pub name: String,
    pub body: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillsDir {
    pub path: String,
}

#[derive(Debug)]
struct ParsedSkill {
    name: String,
    description: String,
    body: String,
}

struct StoredSkill {
    slug: String,
    name: String,
    description: String,
    body: String,
    source: SkillSource,
}

struct Scan {
    skills: Vec<StoredSkill>,
    errors: Vec<SkillIssue>,
    missing: bool,
}

enum Loaded {
    Found(SkillText),
    Missing,
    Invalid(String),
}

pub fn is_skill_slug(value: &str) -> bool {
    let count = value.chars().count();
    if count == 0 || count > MAX_SKILL_SLUG_CHARS {
        return false;
    }
    let bytes = value.as_bytes();
    if bytes.iter().any(|byte| !byte.is_ascii_lowercase() && !byte.is_ascii_digit() && *byte != b'-') {
        return false;
    }
    !value.starts_with('-') && !value.ends_with('-') && !value.contains("--")
}

pub fn missing_skill_message(slug: &str) -> String {
    format!("找不到风格 Skill：{slug}")
}

pub fn unusable_skill_message(slug: &str, reason: &str) -> String {
    format!("风格 Skill 无法使用：{slug}（{reason}）")
}

pub fn parse_skill_selection(skills: Vec<String>) -> Result<Vec<String>, &'static str> {
    if skills.len() > MAX_SKILLS {
        return Err(SKILL_TOO_MANY);
    }
    let mut kept = Vec::new();
    for slug in skills {
        if !is_skill_slug(&slug) {
            return Err(SKILL_NAME_INVALID);
        }
        if !kept.iter().any(|item: &String| item == &slug) {
            kept.push(slug);
        }
    }
    Ok(kept)
}

fn parse_skill_markdown(text: &str, slug: &str) -> Result<ParsedSkill, String> {
    let mut source = text.strip_prefix('\u{feff}').unwrap_or(text).replace("\r\n", "\n");
    source = source.replace('\r', "\n");
    if source.len() > MAX_SKILL_FILE_BYTES {
        return Err("SKILL.md 太大".to_string());
    }
    let lines: Vec<&str> = source.split('\n').collect();
    if lines.first().copied() != Some("---") {
        return Err("frontmatter 不完整".to_string());
    }
    let end = lines
        .iter()
        .enumerate()
        .skip(1)
        .find(|(_, line)| **line == "---")
        .map(|(index, _)| index)
        .ok_or_else(|| "frontmatter 不完整".to_string())?;
    let mut fields: Vec<(String, String)> = Vec::new();
    for line in lines.iter().take(end).skip(1) {
        if line.trim().is_empty() {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            return Err("frontmatter 无法解析".to_string());
        }
        let Some((key, raw)) = line.split_once(':') else {
            return Err("frontmatter 无法解析".to_string());
        };
        if key.is_empty() || !is_frontmatter_key(key) {
            return Err("frontmatter 无法解析".to_string());
        }
        if fields.iter().any(|(existing, _)| existing == key) {
            return Err("frontmatter 无法解析".to_string());
        }
        let value = unquote(raw.trim()).ok_or_else(|| "frontmatter 无法解析".to_string())?;
        fields.push((key.to_string(), value));
    }
    let name = field(&fields, "name");
    let description = field(&fields, "description");
    if name.is_empty() {
        return Err("缺少 name".to_string());
    }
    if description.is_empty() {
        return Err("缺少 description".to_string());
    }
    if name != slug {
        return Err("name 与目录不一致".to_string());
    }
    if !is_skill_slug(&name) {
        return Err(SKILL_NAME_INVALID.to_string());
    }
    if description.chars().count() > MAX_SKILL_DESCRIPTION_CHARS {
        return Err("description 太长".to_string());
    }
    let body = lines[end + 1..].join("\n").trim().to_string();
    if body.is_empty() {
        return Err("SKILL.md 缺少正文".to_string());
    }
    if body.chars().count() > MAX_SKILL_INJECT_CHARS {
        return Err("SKILL.md 太大".to_string());
    }
    Ok(ParsedSkill { name, description, body })
}

pub fn compose_system_prompt(base: &str, skills: &[SkillText]) -> Result<String, String> {
    if skills.is_empty() {
        return Ok(base.to_string());
    }
    let mut total = 0usize;
    let mut blocks = Vec::new();
    for skill in skills {
        total += skill.body.chars().count();
        if total > MAX_SKILL_INJECT_CHARS {
            return Err(SKILL_TOO_LARGE.to_string());
        }
        blocks.push(format!("## {}\n{}", skill.name, skill.body));
    }
    Ok(format!(
        "{base}\n\n# 风格 Skill\n只遵循下面列出的风格。不要套用没有给出正文的风格。\n\n{}",
        blocks.join("\n\n")
    ))
}

pub fn dev_skills_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../skills")
}

pub fn user_skills_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("skills")
}

pub fn user_skills_dir(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|_| CommandError::new("无法读取风格目录", "io"))?;
    Ok(user_skills_path(&root))
}

pub fn builtin_skills_dir(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(resolved) = app.path().resolve("skills", BaseDirectory::Resource) {
        if directory_has_skill(&resolved) {
            return resolved;
        }
    }
    let dev = dev_skills_dir();
    if directory_has_skill(&dev) {
        return dev;
    }
    dev
}

pub fn ensure_user_skills_dir(app: &tauri::AppHandle) -> Result<SkillsDir, CommandError> {
    let dir = user_skills_dir(app)?;
    fs::create_dir_all(&dir).map_err(|_| CommandError::new("无法创建风格目录", "io"))?;
    Ok(SkillsDir {
        path: dir.to_string_lossy().to_string(),
    })
}

pub fn list_skills(builtin: &Path, user: Option<&Path>) -> SkillCatalog {
    let builtin_scan = scan_root(builtin, SkillSource::Builtin);
    let user_scan = user
        .map(|dir| scan_root(dir, SkillSource::User))
        .unwrap_or(Scan {
            skills: Vec::new(),
            errors: Vec::new(),
            missing: true,
        });
    let mut touched = std::collections::BTreeSet::new();
    for skill in &user_scan.skills {
        touched.insert(skill.slug.clone());
    }
    for issue in &user_scan.errors {
        if !issue.slug.is_empty() {
            touched.insert(issue.slug.clone());
        }
    }
    let mut by_slug = std::collections::BTreeMap::new();
    for skill in builtin_scan.skills {
        if !touched.contains(&skill.slug) {
            by_slug.insert(skill.slug.clone(), skill);
        }
    }
    let overridden: std::collections::BTreeSet<String> = user_scan.skills.iter().map(|skill| skill.slug.clone()).collect();
    for skill in user_scan.skills {
        by_slug.insert(skill.slug.clone(), skill);
    }
    let mut errors = Vec::new();
    if builtin_scan.missing {
        errors.push(issue("", SKILL_DIR_MISSING));
    }
    for item in builtin_scan.errors {
        if !item.slug.is_empty() && overridden.contains(&item.slug) {
            continue;
        }
        errors.push(item);
    }
    errors.extend(user_scan.errors);
    errors.sort_by(|left, right| left.slug.cmp(&right.slug).then(left.message.cmp(&right.message)));
    let skills = by_slug
        .into_values()
        .map(|skill| SkillInfo {
            slug: skill.slug,
            name: skill.name,
            description: skill.description,
            editable: skill.source == SkillSource::User,
            source: skill.source,
        })
        .collect();
    SkillCatalog { skills, errors }
}

pub fn load_skill_texts(builtin: &Path, user: Option<&Path>, slugs: &[String]) -> Result<Vec<SkillText>, String> {
    if slugs.len() > MAX_SKILLS {
        return Err(SKILL_TOO_MANY.to_string());
    }
    let mut skills = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for slug in slugs {
        if !seen.insert(slug.clone()) {
            continue;
        }
        if !is_skill_slug(slug) {
            return Err(SKILL_NAME_INVALID.to_string());
        }
        let from_user = user.map(|dir| load_one(dir, slug)).unwrap_or(Loaded::Missing);
        let chosen = match from_user {
            Loaded::Missing => load_one(builtin, slug),
            other => other,
        };
        match chosen {
            Loaded::Found(text) => skills.push(text),
            Loaded::Missing => return Err(missing_skill_message(slug)),
            Loaded::Invalid(message) => return Err(unusable_skill_message(slug, &message)),
        }
    }
    compose_system_prompt("", &skills)?;
    Ok(skills)
}

fn format_skill_markdown(slug: &str, description: &str, body: &str) -> String {
    let clean_desc = description.replace(['\r', '\n'], " ").trim().to_string();
    let quoted = serde_json::to_string(&clean_desc).unwrap_or_else(|_| format!("\"{clean_desc}\""));
    format!("---\nname: {slug}\ndescription: {quoted}\n---\n\n{}\n", body.trim())
}

pub fn read_skill_detail(builtin: &Path, user: Option<&Path>, slug: &str) -> Result<SkillDetail, CommandError> {
    let clean = slug.trim();
    if !is_skill_slug(clean) {
        return Err(CommandError::new(SKILL_NAME_INVALID, "bad_request"));
    }
    let try_root = |root: &Path, source: SkillSource| -> Result<Option<SkillDetail>, CommandError> {
        let Ok(root_real) = fs::canonicalize(root) else {
            return Ok(None);
        };
        let target = root_real.join(clean);
        if !target.join(SKILL_FILE).is_file() {
            return Ok(None);
        }
        let target_real = fs::canonicalize(&target).map_err(|_| CommandError::new("拒绝路径穿越", "bad_request"))?;
        if !target_real.starts_with(&root_real) {
            return Err(CommandError::new("拒绝路径穿越", "bad_request"));
        }
        let file = target_real.join(SKILL_FILE);
        let text = fs::read_to_string(&file).map_err(|_| CommandError::new("无法读取风格目录", "io"))?;
        let parsed = parse_skill_markdown(&text, clean)
            .map_err(|msg| CommandError::new(unusable_skill_message(clean, &msg), "bad_request"))?;
        Ok(Some(SkillDetail {
            slug: clean.to_string(),
            name: parsed.name,
            description: parsed.description,
            body: parsed.body,
            source,
            editable: source == SkillSource::User,
        }))
    };
    if let Some(dir) = user {
        if let Some(detail) = try_root(dir, SkillSource::User)? {
            return Ok(detail);
        }
    }
    if let Some(detail) = try_root(builtin, SkillSource::Builtin)? {
        return Ok(detail);
    }
    Err(CommandError::new(missing_skill_message(clean), "not_found"))
}

pub fn save_user_skill(
    user: &Path,
    builtin: &Path,
    slug: &str,
    description: &str,
    body: &str,
    allow_update: bool,
) -> Result<SkillDetail, CommandError> {
    let clean = slug.trim();
    if !is_skill_slug(clean) {
        return Err(CommandError::new(SKILL_NAME_INVALID, "bad_request"));
    }
    let desc = description.trim();
    let body_trimmed = body.trim();
    if desc.is_empty() {
        return Err(CommandError::new("需要填写 Skill 简介", "bad_request"));
    }
    if body_trimmed.is_empty() {
        return Err(CommandError::new("需要填写 Skill 正文", "bad_request"));
    }
    let markdown = format_skill_markdown(clean, desc, body_trimmed);
    if markdown.len() > MAX_SKILL_FILE_BYTES {
        return Err(CommandError::new("SKILL.md 太大（上限 32KB）", "bad_request"));
    }
    let parsed = parse_skill_markdown(&markdown, clean).map_err(|msg| CommandError::new(msg, "bad_request"))?;

    fs::create_dir_all(user).map_err(|_| CommandError::new("无法创建风格目录", "io"))?;
    let root_real = fs::canonicalize(user).map_err(|_| CommandError::new("无法读取风格目录", "io"))?;
    let target = root_real.join(clean);
    if !target.starts_with(&root_real) || target == root_real {
        return Err(CommandError::new("拒绝路径穿越", "bad_request"));
    }

    let user_exists = target.join(SKILL_FILE).is_file();
    let builtin_exists = fs::canonicalize(builtin)
        .map(|b| b.join(clean).join(SKILL_FILE).is_file())
        .unwrap_or(false);
    if !allow_update && (user_exists || builtin_exists) {
        return Err(CommandError::new(
            format!("已存在同名 Skill「{clean}」，请换一个 slug 或编辑已有项"),
            "conflict",
        ));
    }
    if allow_update && !user_exists && builtin_exists {
        return Err(CommandError::new("内置预设不可直接修改，请先「复制为自定义」", "forbidden"));
    }

    fs::create_dir_all(&target).map_err(|_| CommandError::new("无法写入风格 Skill", "io"))?;
    let target_real = fs::canonicalize(&target).map_err(|_| CommandError::new("拒绝路径穿越", "bad_request"))?;
    if !target_real.starts_with(&root_real) {
        return Err(CommandError::new("拒绝路径穿越", "bad_request"));
    }
    fs::write(target_real.join(SKILL_FILE), &markdown).map_err(|_| CommandError::new("无法写入风格 Skill", "io"))?;
    Ok(SkillDetail {
        slug: clean.to_string(),
        name: parsed.name,
        description: parsed.description,
        body: parsed.body,
        source: SkillSource::User,
        editable: true,
    })
}

pub fn delete_user_skill(user: &Path, builtin: &Path, slug: &str) -> Result<(), CommandError> {
    let clean = slug.trim();
    if !is_skill_slug(clean) {
        return Err(CommandError::new(SKILL_NAME_INVALID, "bad_request"));
    }
    let user_target = fs::canonicalize(user).ok().and_then(|root_real| {
        let candidate = root_real.join(clean);
        if candidate.join(SKILL_FILE).is_file() {
            fs::canonicalize(&candidate)
                .ok()
                .filter(|real| real.starts_with(&root_real) && *real != root_real)
        } else {
            None
        }
    });
    let Some(target_real) = user_target else {
        let builtin_exists = fs::canonicalize(builtin)
            .map(|b| b.join(clean).join(SKILL_FILE).is_file())
            .unwrap_or(false);
        if builtin_exists {
            return Err(CommandError::new("内置预设不可删除", "forbidden"));
        }
        return Err(CommandError::new(missing_skill_message(clean), "not_found"));
    };
    fs::remove_dir_all(target_real).map_err(|_| CommandError::new("无法删除风格 Skill", "io"))
}

fn field(fields: &[(String, String)], key: &str) -> String {
    fields
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.clone())
        .unwrap_or_default()
}

fn is_frontmatter_key(key: &str) -> bool {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && chars.all(|char| char.is_ascii_lowercase() || char.is_ascii_digit() || char == '-')
}

fn unquote(value: &str) -> Option<String> {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return Some(String::new());
    };
    if first == '"' || first == '\'' {
        if value.chars().count() < 2 || !value.ends_with(first) {
            return None;
        }
        let inner: String = value.chars().skip(1).take(value.chars().count() - 2).collect();
        if inner.contains(first) {
            return None;
        }
        return Some(inner);
    }
    Some(value.to_string())
}

fn issue(slug: &str, message: &str) -> SkillIssue {
    SkillIssue {
        slug: slug.to_string(),
        message: message.to_string(),
    }
}

fn clip_label(name: &str) -> String {
    name.chars().take(80).collect()
}

fn directory_has_skill(dir: &Path) -> bool {
    let Ok(entries) = fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| entry.path().join(SKILL_FILE).is_file())
}

fn scan_root(root: &Path, source: SkillSource) -> Scan {
    if !root.exists() {
        return Scan {
            skills: Vec::new(),
            errors: Vec::new(),
            missing: true,
        };
    }
    let root_real = match fs::canonicalize(root) {
        Ok(path) if path.is_dir() => path,
        Ok(_) => {
            return Scan {
                skills: Vec::new(),
                errors: vec![issue("", "无法读取风格目录")],
                missing: false,
            };
        }
        Err(_) => {
            return Scan {
                skills: Vec::new(),
                errors: vec![issue("", "拒绝路径穿越")],
                missing: false,
            };
        }
    };
    let entries = match fs::read_dir(&root_real) {
        Ok(entries) => entries,
        Err(_) => {
            return Scan {
                skills: Vec::new(),
                errors: vec![issue("", "无法读取风格目录")],
                missing: false,
            };
        }
    };
    let mut skills = Vec::new();
    let mut errors = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let child = entry.path();
        let meta = match fs::symlink_metadata(&child) {
            Ok(meta) => meta,
            Err(_) => continue,
        };
        let is_directory = if meta.file_type().is_dir() {
            true
        } else if meta.file_type().is_symlink() {
            match fs::metadata(&child) {
                Ok(resolved) => resolved.is_dir(),
                Err(_) => {
                    errors.push(issue(&clip_label(name), "拒绝路径穿越"));
                    continue;
                }
            }
        } else {
            false
        };
        if !is_directory || !skill_file_exists(&child) {
            continue;
        }
        if !is_skill_slug(name) {
            errors.push(issue(&clip_label(name), SKILL_NAME_INVALID));
            continue;
        }
        match read_document(&root_real, name, source) {
            Ok(skill) => skills.push(skill),
            Err(message) => errors.push(issue(name, &message)),
        }
    }
    Scan {
        skills,
        errors,
        missing: false,
    }
}

fn skill_file_exists(dir: &Path) -> bool {
    match fs::symlink_metadata(dir.join(SKILL_FILE)) {
        Ok(meta) => meta.file_type().is_file() || meta.file_type().is_symlink(),
        Err(_) => false,
    }
}

fn load_one(root: &Path, slug: &str) -> Loaded {
    if !root.exists() {
        return Loaded::Missing;
    }
    match read_document(root, slug, SkillSource::Builtin) {
        Ok(skill) => Loaded::Found(SkillText {
            name: skill.name,
            body: skill.body,
        }),
        Err(message) if message == "找不到风格 Skill" => Loaded::Missing,
        Err(message) => Loaded::Invalid(message),
    }
}

fn read_document(root: &Path, slug: &str, source: SkillSource) -> Result<StoredSkill, String> {
    let file = resolve_skill_file(root, slug)?;
    let text = read_capped(&file)?;
    let parsed = parse_skill_markdown(&text, slug)?;
    Ok(StoredSkill {
        slug: slug.to_string(),
        name: parsed.name,
        description: parsed.description,
        body: parsed.body,
        source,
    })
}

fn resolve_skill_file(root: &Path, slug: &str) -> Result<PathBuf, String> {
    if !is_skill_slug(slug) {
        return Err(SKILL_NAME_INVALID.to_string());
    }
    let root_real = fs::canonicalize(root).map_err(|_| "找不到风格 Skill".to_string())?;
    if !root_real.is_dir() {
        return Err("找不到风格 Skill".to_string());
    }
    let dir = root_real.join(slug);
    let dir_meta = fs::symlink_metadata(&dir).map_err(|_| "找不到风格 Skill".to_string())?;
    if !dir_meta.file_type().is_dir() && !dir_meta.file_type().is_symlink() {
        return Err("找不到风格 Skill".to_string());
    }
    let dir_real = fs::canonicalize(&dir).map_err(|_| "拒绝路径穿越".to_string())?;
    if !dir_real.starts_with(&root_real) {
        return Err("拒绝路径穿越".to_string());
    }
    let file = dir_real.join(SKILL_FILE);
    let file_meta = fs::symlink_metadata(&file).map_err(|_| "缺少 SKILL.md".to_string())?;
    if !file_meta.file_type().is_file() && !file_meta.file_type().is_symlink() {
        return Err("缺少 SKILL.md".to_string());
    }
    let file_real = fs::canonicalize(&file).map_err(|_| "拒绝路径穿越".to_string())?;
    if !file_real.starts_with(&dir_real) {
        return Err("拒绝路径穿越".to_string());
    }
    Ok(file_real)
}

fn read_capped(path: &Path) -> Result<String, String> {
    let meta = fs::metadata(path).map_err(|_| "缺少 SKILL.md".to_string())?;
    if !meta.is_file() {
        return Err("缺少 SKILL.md".to_string());
    }
    if meta.len() > MAX_SKILL_FILE_BYTES as u64 {
        return Err("SKILL.md 太大".to_string());
    }
    let file = File::open(path).map_err(|_| "无法读取风格目录".to_string())?;
    let mut text = String::new();
    file.take(MAX_SKILL_FILE_BYTES as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|_| "无法读取风格目录".to_string())?;
    if text.len() > MAX_SKILL_FILE_BYTES {
        return Err("SKILL.md 太大".to_string());
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::{
        SKILL_FILE, compose_system_prompt, delete_user_skill, dev_skills_dir, is_skill_slug, list_skills,
        load_skill_texts, parse_skill_markdown, read_skill_detail, save_user_skill,
        parse_skill_selection, user_skills_path, SkillSource, SkillText, MAX_SKILL_FILE_BYTES, MAX_SKILL_INJECT_CHARS,
        SKILL_NAME_INVALID,
    };
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch() -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock").as_nanos();
        let dir = std::env::temp_dir().join(format!("awb-skills-{nanos}-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("scratch");
        dir
    }

    fn write_raw(root: &Path, slug: &str, text: &str) {
        let dir = root.join(slug);
        fs::create_dir_all(&dir).expect("dir");
        fs::write(dir.join("SKILL.md"), text).expect("write");
    }

    fn skill_file(slug: &str, body: &str) -> String {
        format!("---\nname: {slug}\ndescription: {slug} 的说明\n---\n{body}\n")
    }

    fn write_skill(root: &Path, slug: &str, body: &str) {
        write_raw(root, slug, &skill_file(slug, body));
    }

    #[test]
    fn slug_rejects_traversal_and_odd_names() {
        assert!(is_skill_slug("blackboard-derivation"));
        assert!(is_skill_slug("a"));
        for slug in ["../secret", "..", "a/b", "a\\b", "a--b", "-bad", "bad-", "Bad", ""] {
            assert!(!is_skill_slug(slug), "{slug}");
        }
        assert!(!is_skill_slug(&"a".repeat(65)));
        assert_eq!(
            parse_skill_selection(vec!["../secret".to_string()]).expect_err("slug"),
            SKILL_NAME_INVALID
        );
    }

    #[test]
    fn frontmatter_requires_name_description_and_a_body() {
        let ok = parse_skill_markdown(&skill_file("clean-diagram", "留白大于装饰。"), "clean-diagram").expect("parse");
        assert_eq!(ok.name, "clean-diagram");
        assert!(ok.body.contains("留白大于装饰"));
        assert!(parse_skill_markdown("没有头", "clean-diagram").unwrap_err().contains("不完整"));
        assert!(parse_skill_markdown("---\nname: clean-diagram\n", "clean-diagram")
            .unwrap_err()
            .contains("不完整"));
        assert!(parse_skill_markdown("---\nname: clean-diagram\n---\n正文\n", "clean-diagram")
            .unwrap_err()
            .contains("缺少 description"));
        assert!(parse_skill_markdown("---\ndescription: 说明\n---\n正文\n", "clean-diagram")
            .unwrap_err()
            .contains("缺少 name"));
        assert!(parse_skill_markdown("---\nname: other\ndescription: 说明\n---\n正文\n", "clean-diagram")
            .unwrap_err()
            .contains("不一致"));
        assert!(parse_skill_markdown("---\nname: clean-diagram\ndescription:\n---\n正文\n", "clean-diagram")
            .unwrap_err()
            .contains("缺少 description"));
        assert!(parse_skill_markdown("---\nname: clean-diagram\n  bad: 1\ndescription: 说明\n---\n正文\n", "clean-diagram")
            .unwrap_err()
            .contains("无法解析"));
        assert!(parse_skill_markdown(
            "---\nname: clean-diagram\nname: clean-diagram\ndescription: 说明\n---\n正文\n",
            "clean-diagram"
        )
        .unwrap_err()
        .contains("无法解析"));
        assert!(parse_skill_markdown("---\nname: clean-diagram\ndescription: 说明\n---\n\n", "clean-diagram")
            .unwrap_err()
            .contains("缺少正文"));
        let quoted = parse_skill_markdown(
            "---\nname: \"clean-diagram\"\ndescription: '结构图'\n---\n正文\n",
            "clean-diagram",
        )
        .expect("quotes");
        assert_eq!(quoted.description, "结构图");
    }

    #[test]
    fn oversized_files_and_bodies_are_rejected() {
        let root = scratch();
        write_skill(&root, "big-body", &"x".repeat(MAX_SKILL_INJECT_CHARS + 1));
        let body_error = load_skill_texts(&root, None, &["big-body".to_string()]).expect_err("body");
        assert!(body_error.contains("SKILL.md 太大"), "{body_error}");
        let huge = format!(
            "---\nname: huge-file\ndescription: too big\n---\n{}",
            "x".repeat(MAX_SKILL_FILE_BYTES + 8)
        );
        write_raw(&root, "huge-file", &huge);
        let file_error = load_skill_texts(&root, None, &["huge-file".to_string()]).expect_err("file");
        assert!(file_error.contains("SKILL.md 太大"), "{file_error}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn traversal_and_symlink_escape_do_not_return_outside_text() {
        let parent = scratch();
        let root = parent.join("skills");
        let outside = parent.join("outside");
        fs::create_dir_all(&root).expect("root");
        write_skill(&outside, "hidden", "SECRET_OUTSIDE_BODY");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(outside.join("hidden"), root.join("hidden")).expect("dir symlink");
            let dir_error = load_skill_texts(&root, None, &["hidden".to_string()]).expect_err("dir");
            assert!(dir_error.contains("拒绝路径穿越"), "{dir_error}");
            assert!(!dir_error.contains("SECRET_OUTSIDE_BODY"));
            fs::create_dir_all(root.join("alias")).expect("alias");
            std::os::unix::fs::symlink(outside.join("hidden").join("SKILL.md"), root.join("alias").join("SKILL.md"))
                .expect("file symlink");
            let file_error = load_skill_texts(&root, None, &["alias".to_string()]).expect_err("file");
            assert!(file_error.contains("拒绝路径穿越"), "{file_error}");
            assert!(!file_error.contains("SECRET_OUTSIDE_BODY"));
        }
        let traversal = load_skill_texts(&root, None, &["../hidden".to_string()]).expect_err("traversal");
        assert_eq!(traversal, SKILL_NAME_INVALID);
        assert!(!traversal.contains("SECRET_OUTSIDE_BODY"));
        let _ = fs::remove_dir_all(parent);
    }

    #[test]
    fn list_reads_metadata_and_user_skills_override_builtins() {
        let builtin = scratch();
        let user = scratch();
        write_skill(&builtin, "clean-diagram", "BUILTIN_BODY_SENTINEL");
        write_skill(&builtin, "geometric-intuition", "GEOMETRY_BODY_SENTINEL");
        write_skill(&user, "clean-diagram", "USER_BODY_SENTINEL");
        let catalog = list_skills(&builtin, Some(&user));
        assert!(catalog.errors.is_empty());
        assert_eq!(catalog.skills.len(), 2);
        let clean = catalog.skills.iter().find(|skill| skill.slug == "clean-diagram").expect("clean");
        assert_eq!(clean.source, SkillSource::User);
        let geometry = catalog
            .skills
            .iter()
            .find(|skill| skill.slug == "geometric-intuition")
            .expect("geometry");
        assert_eq!(geometry.source, SkillSource::Builtin);
        let json = serde_json::to_string(&catalog).expect("json");
        assert!(!json.contains("USER_BODY_SENTINEL"));
        assert!(!json.contains("BUILTIN_BODY_SENTINEL"));
        assert!(!json.contains("GEOMETRY_BODY_SENTINEL"));
        let selected = load_skill_texts(&builtin, Some(&user), &["clean-diagram".to_string()]).expect("load");
        let prompt = compose_system_prompt("BASE", &selected).expect("prompt");
        assert!(prompt.contains("USER_BODY_SENTINEL"));
        assert!(!prompt.contains("BUILTIN_BODY_SENTINEL"));
        assert!(!prompt.contains("GEOMETRY_BODY_SENTINEL"));
        assert!(prompt.starts_with("BASE"));
        let _ = fs::remove_dir_all(builtin);
        let _ = fs::remove_dir_all(user);
    }

    #[test]
    fn a_broken_user_skill_does_not_fall_back_or_crash() {
        let builtin = scratch();
        let user = scratch();
        write_skill(&builtin, "clean-diagram", "BUILTIN_BODY_SENTINEL");
        write_raw(&user, "clean-diagram", "这不是 frontmatter\n");
        write_raw(&user, "Bad Name", "---\nname: bad\ndescription: x\n---\n正文\n");
        let catalog = list_skills(&builtin, Some(&user));
        assert!(catalog.skills.iter().all(|skill| skill.slug != "clean-diagram"));
        assert!(catalog.errors.iter().any(|issue| issue.slug == "clean-diagram"));
        assert!(catalog.errors.iter().any(|issue| issue.message == SKILL_NAME_INVALID));
        let message = load_skill_texts(&builtin, Some(&user), &["clean-diagram".to_string()]).expect_err("broken");
        assert!(message.contains("无法使用"));
        assert!(!message.contains("BUILTIN_BODY_SENTINEL"));
        let _ = fs::remove_dir_all(builtin);
        let _ = fs::remove_dir_all(user);
    }

    #[test]
    fn missing_slug_is_a_clear_error_and_empty_selection_adds_nothing() {
        let root = scratch();
        write_skill(&root, "clean-diagram", "只有这一份");
        let missing = load_skill_texts(&root, None, &["geometric-intuition".to_string()]).expect_err("missing");
        assert_eq!(missing, "找不到风格 Skill：geometric-intuition");
        let empty = compose_system_prompt("BASE", &[]).expect("empty");
        assert_eq!(empty, "BASE");
        let too_many = compose_system_prompt(
            "BASE",
            &[
                SkillText {
                    name: "one".to_string(),
                    body: "a".repeat(MAX_SKILL_INJECT_CHARS),
                },
                SkillText {
                    name: "two".to_string(),
                    body: "b".to_string(),
                },
            ],
        )
        .expect_err("budget");
        assert_eq!(too_many, "风格 Skill 太大");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn user_skills_path_stays_inside_app_data() {
        assert_eq!(
            user_skills_path(Path::new("/tmp/awb-data")),
            PathBuf::from("/tmp/awb-data/skills")
        );
    }

    #[test]
    fn bundled_skills_parse_and_only_the_selected_body_is_injected() {
        let root = dev_skills_dir();
        let catalog = list_skills(&root, None);
        let slugs: Vec<_> = catalog.skills.iter().map(|skill| skill.slug.as_str()).collect();
        assert_eq!(
            slugs,
            vec!["blackboard-derivation", "clean-diagram", "geometric-intuition", "natural-lecture"]
        );
        assert!(catalog.errors.is_empty(), "{:?}", catalog.errors);
        for skill in &catalog.skills {
            assert_eq!(skill.name, skill.slug);
            assert!(!skill.description.is_empty());
            assert_eq!(skill.source, SkillSource::Builtin);
        }
        let selected = load_skill_texts(&root, None, &["geometric-intuition".to_string()]).expect("load");
        let prompt = compose_system_prompt("BASE", &selected).expect("prompt");
        assert!(prompt.contains("数值刻度要能读"));
        assert!(!prompt.contains("一块黑板只讲一条主线"));
        assert!(!prompt.contains("留白大于装饰"));
        let json = serde_json::to_string(&catalog).expect("json");
        assert!(!json.contains("数值刻度要能读"));
    }

    #[test]
    fn user_skill_crud_and_builtin_protection() {
        let base = std::env::temp_dir().join(format!("awb-skill-crud-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let builtin = base.join("builtin");
        let user = base.join("user");
        fs::create_dir_all(builtin.join("clean-diagram")).unwrap();
        fs::write(
            builtin.join("clean-diagram").join(SKILL_FILE),
            "---\nname: clean-diagram\ndescription: builtin desc\n---\n\nBuiltin body\n",
        )
        .unwrap();

        // Create custom skill
        let created = save_user_skill(&user, &builtin, "my-style", "自定义简介", "# 正文\n测试", false).unwrap();
        assert!(created.editable);
        assert_eq!(created.source, SkillSource::User);

        // Update custom skill
        let updated = save_user_skill(&user, &builtin, "my-style", "新简介", "# 新正文", true).unwrap();
        assert_eq!(updated.description, "新简介");

        // Reject path traversal
        assert!(save_user_skill(&user, &builtin, "../evil", "x", "y", false).is_err());
        assert!(delete_user_skill(&user, &builtin, "../evil").is_err());

        // Reject modifying or deleting builtin-only skill
        assert!(save_user_skill(&user, &builtin, "clean-diagram", "x", "y", true).is_err());
        assert!(delete_user_skill(&user, &builtin, "clean-diagram").is_err());

        // Delete custom skill succeeds
        delete_user_skill(&user, &builtin, "my-style").unwrap();
        assert!(read_skill_detail(&builtin, Some(&user), "my-style").is_err());

        let _ = fs::remove_dir_all(&base);
    }
}
