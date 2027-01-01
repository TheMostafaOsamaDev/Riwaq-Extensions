// Despair (ديسبير) — despair-world.com. The site is a single-page app over a
// Supabase backend it proxies on its own domain, so everything here reads
// that REST API (PostgREST) directly and no HTML is parsed:
//
//   catalogue      GET  novel_works      (47 novels: small enough to search locally)
//   chapter list   GET  novel_chapters   (one response, no row cap)
//   volumes        GET  chapter_folder_breaks
//   lock check     POST rpc/get_novel_chapter_lock_info
//   chapter text   GET  novel_chapters?select=content
//
// The site's own pages also call view counters and presence heartbeats. This
// extension never does. See README.md for the endpoints and quirks.
import {
  createFetcher,
  sanitizeText,
  SourceUrlError,
  type ExtractedImage,
  type NovelCard,
  type Source,
  type SourceChapter,
  type SourceHost,
  type SourceLine,
  type SourceNovel,
  type SourceNovelMeta,
  type SourceVolume,
} from "@riwaq/extension-api";
import { strings } from "./strings";

export const BASE_URL = "https://despair-world.com";
export const API_URL = `${BASE_URL}/supabase-api/rest/v1`;
const HOSTS = new Set(["despair-world.com", "www.despair-world.com"]);

/** Supabase's *anon* key: public by design, shipped to every visitor in the
 *  site's JS, and limited to what row-level security lets a guest read. Never
 *  put a service_role key here — bundles are public. */
export const ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoiYW5vbiIsImlzcyI6InN1cGFiYXNlIiwiaWF0IjoxNzkwMzczMDE4LCJleHAiOjE5NDgwNTMwMTh9.xYgAlC_9SuUCdzdff6wBYGWzYFmAI9apP_mk4DCPaVI";

const CATALOGUE_TTL_MS = 5 * 60_000;
/** Above the catalogue's 47 novels, so the "latest" row can reach them all. */
const HOME_ROW_SIZE = 60;
const SEARCH_PAGE_SIZE = 24;

const CARD_COLUMNS =
  "id,slug,url_code,title_ar,title_en,cover_url,genres,status,views_count,updated_at,search_tags";
const NOVEL_COLUMNS = `${CARD_COLUMNS},synopsis,author_or_studio,release_year`;

/** What the site's bulk importer leaves in the author field when it does not
 *  know the author ("translation teams" + "link from the site admins"). */
const AUTHOR_PLACEHOLDER_RE = /^فرق الترجمة|رابط من إدارة الموقع/;

/** "Chapter content is protected": a banner picked up with some chapters'
 *  text, always a paragraph of its own. */
const BANNER = "محتوى الفصل محمي";

const COMPLETED = "مكتمل";
const ONGOING = "مستمر";

/** A row of `novel_works`. Optional throughout: it is unvalidated JSON. */
export interface WorkRow {
  id: string;
  slug?: string | null;
  url_code?: string | null;
  title_ar?: string | null;
  title_en?: string | null;
  cover_url?: string | null;
  genres?: string[] | null;
  search_tags?: string[] | null;
  status?: string | null;
  views_count?: number | null;
  updated_at?: string | null;
  synopsis?: string | null;
  author_or_studio?: string | null;
  release_year?: number | null;
}

export interface ChapterRow {
  chapter_number: number;
  title?: string | null;
  publish_at?: string | null;
}

export interface BreakRow {
  start_number: number;
  end_number: number;
  title?: string | null;
}

interface ContentRow {
  id: string;
  content?: string | null;
  is_raw_pdf?: boolean | null;
  pdf_url?: string | null;
}

function pathOf(url: string): string | null {
  try {
    const u = new URL(url);
    return HOSTS.has(u.hostname.toLowerCase()) ? decodeURIComponent(u.pathname) : null;
  } catch {
    return null;
  }
}

/** `/series/novel/<slug or id>-<code>`, optionally `/nch/<number>`. */
export function parseUrl(url: string): { key: string; chapter?: number } {
  const m = pathOf(url)?.match(/^\/series\/novel\/([\w-]+)(?:\/nch\/(\d+(?:\.\d+)?))?\/?$/);
  if (!m) throw new SourceUrlError(`despair: ${url} is not a Despair novel URL.`);
  return { key: m[1], chapter: m[2] === undefined ? undefined : Number(m[2]) };
}

