use crate::error::CommandError;

const MAX_CLIPBOARD_BYTES: usize = 8 * 1024 * 1024;

pub fn write_text(text: &str) -> Result<(), CommandError> {
    if text.len() > MAX_CLIPBOARD_BYTES {
        return Err(CommandError::new("复制内容过大。", "bad_request"));
    }
    write_text_platform(text)
}

#[cfg(target_os = "windows")]
fn write_text_platform(text: &str) -> Result<(), CommandError> {
    use std::ffi::c_void;
    use std::time::Duration;

    const CF_UNICODETEXT: u32 = 13;
    const GMEM_MOVEABLE: u32 = 0x0002;

    extern "system" {
        fn OpenClipboard(hwnd_new_owner: *mut c_void) -> i32;
        fn EmptyClipboard() -> i32;
        fn SetClipboardData(u_format: u32, h_mem: *mut c_void) -> *mut c_void;
        fn CloseClipboard() -> i32;
        fn GlobalAlloc(u_flags: u32, dw_bytes: usize) -> *mut c_void;
        fn GlobalLock(h_mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(h_mem: *mut c_void) -> i32;
        fn GlobalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    let utf16: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let bytes = utf16.len() * std::mem::size_of::<u16>();

    unsafe {
        let mut opened = false;
        for _ in 0..5 {
            if OpenClipboard(std::ptr::null_mut()) != 0 {
                opened = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        if !opened {
            return Err(CommandError::new("无法打开系统剪贴板。", "clipboard_error"));
        }

        if EmptyClipboard() == 0 {
            CloseClipboard();
            return Err(CommandError::new("无法清空系统剪贴板。", "clipboard_error"));
        }

        let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes);
        if hmem.is_null() {
            CloseClipboard();
            return Err(CommandError::new("剪贴板内存分配失败。", "clipboard_error"));
        }

        let ptr = GlobalLock(hmem) as *mut u16;
        if ptr.is_null() {
            GlobalFree(hmem);
            CloseClipboard();
            return Err(CommandError::new("无法锁定剪贴板内存。", "clipboard_error"));
        }

        std::ptr::copy_nonoverlapping(utf16.as_ptr(), ptr, utf16.len());
        GlobalUnlock(hmem);

        if SetClipboardData(CF_UNICODETEXT, hmem).is_null() {
            GlobalFree(hmem);
            CloseClipboard();
            return Err(CommandError::new("写入系统剪贴板失败。", "clipboard_error"));
        }

        CloseClipboard();
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn write_text_platform(text: &str) -> Result<(), CommandError> {
    run_clipboard_cmd("/usr/bin/pbcopy", &[], text, Some(("LC_ALL", "en_US.UTF-8")))
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn write_text_platform(text: &str) -> Result<(), CommandError> {
    let wayland = std::env::var_os("WAYLAND_DISPLAY")
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    let candidates: &[(&str, &[&str])] = if wayland {
        &[
            ("wl-copy", &[]),
            ("xclip", &["-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
        ]
    } else {
        &[
            ("xclip", &["-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
            ("wl-copy", &[]),
        ]
    };
    let mut last_err = None;
    for (bin, args) in candidates {
        match run_clipboard_cmd(bin, args, text, None) {
            Ok(()) => return Ok(()),
            Err(err) => last_err = Some(err),
        }
    }
    Err(last_err.unwrap_or_else(|| CommandError::new("系统缺少可用的剪贴板工具。", "clipboard_error")))
}

#[cfg(not(target_os = "windows"))]
fn run_clipboard_cmd(
    bin: &str,
    args: &[&str],
    text: &str,
    extra_env: Option<(&str, &str)>,
) -> Result<(), CommandError> {
    use std::io::Write;
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Some((k, v)) = extra_env {
        cmd.env(k, v);
    }
    let mut child = cmd
        .spawn()
        .map_err(|err| CommandError::new(format!("无法启动剪贴板工具 {bin}：{err}"), "clipboard_error"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|err| CommandError::new(format!("写入剪贴板失败：{err}"), "clipboard_error"))?;
    }
    let status = child
        .wait()
        .map_err(|err| CommandError::new(format!("等待剪贴板工具失败：{err}"), "clipboard_error"))?;
    if !status.success() {
        return Err(CommandError::new(
            format!("剪贴板工具 {bin} 退出异常（{status}）"),
            "clipboard_error",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_clipboard_text() {
        let huge = "a".repeat(MAX_CLIPBOARD_BYTES + 1);
        let err = write_text(&huge).expect_err("oversized clipboard payload should fail");
        let serialized = serde_json::to_string(&err).unwrap();
        assert!(serialized.contains("bad_request"), "got {serialized}");
    }
}
