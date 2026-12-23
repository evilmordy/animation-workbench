//! 桌面端 MP4 并发分段流式导出会话（image2pipe JPEG/PNG + 静止帧复用 → 多段并行 libx264 veryfast → ffmpeg concat 无损拼接）。

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};

use crate::error::CommandError;

#[cfg(windows)]
pub const MISSING_FFMPEG_MESSAGE: &str =
    "未找到 ffmpeg，请先安装后重试（Windows: winget install Gyan.FFmpeg）";
#[cfg(target_os = "macos")]
pub const MISSING_FFMPEG_MESSAGE: &str =
    "未找到 ffmpeg，请先安装后重试（macOS: brew install ffmpeg）";
#[cfg(not(any(windows, target_os = "macos")))]
pub const MISSING_FFMPEG_MESSAGE: &str =
    "未找到 ffmpeg，请先安装后重试（Linux: sudo apt install ffmpeg）";

/// 构造 ffmpeg 子进程：解析可执行文件，并在 Windows 上隐藏控制台窗口。
fn ffmpeg_command(bin: &str) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(resolve_ffmpeg_program(bin));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// 从 Finder / 资源管理器等图形界面启动时，PATH 可能不含 ffmpeg 的安装目录
/// （macOS 缺 Homebrew 目录；Windows 用 winget 安装后未重启的进程仍是旧 PATH），默认 `ffmpeg` 找不到时回退探测常见安装位置。
fn resolve_ffmpeg_program(bin: &str) -> OsString {
    #[cfg(target_os = "macos")]
    if bin == "ffmpeg" && !in_path("ffmpeg") {
        for candidate in [
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/opt/local/bin/ffmpeg",
        ] {
            if Path::new(candidate).is_file() {
                return OsString::from(candidate);
            }
        }
    }
    #[cfg(windows)]
    if bin == "ffmpeg" && !in_path("ffmpeg") {
        let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        let user_profile = std::env::var_os("USERPROFILE").map(PathBuf::from);
        let extra = [
            PathBuf::from(r"C:\ProgramData\chocolatey\bin\ffmpeg.exe"),
            PathBuf::from(r"C:\ffmpeg\bin\ffmpeg.exe"),
        ];
        if let Some(found) =
            find_windows_ffmpeg(local_app_data.as_deref(), user_profile.as_deref(), &extra)
        {
            return found.into_os_string();
        }
    }
    OsString::from(bin)
}

#[cfg(target_os = "macos")]
fn in_path(name: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|paths| std::env::split_paths(&paths).any(|dir| dir.join(name).is_file()))
}

/// Windows 的 PATH 查找要按 PATHEXT 补后缀（通常是 `ffmpeg.exe`）。
#[cfg(windows)]
fn in_path(name: &str) -> bool {
    let Some(paths) = std::env::var_os("PATH") else {
        return false;
    };
    let mut names = vec![name.to_string(), format!("{name}.exe")];
    if let Some(pathext) = std::env::var_os("PATHEXT") {
        for ext in pathext.to_string_lossy().split(';').map(str::trim).filter(|e| !e.is_empty()) {
            names.push(format!("{name}{ext}"));
        }
    }
    std::env::split_paths(&paths).any(|dir| names.iter().any(|n| dir.join(n).is_file()))
}

/// 在 Windows 常见安装位置按顺序查找 `ffmpeg.exe`：winget Links → winget 的 `Gyan.FFmpeg*` 包目录 → scoop → `extra_candidates`
/// （调用方传入 chocolatey 与 `C:\ffmpeg\bin`）。参数化目录便于在任意平台上单测。
#[cfg(any(windows, test))]
fn find_windows_ffmpeg(
    local_app_data: Option<&Path>,
    user_profile: Option<&Path>,
    extra_candidates: &[PathBuf],
) -> Option<PathBuf> {
    if let Some(local) = local_app_data {
        let winget = local.join("Microsoft").join("WinGet");
        let links = winget.join("Links").join("ffmpeg.exe");
        if links.is_file() {
            return Some(links);
        }
        let mut packages: Vec<PathBuf> = std::fs::read_dir(winget.join("Packages"))
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                path.is_dir()
                    && path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with("Gyan.FFmpeg"))
            })
            .collect();
        packages.sort();
        if let Some(found) = packages.iter().find_map(|dir| find_ffmpeg_exe(dir, 3)) {
            return Some(found);
        }
    }
    user_profile
        .map(|profile| profile.join("scoop").join("shims").join("ffmpeg.exe"))
        .into_iter()
        .chain(extra_candidates.iter().cloned())
        .find(|candidate| candidate.is_file())
}

/// 在 `dir` 内向下最多 `depth` 层查找 `ffmpeg.exe`；同一层先看 `ffmpeg.exe` 和 `bin/ffmpeg.exe`，子目录按名称排序遍历。
#[cfg(any(windows, test))]
fn find_ffmpeg_exe(dir: &Path, depth: usize) -> Option<PathBuf> {
    let direct = dir.join("ffmpeg.exe");
    if direct.is_file() {
        return Some(direct);
    }
    let bin = dir.join("bin").join("ffmpeg.exe");
    if bin.is_file() {
        return Some(bin);
    }
    if depth <= 1 {
        return None;
    }
    let mut children: Vec<PathBuf> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.is_dir() && path.file_name().is_some_and(|n| n != "bin"))
        .collect();
    children.sort();
    children.iter().find_map(|child| find_ffmpeg_exe(child, depth - 1))
}

