//! 桌面端 MP4 流式导出会话（image2pipe PNG → ffmpeg libx264 yuv420p +faststart）。

use std::collections::HashMap;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};

use crate::error::CommandError;

pub const MISSING_FFMPEG_MESSAGE: &str =
    "未找到 ffmpeg，请先安装后重试（Ubuntu: sudo apt install ffmpeg）";

const MAX_FPS: u32 = 60;
const MAX_WIDTH: u32 = 1920;
const MAX_HEIGHT: u32 = 1080;
const MAX_TOTAL_FRAMES: u32 = 10_800;
const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_BATCH: usize = 32;
const MAX_SESSIONS: usize = 2;

struct Mp4Session {
    child: Child,
    stdin: Option<ChildStdin>,
    temp_path: PathBuf,
    out_path: PathBuf,
    total_frames: u32,
    written_frames: u32,
}

impl Mp4Session {
    fn abort(mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_file(&self.temp_path);
    }
}

#[derive(Default)]
pub struct Mp4Manager {
    sessions: HashMap<String, Mp4Session>,
    next_id: u64,
}

impl Mp4Manager {
    pub fn start(
        &mut self,
        out_path: PathBuf,
        fps: u32,
        width: u32,
        height: u32,
        total_frames: u32,
    ) -> Result<String, CommandError> {
        self.start_with_bin("ffmpeg", out_path, fps, width, height, total_frames)
    }

    pub fn start_with_bin(
        &mut self,
        bin: &str,
        out_path: PathBuf,
        fps: u32,
        width: u32,
        height: u32,
        total_frames: u32,
    ) -> Result<String, CommandError> {
        if self.sessions.len() >= MAX_SESSIONS {
            return Err(CommandError::new(
                "当前已有导出任务正在进行，请稍候或先取消。",
                "busy",
            ));
        }
        validate_params(fps, width, height, total_frames)?;

        self.next_id = self.next_id.wrapping_add(1);
        let id = format!("mp4-{}", self.next_id);
        let temp_path = make_temp_path(&out_path, self.next_id);
        let vf = format!("scale={width}:{height}:flags=lanczos,format=yuv420p");

        let mut child = Command::new(bin)
            .args([
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "image2pipe",
                "-vcodec",
                "png",
                "-framerate",
                &fps.to_string(),
                "-i",
                "pipe:0",
                "-vf",
                &vf,
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                "-preset",
                "medium",
                "-crf",
                "18",
                "-movflags",
                "+faststart",
            ])
            .arg(&temp_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| {
                if err.kind() == ErrorKind::NotFound {
                    CommandError::new(MISSING_FFMPEG_MESSAGE, "missing_ffmpeg")
                } else {
                    CommandError::new(format!("无法启动 ffmpeg：{err}"), "ffmpeg_error")
                }
            })?;

        let stdin = child.stdin.take();
        self.sessions.insert(
            id.clone(),
            Mp4Session {
                child,
                stdin,
                temp_path,
                out_path,
                total_frames,
                written_frames: 0,
            },
        );
        Ok(id)
    }

    pub fn append_frames(&mut self, id: &str, frames: &[String]) -> Result<u32, CommandError> {
        if frames.is_empty() || frames.len() > MAX_BATCH {
            return Err(CommandError::new("帧批次数量不对。", "bad_request"));
        }
        let session = self
            .sessions
            .get_mut(id)
            .ok_or_else(|| CommandError::new("导出会话不存在或已取消。", "not_found"))?;
        let next_count = session
            .written_frames
            .checked_add(frames.len() as u32)
            .unwrap_or(u32::MAX);
        if next_count > session.total_frames {
            return Err(CommandError::new("写入帧数超出预设总帧数。", "bad_request"));
        }

        for raw in frames {
            let png = decode_png_base64(raw)?;
            let write_res = match session.stdin.as_mut() {
                Some(stdin) => stdin.write_all(&png),
                None => Err(std::io::Error::new(
                    ErrorKind::BrokenPipe,
                    "ffmpeg stdin closed",
                )),
            };
            if let Err(err) = write_res {
                if let Some(dead) = self.sessions.remove(id) {
                    dead.abort();
                }
                return Err(CommandError::new(
                    format!("MP4 编码写入失败：{err}"),
                    "ffmpeg_error",
                ));
            }
            session.written_frames += 1;
        }
        Ok(session.written_frames)
    }

