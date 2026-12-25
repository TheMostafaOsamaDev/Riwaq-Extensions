import type { Locale } from "@riwaq/extension-api";

/** Strings this extension synthesises itself; the site's data carries no
 *  row headings, volume fallbacks or metadata labels of its own. */
const CATALOG = {
  en: {
    homeLatest: "Latest Updates",
    homePopular: "Most Viewed",
    homeCompleted: "Completed Novels",
    allChapters: "All Chapters",
    chapterRange: "Chapters {from}–{to}",
    chapterFallback: "Chapter {n}",
    metaChapters: "Chapters",
    metaViews: "Views",
    metaYear: "Release year",
    metaUpdated: "Last updated",
    statusOngoing: "Ongoing",
    statusCompleted: "Completed",
    locked: "This chapter is locked on Despair. Unlock it on the site to read it.",
  },
  ar: {
    homeLatest: "آخر التحديثات",
    homePopular: "الأكثر مشاهدة",
    homeCompleted: "روايات مكتملة",
    allChapters: "كل الفصول",
    chapterRange: "الفصول {from}–{to}",
    chapterFallback: "الفصل {n}",
    metaChapters: "عدد الفصول",
    metaViews: "المشاهدات",
    metaYear: "سنة الإصدار",
    metaUpdated: "آخر تحديث",
    statusOngoing: "مستمرة",
    statusCompleted: "مكتملة",
    locked: "هذا الفصل مقفل على ديسبير. افتحه من الموقع لتتمكن من قراءته.",
  },
} satisfies Record<Locale, Record<string, string>>;

export type StringKey = keyof typeof CATALOG.en;

export function strings(locale: Locale) {
  const dict = CATALOG[locale] ?? CATALOG.en;
  return (key: StringKey, params?: Record<string, string | number>) =>
    dict[key].replace(/\{(\w+)\}/g, (m, k) => (params && k in params ? String(params[k]) : m));
}