const MAX_FPS: u32 = 60;
const MAX_WIDTH: u32 = 1920;
const MAX_HEIGHT: u32 = 1080;
const MAX_SEGMENT_FRAMES: u32 = 10_800; // 单段 6 分钟 @ 30fps
const MAX_TOTAL_FRAMES: u32 = 108_000; // 总片 60 分钟 @ 30fps
const MAX_SEGMENTS: usize = 120;
const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
const MAX_BATCH: usize = 64;
const MAX_SESSIONS: usize = 2;
const MAX_AUDIO_CLIPS: usize = 240;
const MAX_AUDIO_CLIP_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioClipInput {
    pub start_ms: u64,
    #[serde(default)]
    pub format: String,
    pub audio_base64: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameFormat {
    Png,
    Jpeg,
}

impl FrameFormat {
    pub fn parse(raw: Option<&str>) -> Result<Self, CommandError> {
        match raw {
            None | Some("png") => Ok(Self::Png),
            Some("jpeg") | Some("jpg") => Ok(Self::Jpeg),
            Some(_) => Err(CommandError::new(
                "不支持的帧图像格式（仅支持 png / jpeg）。",
                "bad_request",
            )),
        }
    }

    fn vcodec(self) -> &'static str {
        match self {
            Self::Png => "png",
            Self::Jpeg => "mjpeg",
        }
    }
}

enum FrameOp {
    Image(Vec<u8>),
    Repeat(u32),
}

const MAX_STDERR_CAPTURE_BYTES: usize = 64 * 1024;

/// 后台持续排空子进程 stderr 管道（只保留前 MAX_STDERR_CAPTURE_BYTES 字节），
/// 防止长片编码期间 ffmpeg 输出日志塞满 64KB 系统管道缓冲导致主线程写 stdin 死锁。
fn drain_pipe_capped<R: Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut kept = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if kept.len() < max_bytes {
                    let take = (max_bytes - kept.len()).min(n);
                    kept.extend_from_slice(&buf[..take]);
                }
            }
            Err(err) if err.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    kept
}

struct ActiveEncoder {
    child: Child,
    stdin: Option<ChildStdin>,
    stderr_thread: Option<std::thread::JoinHandle<Vec<u8>>>,
}

impl ActiveEncoder {
    fn abort(mut self) {
        self.stdin.take();
        let _ = self.child.kill();
        let _ = self.child.wait();
        if let Some(handle) = self.stderr_thread.take() {
            let _ = handle.join();
        }
    }
}

struct SegmentState {
    expected: u32,
    written: u32,
    path: PathBuf,
    encoder: Option<ActiveEncoder>,
    last_frame: Option<Vec<u8>>,
    completed: bool,
}

struct Mp4Session {
    bin: String,
    fps: u32,
    width: u32,
    height: u32,
    format: FrameFormat,
    temp_dir: PathBuf,
    out_path: PathBuf,
    segments: Vec<SegmentState>,
    total_frames: u32,
    written_frames: u32,
}

