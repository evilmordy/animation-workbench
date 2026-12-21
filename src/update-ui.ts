import { invokeCommand, isDesktop } from "./tauri";
import { byId } from "./dom";
import { APP_VERSION, RELEASES_API, RELEASES_PAGE, fetchLatestRelease, isNewerVersion, normalizeVersion } from "./update-check";

type StatusFn = (message: string, tone: "info" | "ok" | "error") => void;

async function loadLatestRelease(): Promise<unknown> {
  if (isDesktop()) return invokeCommand<unknown>("latest_release");
  const response = await fetch(RELEASES_API, { headers: { accept: "application/vnd.github+json" } });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function openReleasePage(url: string) {
  if (isDesktop()) {
    void invokeCommand("open_release_page", { url }).catch(() => undefined);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

/** 顶栏版本号：点击手动检查更新；发现新版本时旁边出现「新版本 vX.Y.Z」链接。 */
export function mountUpdateCheck(setStatus: StatusFn) {
  const versionButton = byId<HTMLButtonElement>("app-version");
  const badge = byId<HTMLAnchorElement>("update-badge");
  versionButton.textContent = "v" + APP_VERSION;
  versionButton.title = "当前版本 v" + APP_VERSION + "，点击检查更新";

  const showBadge = (version: string, url: string) => {
    badge.textContent = "新版本 v" + version;
    badge.href = url;
    badge.title = "打开 Htmlcise v" + version + " 发布页";
    badge.hidden = false;
  };
  badge.addEventListener("click", (event) => {
    event.preventDefault();
    openReleasePage(badge.href || RELEASES_PAGE);
  });

  const check = async (force: boolean) => {
    const latest = await fetchLatestRelease(loadLatestRelease, { force });
    if (!latest) {
      if (force) setStatus("检查更新失败，请稍后再试", "info");
      return;
    }
    if (isNewerVersion(latest.version, APP_VERSION)) {
      showBadge(latest.version, latest.url);
      if (force) setStatus("发现新版本 v" + latest.version, "ok");
    } else {
      badge.hidden = true;
      if (force) setStatus("已是最新版本 v" + normalizeVersion(APP_VERSION), "ok");
    }
  };

  versionButton.addEventListener("click", () => {
    setStatus("正在检查更新…", "info");
    void check(true);
  });
  void check(false);
}
