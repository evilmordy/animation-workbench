#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

/// 桌面会话默认 RLIMIT_NOFILE 软上限偏低（Linux 桌面 1024，macOS 图形界面启动 256；硬上限通常更高）。
/// 把软上限提到 min(硬上限, 65536)，给偶发的临时 FD 峰值留余量；失败时保持原样。
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn raise_nofile_limit() {
    // 直接声明 libc 的 getrlimit/setrlimit，避免为此新增依赖。
    #[repr(C)]
    struct Rlimit {
        rlim_cur: u64,
        rlim_max: u64,
    }
    unsafe extern "C" {
        fn getrlimit(resource: i32, rlim: *mut Rlimit) -> i32;
        fn setrlimit(resource: i32, rlim: *const Rlimit) -> i32;
    }
    #[cfg(target_os = "linux")]
    const RLIMIT_NOFILE: i32 = 7;
    #[cfg(target_os = "macos")]
    const RLIMIT_NOFILE: i32 = 8;
    const TARGET: u64 = 65536;
    // SAFETY: Rlimit 与 C 的 struct rlimit 布局一致，两个调用只读写该结构体。
    unsafe {
        let mut limit = Rlimit { rlim_cur: 0, rlim_max: 0 };
        if getrlimit(RLIMIT_NOFILE, &mut limit) != 0 || limit.rlim_cur >= TARGET {
            return;
        }
        let raised = Rlimit { rlim_cur: TARGET.min(limit.rlim_max), rlim_max: limit.rlim_max };
        if raised.rlim_cur > limit.rlim_cur && setrlimit(RLIMIT_NOFILE, &raised) == 0 {
            return;
        }
        // 旧版 macOS 内核在上限超过 OPEN_MAX(10240) 时 setrlimit 可能返回 EINVAL，退一步提到 10240。
        #[cfg(target_os = "macos")]
        {
            let fallback = Rlimit { rlim_cur: 10240.min(limit.rlim_max), rlim_max: limit.rlim_max };
            if fallback.rlim_cur > limit.rlim_cur {
                setrlimit(RLIMIT_NOFILE, &fallback);
            }
        }
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            // Linux + NVIDIA 驱动（580.x）下，WebKitGTK 的 DMA-BUF 渲染路径每帧泄漏一个 anon_inode:sync_file（NVIDIA eglWaitSync 缺陷），
            // 桌面默认软上限 1024 个 FD 时约 31s 耗尽，WebKit 报「打开的文件过多」，窗口卡死、鼠标无响应，导出 MP4 也会中途卡死。
            // 关闭 DMA-BUF 渲染器后改走共享内存路径，不再产生该泄漏；仅在用户未显式设置该环境变量时默认关闭，保留 =0 的手动覆盖能力。
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    raise_nofile_limit();

    animation_workbench_lib::run();
}