impl Mp4Session {
    fn abort(mut self) {
        for seg in &mut self.segments {
            if let Some(enc) = seg.encoder.take() {
                enc.abort();
            }
            seg.last_frame = None;
        }
        let _ = std::fs::remove_dir_all(&self.temp_dir);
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
        segment_frames: Option<Vec<u32>>,
        format: FrameFormat,
    ) -> Result<String, CommandError> {
        self.start_with_bin(
            "ffmpeg",
            out_path,
            fps,
            width,
            height,
            total_frames,
            segment_frames,
            format,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_with_bin(
        &mut self,
        bin: &str,
        out_path: PathBuf,
        fps: u32,
        width: u32,
        height: u32,
        total_frames: u32,
        segment_frames: Option<Vec<u32>>,
        format: FrameFormat,
    ) -> Result<String, CommandError> {
        if self.sessions.len() >= MAX_SESSIONS {
            return Err(CommandError::new(
                "当前已有导出任务正在进行，请稍候或先取消。",
                "busy",
            ));
        }
        validate_params(fps, width, height, total_frames)?;
        let seg_counts = normalize_segments(total_frames, segment_frames)?;
        check_ffmpeg_available(bin)?;

        self.next_id = self.next_id.wrapping_add(1);
        let id = format!("mp4-{}", self.next_id);
        let temp_dir = make_temp_dir(&out_path, self.next_id);
        std::fs::create_dir_all(&temp_dir)
            .map_err(|err| CommandError::new(format!("无法创建临时目录：{err}"), "io_error"))?;

        let segments = seg_counts
            .into_iter()
            .enumerate()
            .map(|(i, expected)| SegmentState {
                expected,
                written: 0,
                path: temp_dir.join(format!("seg-{i:03}.mp4")),
                encoder: None,
                last_frame: None,
                completed: false,
            })
            .collect();

        self.sessions.insert(
            id.clone(),
            Mp4Session {
                bin: bin.to_string(),
                fps,
                width,
                height,
                format,
                temp_dir,
                out_path,
                segments,
                total_frames,
                written_frames: 0,
            },
        );
        Ok(id)
    }

    pub fn append_frames(
        &mut self,
        id: &str,
        segment_index: Option<usize>,
        frames: &[String],
    ) -> Result<u32, CommandError> {
        if frames.is_empty() || frames.len() > MAX_BATCH {
            return Err(CommandError::new("帧批次数量不对。", "bad_request"));
        }

        let (format, seg_idx) = {
            let session = self
                .sessions
                .get(id)
                .ok_or_else(|| CommandError::new("导出会话不存在或已取消。", "not_found"))?;
            let idx = match segment_index {
                Some(i) => {
                    if i >= session.segments.len() {
                        return Err(CommandError::new("分段索引超出范围。", "bad_request"));
                    }
                    i
                }
                None => session
                    .segments
                    .iter()
                    .position(|s| !s.completed)
                    .ok_or_else(|| CommandError::new("写入帧数超出分段总数。", "bad_request"))?,
            };
            if session.segments[idx].completed {
                return Err(CommandError::new("该分段已完成写入。", "bad_request"));
            }
            (session.format, idx)
        };

        let mut ops = Vec::with_capacity(frames.len());
        let mut batch_count: u32 = 0;
        for raw in frames {
            let op = parse_frame_op(raw, format)?;
            let n = match op {
                FrameOp::Image(_) => 1,
                FrameOp::Repeat(c) => c,
            };
            batch_count = batch_count
                .checked_add(n)
                .ok_or_else(|| CommandError::new("帧数溢出。", "bad_request"))?;
            ops.push(op);
        }

        {
            let session = self
                .sessions
                .get(id)
                .ok_or_else(|| CommandError::new("导出会话不存在或已取消。", "not_found"))?;
            let seg = &session.segments[seg_idx];
            if seg.written.checked_add(batch_count).unwrap_or(u32::MAX) > seg.expected {
                return Err(CommandError::new("写入帧数超出当前分段帧数。", "bad_request"));
            }
            if session
                .written_frames
                .checked_add(batch_count)
                .unwrap_or(u32::MAX)
                > session.total_frames
            {
                return Err(CommandError::new("写入帧数超出预设总帧数。", "bad_request"));
            }
        }

        let write_result: Result<(), CommandError> = (|| {
            let session = self
                .sessions
                .get_mut(id)
                .ok_or_else(|| CommandError::new("导出会话不存在或已取消。", "not_found"))?;
            let bin = session.bin.clone();
            let fps = session.fps;
            let width = session.width;
            let height = session.height;
            let format = session.format;
            let segment_count = session.segments.len();
            let seg = &mut session.segments[seg_idx];

            if seg.encoder.is_none() {
                seg.encoder = Some(spawn_encoder(
                    &bin,
                    &seg.path,
                    fps,
                    width,
                    height,
                    format,
                    segment_count,
                )?);
            }

            for op in ops {
                match op {
                    FrameOp::Image(bytes) => {
                        write_to_encoder(seg.encoder.as_mut(), &bytes)?;
                        seg.last_frame = Some(bytes);
                        seg.written += 1;
                        session.written_frames += 1;
                    }
                    FrameOp::Repeat(count) => {
                        let Some(prev) = seg.last_frame.as_deref() else {
                            return Err(CommandError::new("分段首帧不能为重复帧。", "bad_request"));
                        };
                        for _ in 0..count {
                            write_to_encoder(seg.encoder.as_mut(), prev)?;
                        }
                        seg.written += count;
                        session.written_frames += count;
                    }
                }
            }

            if seg.written >= seg.expected {
                close_segment_encoder(seg)?;
                seg.completed = true;
            }
            Ok(())
        })();

        if let Err(err) = write_result {
            if let Some(dead) = self.sessions.remove(id) {
                dead.abort();
            }
            return Err(err);
        }

        Ok(self.sessions.get(id).map(|s| s.written_frames).unwrap_or(0))
    }

    pub fn finish(
        &mut self,
        id: &str,
        audio_clips: Option<Vec<AudioClipInput>>,
    ) -> Result<String, CommandError> {
        let mut session = self
            .sessions
            .remove(id)
            .ok_or_else(|| CommandError::new("导出会话不存在或已取消。", "not_found"))?;

        for seg in &mut session.segments {
            if let Err(err) = close_segment_encoder(seg) {
                session.abort();
                return Err(err);
            }
        }

        let completed_paths: Vec<PathBuf> = session
            .segments
            .iter()
            .filter(|s| s.written > 0)
            .map(|s| s.path.clone())
            .collect();

        if completed_paths.is_empty() {
            let _ = std::fs::remove_dir_all(&session.temp_dir);
            return Err(CommandError::new("没有可封装的视频帧。", "bad_request"));
        }

        let clips = audio_clips.unwrap_or_default();
        let final_temp = if clips.is_empty() {
            if completed_paths.len() == 1 {
                completed_paths[0].clone()
            } else {
                let merged = session.temp_dir.join("merged.mp4");
                if let Err(err) = concat_segments(
                    &session.bin,
                    &session.temp_dir,
                    &completed_paths,
                    &merged,
                ) {
                    let _ = std::fs::remove_dir_all(&session.temp_dir);
                    return Err(err);
                }
                merged
            }
        } else {
            let muxed = session.temp_dir.join("muxed.mp4");
            let video_duration_ms = (session.total_frames as u64)
                .saturating_mul(1000)
                .div_ceil(session.fps.max(1) as u64);
            let res = if completed_paths.len() == 1 {
                mux_audio_into_mp4(
                    &session.bin,
                    &session.temp_dir,
                    &completed_paths[0],
                    false,
                    video_duration_ms,
                    &clips,
                    &muxed,
                )
            } else {
                match write_concat_list(&session.temp_dir, &completed_paths) {
                    Ok(list_path) => mux_audio_into_mp4(
                        &session.bin,
                        &session.temp_dir,
                        &list_path,
                        true,
                        video_duration_ms,
                        &clips,
                        &muxed,
                    ),
                    Err(err) => Err(err),
                }
            };
            if let Err(err) = res {
                let _ = std::fs::remove_dir_all(&session.temp_dir);
                return Err(err);
            }
            muxed
        };

        if let Some(parent) = session.out_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Err(err) = std::fs::rename(&final_temp, &session.out_path) {
            if let Err(copy_err) = std::fs::copy(&final_temp, &session.out_path) {
                let _ = std::fs::remove_dir_all(&session.temp_dir);
                return Err(CommandError::new(
                    format!("保存 MP4 失败：{err} / {copy_err}"),
                    "io_error",
                ));
            }
        }
        let _ = std::fs::remove_dir_all(&session.temp_dir);
        Ok(session.out_path.to_string_lossy().into_owned())
    }

    pub fn cancel(&mut self, id: &str) {
        if let Some(session) = self.sessions.remove(id) {
            session.abort();
        }
    }
}

fn check_ffmpeg_available(bin: &str) -> Result<(), CommandError> {
    ffmpeg_command(bin)
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                CommandError::new(MISSING_FFMPEG_MESSAGE, "missing_ffmpeg")
            } else {
                CommandError::new(format!("无法启动 ffmpeg：{err}"), "ffmpeg_error")
            }
        })?;
    Ok(())
}