    pub fn finish(&mut self, id: &str) -> Result<String, CommandError> {
        let mut session = self
            .sessions
            .remove(id)
            .ok_or_else(|| CommandError::new("导出会话不存在或已取消。", "not_found"))?;
        // 关闭 stdin，让 ffmpeg 完成编码与 faststart 封装
        session.stdin.take();
        let output = session.child.wait_with_output().map_err(|err| {
            let _ = std::fs::remove_file(&session.temp_path);
            CommandError::new(format!("等待 ffmpeg 失败：{err}"), "ffmpeg_error")
        })?;
        if !output.status.success() {
            let _ = std::fs::remove_file(&session.temp_path);
            let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let msg = if detail.is_empty() {
                format!("ffmpeg 退出异常（{}）", output.status)
            } else {
                format!("MP4 编码失败：{detail}")
            };
            return Err(CommandError::new(msg, "ffmpeg_error"));
        }
        if let Err(_) = std::fs::rename(&session.temp_path, &session.out_path) {
            std::fs::copy(&session.temp_path, &session.out_path)
                .map_err(|_| CommandError::new("无法保存 MP4 文件", "io"))?;
            let _ = std::fs::remove_file(&session.temp_path);
        }
        Ok(session.out_path.display().to_string())
    }

    pub fn cancel(&mut self, id: &str) {
        if let Some(session) = self.sessions.remove(id) {
            session.abort();
        }
    }
}

fn validate_params(fps: u32, width: u32, height: u32, total_frames: u32) -> Result<(), CommandError> {
    if !(1..=MAX_FPS).contains(&fps) {
        return Err(CommandError::new("fps 参数超出允许范围。", "bad_request"));
    }
    if !(160..=MAX_WIDTH).contains(&width) || width % 2 != 0 {
        return Err(CommandError::new("视频宽度必须为 160–1920 的偶数。", "bad_request"));
    }
    if !(90..=MAX_HEIGHT).contains(&height) || height % 2 != 0 {
        return Err(CommandError::new("视频高度必须为 90–1080 的偶数。", "bad_request"));
    }
    if !(1..=MAX_TOTAL_FRAMES).contains(&total_frames) {
        return Err(CommandError::new("总帧数超出允许范围。", "bad_request"));
    }
    Ok(())
}

fn make_temp_path(out_path: &Path, seq: u64) -> PathBuf {
    let parent = out_path.parent().unwrap_or_else(|| Path::new("."));
    parent.join(format!(".awb-export-{}-{seq}.mp4", std::process::id()))
}

fn decode_png_base64(raw: &str) -> Result<Vec<u8>, CommandError> {
    let b64 = match raw.find(',') {
        Some(idx) => &raw[idx + 1..],
        None => raw,
    };
    let bytes = decode_base64(b64.trim())?;
    if bytes.len() < 24 || bytes.len() > MAX_FRAME_BYTES {
        return Err(CommandError::new("单帧 PNG 大小超出限制。", "bad_request"));
    }
    if bytes[0..4] != [0x89, 0x50, 0x4e, 0x47] {
        return Err(CommandError::new("帧数据不是有效的 PNG。", "bad_request"));
    }
    Ok(bytes)
}

pub(crate) fn decode_base64(input: &str) -> Result<Vec<u8>, CommandError> {
    let mut out = Vec::with_capacity((input.len() / 4) * 3);
    let mut buf: u32 = 0;
    let mut bits: u32 = 0;
    for byte in input.bytes() {
        if matches!(byte, b' ' | b'\n' | b'\r' | b'\t') {
            continue;
        }
        if byte == b'=' {
            break;
        }
        let val = match byte {
            b'A'..=b'Z' => (byte - b'A') as u32,
            b'a'..=b'z' => (byte - b'a' + 26) as u32,
            b'0'..=b'9' => (byte - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => return Err(CommandError::new("帧 base64 格式不对。", "bad_request")),
        };
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_invalid_params() {
        assert!(validate_params(0, 1920, 1080, 30).is_err());
        assert!(validate_params(61, 1920, 1080, 30).is_err());
        assert!(validate_params(30, 1921, 1080, 30).is_err());
        assert!(validate_params(30, 1920, 1081, 30).is_err());
        assert!(validate_params(30, 1920, 1080, 0).is_err());
        assert!(validate_params(30, 1920, 1080, MAX_TOTAL_FRAMES + 1).is_err());
        assert!(validate_params(30, 1920, 1080, 90).is_ok());
    }

    #[test]
    fn missing_ffmpeg_returns_friendly_chinese_message() {
        let mut mgr = Mp4Manager::default();
        let err = mgr
            .start_with_bin(
                "__awb_missing_ffmpeg_binary__",
                std::env::temp_dir().join("awb-missing-test.mp4"),
                30,
                1920,
                1080,
                30,
            )
            .expect_err("should fail when binary is missing");
        assert_eq!(err, CommandError::new(MISSING_FFMPEG_MESSAGE, "missing_ffmpeg"));
    }

    #[test]
    fn decode_png_base64_validates_magic_and_data_url() {
        let mut fake_png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        fake_png.extend_from_slice(&[0u8; 24]);
        // 手工 base64 编码 32 字节样本：89 50 4e 47 0d 0a 1a 0a + 24 个 0
        let sample = "data:image/png;base64,iVBORw0KGgoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
        let decoded = decode_png_base64(sample).expect("valid png header");
        assert_eq!(decoded, fake_png);

        let bad = decode_png_base64("data:image/png;base64,SGVsbG8gd29ybGQgMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=");
        assert!(bad.is_err());
    }
}
