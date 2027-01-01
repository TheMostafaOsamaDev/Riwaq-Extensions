// KolNovel page parsers — DOM→data for the site's "starless" WordPress theme
// (kolnovel.com moved to it in October 2026, and redesigned its home, search
// and novel pages again by January 2027). `parseChapterContent`
// handles chapter bodies, which kept their `#kol_content.epcontent` container
// across the switch; the PDF path — token fetch, download,
// host.pdf.extractChapter — is owned by index.ts, this module only ever sees
// HTML.
//
// Every novel card on the theme, on every page, carries the same hook: an
// element marked `data-kol-series-title-source` whose text is the title. The
// series URL is its `href`, its `data-kol-series-title-url`, or the `href` of
// the link around it. Covers have a hook of their own: a link to the series
// marked `data-kol-series-cover-link`. Cards are read through those hooks
// rather than through each rail's own layout classes, which the site has
// already renamed once; the hooks survived.

import {
  absoluteUrl,
  sanitizeText,
  type NovelCard,
  type SourceChapter,
  type SourceHost,
  type SourceLine,
  type SourceNovel,
  type SourceNovelMeta,
  type SourceSearchResult,
  type SourceSection,
  type SourceVolume,
} from "@riwaq/extension-api";
import { strings } from "./strings";

// ── cards ───────────────────────────────────────────────────────────────────

const TITLE_SOURCE = "[data-kol-series-title-source]";
const COVER_LINK = "[data-kol-series-cover-link]";

/** A series index URL, `/series/<slug>/` — not the bare `/series/` listing
 *  and not a chapter permalink. Only these become cards: a card click opens
 *  a novel detail view. */