fn write_to_encoder(encoder: Option<&mut ActiveEncoder>, bytes: &[u8]) -> Result<(), CommandError> {
    let res = match encoder.and_then(|e| e.stdin.as_mut()) {
        Some(stdin) => stdin.write_all(bytes),
        None => Err(std::io::Error::new(
            ErrorKind::BrokenPipe,
            "ffmpeg stdin closed",
        )),
    };
    res.map_err(|err| CommandError::new(format!("MP4 编码写入失败：{err}"), "ffmpeg_error"))
}

fn spawn_encoder(
    bin: &str,
    out_path: &Path,
    fps: u32,
    width: u32,
    height: u32,
    format: FrameFormat,
    segment_count: usize,
) -> Result<ActiveEncoder, CommandError> {
    let vf = format!("scale={width}:{height}:out_range=tv:flags=fast_bilinear,format=yuv420p");
    let fps_str = fps.to_string();
    let threads = if segment_count > 1 {
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
        Some((cores / segment_count.min(4)).max(2).to_string())
    } else {
        None
    };
    let mut cmd = ffmpeg_command(bin);
    cmd.args([
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "image2pipe",
        "-vcodec",
        format.vcodec(),
        "-framerate",
        &fps_str,
        "-i",
        "pipe:0",
        "-vf",
        &vf,
        "-r",
        &fps_str,
        "-video_track_timescale",
        "90000",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "veryfast",
        "-crf",
        "18",
    ]);
    if let Some(t) = threads.as_deref() {
        cmd.args(["-threads", t]);
    }
    if segment_count <= 1 {
        cmd.args(["-movflags", "+faststart"]);
    }
    let mut child = cmd
        .arg(out_path)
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
    let stderr_thread = child.stderr.take().map(|stderr| {
        std::thread::spawn(move || drain_pipe_capped(stderr, MAX_STDERR_CAPTURE_BYTES))
    });
    Ok(ActiveEncoder {
        child,
        stdin,
        stderr_thread,
    })
}

fn close_segment_encoder(seg: &mut SegmentState) -> Result<(), CommandError> {
    seg.last_frame = None;
    let Some(mut enc) = seg.encoder.take() else {
        return Ok(());
    };
    enc.stdin.take();
    let status = enc
        .child
        .wait()
        .map_err(|err| CommandError::new(format!("等待 ffmpeg 结束失败：{err}"), "ffmpeg_error"))?;
    let stderr_bytes = enc
        .stderr_thread
        .take()
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    if !status.success() {
        let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        return Err(CommandError::new(
            if stderr.is_empty() {
                format!("ffmpeg 退出异常（{status}）")
            } else {
                format!("MP4 编码失败：{stderr}")
            },
            "ffmpeg_error",
        ));
    }
    Ok(())
}

fn write_concat_list(temp_dir: &Path, segment_paths: &[PathBuf]) -> Result<PathBuf, CommandError> {
    let list_path = temp_dir.join("concat.txt");
    let mut lines = String::new();
    for seg in segment_paths {
        let name = seg
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| CommandError::new("无效的分段文件名。", "io_error"))?;
        let escaped = name.replace('\'', "'\\''");
        lines.push_str(&format!("file '{escaped}'\n"));
    }
    std::fs::write(&list_path, lines)
        .map_err(|err| CommandError::new(format!("写入拼接清单失败：{err}"), "io_error"))?;
    Ok(list_path)
}

fn concat_segments(
    bin: &str,
    temp_dir: &Path,
    segment_paths: &[PathBuf],
    out_path: &Path,
) -> Result<(), CommandError> {
    let list_path = write_concat_list(temp_dir, segment_paths)?;

    let output = ffmpeg_command(bin)
        .args([
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "concat",
            "-safe",
            "0",
            "-i",
        ])
        .arg(&list_path)
        .args(["-c", "copy", "-movflags", "+faststart"])
        .arg(out_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|err| {
            if err.kind() == ErrorKind::NotFound {
                CommandError::new(MISSING_FFMPEG_MESSAGE, "missing_ffmpeg")
            } else {
                CommandError::new(format!("无法启动 ffmpeg 拼接：{err}"), "ffmpeg_error")
            }
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(CommandError::new(
            if stderr.is_empty() {
                format!("ffmpeg 拼接退出异常（{}）", output.status)
            } else {
                format!("MP4 拼接失败：{stderr}")
            },
            "ffmpeg_error",
        ));
    }
    Ok(())
}

const AUDIO_MIX_CHUNK_SIZE: usize = 32;

pub(crate) fn build_audio_filter_graph(
    start_ms_list: &[u64],
    input_offset: usize,
    pad: bool,
) -> String {
    let mut parts = Vec::with_capacity(start_ms_list.len() + 1);
    for (idx, start_ms) in start_ms_list.iter().enumerate() {
        let input_idx = idx + input_offset;
        if *start_ms > 0 {
            parts.push(format!(
                "[{input_idx}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo,adelay={start_ms}|{start_ms}[a{idx}]"
            ));
        } else {
            parts.push(format!(
                "[{input_idx}:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a{idx}]"
            ));
        }
    }
    if start_ms_list.len() == 1 {
        if pad {
            parts.push("[a0]apad[aout]".to_string());
        } else {
            parts.push("[a0]anull[aout]".to_string());
        }
    } else {
        let inputs: String = (0..start_ms_list.len()).map(|i| format!("[a{i}]")).collect();
        let tail = if pad { ",apad" } else { "" };
        parts.push(format!(
            "{inputs}amix=inputs={}:duration=longest:dropout_transition=0:normalize=0{tail}[aout]",
            start_ms_list.len()
        ));
    }
    parts.join(";")
}

#[cfg(test)]
pub(crate) fn build_audio_filter_script(start_ms_list: &[u64]) -> String {
    build_audio_filter_graph(start_ms_list, 1, true)
}

fn mix_audio_chunk_to_wav(
    bin: &str,
    clip_paths: &[PathBuf],
    start_ms_list: &[u64],
    pad_to_ms: Option<u64>,
    out_wav: &Path,
) -> Result<(), CommandError> {
    let filter_graph = build_audio_filter_graph(start_ms_list, 0, pad_to_ms.is_some());
    let mut cmd = ffmpeg_command(bin);
    cmd.args(["-y", "-hide_banner", "-loglevel", "error"]);
    for clip_path in clip_paths {
        cmd.arg("-i").arg(clip_path);
    }
    cmd.arg("-filter_complex")
        .arg(&filter_graph)
        .args(["-map", "[aout]"]);
    if let Some(dur_ms) = pad_to_ms {
        let secs = format!("{:.3}", (dur_ms.max(100) as f64) / 1000.0);
        cmd.args(["-t", &secs]);
    }
    cmd.args(["-c:a", "pcm_f32le", "-ar", "44100", "-ac", "2"])
        .arg(out_wav)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let output = cmd.output().map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            CommandError::new(MISSING_FFMPEG_MESSAGE, "missing_ffmpeg")
        } else {
            CommandError::new(format!("无法启动 ffmpeg 分批混音：{err}"), "ffmpeg_error")
        }
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(CommandError::new(
            if stderr.is_empty() {
                format!("ffmpeg 分批混音退出异常（{}）", output.status)
            } else {
                format!("MP4 音频分批混音失败：{stderr}")
            },
            "ffmpeg_error",
        ));
    }
    Ok(())
}

