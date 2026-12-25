# Despair (ديسبير) — `extensions/despair`

Site: <https://despair-world.com>

An Arabic site for manga, anime and novels; this extension covers the novels. The site
is a single-page app over a Supabase backend, proxied on its own domain under
`/supabase-api`. The extension reads that REST API (PostgREST) and parses no HTML.

## Endpoint map

All under `https://despair-world.com/supabase-api/rest/v1`, with an `apikey` header.

| Endpoint | Used by |
|---|---|
| `GET novel_works?hidden=is.false` | `getHomeSections`, `search` (filtered locally), `getNovel` |
| `GET novel_chapters?select=chapter_number,title,publish_at&work_id=eq.<id>` | `getNovel`, `searchChapters` |
| `GET chapter_folder_breaks?work_id=eq.<id>` | `getNovel` (volume ranges) |
| `POST rpc/get_novel_chapter_lock_info` | `getChapterContent`, before the text is requested |
| `GET novel_chapters?select=content&work_id=eq.<id>&chapter_number=eq.<n>` | `getChapterContent` |

## Notes

1. **The key is the public anon key.** Every visitor receives it in the site's JS. If it
   is rotated, every request answers 401 and `ANON_KEY` needs a new value and a version
   bump. Never put a `service_role` key in an extension: bundles are public.
2. **Locked chapters stay locked.** A chapter is read only when the lock check answers
   `can_view: true`; otherwise the reader gets a "locked on Despair" message.
3. **No counters.** The site's pages also call view counters and presence heartbeats.
   The extension does not, so reads in Riwaq do not show up in the site's numbers.
4. **URLs.** `/series/novel/<slug or id>-<code>`, chapters `…/nch/<number>`. The code (six
   digits and a letter) identifies the novel. Chapter numbers can be decimal (`12.5`).
5. **PDF chapters.** A few light novels are PDFs, extracted through `host.pdf`. The app
   refuses a download over 32 MB, so a larger PDF fails to open.
6. **Text clean-up.** Drops the "محتوى الفصل محمي" banner, zero-width characters, and an
   opening line identical to the chapter title.

## If the website is retired

The extension needs only `/supabase-api/` (REST plus `storage/` for covers and PDFs) to
stay reachable on `despair-world.com`. If the backend moves, change `BASE_URL`/`API_URL`;
cover and PDF URLs are stored in the database as absolute URLs and need moving too.
