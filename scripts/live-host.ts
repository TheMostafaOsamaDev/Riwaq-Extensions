// A SourceHost that talks to the real sites, shared by the two scripts that
// check extensions live: probe.ts (one extension in detail) and health.ts
// (all of them, with a summary).
//
// Transport is curl rather than global fetch: under happy-dom (which the
// extensions need for DOMParser) `fetch` is happy-dom's own CORS-enforcing
// implementation and refuses every cross-origin read. curl also gives real
// cookie-jar semantics via -b/-c, which is exactly what SourceHost.fetch
// promises — cenele's WordPress nonces are session-scoped and break
// without it.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { FetchOptions, SourceHost } from "@riwaq/extension-api";

const execFileAsync = promisify(execFile);
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface LiveResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

/** One request as it went out. `status` is undefined while it is in flight,
 *  and stays so when it got no response. */
export interface LiveRequest {
  url: string;
  method: string;
  status?: number;
  /** Cloudflare answered with a browser check instead of the page. */
  challenged?: boolean;
}

export interface LiveHostOptions {
  /** The manifest's `requestsPerSecond`; requests are spaced to match. */
  requestsPerSecond?: number;
  /** Ceiling on one request, in seconds. */
  maxTimeSec?: number;
  /** Aborting it kills the requests in flight and refuses new ones. */
  signal?: AbortSignal;
}

export interface LiveHost {
  host: SourceHost;
  request(url: string, options?: FetchOptions): Promise<LiveResponse>;
  /** Every request so far, in the order they were sent. */
  requests: LiveRequest[];
  /** Removes the cookie jar. */
  dispose(): void;
}

export function createLiveHost(options: LiveHostOptions = {}): LiveHost {
  const { requestsPerSecond, maxTimeSec = 60, signal } = options;
  const dir = mkdtempSync(join(tmpdir(), "riwaq-live-"));
  const jar = join(dir, "cookies.txt");
  const requests: LiveRequest[] = [];
  const minGapMs = requestsPerSecond && requestsPerSecond > 0 ? Math.ceil(1000 / requestsPerSecond) : 0;
  let lastRequestAt = 0;

  async function throttle(): Promise<void> {
    if (minGapMs === 0) return;
    const wait = lastRequestAt + minGapMs - Date.now();
    lastRequestAt = Math.max(Date.now(), lastRequestAt + minGapMs);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }

  async function request(url: string, opts?: FetchOptions): Promise<LiveResponse> {
    await throttle();
    signal?.throwIfAborted();
    const method = opts?.method ?? "GET";
    const entry: LiveRequest = { url, method };
    requests.push(entry);
    // Response headers go to a file of their own, one per request. Not
    // /dev/stderr: Node hands a child process a socket as stderr on Linux,
    // and curl cannot open a socket by that path, so every request failed
    // with `curl: (23)` before any byte of the site was read.
    const headerFile = join(dir, `headers-${requests.length}.txt`);
    const args = [
      "-sS", "--compressed", "--max-time", String(maxTimeSec), "-L",
      "-b", jar, "-c", jar,
      "-A", UA,
      // Deliberately nothing else: the app's client (src-tauri/src/sources.rs)
      // sends the same User-Agent and cookies and no Accept-Language, so a
      // header added here could make a site answer this that refuses the
      // app. novelarchive.st's API does exactly that — 403 without one.
      "-D", headerFile,
      "-X", method,
    ];
    for (const [k, v] of Object.entries(opts?.headers ?? {})) args.push("-H", `${k}: ${v}`);
    if (opts?.body !== undefined) args.push("--data-raw", String(opts.body));
    args.push("--", url);

    let body: Buffer;
    try {
      const { stdout } = await execFileAsync("curl", args, {
        encoding: "buffer",
        maxBuffer: 64 * 1024 * 1024,
        signal,
      });
      body = stdout as unknown as Buffer;
    } catch (e) {
      // execFile's message is the whole command line; curl's own is enough.
      const stderr = String((e as { stderr?: Buffer }).stderr ?? "").trim();
      throw new Error(stderr || (e instanceof Error ? e.message : String(e)));
    }

    // -D writes one header block per redirect hop; the last one is the
    // response we actually got.
    const dump = readFileSync(headerFile, "utf8");
    rmSync(headerFile, { force: true });
    const blocks = dump.split(/\r?\n\r?\n/).filter((b) => b.trim());
    const lines = (blocks.at(-1) ?? "").split(/\r?\n/);
    const headers: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const i = line.indexOf(":");
      if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    const status = Number(lines[0]?.match(/HTTP\/[\d.]+\s+(\d+)/)?.[1] ?? 0);
    entry.status = status;
    entry.challenged = (headers["cf-mitigated"] ?? "").toLowerCase() === "challenge";
    return { status, headers, body };
  }

  const host: SourceHost = {
    locale: "ar",
    async fetch(url, opts) {
      const r = await request(url, opts);
      return { status: r.status, text: r.body.toString("utf8"), headers: r.headers };
    },
    async fetchBytes(url, opts) {
      const r = await request(url, opts);
      // The app's command turns any non-2xx into this error.
      if (r.status < 200 || r.status > 299) throw new Error(`HTTP ${r.status} for ${url}`);
      return new Uint8Array(r.body);
    },
    async renderAndExtract() {
      throw new Error("renderAndExtract needs the app's webview — prefer static fetch");
    },
    log(level, msg) {
      if (level === "error" || level === "warn") console.log(`  [${level}] ${msg}`);
    },
    pdf: {
      async extractChapter() {
        throw new Error("pdf.extractChapter needs the app's pdf.js");
      },
    },
  };

  return { host, request, requests, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}
