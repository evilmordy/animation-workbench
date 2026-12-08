/** Unicode 码位长度（与 Rust `chars().count()` 对齐，避免中文/emoji 双端漂移）。 */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

/** 按 Unicode 码位截断。 */
export function codePointSlice(text: string, max: number): string {
  if (max <= 0) return "";
  return Array.from(text).slice(0, max).join("");
}
