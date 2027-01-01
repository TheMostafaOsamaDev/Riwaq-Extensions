// Checks every extension against its live site and prints a summary, with the
// error and the endpoint for whatever does not work.
//
//   pnpm health                    every extension
//   pnpm health kolnovel azora     only these
//   pnpm health --json             machine-readable
//
// Each extension is driven the way a reader would use it: home page, a search
// for a title the home page just listed, a novel, its chapter list, and the
// text or page images of one chapter. An empty answer counts as a failure:
// when a site changes its layout, a parser rarely throws, it finds nothing.
//
// Exits 1 when any extension fails. Warnings and Cloudflare browser checks do
// not fail the run: the desktop app passes those checks in a webview, which
// curl cannot do, so such a site is reported as not checked.
//
// Not part of `pnpm test` or CI: it depends on what the sites serve right now.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import type { NovelCard, Source, SourceChapter, SourceHost, SourceNovel } from "@riwaq/extension-api";
import { createLiveHost, type LiveHost, type LiveRequest } from "./live-host";

const EXTENSIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "extensions");

/** Extensions checked at once. Each has its own site, so this loads this
 *  machine, not any one site. */
const CONCURRENCY = 6;
/** Ceiling on one extension, so one dead site cannot hold up the run. */
const EXTENSION_TIMEOUT_MS = 50_000;
const REQUEST_TIMEOUT_SEC = 20;
/** Novels tried before giving up on finding a readable chapter: the first one
 *  listed may have no chapters yet, or only paid ones. */
const MAX_NOVELS = 3;
/** A chapter list longer than this is left alone while another novel is left
 *  to try: some sites hand it out in small pages, which takes half a minute
 *  and tests nothing a short list does not. */
const LONG_LIST = 400;

export const STEPS = ["home", "search", "novel", "chapters", "content"] as const;
export type Step = (typeof STEPS)[number];
/** `blocked`: a Cloudflare browser check. `skip`: an earlier step left nothing to try. */
export type Status = "ok" | "warn" | "fail" | "blocked" | "skip";

export interface StepResult {
  step: Step;
  status: Status;
  detail: string;
  /** The request a failure is about, `GET <url> → 403`. */
  endpoint?: string;
}

export interface Report {
  id: string;
  ms: number;
  results: StepResult[];
}

/** What the checks need from the network; a fake one in tests. */
export type Live = Pick<LiveHost, "host" | "request" | "requests">;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

/** The request behind a failure: the last one the site refused, else the last
 *  one that got no answer, else the last one sent. */
function describeEndpoint(requests: LiveRequest[]): string | undefined {
  const r =
    requests.filter((x) => x.status !== undefined && x.status >= 400).at(-1) ??
    requests.filter((x) => x.status === undefined).at(-1) ??
    requests.at(-1);
  return r && `${r.method} ${r.url} → ${r.status ?? "no response"}`;
}

/** Cards without a cover, as a sentence, or "" when all have one. */
function missingCovers(cards: NovelCard[]): string {
  const n = cards.filter((c) => !c.coverUrl).length;
  return n === 0 ? "" : `${n} of ${cards.length} cards have no cover`;
}

/** Runs the steps in order, adding each to `results` as it finishes, so a
 *  caller that stops waiting still has the ones that did. */
