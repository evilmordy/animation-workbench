use std::collections::BTreeMap;
use std::io::Read;

use flate2::read::DeflateDecoder;
use serde::Serialize;

use crate::error::CommandError;

pub const MAX_REFERENCE_FILE_BYTES: usize = 15 * 1024 * 1024;
pub const MAX_REFERENCE_TEXT_CHARS: usize = 24_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedReferenceFile {
    pub kind: String,
    pub text: String,
    pub summary: String,
    pub truncated: bool,
}

fn normalize_text(raw: &str) -> (String, bool) {
    let no_bom = raw.trim_start_matches('\u{FEFF}');
    let normalized = no_bom.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines = Vec::new();
    let mut empty_run = 0usize;
    for line in normalized.split('\n') {
        let trimmed_end = line.trim_end_matches(|c| c == ' ' || c == '\t');
        if trimmed_end.is_empty() {
            empty_run += 1;
            if empty_run <= 1 && !lines.is_empty() {
                lines.push("");
            }
        } else {
            empty_run = 0;
            lines.push(trimmed_end);
        }
    }
    let cleaned = lines.join("\n").trim().to_string();
    let count = cleaned.chars().count();
    if count <= MAX_REFERENCE_TEXT_CHARS {
        (cleaned, false)
    } else {
        let head: String = cleaned.chars().take(MAX_REFERENCE_TEXT_CHARS).collect();
        (
            format!("{}\n…（正文过长，已截断至前 24000 字）", head.trim_end()),
            true,
        )
    }
}

fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp + 1..];
        if let Some(semi) = rest.find(';') {
            let entity = &rest[..semi];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16).ok().and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &rest[semi + 1..];
                continue;
            }
        }
        out.push('&');
    }
    out.push_str(rest);
    out
}

fn extract_word_xml_text(xml: &str) -> String {
    let mut out = String::new();
    let mut rest = xml;
    while let Some(lt) = rest.find('<') {
        rest = &rest[lt + 1..];
        let Some(gt) = rest.find('>') else { break };
        let tag = &rest[..gt];
        rest = &rest[gt + 1..];
        let tag_name = tag
            .trim_start_matches('/')
            .split(|c: char| c.is_whitespace() || c == '/')
            .next()
            .unwrap_or("");
        if tag.starts_with('/') {
            match tag_name {
                "w:p" | "w:tr" => {
                    while out.ends_with('\t') {
                        out.pop();
                    }
                    out.push('\n');
                }
                "w:tc" => out.push('\t'),
                _ => {}
            }
        } else {
            match tag_name {
                "w:tab" => out.push('\t'),
                "w:br" | "w:cr" => out.push('\n'),
                "w:t" if !tag.ends_with('/') => {
                    if let Some(end) = rest.find("</w:t>") {
                        out.push_str(&decode_xml_entities(&rest[..end]));
                        rest = &rest[end + "</w:t>".len()..];
                    }
                }
                _ => {}
            }
        }
    }
    out
}