/** The PostgREST filter finding a novel by its URL key. The six digits and a
 *  letter at the end identify it whatever the slug says; older links have
 *  only the slug or id. */
export function workFilter(key: string): string {
  const code = key.match(/-(\d{6}[a-z])$/)?.[1];
  return code ? `url_code=eq.${code}` : `or=(id.eq.${key},slug.eq.${key})`;
}

export function novelUrl(work: WorkRow): string {
  const name = work.slug || work.id;
  return `${BASE_URL}/series/novel/${work.url_code ? `${name}-${work.url_code}` : name}`;
}

const titleOf = (w: WorkRow) => sanitizeText(w.title_ar) || sanitizeText(w.title_en) || w.id;

/** The original title, unless the site just repeated the Arabic one. */
function originalTitleOf(w: WorkRow): string | undefined {
  const en = sanitizeText(w.title_en);
  return en && en !== titleOf(w) ? en : undefined;
}

const tagsOf = (w: WorkRow) => (w.genres ?? []).map(sanitizeText).filter(Boolean);

export function cardFor(w: WorkRow): NovelCard {
  const badges = tagsOf(w).slice(0, 3);
  return {
    url: novelUrl(w),
    title: titleOf(w),
    coverUrl: w.cover_url || undefined,
    subtitle: originalTitleOf(w),
    badges: badges.length > 0 ? badges : undefined,
  };
}

/** Folds the spellings Arabic readers use interchangeably when typing. */
export function foldText(text: string): string {
  return sanitizeText(
    text
      .normalize("NFKD")
      .replace(/[\p{M}\u0640]/gu, "")
      .replace(/ٱ/g, "ا")
      .replace(/ى/g, "ي")
      .replace(/ة/g, "ه")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .toLowerCase(),
  );
}

/** Groups chapters (in reading order) by the site's volume ranges. Ranges
 *  need not cover the novel, so a run outside every range gets its own. */
export function volumesFor(
  chapters: Array<{ number: number; chapter: SourceChapter }>,
  breaks: BreakRow[],
  t: ReturnType<typeof strings>,
): SourceVolume[] {
  const groups: Array<{ range?: BreakRow; items: typeof chapters }> = [];
  for (const item of chapters) {
    const range = breaks.find((b) => item.number >= b.start_number && item.number <= b.end_number);
    const last = groups[groups.length - 1];
    if (last && last.range === range) last.items.push(item);
    else groups.push({ range, items: [item] });
  }
  return groups.map(({ range, items }, i) => ({
    id: i + 1,
    title:
      sanitizeText(range?.title) ||
      (groups.length === 1
        ? t("allChapters")
        : t("chapterRange", { from: items[0].number, to: items[items.length - 1].number })),
    chapters: items.map((item) => item.chapter),
    chapterCount: items.length,
  }));
}

/** One line per paragraph. Drops the banner and an opening line that only
 *  repeats the chapter's title; a fuller heading ("الفصل 2: العودة…") stays,
 *  because the title in the list does not carry the chapter's name. */
export function contentToLines(content: string, title: string): SourceLine[] {
  const lines = content
    .split(/\r?\n/)
    .map((line) => sanitizeText(line.replace(/[\u200b\ufeff]/g, "")))
    .filter((line) => line !== "" && line !== BANNER);
  if (lines.length > 1 && lines[0] === sanitizeText(title)) lines.shift();
  return lines.map((text) => ({ type: "text", content: text }));
}