fn mux_audio_into_mp4(
    bin: &str,
    temp_dir: &Path,
    video_input: &Path,
    is_concat_list: bool,
    video_duration_ms: u64,
    clips: &[AudioClipInput],
    out_path: &Path,
) -> Result<(), CommandError> {
    mux_audio_into_mp4_with_chunk_size(
        bin,
        temp_dir,
        video_input,
        is_concat_list,
        video_duration_ms,
        clips,
        out_path,
        AUDIO_MIX_CHUNK_SIZE,
    )
}

fn mux_audio_into_mp4_with_chunk_size(
    bin: &str,
    temp_dir: &Path,
    video_input: &Path,
    is_concat_list: bool,
    video_duration_ms: u64,
    clips: &[AudioClipInput],
    out_path: &Path,
    chunk_size: usize,
) -> Result<(), CommandError> {
    if clips.len() > MAX_AUDIO_CLIPS {
        return Err(CommandError::new(
            format!("配音片段数量超过上限（{MAX_AUDIO_CLIPS}）。"),
            "bad_request",
        ));
    }
    let chunk_size = chunk_size.max(2);
    let mut sorted: Vec<&AudioClipInput> = clips.iter().collect();
    sorted.sort_by_key(|c| c.start_ms);

    let mut current_paths = Vec::with_capacity(sorted.len());
    let mut current_starts = Vec::with_capacity(sorted.len());
    for (idx, clip) in sorted.iter().enumerate() {
        let b64 = match clip.audio_base64.find(',') {
            Some(pos) => &clip.audio_base64[pos + 1..],
            None => clip.audio_base64.as_str(),
        };
        let bytes = decode_base64(b64)?;
        if bytes.is_empty() || bytes.len() > MAX_AUDIO_CLIP_BYTES {
            return Err(CommandError::new("配音音频片段大小异常。", "bad_request"));
        }
        let ext = if clip.format.eq_ignore_ascii_case("wav") || bytes.starts_with(b"RIFF") {
            "wav"
        } else {
            "mp3"
        };
        let clip_path = temp_dir.join(format!("tts-{idx:04}.{ext}"));
        std::fs::write(&clip_path, &bytes)
            .map_err(|err| CommandError::new(format!("写入临时配音失败：{err}"), "io_error"))?;
        current_paths.push(clip_path);
        current_starts.push(clip.start_ms);
    }

    // 片段多时分批混成中间 WAV，保证每次 -filter_complex 命令行远低于 Windows 32KB 上限，
    // 兼容 ffmpeg 4.x–9.x 全版本（不依赖旧版外部脚本参数）。
    let mut pass = 0usize;
    while current_paths.len() > chunk_size {
        let mut next_paths = Vec::new();
        let mut next_starts = Vec::new();
        for (batch_idx, (paths_chunk, starts_chunk)) in current_paths
            .chunks(chunk_size)
            .zip(current_starts.chunks(chunk_size))
            .enumerate()
        {
            if paths_chunk.len() == 1 && starts_chunk[0] == 0 {
                next_paths.push(paths_chunk[0].clone());
                next_starts.push(0);
                continue;
            }
            let out_wav = temp_dir.join(format!("mix-p{pass:02}-b{batch_idx:03}.wav"));
            mix_audio_chunk_to_wav(bin, paths_chunk, starts_chunk, None, &out_wav)?;
            next_paths.push(out_wav);
            next_starts.push(0);
        }
        current_paths = next_paths;
        current_starts = next_starts;
        pass += 1;
    }

    // 先把多段配音混成与成片等长的单条 WAV，再与视频流封装；
    // 既规避 ffmpeg 7.x+ 在 -f concat 与 apad 同进程运行时的 fc#0 ENOSPC 队列溢出，
    // 也确保音频时长与视频严格对齐。
    let mixed_wav = temp_dir.join("mixed-audio.wav");
    mix_audio_chunk_to_wav(
        bin,
        &current_paths,
        &current_starts,
        Some(video_duration_ms.max(100)),
        &mixed_wav,
    )?;

    let mut cmd = ffmpeg_command(bin);
    cmd.args(["-y", "-hide_banner", "-loglevel", "error"]);
    if is_concat_list {
        cmd.args(["-f", "concat", "-safe", "0", "-i"]).arg(video_input);
    } else {
        cmd.arg("-i").arg(video_input);
    }
    cmd.arg("-i")
        .arg(&mixed_wav)
        .args([
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "44100",
            "-ac",
            "2",
            "-shortest",
            "-movflags",
            "+faststart",
        ])
        .arg(out_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let output = cmd.output().map_err(|err| {
        if err.kind() == ErrorKind::NotFound {
            CommandError::new(MISSING_FFMPEG_MESSAGE, "missing_ffmpeg")
        } else {
            CommandError::new(format!("无法启动 ffmpeg 混音：{err}"), "ffmpeg_error")
        }
    })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(CommandError::new(
            if stderr.is_empty() {
                format!("ffmpeg 混音退出异常（{}）", output.status)
            } else {
                format!("MP4 音频封装失败：{stderr}")
            },
            "ffmpeg_error",
        ));
    }
    Ok(())
}

