// 缺少 ffmpeg 时，从导出失败提示里取出当前系统的安装命令，供状态栏旁的「复制安装命令」按钮使用。
export function ffmpegInstallCommand(message: string): string | null {
  if (!message.includes("未找到 ffmpeg")) return null;
  const match = message.match(/(sudo apt install ffmpeg|winget install Gyan\.FFmpeg|brew install ffmpeg)/);
  if (match) return match[1];
  const platform = typeof navigator === "undefined" ? "" : navigator.userAgent;
  if (/Windows/i.test(platform)) return "winget install Gyan.FFmpeg";
  if (/Mac/i.test(platform)) return "brew install ffmpeg";
  return "sudo apt install ffmpeg";
}
