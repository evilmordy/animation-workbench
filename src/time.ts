export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function formatTime(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalTenths = Math.round(safe / 100);
  const tenths = totalTenths % 10;
  const totalSeconds = Math.floor(totalTenths / 10);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${tenths}`;
}

export function formatRulerMark(ms: number, major: number): string {
  if (major < 1000) return formatTime(ms);
  const totalSeconds = Math.round(ms / 1000);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function secondsField(ms: number): string {
  return String(Math.round(ms) / 1000);
}

/**
 * 解析点击时间后输入的精确位置，返回毫秒并夹到 [0, durationMs]；非法返回 null。
 * 支持纯秒数 `12`、`12.5`、`.5`，以及 分:秒 `1:05`、`1:05.2`、`0:00`。
 * 冒号后的秒须小于 60；负数、多个冒号、空串，以及冒号后秒数 ≥ 60（如 `1:60`）等一律非法。
 */
export function parseTimeInput(text: string, durationMs: number): number | null {
  const trimmed = text.trim();
  const max = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  let seconds: number;
  const clock = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(trimmed);
  if (clock) {
    const rest = Number(clock[2]);
    if (!(rest < 60)) return null;
    seconds = Number(clock[1]) * 60 + rest;
  } else if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) {
    seconds = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(seconds)) return null;
  return clamp(Math.round(seconds * 1000), 0, max);
}