fn make_temp_dir(out_path: &Path, seq: u64) -> PathBuf {
    let parent = out_path.parent().unwrap_or_else(|| Path::new("."));
    let pid = std::process::id();
    parent.join(format!(".awb-mp4-tmp-{pid}-{seq}"))
}

fn validate_params(fps: u32, width: u32, height: u32, total_frames: u32) -> Result<(), CommandError> {
    if fps == 0 || fps > MAX_FPS {
        return Err(CommandError::new("fps 参数超出允许范围（1–60）", "bad_request"));
    }
    if width < 160 || width > MAX_WIDTH || width % 2 != 0 {
        return Err(CommandError::new("视频宽度超出范围或不是偶数。", "bad_request"));
    }
    if height < 90 || height > MAX_HEIGHT || height % 2 != 0 {
        return Err(CommandError::new("视频高度超出范围或不是偶数。", "bad_request"));
    }
    if total_frames == 0 || total_frames > MAX_TOTAL_FRAMES {
        return Err(CommandError::new(
            format!("总帧数超出允许范围（1–{MAX_TOTAL_FRAMES}）。"),
            "bad_request",
        ));
    }
    Ok(())
}

fn normalize_segments(
    total_frames: u32,
    segment_frames: Option<Vec<u32>>,
) -> Result<Vec<u32>, CommandError> {
    match segment_frames {
        None => {
            if total_frames > MAX_SEGMENT_FRAMES {
                return Err(CommandError::new(
                    format!("单段帧数超过上限（{MAX_SEGMENT_FRAMES}），请启用分段导出。"),
                    "bad_request",
                ));
            }
            Ok(vec![total_frames])
        }
        Some(segs) => {
            if segs.is_empty() || segs.len() > MAX_SEGMENTS {
                return Err(CommandError::new(
                    format!("分段数量超出允许范围（1–{MAX_SEGMENTS}）。"),
                    "bad_request",
                ));
            }
            let mut sum: u32 = 0;
            for &n in &segs {
                if n == 0 || n > MAX_SEGMENT_FRAMES {
                    return Err(CommandError::new(
                        format!("单段帧数超出允许范围（1–{MAX_SEGMENT_FRAMES}）。"),
                        "bad_request",
                    ));
                }
                sum = sum
                    .checked_add(n)
                    .ok_or_else(|| CommandError::new("分段帧数溢出。", "bad_request"))?;
            }
            if sum != total_frames {
                return Err(CommandError::new(
                    "分段帧数之和与总帧数不一致。",
                    "bad_request",
                ));
            }
            Ok(segs)
        }
    }
}

pub(crate) fn decode_base64(input: &str) -> Result<Vec<u8>, CommandError> {
    base64_decode(input).ok_or_else(|| CommandError::new("不是有效的 base64 数据。", "bad_request"))
}

fn parse_frame_op(raw: &str, format: FrameFormat) -> Result<FrameOp, CommandError> {
    if raw == "repeat" {
        return Ok(FrameOp::Repeat(1));
    }
    if let Some(rest) = raw.strip_prefix("repeat:") {
        let count: u32 = rest
            .parse()
            .map_err(|_| CommandError::new("重复帧数量格式不对。", "bad_request"))?;
        if count == 0 || count > MAX_SEGMENT_FRAMES {
            return Err(CommandError::new("重复帧数量超出允许范围。", "bad_request"));
        }
        return Ok(FrameOp::Repeat(count));
    }
    let bytes = decode_frame_base64(raw, format)?;
    Ok(FrameOp::Image(bytes))
}