export async function checkSource(source: Source, live: Live, results: StepResult[] = []): Promise<StepResult[]> {
  /** Runs one step. `run` returns what it saw, or throws; `warn` adds a
   *  problem that does not stop the extension from being usable. */
  async function step(name: Step, run: (warn: (problem: string) => void) => Promise<string>): Promise<void> {
    const from = live.requests.length;
    const warnings: string[] = [];
    try {
      const detail = await run((w) => warnings.push(w));
      results.push({
        step: name,
        status: warnings.length > 0 ? "warn" : "ok",
        detail: [...warnings, detail].join("; "),
      });
    } catch (e) {
      const sent = live.requests.slice(from);
      results.push({
        step: name,
        status: sent.some((r) => r.challenged) ? "blocked" : "fail",
        detail: message(e),
        endpoint: describeEndpoint(sent),
      });
    }
  }
  const skip = (name: Step, detail: string) => results.push({ step: name, status: "skip", detail });

  async function checkImage(what: string, url: string, headers?: Record<string, string>): Promise<void> {
    const r = await live.request(url, { headers });
    const type = r.headers["content-type"] ?? "";
    if (r.status !== 200 || !type.startsWith("image/")) {
      throw new Error(`${what} does not load: ${r.status} ${type || "(no content-type)"} for ${url}`);
    }
  }

  let cards: NovelCard[] = [];
  let firstSection: NovelCard[] = [];
  await step("home", async (warn) => {
    const sections = await source.getHomeSections();
    cards = sections.flatMap((s) => s.cards);
    firstSection = sections[0]?.cards ?? [];
    if (cards.length === 0) throw new Error(`the home page lists no novels (${sections.length} sections)`);
    for (const s of sections) {
      if (s.cards.length > 0 && s.cards.every((c) => !c.coverUrl)) {
        throw new Error(`section "${s.title}" has no covers at all (${s.cards.length} cards)`);
      }
      const missing = missingCovers(s.cards);
      if (missing) warn(`section "${s.title}": ${missing}`);
    }
    const cover = cards.find((c) => c.coverUrl)?.coverUrl;
    if (cover) await checkImage("a cover", cover);
    return `${sections.length} sections, ${cards.length} novels`;
  });

  // A title the site itself just listed must be findable. Without one there is
  // no query that is known to have an answer.
  if (cards.length === 0) {
    skip("search", "no title to search for");
  } else {
    await step("search", async (warn) => {
      // A search may not match punctuation in a full title, so a miss is
      // tried again with the title's longest word.
      const title = cards[0].title;
      const longest = (title.match(/[\p{L}\p{N}]+/gu) ?? []).sort((a, b) => b.length - a.length)[0];
      const queries = [...new Set([title, longest ?? title])];
      for (const query of queries) {
        const found = (await source.search(query, 1)).cards;
        if (found.length === 0) continue;
        if (found.every((c) => !c.coverUrl)) throw new Error(`"${query}" finds ${found.length} novels, none with a cover`);
        const missing = missingCovers(found);
        if (missing) warn(missing);
        return `"${query}" finds ${found.length}`;
      }
      throw new Error(`no results for ${queries.map((q) => `"${q}"`).join(" or ")}, which the home page lists`);
    });
  }

  if (cards.length === 0) {
    for (const s of ["novel", "chapters", "content"] as const) skip(s, "no novel to open");
    return results;
  }

  // One novel normally; the next ones only while no readable chapter is found.
  // The last card of a section rather than the first: a ranking opens with its
  // longest novels. Then one from the last section, which is another kind.
  const urls = [...new Set([firstSection.at(-1) ?? cards[0], cards.at(-1)!, ...cards].map((c) => c.url))].slice(
    0,
    MAX_NOVELS,
  );
  let novel: SourceNovel | undefined;
  let url = "";
  let chapters: SourceChapter[] = [];
  let listError: { e: unknown; from: number } | undefined;
  await step("novel", async (warn) => {
    for (url of urls) {
      novel = await source.getNovel(url);
      if (!novel.title) throw new Error(`${url} has no title`);
      chapters = novel.volumes.flatMap((v) => v.chapters);
      const lazy = novel.volumes
        .filter((v) => v.chapters.length === 0 && v.chapterCount !== 0)
        .sort((a, b) => (a.chapterCount ?? 0) - (b.chapterCount ?? 0))[0];
      if (chapters.length === 0 && lazy && source.getVolumeChapters) {
        if ((lazy.chapterCount ?? 0) > LONG_LIST && url !== urls.at(-1)) continue;
        const from = live.requests.length;
        try {
          chapters = await source.getVolumeChapters(url, lazy);
        } catch (e) {
          listError = { e, from };
        }
      }
      if (listError || chapters.some((c) => !c.lock)) break;
    }
    if (!novel!.coverUrl) warn(`no cover on ${url}`);
    return `"${novel!.title}"`;
  });

  if (!novel) {
    for (const s of ["chapters", "content"] as const) skip(s, "no novel to open");
    return results;
  }

  const open = chapters.find((c) => !c.lock);
  if (listError) {
    const sent = live.requests.slice(listError.from);
    results.push({
      step: "chapters",
      status: sent.some((r) => r.challenged) ? "blocked" : "fail",
      detail: message(listError.e),
      endpoint: describeEndpoint(sent),
    });
  } else {
    await step("chapters", async (warn) => {
      if (chapters.length === 0) throw new Error(`no chapters on any of ${urls.length} novels, last ${url}`);
      if (!open) warn("every chapter is locked");
      if (source.searchChapters && open) await source.searchChapters(url, open.title);
      return `${chapters.length} chapters`;
    });
  }

  if (!open) {
    skip("content", "no readable chapter");
    return results;
  }
  await step("content", async () => {
    if (source.getChapterPages) {
      const { pages } = await source.getChapterPages(open);
      if (pages.length === 0) throw new Error(`${open.url} has no pages`);
      await checkImage("the first page", pages[0].url, pages[0].headers);
      return `${pages.length} pages`;
    }
    const lines = await source.getChapterContent(open);
    const chars = lines.reduce((n, l) => n + (l.type === "text" ? l.content.length : 0), 0);
    if (lines.length === 0) throw new Error(`${open.url} has no text`);
    return `${lines.length} lines, ${chars} characters`;
  });
  return results;
}

