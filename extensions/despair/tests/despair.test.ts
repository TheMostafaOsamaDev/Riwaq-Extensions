import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createTestHost, type TestHostOptions } from "@riwaq/extension-api/testing";
import { SourceUrlError } from "@riwaq/extension-api";
import createSource, { ANON_KEY, contentToLines, foldText, parseUrl, workFilter, type WorkRow } from "../src/index";

const FIXTURES = join(fileURLToPath(import.meta.url), "..", "fixtures");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const works = JSON.parse(fixture("works.json")) as WorkRow[];
const reverend = works.find((w) => w.id === "reverend-insanity")!;

const NOVEL = "https://despair-world.com/series/novel/reverend-insanity-059676c";
const chapter = (n: number | string) => ({ id: 1, title: `الفصل ${n}`, url: `${NOVEL}/nch/${n}`, lines: [] });

const LOCK = "rpc/get_novel_chapter_lock_info";
const TEXT = "novel_chapters?select=content";
const REF = "novel_chapters?select=id,is_raw_pdf";

const host = (responses: Record<string, string> = {}, options: TestHostOptions = {}) =>
  createTestHost({
    ...options,
    responses: {
      // The first matching key wins, so overrides go ahead of the defaults…
      ...responses,
      "url_code=eq.059676c": JSON.stringify([reverend]),
      "novel_works?": JSON.stringify(works),
      "novel_chapters?select=chapter_number": fixture("chapters.json"),
      "chapter_folder_breaks?": fixture("breaks.json"),
      [REF]: '[{"id":"reverend-insanity-ch-2","is_raw_pdf":false,"pdf_url":null}]',
      [LOCK]: '{"locked": false, "can_view": true}',
      [TEXT]: JSON.stringify([{ content: "الفصل 2: العودة\n\nفقرة أولى.\n\nفقرة ثانية." }]),
      // …and again after them, to replace a default of the same key.
      ...responses,
    },
  });

describe("despair: URLs", () => {
  it("reads novel and chapter URLs, decimals included", () => {
    expect(parseUrl(NOVEL)).toEqual({ key: "reverend-insanity-059676c", chapter: undefined });
    expect(parseUrl(`${NOVEL}/nch/12.5`).chapter).toBe(12.5);
  });

  it("refuses other pages and other sites", () => {
    for (const url of ["https://despair-world.com/novels", "https://example.com/series/novel/a-059676c", "nope"]) {
      expect(() => parseUrl(url)).toThrow(SourceUrlError);
    }
    const source = createSource(host());
    expect(source.canHandle(NOVEL)).toBe(true);
    expect(source.canHandle("https://example.com/")).toBe(false);
  });

  it("looks a novel up by code, else by id or slug", () => {
    expect(workFilter("anything-at-all-059676c")).toBe("url_code=eq.059676c");
    expect(workFilter("seel")).toBe("or=(id.eq.seel,slug.eq.seel)");
  });
});

it("ships the anon key, never a privileged one", () => {
  expect(JSON.parse(atob(ANON_KEY.split(".")[1])).role).toBe("anon");
});

describe("despair: browsing", () => {
  it("builds the home rows from one catalogue request", async () => {
    const calls: TestHostOptions["calls"] = [];
    const sections = await createSource(host({}, { calls })).getHomeSections();
    expect(sections.map((s) => s.id)).toEqual(["latest", "popular", "completed"]);
    expect(sections[1].cards[0].title).toBe(
      [...works].sort((a, b) => b.views_count! - a.views_count!)[0].title_ar,
    );
    expect(sections[2].cards).toHaveLength(works.filter((w) => w.status === "مكتمل").length);
    expect(calls).toHaveLength(1);
  });

  it("searches Arabic spelling variants and English titles", async () => {
    const source = createSource(host());
    expect(foldText("الأبد")).toBe(foldText("الابد"));
    expect((await source.search("الى الابد")).cards[0].title).toBe("الفارس الذي يتراجع إلى الأبد");
    expect((await source.search("reverend")).cards[0].url).toBe(NOVEL);
    expect((await source.search("zzzz")).cards).toEqual([]);
    expect((await source.search("  ")).cards).toEqual([]);
  });
});