export default function createSource(host: SourceHost): Source {
  const t = strings(host.locale);
  const request = createFetcher(host, { id: "despair", attempts: 4 });

  async function api<T>(path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { apikey: ANON_KEY, Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const resp = await request(`${API_URL}/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const endpoint = path.split("?")[0];
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`despair: ${endpoint} answered HTTP ${resp.status}.`);
    }
    try {
      return JSON.parse(resp.text) as T;
    } catch {
      throw new Error(`despair: ${endpoint} did not return JSON.`);
    }
  }

  async function rows<T>(path: string): Promise<T[]> {
    const data = await api<unknown>(path);
    if (!Array.isArray(data)) throw new Error(`despair: ${path.split("?")[0]} did not return a list.`);
    return data as T[];
  }

  let catalogue: { at: number; works: WorkRow[] } | null = null;

  /** Every visible novel, most recently updated first. */
  async function loadCatalogue(fresh = false): Promise<WorkRow[]> {
    if (!fresh && catalogue && Date.now() - catalogue.at < CATALOGUE_TTL_MS) return catalogue.works;
    const works = await rows<WorkRow>(
      `novel_works?select=${CARD_COLUMNS}&hidden=is.false&order=updated_at.desc.nullslast`,
    );
    catalogue = { at: Date.now(), works };
    return works;
  }

  /** URL key → database id. A chapter URL does not carry the id, and the
   *  importer opens many chapters at once, so the lookup itself is shared. */
  const workIds = new Map<string, Promise<string>>();

  function workIdFor(key: string): Promise<string> {
    let id = workIds.get(key);
    if (!id) {
      id = rows<WorkRow>(`novel_works?select=id&hidden=is.false&${workFilter(key)}&limit=1`).then((found) => {
        if (!found[0]) throw new Error(`despair: no novel found for ${key}.`);
        return found[0].id;
      });
      id.catch(() => workIds.delete(key));
      workIds.set(key, id);
    }
    return id;
  }

  async function loadChapters(workId: string, base: string) {
    const found = await rows<ChapterRow>(
      `novel_chapters?select=chapter_number,title,publish_at&work_id=eq.${encodeURIComponent(workId)}&order=chapter_number.asc`,
    );
    const now = Date.now();
    return found
      .filter((row) => !row.publish_at || Date.parse(row.publish_at) <= now)
      .map((row, i) => ({
        number: row.chapter_number,
        chapter: {
          id: i + 1,
          title: sanitizeText(row.title) || t("chapterFallback", { n: row.chapter_number }),
          url: `${base}/nch/${row.chapter_number}`,
          lines: [],
        } as SourceChapter,
      }));
  }

  let lastList: { key: string; chapters: Awaited<ReturnType<typeof loadChapters>> } | null = null;

  /** Images of the most recently extracted PDF only. The importer resolves
   *  images after fetching *every* chapter, and holding all of them would
   *  take hundreds of MB, so a ref names its PDF and is re-extracted when
   *  its images are gone (see resolveImage). */
  let pdfImages: { url: string; images: Map<string, ExtractedImage> } | null = null;

  async function extractPdf(pdfUrl: string, chapterUrl: string): Promise<SourceLine[]> {
    const bytes = await host.fetchBytes(pdfUrl);
    const images = new Map<string, ExtractedImage>();
    const lines = await host.pdf.extractChapter(bytes, {
      chapterUrl,
      mintImageRef: (img) => {
        const ref = `despair:img:${images.size + 1}:${pdfUrl}`;
        images.set(ref, img);
        return ref;
      },
    });
    pdfImages = { url: pdfUrl, images };
    return lines;
  }

  const statusOf = (w: WorkRow) =>
    w.status === COMPLETED
      ? t("statusCompleted")
      : w.status === ONGOING
        ? t("statusOngoing")
        : sanitizeText(w.status) || undefined;

  return {
    canHandle(url) {
      return pathOf(url) !== null;
    },

    async getHomeSections() {
      host.log("info", "getHomeSections");
      const works = await loadCatalogue(true);
      const popular = [...works].sort((a, b) => (b.views_count ?? 0) - (a.views_count ?? 0));
      return [
        { id: "latest", title: t("homeLatest"), works },
        { id: "popular", title: t("homePopular"), works: popular },
        { id: "completed", title: t("homeCompleted"), works: works.filter((w) => w.status === COMPLETED) },
      ]
        .filter((row) => row.works.length > 0)
        .map((row) => ({
          id: row.id,
          title: row.title,
          cards: row.works.slice(0, HOME_ROW_SIZE).map(cardFor),
          viewMoreUrl: `${BASE_URL}/novels`,
        }));
    },

    async search(query, page = 1) {
      const trimmed = query.trim();
      const p = Number.isInteger(page) && page > 0 ? page : 1;
      const words = foldText(trimmed).split(" ").filter(Boolean);
      if (words.length === 0) return { cards: [], hasMore: false, query: trimmed, page: p };
      host.log("info", `search(${trimmed}) page ${p}`);
      const matches = (await loadCatalogue()).filter((w) => {
        const text = foldText([w.title_ar, w.title_en, w.slug, ...(w.search_tags ?? [])].join(" "));
        return words.every((word) => text.includes(word));
      });
      const end = p * SEARCH_PAGE_SIZE;
      return {
        cards: matches.slice(end - SEARCH_PAGE_SIZE, end).map(cardFor),
        hasMore: matches.length > end,
        query: trimmed,
        page: p,
      };
    },

    async getNovel(url): Promise<SourceNovel> {
      const { key } = parseUrl(url);
      host.log("info", `getNovel(${key})`);
      const [work] = await rows<WorkRow>(
        `novel_works?select=${NOVEL_COLUMNS}&hidden=is.false&${workFilter(key)}&limit=1`,
      );
      if (!work) throw new Error(`despair: no novel found at ${url}.`);
      workIds.set(key, Promise.resolve(work.id));

      const [chapters, breaks] = await Promise.all([
        loadChapters(work.id, novelUrl(work)),
        // Volume names are decoration: without them the list is just flat.
        rows<BreakRow>(
          `chapter_folder_breaks?select=start_number,end_number,title&work_id=eq.${encodeURIComponent(work.id)}&order=start_number.asc`,
        ).catch((err): BreakRow[] => {
          host.log("warn", `despair: volumes unavailable: ${String(err)}`);
          return [];
        }),
      ]);
      lastList = { key, chapters };

      const author = sanitizeText(work.author_or_studio);
      const meta: SourceNovelMeta[] = [{ label: t("metaChapters"), value: String(chapters.length) }];
      if (work.views_count) meta.push({ label: t("metaViews"), value: String(work.views_count) });
      if (work.release_year) meta.push({ label: t("metaYear"), value: String(work.release_year) });
      if (work.updated_at) meta.push({ label: t("metaUpdated"), value: work.updated_at.slice(0, 10) });

      return {
        title: titleOf(work),
        author: AUTHOR_PLACEHOLDER_RE.test(author) ? "" : author,
        originalTitle: originalTitleOf(work),
        language: "ar",
        direction: "rtl",
        coverUrl: work.cover_url || undefined,
        description: work.synopsis?.trim() || undefined,
        tags: tagsOf(work),
        status: statusOf(work),
        meta,
        volumes: volumesFor(chapters, breaks, t),
      };
    },

    async searchChapters(url, query) {
      const { key } = parseUrl(url);
      const wanted = foldText(query);
      if (!wanted) return [];
      if (lastList?.key !== key) {
        lastList = { key, chapters: await loadChapters(await workIdFor(key), `${BASE_URL}/series/novel/${key}`) };
      }
      return lastList.chapters
        .filter((c) => String(c.number).includes(query.trim()) || foldText(c.chapter.title).includes(wanted))
        .map((c) => c.chapter);
    },

    async getChapterContent(chapter) {
      const { key, chapter: number } = parseUrl(chapter.url);
      if (number === undefined) {
        throw new SourceUrlError(`despair: ${chapter.url} is not a Despair chapter URL.`);
      }
      host.log("debug", `getChapterContent(${key} #${number})`);
      const at = `work_id=eq.${encodeURIComponent(await workIdFor(key))}&chapter_number=eq.${number}`;
      const [ref] = await rows<ContentRow>(`novel_chapters?select=id,is_raw_pdf,pdf_url&${at}&limit=1`);
      if (!ref) throw new Error(`despair: chapter not found at ${chapter.url}.`);

      // Asked before the text is requested, and anything but a clear yes is
      // a no: the site sells and ad-gates chapters through this lock.
      const lock = await api<{ can_view?: boolean } | null>("rpc/get_novel_chapter_lock_info", {
        p_chapter_id: ref.id,
        p_guest_key: null,
      });
      if (lock?.can_view !== true) throw new Error(t("locked"));

      let lines: SourceLine[];
      if (ref.is_raw_pdf && ref.pdf_url) {
        lines = await extractPdf(ref.pdf_url, chapter.url);
      } else {
        const [row] = await rows<ContentRow>(`novel_chapters?select=content&${at}&limit=1`);
        lines = contentToLines(row?.content ?? "", chapter.title);
      }
      if (lines.length === 0) throw new Error(`despair: ${chapter.url} has no readable content.`);
      return lines;
    },

    async resolveImage(ref) {
      const pdfUrl = ref.match(/^despair:img:\d+:(.+)$/)?.[1];
      if (!pdfUrl) return null;
      if (pdfImages?.url !== pdfUrl) await extractPdf(pdfUrl, pdfUrl);
      return pdfImages?.images.get(ref) ?? null;
    },
  };
}