/** An extension's own verdict: its worst step. */
export function verdict(results: StepResult[]): Status {
  for (const s of ["fail", "blocked", "warn"] as const) if (results.some((r) => r.status === s)) return s;
  return "ok";
}

const MARK: Record<Status, string> = { ok: "ok", warn: "warn", fail: "FAIL", blocked: "blocked", skip: "-" };

export function formatSummary(reports: Report[]): string {
  const idWidth = Math.max("extension".length, ...reports.map((r) => r.id.length)) + 2;
  const line = (id: string, cells: string[], time: string) =>
    (id.padEnd(idWidth) + cells.map((c) => c.padEnd(10)).join("") + time).trimEnd();
  const out = [line("extension", [...STEPS], "time")];
  for (const r of reports) {
    const cells = STEPS.map((s) => MARK[r.results.find((x) => x.step === s)?.status ?? "skip"]);
    out.push(line(r.id, cells, `${(r.ms / 1000).toFixed(1)}s`));
  }

  const section = (title: string, status: Status) => {
    const rows = reports.flatMap((r) => r.results.filter((x) => x.status === status).map((x) => ({ id: r.id, ...x })));
    if (rows.length === 0) return;
    out.push("", title);
    for (const x of rows) {
      out.push(`  ${x.id} ${x.step}: ${x.detail}`);
      if (x.endpoint) out.push(`      ${x.endpoint}`);
    }
  };
  section("Not working:", "fail");
  section("Not checked (Cloudflare browser check; try these in the desktop app):", "blocked");
  section("Warnings:", "warn");

  const count = (s: Status) => reports.filter((r) => verdict(r.results) === s).length;
  out.push(
    "",
    `${reports.length} extensions: ${count("ok")} ok, ${count("warn")} with warnings, ` +
      `${count("fail")} failing, ${count("blocked")} not checked`,
  );
  return out.join("\n");
}

/** Gives the extensions the one browser global they use. Scripts and styles in
 *  a parsed page stay inert, as in a real DOMParser; see probe.config.ts for
 *  what each setting prevents. */