fn decode_frame_base64(raw: &str, format: FrameFormat) -> Result<Vec<u8>, CommandError> {
    let b64 = raw.split_once(',').map(|(_, rest)| rest).unwrap_or(raw);
    let bytes = decode_base64(b64)?;
    match format {
        FrameFormat::Png => {
            if bytes.len() < 24 || bytes.len() > MAX_FRAME_BYTES {
                return Err(CommandError::new("单帧 PNG 大小超出限制。", "bad_request"));
            }
            if bytes[0] != 0x89 || bytes[1] != 0x50 || bytes[2] != 0x4e || bytes[3] != 0x47 {
                return Err(CommandError::new("帧数据不是有效的 PNG。", "bad_request"));
            }
        }
        FrameFormat::Jpeg => {
            if bytes.len() < 16 || bytes.len() > MAX_FRAME_BYTES {
                return Err(CommandError::new("单帧 JPEG 大小超出限制。", "bad_request"));
            }
            if bytes[0] != 0xff || bytes[1] != 0xd8 || bytes[2] != 0xff {
                return Err(CommandError::new("帧数据不是有效的 JPEG。", "bad_request"));
            }
        }
    }
    Ok(bytes)
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        } as u32;
        buf = (buf << 6) | val;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Some(out)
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
        // 支持 30 分钟长片（54,000 帧 @ 30fps）
        assert!(validate_params(30, 1920, 1080, 54_000).is_ok());
    }

    #[test]
    fn validates_multi_segment_plans() {
        // 30 分钟分 15 段 × 3600 帧
        let segs = vec![3600u32; 15];
        assert!(normalize_segments(54_000, Some(segs)).is_ok());
        // 单段超上限被拒
        assert!(normalize_segments(54_000, None).is_err());
        assert!(normalize_segments(MAX_SEGMENT_FRAMES + 1, Some(vec![MAX_SEGMENT_FRAMES + 1])).is_err());
        // 分段之和与总帧数不符被拒
        assert!(normalize_segments(300, Some(vec![100, 100])).is_err());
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
                None,
                FrameFormat::Jpeg,
            )
            .expect_err("should fail when binary is missing");
        assert_eq!(err, CommandError::new(MISSING_FFMPEG_MESSAGE, "missing_ffmpeg"));
    }

    #[test]
    fn decode_frame_validates_png_jpeg_and_repeat_ops() {
        let mut fake_png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        fake_png.extend_from_slice(&[0u8; 24]);
        let sample = "data:image/png;base64,iVBORw0KGgoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
        let decoded = decode_frame_base64(sample, FrameFormat::Png).expect("valid png header");
        assert_eq!(decoded, fake_png);
        assert!(decode_frame_base64("data:image/png;base64,SGVsbG8gd29ybGQgMTIzNDU2Nzg5MDEyMzQ1Njc4OTA=", FrameFormat::Png).is_err());

        // JPEG header 0xFF 0xD8 0xFF + 16 bytes
        let jpeg_sample = "data:image/jpeg;base64,/9j/AAAAAAAAAAAAAAAAAAAAAA==";
        let decoded_jpg = decode_frame_base64(jpeg_sample, FrameFormat::Jpeg).expect("valid jpeg header");
        assert_eq!(&decoded_jpg[..3], &[0xff, 0xd8, 0xff]);
        assert!(decode_frame_base64(sample, FrameFormat::Jpeg).is_err());

        // Repeat tokens
        assert!(matches!(parse_frame_op("repeat", FrameFormat::Jpeg), Ok(FrameOp::Repeat(1))));
        assert!(matches!(parse_frame_op("repeat:12", FrameFormat::Jpeg), Ok(FrameOp::Repeat(12))));
        assert!(parse_frame_op("repeat:0", FrameFormat::Jpeg).is_err());
        assert!(parse_frame_op("repeat:abc", FrameFormat::Jpeg).is_err());
    }

    fn base64_encode(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for chunk in bytes.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = *chunk.get(1).unwrap_or(&0) as u32;
            let b2 = *chunk.get(2).unwrap_or(&0) as u32;
            let n = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((n >> 18) & 63) as usize] as char);
            out.push(TABLE[((n >> 12) & 63) as usize] as char);
            out.push(if chunk.len() > 1 { TABLE[((n >> 6) & 63) as usize] as char } else { '=' });
            out.push(if chunk.len() > 2 { TABLE[(n & 63) as usize] as char } else { '=' });
        }
        out
    }

    #[test]
    fn parallel_out_of_order_segments_with_repeat_and_cancel() {
        if check_ffmpeg_available("ffmpeg").is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("awb-mp4-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // Generate a real 160x90 JPEG frame via ffmpeg
        let jpg_path = dir.join("frame.jpg");
        let status = ffmpeg_command("ffmpeg")
            .args([
                "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=c=blue:s=160x90:d=0.04",
                "-frames:v", "1",
            ])
            .arg(&jpg_path)
            .status()
            .unwrap();
        assert!(status.success());
        let jpg_bytes = std::fs::read(&jpg_path).unwrap();
        let data_url = format!("data:image/jpeg;base64,{}", base64_encode(&jpg_bytes));

        let out_mp4 = dir.join("out.mp4");
        let mut mgr = Mp4Manager::default();
        let sid = mgr
            .start(out_mp4.clone(), 30, 160, 90, 10, Some(vec![5, 5]), FrameFormat::Jpeg)
            .unwrap();

        // Repeat as first frame must fail on a separate session; test out-of-order segment 1 first!
        let written = mgr
            .append_frames(&sid, Some(1), &[data_url.clone(), "repeat:4".to_string()])
            .unwrap();
        assert_eq!(written, 5);

        // Now write segment 0 with 1 frame + repeat:4
        let written2 = mgr
            .append_frames(&sid, Some(0), &[data_url.clone(), "repeat:4".to_string()])
            .unwrap();
        assert_eq!(written2, 10);

        let saved = mgr.finish(&sid, None).unwrap();
        assert_eq!(PathBuf::from(&saved), out_mp4);
        assert!(std::fs::metadata(&out_mp4).unwrap().len() > 500);

        // Also verify cancel cleans up temp dir
        let out_cancel = dir.join("cancel.mp4");
        let sid2 = mgr
            .start(out_cancel.clone(), 30, 160, 90, 6, Some(vec![3, 3]), FrameFormat::Jpeg)
            .unwrap();
        let temp_dir = mgr.sessions.get(&sid2).unwrap().temp_dir.clone();
        mgr.append_frames(&sid2, Some(0), &[data_url.clone()]).unwrap();
        mgr.cancel(&sid2);
        assert!(!temp_dir.exists());

        // Repeat as first frame is rejected and cleans up session
        let sid3 = mgr
            .start(out_cancel, 30, 160, 90, 4, Some(vec![4]), FrameFormat::Jpeg)
            .unwrap();
        assert!(mgr.append_frames(&sid3, Some(0), &["repeat".to_string()]).is_err());
        assert!(!mgr.sessions.contains_key(&sid3));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn builds_audio_filter_script_for_single_and_multi_clips() {
        let single = build_audio_filter_script(&[0]);
        assert!(single.contains("[1:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[a0]"));
        assert!(single.contains("[a0]apad[aout]"));
        assert!(!single.contains("amix"));

        let multi = build_audio_filter_script(&[250, 2400, 5100]);
        assert!(multi.contains("adelay=250|250[a0]"));
        assert!(multi.contains("adelay=2400|2400[a1]"));
        assert!(multi.contains("adelay=5100|5100[a2]"));
        assert!(multi.contains("[a0][a1][a2]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,apad[aout]"));
        assert!(!multi.contains('\n'), "filter graph should be single-line for -filter_complex");

        let chunk = build_audio_filter_graph(&[0, 500], 0, false);
        assert!(chunk.contains("[0:a]aformat="));
        assert!(chunk.contains("[1:a]aformat="));
        assert!(chunk.contains("adelay=500|500[a1]"));
        assert!(!chunk.contains("apad"), "intermediate chunk mix must not apad");
    }

    #[test]
    fn muxes_audio_with_filter_complex_including_chunked_batches() {
        if check_ffmpeg_available("ffmpeg").is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("awb-mp4-audio-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let video = dir.join("video.mp4");
        let v_status = ffmpeg_command("ffmpeg")
            .args([
                "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=c=black:s=160x90:r=30:d=1.2",
                "-c:v", "libx264", "-pix_fmt", "yuv420p",
            ])
            .arg(&video)
            .status()
            .unwrap();
        assert!(v_status.success());

        let wav = dir.join("beep.wav");
        let a_status = ffmpeg_command("ffmpeg")
            .args([
                "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=0.15",
                "-ar", "44100", "-ac", "1",
            ])
            .arg(&wav)
            .status()
            .unwrap();
        assert!(a_status.success());
        let wav_b64 = base64_encode(&std::fs::read(&wav).unwrap());

        let clips: Vec<AudioClipInput> = [0u64, 200, 400, 600, 800]
            .into_iter()
            .map(|start_ms| AudioClipInput {
                start_ms,
                format: "wav".to_string(),
                audio_base64: wav_b64.clone(),
            })
            .collect();

        // Direct single-pass -filter_complex
        let out_direct = dir.join("out-direct.mp4");
        mux_audio_into_mp4_with_chunk_size("ffmpeg", &dir, &video, false, 1200, &clips, &out_direct, 32)
            .expect("direct -filter_complex mux should succeed");
        assert!(std::fs::metadata(&out_direct).unwrap().len() > 1000);

        // Multi-pass chunked -filter_complex (chunk_size=2 forces 2 reduction passes on 5 clips)
        let out_chunked = dir.join("out-chunked.mp4");
        let chunk_tmp = dir.join("chunk-tmp");
        std::fs::create_dir_all(&chunk_tmp).unwrap();
        mux_audio_into_mp4_with_chunk_size("ffmpeg", &chunk_tmp, &video, false, 1200, &clips, &out_chunked, 2)
            .expect("chunked -filter_complex mux should succeed");
        assert!(std::fs::metadata(&out_chunked).unwrap().len() > 1000);

        // Concat list + audio mux (regression for ffmpeg 7.x+ -f concat + apad fc#0 ENOSPC)
        let list_path = write_concat_list(&dir, &[video.clone(), video.clone()]).unwrap();
        let out_concat = dir.join("out-concat.mp4");
        mux_audio_into_mp4_with_chunk_size("ffmpeg", &dir, &list_path, true, 2400, &clips, &out_concat, 32)
            .expect("concat list + audio mux should succeed");
        assert!(std::fs::metadata(&out_concat).unwrap().len() > 1000);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn drain_pipe_capped_consumes_all_bytes_without_exceeding_cap() {
        let big = vec![b'x'; 200 * 1024];
        let mut cursor = std::io::Cursor::new(big);
        let kept = drain_pipe_capped(&mut cursor, MAX_STDERR_CAPTURE_BYTES);
        assert_eq!(kept.len(), MAX_STDERR_CAPTURE_BYTES);
        assert_eq!(cursor.position() as usize, 200 * 1024);
    }

    fn ffmpeg_probe_root(tag: &str) -> PathBuf {
        let root = std::env::temp_dir().join(format!(
            "awb_ffmpeg_probe_{tag}_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn touch(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"").unwrap();
    }

    #[test]
    fn windows_ffmpeg_prefers_winget_links() {
        let root = ffmpeg_probe_root("links");
        let local = root.join("LocalAppData");
        let links = local.join("Microsoft/WinGet/Links/ffmpeg.exe");
        touch(&links);
        touch(&local.join("Microsoft/WinGet/Packages/Gyan.FFmpeg_x/ffmpeg-8.0/bin/ffmpeg.exe"));
        assert_eq!(find_windows_ffmpeg(Some(&local), None, &[]), Some(links));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn windows_ffmpeg_finds_nested_winget_package_bin() {
        let root = ffmpeg_probe_root("pkg");
        let local = root.join("LocalAppData");
        std::fs::create_dir_all(local.join("Microsoft/WinGet/Packages/Other.Tool")).unwrap();
        let nested = local.join(
            "Microsoft/WinGet/Packages/Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe/ffmpeg-8.0-full_build/bin/ffmpeg.exe",
        );
        touch(&nested);
        assert_eq!(find_windows_ffmpeg(Some(&local), None, &[]), Some(nested));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn windows_ffmpeg_falls_back_to_scoop_then_extra_and_none_when_absent() {
        let root = ffmpeg_probe_root("absent");
        let profile = root.join("User");
        let choco = root.join("chocolatey/bin/ffmpeg.exe");
        assert_eq!(find_windows_ffmpeg(Some(&root.join("LocalAppData")), Some(&profile), std::slice::from_ref(&choco)), None);
        touch(&choco);
        assert_eq!(find_windows_ffmpeg(None, Some(&profile), std::slice::from_ref(&choco)), Some(choco));
        let scoop = profile.join("scoop/shims/ffmpeg.exe");
        touch(&scoop);
        assert_eq!(find_windows_ffmpeg(None, Some(&profile), &[]), Some(scoop));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
