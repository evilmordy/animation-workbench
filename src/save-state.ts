export type SaveLabel = "" | "未保存" | "已保存";

export type SaveState = {
  /** 有改动，尚未确认落盘；返回这次改动的版本号 */
  touch: () => number;
  /** 当前版本号，写入开始时记下，写入成功后交给 confirm */
  version: () => number;
  /** 写入成功；只有写进去的是最新版本才算已保存 */
  confirm: (version: number) => void;
  /** 打开 / 清空项目后回到不显示 */
  reset: () => void;
  label: () => SaveLabel;
};

/** 顶栏「未保存 / 已保存」的轻量计数器：旧写入晚完成不会盖掉更新的改动。 */
export function createSaveState(): SaveState {
  let edits = 0;
  let persisted = 0;

  return {
    touch() {
      edits += 1;
      return edits;
    },
    version() {
      return edits;
    },
    confirm(version) {
      if (version > persisted) persisted = Math.min(version, edits);
    },
    reset() {
      edits = 0;
      persisted = 0;
    },
    label() {
      if (edits === 0) return "";
      return persisted >= edits ? "已保存" : "未保存";
    },
  };
}

/** 关闭 / 刷新页面前是否弹离开提示：只有顶栏显示「未保存」时拦；打开 / 清空 / adopt 后为空不拦。 */
export function shouldWarnBeforeLeave(label: SaveLabel): boolean {
  return label === "未保存";
}