function installDomParser(): void {
  const window = new Window({
    settings: {
      disableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      disableComputedStyleRendering: true,
      handleDisabledFileLoadingAsSuccess: true,
    },
  });
  // happy-dom loads an <iframe>'s page on parse, and with that disabled it
  // throws instead (sunovels' home page has two). No extension reads one, so
  // they are parsed under another name.
  class InertDomParser extends window.DOMParser {
    override parseFromString(html: string, type: Parameters<DOMParser["parseFromString"]>[1]) {
      return super.parseFromString(html.replace(/(<\/?)iframe\b/gi, "$1inert-iframe"), type);
    }
  }
  Object.assign(globalThis, { DOMParser: InertDomParser });
}

async function checkExtension(id: string): Promise<Report> {
  const started = Date.now();
  const manifest = JSON.parse(readFileSync(join(EXTENSIONS_DIR, id, "manifest.json"), "utf8")) as {
    requestsPerSecond?: number;
  };
  const abort = new AbortController();
  const live = createLiveHost({
    requestsPerSecond: manifest.requestsPerSecond,
    maxTimeSec: REQUEST_TIMEOUT_SEC,
    signal: abort.signal,
  });
  const host: SourceHost = {
    ...live.host,
    // Warnings go in the summary, not in between other extensions' lines.
    log() {},
    pdf: {
      // pdf.js is the app's. The extension has already downloaded the file and
      // checked that it is a PDF, which is the part a site can break.
      async extractChapter(bytes) {
        return [{ type: "text", content: `PDF, ${bytes.length} bytes` }];
      },
    },
  };

  const done: StepResult[] = [];
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<StepResult[]>((resolve) => {
    timer = setTimeout(() => {
      const endpoint = describeEndpoint(live.requests);
      const step = STEPS.find((s) => !done.some((r) => r.step === s)) ?? "content";
      // A copy: the aborted run still adds the errors it gets from here on.
      resolve([
        ...done,
        { step, status: "fail", detail: `not finished after ${EXTENSION_TIMEOUT_MS / 1000} s`, endpoint },
      ]);
      abort.abort();
    }, EXTENSION_TIMEOUT_MS);
  });
  const run = async (): Promise<StepResult[]> => {
    const mod = (await import(pathToFileURL(join(EXTENSIONS_DIR, id, "src", "index.ts")).href)) as {
      default: (host: SourceHost) => Source;
    };
    return checkSource(mod.default(host), live, done);
  };
  try {
    const results = await Promise.race([
      run().catch((e): StepResult[] => [{ step: "home", status: "fail", detail: message(e) }]),
      timeout,
    ]);
    return { id, ms: Date.now() - started, results };
  } finally {
    clearTimeout(timer);
    live.dispose();
  }
}

async function main(args: string[]): Promise<number> {
  const all = readdirSync(EXTENSIONS_DIR)
    .filter((id) => existsSync(join(EXTENSIONS_DIR, id, "manifest.json")))
    .sort();
  const json = args.includes("--json");
  const wanted = args.filter((a) => a !== "--json" && a !== "--");
  const unknown = wanted.filter((id) => !all.includes(id));
  if (unknown.length > 0) {
    console.error(`Unknown: ${unknown.join(", ")}\nExtensions: ${all.join(", ")}`);
    return 2;
  }
  const ids = wanted.length > 0 ? [...new Set(wanted)] : all;

  installDomParser();
  const reports = new Map<string, Report>();
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const report = await checkExtension(id);
      reports.set(id, report);
      // Progress on stderr, so `--json` output stays parseable.
      console.error(`  ${id}: ${MARK[verdict(report.results)]}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, ids.length) }, worker));

  const ordered = ids.map((id) => reports.get(id)!);
  console.log(json ? JSON.stringify(ordered, null, 2) : `\n${formatSummary(ordered)}`);
  return ordered.some((r) => verdict(r.results) === "fail") ? 1 : 0;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  // `exit`, not `exitCode`: a timed-out extension may still be waiting on a
  // retry timer, which would hold the process open.
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(message(e));
      process.exit(1);
    },
  );
}