fn u16_le(bytes: &[u8], offset: usize) -> Result<u16, CommandError> {
    let slice = bytes
        .get(offset..offset + 2)
        .ok_or_else(|| CommandError::new("无法解析 Word 文件：ZIP 结构已损坏。", "bad_request"))?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn u32_le(bytes: &[u8], offset: usize) -> Result<u32, CommandError> {
    let slice = bytes
        .get(offset..offset + 4)
        .ok_or_else(|| CommandError::new("无法解析 Word 文件：ZIP 结构已损坏。", "bad_request"))?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_zip_word_entries(bytes: &[u8]) -> Result<BTreeMap<String, Vec<u8>>, CommandError> {
    if bytes.len() < 22 {
        return Err(CommandError::new(
            "无法解析 Word 文件：不是有效的 .docx 压缩包。",
            "bad_request",
        ));
    }
    let min_eocd = bytes.len().saturating_sub(65_557);
    let mut eocd = None;
    for i in (min_eocd..=bytes.len() - 22).rev() {
        if u32_le(bytes, i)? == 0x0605_4b50 {
            eocd = Some(i);
            break;
        }
    }
    let eocd_offset = eocd.ok_or_else(|| {
        CommandError::new("无法解析 Word 文件：不是有效的 .docx 压缩包。", "bad_request")
    })?;
    let total_entries = u16_le(bytes, eocd_offset + 10)? as usize;
    let mut pos = u32_le(bytes, eocd_offset + 16)? as usize;
    let mut entries = BTreeMap::new();

    for _ in 0..total_entries {
        if pos + 46 > bytes.len() || u32_le(bytes, pos)? != 0x0201_4b50 {
            return Err(CommandError::new("无法解析 Word 文件：ZIP 目录已损坏。", "bad_request"));
        }
        let method = u16_le(bytes, pos + 10)?;
        let comp_size = u32_le(bytes, pos + 20)? as usize;
        let name_len = u16_le(bytes, pos + 28)? as usize;
        let extra_len = u16_le(bytes, pos + 30)? as usize;
        let comment_len = u16_le(bytes, pos + 32)? as usize;
        let local_offset = u32_le(bytes, pos + 42)? as usize;
        let name_slice = bytes
            .get(pos + 46..pos + 46 + name_len)
            .ok_or_else(|| CommandError::new("无法解析 Word 文件：文件名越界。", "bad_request"))?;
        let name = String::from_utf8_lossy(name_slice).to_string();
        pos += 46 + name_len + extra_len + comment_len;

        if !name.starts_with("word/") || !name.ends_with(".xml") {
            continue;
        }
        if local_offset + 30 > bytes.len() || u32_le(bytes, local_offset)? != 0x0403_4b50 {
            continue;
        }
        let local_name_len = u16_le(bytes, local_offset + 26)? as usize;
        let local_extra_len = u16_le(bytes, local_offset + 28)? as usize;
        let data_start = local_offset + 30 + local_name_len + local_extra_len;
        let Some(compressed) = bytes.get(data_start..data_start + comp_size) else {
            continue;
        };
        match method {
            0 => {
                entries.insert(name, compressed.to_vec());
            }
            8 => {
                let mut decoder = DeflateDecoder::new(compressed);
                let mut out = Vec::new();
                decoder
                    .read_to_end(&mut out)
                    .map_err(|_| CommandError::new("无法解压 Word 文件内容。", "bad_request"))?;
                entries.insert(name, out);
            }
            _ => {}
        }
    }
    Ok(entries)
}

pub fn parse_docx_bytes(bytes: &[u8]) -> Result<ParsedReferenceFile, CommandError> {
    let entries = read_zip_word_entries(bytes)?;
    let doc = entries.get("word/document.xml").ok_or_else(|| {
        CommandError::new("无法解析 Word 文件：缺少 word/document.xml。", "bad_request")
    })?;
    let mut parts = Vec::new();
    for (name, data) in &entries {
        if name.starts_with("word/header") && name.ends_with(".xml") {
            parts.push(extract_word_xml_text(&String::from_utf8_lossy(data)));
        }
    }
    parts.push(extract_word_xml_text(&String::from_utf8_lossy(doc)));
    for (name, data) in &entries {
        if name.starts_with("word/footer") && name.ends_with(".xml") {
            parts.push(extract_word_xml_text(&String::from_utf8_lossy(data)));
        }
    }
    let joined = parts
        .into_iter()
        .filter(|s| !s.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let (text, truncated) = normalize_text(&joined);
    if text.is_empty() {
        return Err(CommandError::new("Word 文件中没有提取到可读文字。", "bad_request"));
    }
    let count = text.chars().count();
    Ok(ParsedReferenceFile {
        kind: "docx".to_string(),
        text,
        summary: format!("{count} 字{}", if truncated { "（已截断）" } else { "" }),
        truncated,
    })
}

pub fn parse_pdf_bytes(bytes: &[u8]) -> Result<ParsedReferenceFile, CommandError> {
    let extracted = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(bytes))
        .map_err(|_| CommandError::new("无法解析 PDF 文件，请确认文件未损坏且未加密。", "bad_request"))?
        .map_err(|_| CommandError::new("无法解析 PDF 文件，请确认文件未损坏且未加密。", "bad_request"))?;
    let (text, truncated) = normalize_text(&extracted);
    if text.is_empty() {
        return Err(CommandError::new(
            "PDF 中没有提取到可选中文字（可能是纯扫描图片，可截图后以图片附件上传）。",
            "bad_request",
        ));
    }
    let count = text.chars().count();
    Ok(ParsedReferenceFile {
        kind: "pdf".to_string(),
        text,
        summary: format!("{count} 字{}", if truncated { "（已截断）" } else { "" }),
        truncated,
    })
}

pub fn parse_reference_file_bytes(name: &str, bytes: &[u8]) -> Result<ParsedReferenceFile, CommandError> {
    if bytes.is_empty() {
        return Err(CommandError::new("参考文件为空。", "bad_request"));
    }
    if bytes.len() > MAX_REFERENCE_FILE_BYTES {
        return Err(CommandError::new("参考文件超过 15MB 限制。", "bad_request"));
    }
    let lower = name.trim().to_ascii_lowercase();
    if lower.ends_with(".docx") {
        return parse_docx_bytes(bytes);
    }
    if lower.ends_with(".pdf") {
        return parse_pdf_bytes(bytes);
    }
    if [".txt", ".md", ".markdown", ".csv", ".json"]
        .iter()
        .any(|ext| lower.ends_with(ext))
    {
        let raw = String::from_utf8_lossy(bytes);
        let (text, truncated) = normalize_text(&raw);
        if text.is_empty() {
            return Err(CommandError::new("文本文件为空。", "bad_request"));
        }
        let count = text.chars().count();
        return Ok(ParsedReferenceFile {
            kind: "text".to_string(),
            text,
            summary: format!("{count} 字{}", if truncated { "（已截断）" } else { "" }),
            truncated,
        });
    }
    Err(CommandError::new(
        "暂不支持该文件格式，支持图片、PDF、Word(.docx) 与文本文件。",
        "bad_request",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn build_stored_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, data) in entries {
            let local_offset = out.len() as u32;
            let name_bytes = name.as_bytes();
            let size = data.len() as u32;
            // Local file header
            out.extend_from_slice(&0x0403_4b50u32.to_le_bytes());
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes()); // stored
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u32.to_le_bytes()); // crc unused
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&size.to_le_bytes());
            out.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name_bytes);
            out.extend_from_slice(data);

            // Central directory header
            central.extend_from_slice(&0x0201_4b50u32.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&size.to_le_bytes());
            central.extend_from_slice(&(name_bytes.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u32.to_le_bytes());
            central.extend_from_slice(&local_offset.to_le_bytes());
            central.extend_from_slice(name_bytes);
        }
        let cd_offset = out.len() as u32;
        let cd_size = central.len() as u32;
        out.extend_from_slice(&central);
        // End of central directory
        out.extend_from_slice(&0x0605_4b50u32.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&cd_size.to_le_bytes());
        out.extend_from_slice(&cd_offset.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    #[test]
    fn parses_docx_paragraphs_and_entities() {
        let xml = br#"<w:document><w:body><w:p><w:r><w:t>Orbit Lab &amp; Delta-V</w:t></w:r></w:p><w:p><w:r><w:t>42.5 km/s</w:t></w:r></w:p></w:body></w:document>"#;
        let zip = build_stored_zip(&[("word/document.xml", xml)]);
        let parsed = parse_reference_file_bytes("brief.docx", &zip).expect("docx ok");
        assert_eq!(parsed.kind, "docx");
        assert!(parsed.text.contains("Orbit Lab & Delta-V"));
        assert!(parsed.text.contains("42.5 km/s"));
    }

    #[test]
    fn parses_real_files_when_env_set() {
        let Ok(dir) = std::env::var("AWB_TEST_REAL_DIR") else { return };
        for name in ["reference-brief.docx", "reference-spec.pdf"] {
            let path = std::path::Path::new(&dir).join(name);
            let bytes = std::fs::read(&path).expect("read test file");
            let parsed = parse_reference_file_bytes(name, &bytes).expect("parse ok");
            println!("=== RUST {} ({}) ===\n{}", name, parsed.summary, parsed.text);
            assert!(!parsed.text.is_empty());
        }
    }

    #[test]
    fn parses_plain_text_and_rejects_unknown_ext() {
        let parsed = parse_reference_file_bytes("notes.md", b"# Title\nBody").expect("md ok");
        assert_eq!(parsed.kind, "text");
        assert!(parsed.text.contains("# Title"));
        assert!(parse_reference_file_bytes("evil.exe", b"abc").is_err());
        assert!(parse_reference_file_bytes("broken.docx", b"not-a-zip").is_err());
    }
}