function isSeriesUrl(href: string): boolean {
  return /\/series\/[^/?#]+/.test(href);
}

function titleSourceUrl(el: Element): string {
  return (
    el.getAttribute("href") ||
    el.getAttribute("data-kol-series-title-url") ||
    el.closest("a[href]")?.getAttribute("href") ||
    ""
  );
}

/** A card's cover: the image in its own container, else the one in the cover
 *  link to the same series. A rail need not wrap a card in an `article` or
 *  `li` (the weekly one puts title and cover in sibling `div`s), and the link
 *  identifies the series whatever surrounds it. */
function coverOf(scope: Element, container: Element, href: string): Element | null {
  const own = container.querySelector("img");
  if (own) return own;
  for (const link of Array.from(scope.querySelectorAll(COVER_LINK))) {
    const img = link.getAttribute("href") === href ? link.querySelector("img") : null;
    if (img) return img;
  }
  return null;
}

/** One card per title hook under `scope`, in document order, de-duplicated by
 *  URL (the hero novel is usually also first in the list beside it). `extra`
 *  adds what only one rail renders — a subtitle, badges. */
function readCards(
  scope: Element,
  baseUrl: string,
  extra?: (container: Element) => Partial<NovelCard>,
): NovelCard[] {
  const cards: NovelCard[] = [];
  const seen = new Set<string>();
  for (const source of Array.from(scope.querySelectorAll(TITLE_SOURCE))) {
    const href = titleSourceUrl(source);
    if (!isSeriesUrl(href)) continue;
    const url = absoluteUrl(href, baseUrl);
    if (seen.has(url)) continue;
    const title = sanitizeText(source.textContent);
    if (!title) continue;
    seen.add(url);
    const container = source.closest("article, li") ?? source.parentElement ?? source;
    const card: NovelCard = {
      url,
      title,
      coverUrl: pickCardCover(coverOf(scope, container, href), baseUrl),
    };
    const rating = ratingOf(container);
    if (rating) card.badges = [`★ ${rating}`];
    cards.push({ ...card, ...extra?.(container) });
  }
  return cards;
}

/** The rating the theme renders beside a card (`8.5`, or `8.5/10`), from whichever
 *  element carries a `rating` class (each rail names its own). */
function ratingOf(container: Element): string | undefined {
  const el = container.querySelector("[class*='rating']");
  const m = sanitizeText(el?.textContent).match(/\d+(?:\.\d+)?/);
  return m ? m[0] : undefined;
}

// ── home-page parsing ───────────────────────────────────────────────────────

export function parseHomeSections(doc: Document, baseUrl: string, host: SourceHost): SourceSection[] {
  // Every `section` that directly holds novel cards, in document order. The
  // community blocks (donors, translator leaderboards) are sections too, but
  // carry no series title hook, so they yield no cards and drop out.
  const sections: SourceSection[] = [];
  const usedIds = new Set<string>();
  for (const el of Array.from(doc.querySelectorAll("section"))) {
    // A section around other sections must not repeat their cards.
    if (el.querySelector(TITLE_SOURCE)?.closest("section") !== el) continue;
    const cards = readCards(el, baseUrl, (container) => {
      // Update rows list their latest chapters; the newest is the subtitle.
      const latest = sanitizeText(container.querySelector(".kol-ledger__chapter-num")?.textContent);
      return latest ? { subtitle: latest } : {};
    });
    if (cards.length === 0) continue;
    const viewMoreHref = el.querySelector("a.kol-home-show-all-link")?.getAttribute("href") || "";
    sections.push({
      id: uniqueSectionId(sectionIdFor(el), usedIds),
      title:
        sanitizeText(el.querySelector("h1, h2")?.textContent) ||
        sanitizeText(el.getAttribute("aria-label")) ||
        strings(host.locale)("trendingFallback"),
      cards,
      viewMoreUrl: viewMoreHref ? absoluteUrl(viewMoreHref, baseUrl) : undefined,
    });
  }
  return sections;
}

/** Collapse a heading into a stable, printable id fragment: keep letters
 *  and digits of ANY script (these headings are Arabic) and turn every run
 *  of anything else into one dash. */
function slugify(text: string): string {
  return text
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

/** A section's `id`, derived from WHAT THE SECTION IS rather than from
 *  where it happened to land in the list.
 *
 *  `SourceSection.id` is contracted to be a stable identifier useful for
 *  caching (see @riwaq/extension-api). A document-order `home-${idx}`
 *  reindexes every section below any row that happened to render no cards
 *  on a given run, so yesterday's `home-2` is today's `home-1` and every
 *  cache keyed on it is silently wrong. extensions/cenele abandoned exactly
 *  this scheme for exactly this reason.
 *
 *  A rail names itself in one of three places, tried in this order: a
 *  modifier class (`kol-home-updates`), a `data-home-section` attribute
 *  (`rising-novels`), or the id of its heading
 *  (`kol-home-sidebar-newly_added`). A rail with none of them falls back to
 *  a slug of its heading. */
function sectionIdFor(el: Element): string {
  for (const cls of Array.from(el.classList)) {
    const m = cls.match(/^kol-home-([a-z0-9-]+)$/);
    if (m && m[1] !== "section") return m[1];
  }
  const named =
    el.getAttribute("data-home-section") ||
    (el.getAttribute("aria-labelledby") ?? "").match(/^kol-home-sidebar-(.+)$/)?.[1];
  return slugify(named || sanitizeText(el.querySelector("h1, h2")?.textContent)) || "section";
}

/** Two sections could in principle derive the same key. Ids must stay
 *  distinct within one response, so a collision gets a numeric suffix —
 *  deterministic, and only ever affecting the duplicate. */
function uniqueSectionId(base: string, used: Set<string>): string {
  let id = base;
  let n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}

// ── search-page parsing ─────────────────────────────────────────────────────
//
// `GET /?s=<q>` renders 20 matches a page; later pages are `/page/<N>/?s=<q>`.
// (The previous theme answered both pagination forms with HTTP 500; this one
// serves them — verified live 2026-10-25.)

export function parseSearchResults(
  doc: Document,
  baseUrl: string,
  query: string,
  page: number,
): SourceSearchResult {
  const cards: NovelCard[] = [];
  for (const item of Array.from(doc.querySelectorAll(".kol-search article"))) {
    const [card] = readCards(item, baseUrl, (container) => {
      const excerpt = sanitizeText(container.querySelector(".kol-series-archive__excerpt")?.textContent);
      const genres = Array.from(container.querySelectorAll(".kol-series-archive__genres bdi"))
        .map((g) => sanitizeText(g.textContent))
        .filter((g) => g.length > 0);
      return {
        subtitle: excerpt || undefined,
        badges: genres.length > 0 ? genres : undefined,
      };
    });
    if (card) cards.push(card);
  }

  const hasMore = doc.querySelector(".kol-search a[rel='next']") !== null;
  return { cards, hasMore, query, page };
}

// ── novel-page parsing ──────────────────────────────────────────────────────

/** What a novel page hands over for loading its chapter lists. The theme
 *  ships no chapter rows in the page itself: each volume is an empty
 *  `<details>` that fills itself from `admin-ajax.php` when opened, keyed by
 *  the series id, the volume's own name, and a nonce printed on the page. */
export interface ChapterIndex {
  seriesId: string;
  nonce: string;
  ajaxUrl: string;
  /** Oldest first — the page lists them newest first. */
  volumes: { key: string; title: string; count: number }[];
}

/** The page's "كل الفصول" entry: every chapter of every other volume over
 *  again. Kept only if a page lists nothing else. */
const ALL_CHAPTERS_KEY = "__kol_all__";

export function parseChapterIndex(doc: Document, baseUrl: string): ChapterIndex | null {
  const root = doc.querySelector("[data-kol-chapter-index]");
  if (!root) return null;
  const seriesId = root.getAttribute("data-kol-series-id") || "";
  const nonce = root.getAttribute("data-kol-volume-nonce") || "";
  if (!seriesId || !nonce) return null;
  const listed = Array.from(root.querySelectorAll("[data-kol-chapter-volume]")).map((v) => ({
    // The empty string is a real key: it names the "no volume" bucket.
    key: v.getAttribute("data-kol-chapter-volume") ?? "",
    title: sanitizeText(v.querySelector(".kol-series-editorial__volume-title")?.textContent),
    count: parseCount(v.querySelector(".kol-series-editorial__volume-count")?.textContent),
  }));
  const real = listed.filter((v) => v.key !== ALL_CHAPTERS_KEY);
  const volumes = real.length > 0 ? real : listed;
  return {
    seriesId,
    nonce,
    ajaxUrl: absoluteUrl(root.getAttribute("data-kol-volume-url") || "/wp-admin/admin-ajax.php", baseUrl),
    volumes: volumes.reverse(),
  };
}

/** "2٬756 فصل" → 2756. The theme prints counts with the Arabic thousands
 *  separator, and may print Arabic-Indic digits. One and two are words with no
 *  digit in them: "فصل واحد" and "فصلان". */
function parseCount(text: string | null | undefined): number {
  const digits = (text ?? "")
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/\D/g, "");
  if (digits) return parseInt(digits, 10);
  if (/واحد/.test(text ?? "")) return 1;
  return /فصل(?:ان|ين)/.test(text ?? "") ? 2 : 0;
}

export function parseNovelPage(
  doc: Document,
  baseUrl: string,
  pageUrl: string,
  host: SourceHost,
): SourceNovel {
  const page = doc.querySelector(".kol-series-editorial") ?? doc;

  // Never a literal "Untitled": either a real title, or this function
  // refuses outright (see the guard below). A locale-frozen literal must
  // never get baked into the novel's persisted data.
  const title = sanitizeText(page.querySelector("h1.kol-series-dossier__title, h1[itemprop='name']")?.textContent);

  // A page that yields no title at all — a layout change, an anti-bot
  // interstitial or an error page served with HTTP 200, a redirect that
  // landed somewhere else — must not silently produce a structurally
  // valid but empty SourceNovel that imports as a book with no title and no
  // chapters. Refuse loudly instead, naming the page. Deliberately NOT
  // extended to "no volumes": a real novel with no chapters published yet
  // is a thing this site can legitimately serve.
  if (!title) {
    throw new Error(
      `kolnovel: couldn't find a novel title on ${pageUrl} (h1.kol-series-dossier__title is ` +
        "missing or empty) — the layout may have changed, or this page was blocked/errored " +
        "despite an HTTP 200.",
    );
  }

  // Definition-list rows under the cover: chapters, views, library count,
  // year. The status row is the novel's `status`, and a "—" means no value.
  const meta: SourceNovelMeta[] = [];
  for (const row of Array.from(page.querySelectorAll(".kol-series-editorial__quick-facts > div"))) {
    if (row.classList.contains("kol-series-dossier__ledger-status")) continue;
    const label = sanitizeText(row.querySelector("dt")?.textContent);
    const value = sanitizeText(row.querySelector("dd")?.textContent);
    if (label && value && value !== "—") meta.push({ label, value });
  }
  const texts = (selector: string) => [
    ...new Set(
      Array.from(page.querySelectorAll(selector))
        .map((el) => sanitizeText(el.textContent))
        .filter((s) => s.length > 0),
    ),
  ];
  const translators = texts(".kol-series-translators__item");
  if (translators.length > 0) {
    meta.push({
      label: sanitizeText(page.querySelector(".kol-series-translators__name")?.textContent) || "المترجمون",
      value: translators.join("، "),
    });
  }

  const descEl = page.querySelector(".kol-series-dossier__prose, [itemprop='description']");
  const index = parseChapterIndex(doc, baseUrl);

  return {
    title,
    // Empty (not "Unknown author") when the page prints no byline, so the
    // host's own display-time fallback can localize it.
    author: texts(".kol-series-dossier__byline a").join("، "),
    originalTitle: sanitizeText(page.querySelector(".kol-series-dossier__alt-title")?.textContent) || undefined,
    language: "ar",
    direction: "rtl",
    coverUrl: pickImageSrc(page.querySelector(".kol-series-dossier__cover img"), baseUrl),
    description: descEl ? extractDescriptionText(descEl) || undefined : undefined,
    tags: texts(".kol-series-dossier__genres a"),
    status: sanitizeText(page.querySelector(".kol-series-dossier__ledger-status dd")?.textContent) || undefined,
    meta,
    volumes: (index?.volumes ?? []).map<SourceVolume>((v, i) => ({
      id: i + 1,
      title: v.title || strings(host.locale)("volumeFallback", { n: i + 1 }),
      chapters: [],
      chapterCount: v.count,
      key: v.key,
    })),
  };
}

/** One chapter row of a volume listing, before numbering. */
export interface ChapterRow {
  url: string;
  title: string;
}

/** One page of a volume's chapter rows, as the `kol_series_volume_chapters`
 *  action returns them (`data.html`: a run of `<li>`s), newest first like the
 *  page. Rows still under a release countdown are skipped: they name a
 *  chapter that is not readable yet. */
export function parseVolumeChapterRows(doc: Document, baseUrl: string): ChapterRow[] {
  const out: ChapterRow[] = [];
  for (const row of Array.from(doc.querySelectorAll("li[data-chapter-id]"))) {
    if (row.querySelector("[data-kol-countdown-end], .chapter-countdown")) continue;
    const href = row.querySelector("a[href]")?.getAttribute("href") || "";
    if (!href) continue;
    const number = sanitizeText(row.querySelector("[data-kol-chapter-number]")?.getAttribute("data-kol-chapter-number"));
    const name = sanitizeText(row.querySelector("[data-kol-chapter-title]")?.textContent);
    // The number is free text on the site: usually digits, but special
    // chapters carry things like "---" or "1INFO1". Only a real number
    // becomes a "الفصل N" prefix; otherwise the name stands alone.
    const numeric = /^\d+(?:\.\d+)?$/.test(number) ? number : "";
    const title = numeric ? (name ? `الفصل ${numeric} - ${name}` : `الفصل ${numeric}`) : name || number;
    out.push({ url: absoluteUrl(href, baseUrl), title });
  }
  return out;
}

/** A volume's rows, oldest first, as chapters numbered from `startId`. The
 *  no-title fallback names the chapter by the id it actually gets. */
export function numberChapters(rows: ChapterRow[], startId: number, host: SourceHost): SourceChapter[] {
  return rows.map((r, i) => ({
    id: startId + i,
    title: sanitizeChapterTitle(r.title, startId + i, host),
    url: r.url,
    lines: [],
  }));
}

// ── helpers ─────────────────────────────────────────────────────────────────

function sanitizeChapterTitle(raw: string, fallbackId: number, host: SourceHost): string {
  const collapsed = sanitizeText(raw);
  const safe = collapsed.replace(/[\\/:*?"<>|]+/g, "").trim();
  const truncated = safe.length > 100 ? safe.slice(0, 100).trim() : safe;
  // Rare technical fallback (a scraped chapter with no usable title text) —
  // same pattern as the volume-title fallback above: synthesized directly
  // via `strings(host.locale)` since this becomes the persisted chapter
  // title (data), not something translated at a single display site.
  return (
    truncated ||
    strings(host.locale)("chapterNoTitleFallback", { n: fallbackId })
  );
}

/** Narrowest cover a library card still draws sharply. */
const CARD_COVER_WIDTH = 180;

/** A card's cover from its `srcset`: the smallest size at least
 *  CARD_COVER_WIDTH wide, else the largest there is. Several rails put a 90px
 *  thumbnail in `src`, which is a blur at card size. */
function pickCardCover(img: Element | null, baseUrl: string): string | undefined {
  const sizes = Array.from((img?.getAttribute("srcset") ?? "").matchAll(/(\S+)\s+(\d+)w/g))
    .map((m) => ({ url: m[1], width: Number(m[2]) }))
    .sort((a, b) => a.width - b.width);
  const best = sizes.find((s) => s.width >= CARD_COVER_WIDTH) ?? sizes[sizes.length - 1];
  return best ? absoluteUrl(best.url, baseUrl) : pickImageSrc(img, baseUrl);
}

function pickImageSrc(img: Element | null, baseUrl: string): string | undefined {
  if (!img) return undefined;
  const src =
    img.getAttribute("src") ||
    img.getAttribute("data-src") ||
    img.getAttribute("data-lazy-src") ||
    "";
  if (!src) return undefined;
  try {
    return new URL(src, baseUrl).toString();
  } catch {
    return src;
  }
}

function extractDescriptionText(el: Element): string {
  // Strip injected ad blocks (e.g., `code-block`, `<script>` wrappers) and
  // the donation widget the theme appends to every synopsis (`.shola-widget`:
  // a progress bar and a donor leaderboard) so the description doesn't read
  // like prose glued to page furniture.
  // Cloning lets us mutate without disturbing the parsed DOM.
  const clone = el.cloneNode(true) as Element;
  clone
    .querySelectorAll("script, style, .code-block, .ai-viewports, .shola-widget")
    .forEach((n) => n.remove());
  const text = (clone.textContent || "").replace(/\s+/g, " ").trim();
  // Many KolNovel pages prepend a few hundred chars; cap so a host UI's
  // description card doesn't grow unbounded — full text is still
  // available in the imported book's content.
  return text.length > 1200 ? text.slice(0, 1200).trim() + "…" : text;
}

// ── chapter-body extraction (static HTML) ───────────────────────────────────
//
// KolNovel chapter pages carry rotating per-load hex class names that mark
// decoy paragraphs (duplicated text + a "read us only at kolnovel.com" ad
// string); the discovery + filtering below handle them. On chapters served
// through the current theme the body is already clean, so the decoy filter
// is simply a no-op there — but the selectors and stripping stay in place
// since the same theme still emits the decoy markup on some chapter
// templates.

const IGNORED_PATTERNS = [
  "*إقرأ* رواياتنا* فقط* على* مو*قع م*لوك الرو*ايات ko*lno*vel ko*lno*vel. com",
];
const IGNORED_REGEXES = IGNORED_PATTERNS.map(toIgnoreRegex);

function toIgnoreRegex(pattern: string): RegExp {
  const trimmed = pattern.replace(/^\*+|\*+$/g, "");
  const escaped = trimmed.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const withWildcards = escaped.replace(/\*/g, ".*?");
  return new RegExp(`\\s*\\*?\\s*${withWildcards}\\s*\\*?\\s*`, "gi");
}

function extractHiddenClassesFromCss(cssText: string): Set<string> {
  const out = new Set<string>();
  const ruleRegex = /([^{}]+)\{([^{}]+)\}/g;
  let m: RegExpExecArray | null;
  while ((m = ruleRegex.exec(cssText)) !== null) {
    const selectors = m[1];
    const body = m[2].toLowerCase();
    if (
      !body.includes("0.1px") ||
      !body.includes("-99999px") ||
      !/opacity\s*:\s*0\b/.test(body)
    ) {
      continue;
    }
    const classMatches = selectors.match(/\.([a-f0-9]{20,})/g) || [];
    for (const c of classMatches) out.add(c.slice(1));
  }
  return out;
}

export function collectHiddenClasses(doc: Document): Set<string> {
  const out = new Set<string>();
  for (const styleEl of Array.from(doc.querySelectorAll("style"))) {
    const css = styleEl.textContent || "";
    if (!css) continue;
    for (const c of extractHiddenClassesFromCss(css)) out.add(c);
  }
  return out;
}

function hasHiddenClass(p: Element, hidden: Set<string>): boolean {
  if (hidden.size === 0) return false;
  const cls = (p.getAttribute("class") || "").trim();
  if (!cls) return false;
  for (const c of cls.split(/\s+/)) {
    if (hidden.has(c)) return true;
  }
  return false;
}

function isDecorativeImage(img: HTMLImageElement): boolean {
  const cls = (img.getAttribute("class") || "").toLowerCase();
  if (cls.includes("wp-post-image")) return true;
  if (cls.includes("attachment-post-thumbnail")) return true;
  if (cls.includes("avatar")) return true;
  if (cls.includes("emoji")) return true;
  const src = (img.getAttribute("src") || "").toLowerCase();
  if (src.includes("/ads/") || src.includes("doubleclick")) return true;
  return false;
}

function absoluteImageSrc(img: HTMLImageElement, baseUrl: string): string | null {
  const raw =
    img.getAttribute("src") ||
    img.getAttribute("data-src") ||
    img.getAttribute("data-lazy-src");
  if (!raw) return null;
  try {
    return new URL(raw, baseUrl).toString();
  } catch {
    return null;
  }
}

function isHiddenInline(p: Element): boolean {
  const style = (p.getAttribute("style") || "").toLowerCase();
  if (!style) return false;
  return (
    style.includes("0.1px") &&
    style.includes("position") &&
    style.includes("fixed") &&
    style.includes("opacity") &&
    style.includes("text-indent")
  );
}

/** A paragraph's own text. Nested `<p>`s are removed first: some chapters
 *  ship unclosed `<p>` tags (`<p>` + newline + `<p>text</p>`). A spec HTML
 *  parser closes the open one at the next `<p>`, but not every parser does
 *  (happy-dom nests them), and a nested paragraph would repeat the whole
 *  rest of the chapter inside this one. Each nested `<p>` is visited on its
 *  own by `parseChapterContent` anyway. */
function paragraphText(p: Element): string {
  const clone = p.cloneNode(true) as Element;
  clone.querySelectorAll("script, noscript, style, p").forEach((n) => n.remove());
  return (clone.textContent || "").replace(/\s+/g, " ").trim();
}

function stripIgnored(line: string): string {
  let out = line;
  for (const r of IGNORED_REGEXES) out = out.replace(r, " ");
  return out.replace(/\s+/g, " ").trim();
}

/** Parse a KolNovel chapter page's body into SourceLines (text + image).
 *  Root preference: `#kol_content` (older theme markup), `.epcontent`
 *  (current markup), then `.entry-content`, then body. `baseUrl` absolutizes
 *  relative image srcs. Drops decoy paragraphs (rotating hidden hex classes
 *  / inline hide style), strips the ad string, and dedups repeated
 *  text/images ADJACENTLY ONLY — see the comment at the dedup site. Used both as the primary read (most chapters) and, when it
 *  yields nothing, as the signal that a chapter is PDF-only — see
 *  `getChapterContent` in index.ts. */
export function parseChapterContent(doc: Document, baseUrl: string): SourceLine[] {
  const hiddenClasses = collectHiddenClasses(doc);
  const root =
    doc.querySelector("#kol_content") ||
    doc.querySelector(".epcontent") ||
    doc.querySelector(".entry-content") ||
    doc.body;

  const items = root.querySelectorAll("p, img");
  const lines: SourceLine[] = [];
  // Dedup against the immediately-preceding line of the SAME TYPE only —
  // NOT "seen anywhere in the chapter", which is what this used to do.
  //
  // What this catches: the site rendering the exact same <p>/<img> twice
  // in a row (a copy-paste artifact in its markup), which the committed
  // chapter.html fixture reproduces.
  //
  // What it deliberately does NOT catch, and why: a chapter can
  // legitimately repeat a short line — a one-word paragraph, an
  // interjection — several times at unrelated points in the narrative. A
  // whole-chapter Set collapsed those into one, silently dropping real
  // prose. That is not a hypothetical here: extensions/cenele hit exactly
  // this on a live capture (three unrelated one-word paragraphs, all
  // identical, two of them deleted from the imported book) and its README
  // records it. Silently deleting a reader's book is strictly worse than
  // leaving a harmless visible duplicate line in it. No loss is
  // demonstrated in kolnovel's own live capture (chapter-live.html: 163
  // kept paragraphs, 163 distinct, so both strategies produce the same
  // output there) — this is the known-good fix ported before the site
  // hands us the case, not after.
  //
  // KNOWN LIMITATION this trade-off accepts, identical to cenele's:
  // lastText/lastImage are tracked independently per element type, so
  // "adjacent" means adjacent within that type's own sub-sequence, not in
  // raw document order. A duplicated MULTI-ELEMENT RUN (<p>A</p><img>X
  // </img><p>B</p> immediately repeated) is not caught as a whole — the
  // repeated <p>s survive as visible duplicates (the accepted trade-off)
  // but the repeated <img> is deduped away even though real content sits
  // between the two occurrences. Never observed live; recorded rather
  // than designed around speculatively.
  let lastText: string | null = null;
  let lastImage: string | null = null;
  for (const el of Array.from(items)) {
    if (el.tagName === "IMG") {
      const img = el as HTMLImageElement;
      if (isDecorativeImage(img)) continue;
      const src = absoluteImageSrc(img, baseUrl);
      if (!src) continue;
      if (src === lastImage) continue;
      lastImage = src;
      lines.push({ type: "image", content: src });
      continue;
    }
    const p = el;
    if (hasHiddenClass(p, hiddenClasses)) continue;
    if (isHiddenInline(p)) continue;
    const rawText = paragraphText(p);
    if (rawText.length === 0) continue;
    const text = stripIgnored(rawText);
    if (text.length === 0) continue;
    if (text === lastText) continue;
    lastText = text;
    lines.push({ type: "text", content: text });
  }
  return lines;
}