describe("despair: getNovel", () => {
  it("maps metadata and groups chapters into the site's volumes", async () => {
    const novel = await createSource(host()).getNovel(NOVEL);
    expect(novel).toMatchObject({
      title: "القس المجنون",
      originalTitle: "Reverend Insanity",
      author: "Gu Zhen Ren",
      direction: "rtl",
      status: "Ongoing",
    });
    expect(novel.volumes.map((v) => [v.title, v.chapters.length])).toEqual([
      ["قلب الشيطان لا يتغير المجلد 1", 3],
      ["المجلد الثاني", 2],
      ["Chapters 406–2334", 2],
    ]);
    expect(novel.volumes.flatMap((v) => v.chapters.map((c) => c.id))).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(novel.volumes[2].chapters[1].url).toBe(`${NOVEL}/nch/2334`);
  });

  it("stays usable without volumes, and hides unpublished chapters", async () => {
    const novel = await createSource(
      host(
        {
          "novel_chapters?select=chapter_number": JSON.stringify([
            { chapter_number: 1, title: "" },
            { chapter_number: 2, title: "الفصل 2", publish_at: "2999-01-01T00:00:00Z" },
          ]),
        },
        { status: { chapter_folder_breaks: 403 } },
      ),
    ).getNovel(NOVEL);
    expect(novel.volumes).toHaveLength(1);
    expect(novel.volumes[0]).toMatchObject({ title: "All Chapters", chapterCount: 1 });
    expect(novel.volumes[0].chapters[0].title).toBe("Chapter 1");
  });

  it("drops the importer's author placeholder", async () => {
    const work = works.find((w) => w.id === "np_585888cf151f")!;
    const novel = await createSource(host({ "url_code=eq.797965b": JSON.stringify([work]) })).getNovel(
      "https://despair-world.com/series/novel/np_585888cf151f-797965b",
    );
    expect(novel.author).toBe("");
    expect(novel.originalTitle).toBeUndefined();
  });

  it("says so when the novel does not exist", async () => {
    await expect(createSource(host({ "url_code=eq.059676c": "[]" })).getNovel(NOVEL)).rejects.toThrow("no novel found");
  });
});

describe("despair: chapters", () => {
  it("returns paragraphs, sending nothing but reads and the lock check", async () => {
    const calls: TestHostOptions["calls"] = [];
    const lines = await createSource(host({}, { calls })).getChapterContent(chapter(2));
    expect(lines.map((l) => l.content)).toEqual(["الفصل 2: العودة", "فقرة أولى.", "فقرة ثانية."]);
    expect(calls!.filter((c) => c.method !== "GET").map((c) => c.url.split("/v1/")[1])).toEqual([LOCK]);
  });

  it("never requests the text of a chapter it may not view", async () => {
    for (const answer of ['{"locked": true, "can_view": false}', "null", "{}"]) {
      const calls: TestHostOptions["calls"] = [];
      await expect(createSource(host({ [LOCK]: answer }, { calls })).getChapterContent(chapter(2))).rejects.toThrow(
        "locked",
      );
      expect(calls!.some((c) => c.url.includes(TEXT))).toBe(false);
    }
  });

  it("refuses an empty or missing chapter", async () => {
    await expect(createSource(host({ [TEXT]: '[{"content":""}]' })).getChapterContent(chapter(2))).rejects.toThrow(
      "no readable content",
    );
    await expect(createSource(host({ [REF]: "[]" })).getChapterContent(chapter(9))).rejects.toThrow("not found");
  });

  it("strips the banner, zero-width characters and a bare repeated title", () => {
    const lines = contentToLines("محتوى الفصل محمي\n\n\ufeffالفصل 928\n\nنص \u200bالفصل.", "الفصل 928");
    expect(lines).toEqual([{ type: "text", content: "نص الفصل." }]);
  });

  it("searches chapters by number or title", async () => {
    const found = await createSource(host()).searchChapters!(NOVEL, "2334");
    expect(found.map((c) => c.url)).toEqual([`${NOVEL}/nch/2334`]);
  });

  it("re-extracts a PDF's images once a later PDF replaced them", async () => {
    const h = host({
      "chapter_number=eq.1&": '[{"id":"a","is_raw_pdf":true,"pdf_url":"https://despair-world.com/1.pdf"}]',
      "chapter_number=eq.2&": '[{"id":"b","is_raw_pdf":true,"pdf_url":"https://despair-world.com/2.pdf"}]',
    }, { byteResponses: { "1.pdf": new Uint8Array([1]), "2.pdf": new Uint8Array([2]) } });
    h.pdf.extractChapter = async (bytes, o) => [
      { type: "image", content: o.mintImageRef({ bytes, mimeType: "image/png", extension: "png" }) },
    ];
    const source = createSource(h);
    const [first] = await source.getChapterContent(chapter(1));
    const [second] = await source.getChapterContent(chapter(2));
    expect((await source.resolveImage!(first.content))!.bytes[0]).toBe(1);
    expect((await source.resolveImage!(second.content))!.bytes[0]).toBe(2);
    expect(await source.resolveImage!("https://example.com/a.png")).toBeNull();
  });
});
