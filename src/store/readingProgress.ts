/**
 * [INPUT]: NSH 提供平台、减少动态效果和本机存储。appStore 提供失败通知。
 * [OUTPUT]: 提供阅读进度显示偏好。Mac 与 Windows 正文和试读共用滚轮速度与平滑开关。
 * [POS]: 设置页立即更新偏好。各项独立顺序写入，失败时回退到已保存值。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
import { computed, platform, reduceMotion, signal, Storage } from "nsh";
import { t } from "../utils/i18n";
import { articleWheelSettings, type ArticleWheelSpeed } from "../utils/scrollFollowIntent";
import { notify } from "./appStore";

function preference<T extends string>(key: string, choices: readonly T[], error: "readingProgress.saveError" | "articleWheel.saveError", enabled = true) {
  let saved = choices[0];
  const current = signal<T>(saved);
  let revision = 0;
  let writing = enabled ? Storage.getItem(key).then(raw => {
    saved = choices.find(value => value === raw) ?? choices[0];
    if (!revision) current.set(saved);
  }).catch(() => {}) : Promise.resolve();

  function set(next: T) {
    const id = ++revision;
    current.set(next);
    writing = writing.then(async () => {
      try {
        await Storage.setItem(key, next);
        saved = next;
      } catch {
        if (id !== revision) return;
        current.set(saved);
        notify(t(error), "error");
      }
    });
    return writing;
  }
  return { read: () => current(), set };
}

export type ReadingProgressMode = "footer" | "scroll" | "hidden";
const progress = preference<ReadingProgressMode>("sip.reading.progress", ["footer", "scroll", "hidden"], "readingProgress.saveError");
export const readingProgressMode = progress.read;
export const setReadingProgressMode = progress.set;

const mac = platform.os === "macos";
const desktopWheel = mac || platform.os === "windows";
export const wheelSpeed = preference<ArticleWheelSpeed>("sip.reading.wheelSpeed", ["normal", "slow", "fast"], "articleWheel.saveError", desktopWheel);
export const wheelMotion = preference("sip.reading.wheelMotion", ["smooth", "direct"] as const, "articleWheel.saveError", desktopWheel);
export const articleWheel = computed(() =>
  articleWheelSettings(platform.os, wheelSpeed.read(), wheelMotion.read() === "smooth" && !reduceMotion()),
);
