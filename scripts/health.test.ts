import { describe, expect, it } from "vitest";
import type { NovelCard, Source, SourceNovel } from "@riwaq/extension-api";
import { createTestHost } from "@riwaq/extension-api/testing";
import { checkSource, formatSummary, verdict, type Live } from "./health";
import type { LiveRequest } from "./live-host";

const card = (n: number, coverUrl: string | undefined = "https://s.test/c.jpg"): NovelCard => ({
  url: `https://s.test/n${n}`,
  title: `Novel ${n}`,
  coverUrl,
});
const novelWith = (chapters: number, lock = false): SourceNovel => ({
  title: "Novel",
  author: "",
  language: "ar",
  direction: "rtl",
  coverUrl: "https://s.test/c.jpg",
  tags: [],
  meta: [],
  volumes: [
    {
      id: 1,
      title: "1",
      chapters: Array.from({ length: chapters }, (_, i) => ({
        id: i + 1,
        title: `Chapter ${i + 1}`,
        url: `https://s.test/ch${i + 1}`,
        lines: [],
        ...(lock ? { lock: { reason: "paid" as const, openUrl: "https://s.test" } } : {}),
      })),
    },
  ],
});

const working: Source = {
  canHandle: () => true,
  getHomeSections: async () => [{ id: "a", title: "A", cards: [card(1), card(2)] }],
  search: async (query) => ({ cards: [card(1)], hasMore: false, query, page: 1 }),
  getNovel: async () => novelWith(2),
  getChapterContent: async () => [{ type: "text", content: "hello" }],
};

/** A network where every image loads, and `sent` is what has been requested. */
function liveWith(contentType = "image/jpeg", sent: LiveRequest[] = []): Live {
  return {
    host: createTestHost(),
    requests: sent,
    async request(url) {
      sent.push({ url, method: "GET", status: 200 });
      return { status: 200, headers: { "content-type": contentType }, body: Buffer.from("") };
    },
  };
}

const run = async (over: Partial<Source>, live = liveWith()) => {
  const results = await checkSource({ ...working, ...over }, live);
  return { results, statuses: results.map((r) => r.status), at: (step: string) => results.find((r) => r.step === step)! };
};

describe("checkSource", () => {
  it("passes a working source on all five steps", async () => {
    const { results, statuses } = await run({});
    expect(results.map((r) => r.step)).toEqual(["home", "search", "novel", "chapters", "content"]);
    expect(statuses).toEqual(["ok", "ok", "ok", "ok", "ok"]);
  });

  it("fails an empty home page and skips what depends on it", async () => {
    const { statuses, at } = await run({ getHomeSections: async () => [] });
    expect(statuses).toEqual(["fail", "skip", "skip", "skip", "skip"]);
    expect(at("home").detail).toContain("lists no novels");
  });

  it("fails a home section with no covers, and warns when only some are missing", async () => {
    const bare = { ...card(2), coverUrl: undefined };
    const none = await run({ getHomeSections: async () => [{ id: "a", title: "A", cards: [bare] }] });
    expect(none.at("home")).toMatchObject({ status: "fail", detail: 'section "A" has no covers at all (1 cards)' });
    expect(none.at("novel").status).toBe("ok"); // the rest is still checked
    const some = await run({ getHomeSections: async () => [{ id: "a", title: "A", cards: [card(1), bare] }] });
    expect(some.at("home")).toMatchObject({ status: "warn" });
    expect(some.at("home").detail).toContain("1 of 2 cards have no cover");
  });

  it("fails a cover that answers with something other than an image", async () => {
    const { at } = await run({}, liveWith("text/html"));
    expect(at("home").detail).toContain("a cover does not load: 200 text/html");
  });

  it("retries a search with the title's longest word, and fails when neither finds anything", async () => {
    const asked: string[] = [];
    const search = (hit: string) => async (query: string) => {
      asked.push(query);
      return { cards: query === hit ? [card(1)] : [], hasMore: false, query, page: 1 };
    };
    expect((await run({ search: search("Novel") })).at("search").status).toBe("ok");
    expect(asked).toEqual(["Novel 1", "Novel"]);
    expect((await run({ search: search("?") })).at("search")).toMatchObject({
      status: "fail",
      detail: 'no results for "Novel 1" or "Novel", which the home page lists',
    });
  });

  it("moves on to the next novel when one has no readable chapter", async () => {
    const getNovel = (first: SourceNovel) => async (url: string) => (url.endsWith("n2") ? first : novelWith(3));
    for (const first of [novelWith(0), novelWith(2, true)]) {
      const { at } = await run({ getNovel: getNovel(first) });
      expect(at("chapters")).toMatchObject({ status: "ok", detail: "3 chapters" });
    }
    const locked = await run({ getNovel: async () => novelWith(2, true) });
    expect([locked.at("chapters").status, locked.at("content").status]).toEqual(["warn", "skip"]);
    expect((await run({ getNovel: async () => novelWith(0) })).at("chapters").status).toBe("fail");
  });

  it("names the refused request, and tells a Cloudflare check from a failure", async () => {
    const sent: LiveRequest[] = [];
    const refuse = (challenged: boolean) => async () => {
      sent.push({ url: "https://s.test/api", method: "POST", status: 403, challenged });
      sent.push({ url: "https://s.test/other", method: "GET" });
      throw new Error("x: refused");
    };
    const failed = await run({ getChapterContent: refuse(false) }, liveWith("image/jpeg", sent));
    expect(failed.at("content")).toEqual({
      step: "content",
      status: "fail",
      detail: "x: refused",
      endpoint: "POST https://s.test/api → 403",
    });
    const blocked = await run({ getChapterContent: refuse(true) }, liveWith("image/jpeg", sent));
    expect(blocked.at("content").status).toBe("blocked");
  });
});

describe("formatSummary", () => {
  it("counts each extension by its worst step and prints the error with its endpoint", () => {
    const ok = { id: "good", ms: 1200, results: [{ step: "home" as const, status: "ok" as const, detail: "" }] };
    const bad = {
      id: "bad",
      ms: 10,
      results: [
        { step: "home" as const, status: "warn" as const, detail: "w" },
        { step: "search" as const, status: "fail" as const, detail: "boom", endpoint: "GET https://s.test → 500" },
      ],
    };
    expect(verdict(bad.results)).toBe("fail");
    const text = formatSummary([ok, bad]);
    expect(text).toContain("Not working:\n  bad search: boom\n      GET https://s.test → 500");
    expect(text).toContain("2 extensions: 1 ok, 0 with warnings, 1 failing, 0 not checked");
  });
});
