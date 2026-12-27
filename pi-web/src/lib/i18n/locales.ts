import { enLocale } from "./messages/en";
import { withDesktopMessages } from "./desktop-overlay";
import type { Locale, LocaleOption, LocalePlugin } from "./types";

const enWithDesktop = withDesktopMessages(enLocale, "en");

/**
 * The languages as the browser knows them before it has their packs: English is the fallback for
 * every message, so it comes with the page, and each other pack is a chunk of its own.
 */
const LOCALES: Record<Locale, { label: string; load: () => LocalePlugin | Promise<LocalePlugin> }> = {
  en: { label: enWithDesktop.label, load: () => enWithDesktop },
  "zh-CN": { label: "简体中文", load: () => import("./messages/zh-CN").then((pack) => withDesktopMessages(pack.zhCNLocale, "zh-CN")) },
  "zh-TW": { label: "繁體中文", load: () => import("./messages/zh-TW").then((pack) => withDesktopMessages(pack.zhTWLocale, "zh-TW")) },
  ko: { label: "한국어", load: () => import("./messages/ko").then((pack) => withDesktopMessages(pack.koLocale, "ko")) },
  ru: { label: "Русский", load: () => import("./messages/ru").then((pack) => withDesktopMessages(pack.ruLocale, "ru")) },
  ar: { label: "العربية", load: () => import("./messages/ar").then((pack) => withDesktopMessages(pack.arLocale, "ar")) },
};

/** The language menu's rows, in the registry's order. */
export const localeOptions: readonly LocaleOption[] = (Object.keys(LOCALES) as Locale[])
  .map((id) => ({ id, label: LOCALES[id].label }));

export function isLocale(value: unknown): value is Locale {
  return typeof value === "string" && Object.hasOwn(LOCALES, value);
}

/** One language's pack. Rejects when its chunk cannot be fetched; asking again tries again. */
export async function loadLocale(id: Locale): Promise<LocalePlugin> {
  return LOCALES[id].load();
}
/**
 * 将浏览器语言列表解析为 Pi Web 内置语言。
 * @param languages 浏览器按优先级排列的语言列表
 * @returns 匹配的内置语言，无法匹配时返回英语
 */
export function resolveBrowserLocale(languages: readonly string[]): Locale {
  for (const language of languages) {
    const normalized = language.toLowerCase();
    if (normalized === "en" || normalized.startsWith("en-")) return "en";
    if (normalized === "zh" || normalized === "zh-cn" || normalized.startsWith("zh-cn-")
      || normalized === "zh-sg" || normalized.startsWith("zh-sg-")
      || normalized === "zh-hans" || normalized.startsWith("zh-hans-")) return "zh-CN";
    if (normalized === "zh-tw" || normalized.startsWith("zh-tw-")
      || normalized === "zh-hk" || normalized.startsWith("zh-hk-")
      || normalized === "zh-mo" || normalized.startsWith("zh-mo-")
      || normalized === "zh-hant" || normalized.startsWith("zh-hant-")) return "zh-TW";
    if (normalized.startsWith("zh-")) return "zh-CN";
    if (normalized === "ko" || normalized.startsWith("ko-")) return "ko";
    if (normalized === "ru" || normalized.startsWith("ru-")) return "ru";
    if (normalized === "ar" || normalized.startsWith("ar-")) return "ar";
  }
  return "en";
}
