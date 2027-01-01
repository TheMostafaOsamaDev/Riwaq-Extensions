// Drives a real extension against its live site through a network-backed
// SourceHost, so "does this extension still work?" is answered by the site
// rather than by saved fixtures. Fixtures catch a parser regression; only
// this catches the site changing underneath us.
//
//   PROBE_ID=cenele pnpm probe
//   PROBE_ID=cenele PROBE_QUERY="سيد" pnpm probe
//
// The id goes in the environment, not on the command line: `pnpm probe`
// forwards its arguments to vitest, which reads them as test-file
// filters, so `pnpm probe cenele` silently runs nothing at all.
//
// To check every extension at once, use `pnpm health` instead.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, it } from "vitest";
import type { Source } from "@riwaq/extension-api";
import { createLiveHost } from "./live-host";

const ID = process.env.PROBE_ID ?? "cenele";
const QUERY = process.env.PROBE_QUERY ?? "سيد";

// A manifest `requestsPerSecond` caps how fast the app may hit the site, so
// the probe spaces its own requests the same way.
const manifestPath = join(__dirname, "..", "extensions", ID, "manifest.json");
const { requestsPerSecond } = existsSync(manifestPath)
  ? (JSON.parse(readFileSync(manifestPath, "utf8")) as { requestsPerSecond?: number })
  : {};
const live = createLiveHost({ requestsPerSecond });
afterAll(() => live.dispose());

it(`probes ${ID} against its live site`, { timeout: 300_000 }, async () => {
  // Every method below is try/caught so one failure doesn't stop the rest
  // from being probed — but that means nothing here throws on its own, and
  // an `it()` body that resolves without throwing is a vitest PASS
  // regardless of what the printed lines above it say. `failed` plus the
  // `finish()` check at every exit point is what makes the process exit
  // code (and vitest's own pass/fail) track the printed PASS/FAIL lines
  // instead of going green no matter what the site did.
  const failed: string[] = [];
  const pass = (l: string, d: string) => console.log(`  PASS  ${l} — ${d}`);
  const fail = (l: string, e: unknown) => {
    failed.push(l);
    console.log(`  FAIL  ${l} — ${(e instanceof Error ? e.message : String(e)).slice(0, 300)}`);
  };
  const finish = () => {
    if (failed.length > 0) {
      throw new Error(`${failed.length} method(s) failed: ${failed.join(", ")}`);
    }
  };

  const mod = await import(`../extensions/${ID}/src/index.ts`);
  const source: Source = mod.default(live.host);
  console.log(`\n=== ${ID} — live probe ===`);

  let novelUrl = "";
  try {
    const sections = await source.getHomeSections();
    pass("getHomeSections", `${sections.length} sections, ${sections.reduce((n, s) => n + s.cards.length, 0)} cards`);
    for (const s of sections) console.log(`        · ${s.title} (${s.cards.length})`);
    novelUrl = sections.flatMap((s) => s.cards)[0]?.url ?? "";
  } catch (e) {
    fail("getHomeSections", e);
  }

  try {
    const r = await source.search(QUERY, 1);
    pass("search", `${r.cards.length} cards, hasMore=${r.hasMore}`);
    if (!novelUrl) novelUrl = r.cards[0]?.url ?? "";
  } catch (e) {
    fail("search", e);
  }

  if (!novelUrl) {
    console.log("  SKIP  getNovel — no novel URL discovered");
    return finish();
  }
  console.log(`  ----  novel: ${novelUrl}`);

  let novel: Awaited<ReturnType<Source["getNovel"]>>;
  try {
    novel = await source.getNovel(novelUrl);
    pass(
      "getNovel",
      `"${novel.title}" author="${novel.author}" vols=${novel.volumes.length} ` +
        `tags=${novel.tags.length} meta=${novel.meta.length} cover=${novel.coverUrl ? "yes" : "no"}`,
    );
  } catch (e) {
    fail("getNovel", e);
    return finish();
  }

  let chapter = novel.volumes.flatMap((v) => v.chapters)[0];
  if (!chapter && source.getVolumeChapters) {
    try {
      const ch = await source.getVolumeChapters(novelUrl, novel.volumes[0]);
      pass("getVolumeChapters", `${ch.length} chapters`);
      chapter = ch[0];
    } catch (e) {
      fail("getVolumeChapters", e);
    }
  }

  if (!chapter) {
    console.log("  SKIP  getChapterContent — no chapter available");
  } else {
    try {
      const lines = await source.getChapterContent(chapter);
      const text = lines.filter((l) => l.type === "text");
      pass("getChapterContent", `${lines.length} lines, ${text.reduce((n, l) => n + l.content.length, 0)} chars`);
    } catch (e) {
      fail("getChapterContent", e);
    }
  }

  if (typeof source.getChapterPages === "function") {
    const open = novel.volumes.flatMap((v) => v.chapters).find((c) => !c.lock);
    if (!open) {
      console.log("  SKIP  getChapterPages — no unlocked chapter");
    } else {
      // One verdict, after the first page image has been fetched too: a
      // page list whose images don't load is a failed getChapterPages.
      try {
        const res = await source.getChapterPages(open);
        const first = res.pages[0];
        if (!first) throw new Error("no pages returned");
        const r = await live.request(first.url, { headers: first.headers });
        const type = r.headers["content-type"] ?? "";
        if (r.status !== 200 || !type.startsWith("image/")) {
          throw new Error(`${res.pages.length} pages, but pages[0] answered ${r.status} ${type || "(no content-type)"}`);
        }
        pass(
          "getChapterPages",
          `${res.pages.length} pages, expiresAt=${res.expiresAt === undefined ? "none" : new Date(res.expiresAt).toISOString()}; ` +
            `pages[0] ${r.status} ${type}, ${r.body.byteLength} bytes`,
        );
      } catch (e) {
        fail("getChapterPages", e);
      }
    }
  }

  // Optional, and stateful rather than a plain parse: cenele's
  // searchChapters depends on per-novel state (mangaId + a chapters
  // nonce) that only getNovel seeds, and throws its own "called before
  // getNovel" error if that state is missing. A fixture test can never
  // exercise that ordering dependency — only a live, sequential run like
  // this one calls getNovel and searchChapters in the same session.
  if (typeof source.searchChapters === "function") {
    try {
      const results = await source.searchChapters(novelUrl, QUERY);
      pass("searchChapters", `${results.length} chapters`);
    } catch (e) {
      fail("searchChapters", e);
    }
  } else {
    console.log("  SKIP  searchChapters — not implemented by this source");
  }

  finish();
});
