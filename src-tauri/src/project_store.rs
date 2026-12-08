use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub const MAX_PROJECT_BYTES: usize = 4_194_304;
const AUTOSAVE_NAME: &str = "project.json";

pub fn autosave_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(AUTOSAVE_NAME)
}

pub fn parse_project_json(text: &str) -> Result<(), ()> {
    let value: serde_json::Value = serde_json::from_str(text).map_err(|_| ())?;
    if value.is_object() {
        Ok(())
    } else {
        Err(())
    }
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

pub fn write_json_atomic(path: &Path, content: &str) -> io::Result<()> {
    if content.len() > MAX_PROJECT_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "too large"));
    }
    parse_project_json(content)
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

#[cfg(test)]
mod tests {
    use super::{
        autosave_path, parse_project_json, read_optional, remove_file_if_exists, write_json_atomic,
    };
    use std::fs;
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
    }

    #[test]
    fn round_trip_and_reject_non_objects() {
        let dir = scratch();
        let path = autosave_path(&dir);
        assert_eq!(read_optional(&path).expect("missing"), None);
        write_json_atomic(&path, r#"{"version":2}"#).expect("write");
        assert_eq!(
            read_optional(&path).expect("read").as_deref(),
            Some(r#"{"version":2}"#)
        );
        assert!(write_json_atomic(&path, "[]").is_err());
        assert!(write_json_atomic(&path, "not json").is_err());
        assert!(parse_project_json(r#"{"ok":true}"#).is_ok());
        remove_file_if_exists(&path).expect("remove");
        assert_eq!(read_optional(&path).expect("gone"), None);
        remove_file_if_exists(&path).expect("remove missing");
        let legacy = r#"{"version":2,"durationMs":12000,"prompt":"","code":"","cues":[],"breakpoints":[]}"#;
        write_json_atomic(&path, legacy).expect("legacy");
        assert_eq!(read_optional(&path).expect("legacy read").as_deref(), Some(legacy));
        let with_skills = r#"{"version":2,"durationMs":12000,"skills":["clean-diagram"]}"#;
        write_json_atomic(&path, with_skills).expect("skills");
        assert_eq!(read_optional(&path).expect("skills read").as_deref(), Some(with_skills));
        let _ = fs::remove_dir_all(&dir);
    }
}
