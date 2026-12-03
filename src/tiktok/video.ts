import type { HTTPResponse, Page } from "puppeteer";
import { BrowserPool, jitter } from "./browser";
import { createApiItemCapture, parsePhotoPost } from "./photoPost";
import { timeLog } from "./timing";
import {
  API_ITEM_WAIT_MS,
  NAV_TIMEOUT_MS,
  ParsedVideo,
  VIDEO_WAIT_MS,
  VideoUnavailableError,
} from "./types";

/**
 * A tiny same-origin document. Loading it gives page.fetch() TikTok's origin
 * (cookies + CORS) in a few hundred ms, without paying for the app shell and
 * the feed's background video prefetches that the homepage starts.
 */
const LIGHT_PAGE_URL = "https://www.tiktok.com/robots.txt";

/** How long the fast-path media fetch waits for the CDN response body. */
const FAST_VIDEO_WAIT_MS = 15_000;

interface TikTokItem {
  id: string;
  desc?: string;
  author?: { uniqueId?: string };
  video?: {
    duration?: number;
    width?: number;
    height?: number;
    playAddr?: string;
    downloadAddr?: string;
    bitrateInfo?: Array<{ PlayAddr?: { UrlList?: string[] } }>;
  };
  imagePost?: { images?: unknown[] };
}

/**
 * Parses and downloads a video. A transient failure (WAF challenge, dropped
 * CDN response) is retried once on a fresh page before surfacing the error,
 * so users don't have to press Retry after every hiccup.
 */
export async function doParse(pool: BrowserPool, url: string): Promise<ParsedVideo> {
  try {
    return await parseOnce(pool, url);
  } catch (err) {
    if (err instanceof VideoUnavailableError) throw err;
    console.warn(
      `[tiktok] parse failed for ${url}: ${(err as Error)?.message ?? err}; retrying once`,
    );
    await new Promise((r) => setTimeout(r, 1000));
    return await parseOnce(pool, url);
  }
}

async function parseOnce(pool: BrowserPool, url: string): Promise<ParsedVideo> {
  const jobStart = Date.now();
  const page = await pool.acquirePage();
  try {
    await pool.ensureWarmedUp(page);

    // Fast path: read the page's embedded item JSON and pull the mp4 with a
    // plain in-page fetch, instead of rendering the whole TikTok app. Falls
    // back to a real navigation whenever the JSON/fetch route doesn't work
    // (photo posts fetch their item data client-side, so they need the app).
    const fast = await tryFastPath(page, url).catch((err) => {
      console.warn(`[tiktok] fast path unavailable for ${url}: ${(err as Error)?.message ?? err}`);
      return null;
    });
    if (fast) {
      timeLog("doParse total (fast path)", jobStart);
      return fast;
    }

    return await parseViaNavigation(page, url, jobStart);
  } catch (err) {
    timeLog("doParse total (failed)", jobStart);
    throw err;
  } finally {
    // stop any still-loading media before the page is reused
    await page.goto("about:blank").catch(() => {});
    pool.releasePage(page);
  }
}

async function tryFastPath(page: Page, url: string): Promise<ParsedVideo | null> {
  const started = Date.now();
  if (!page.url().startsWith("https://www.tiktok.com/")) {
    await page.goto(LIGHT_PAGE_URL, {
      waitUntil: "domcontentloaded",
      timeout: NAV_TIMEOUT_MS,
    });
  }

  const item = await fetchItem(page, url);
  // Photo posts answer the plain HTML fetch without the embedded item, so a
  // miss is expected there; the navigation fallback below handles it.
  if (!item) return null;
  // Photo posts have no video track and no embedded item on the plain HTML
  // response -- the navigation path below handles them.
  if (item.imagePost?.images?.length) return null;

  const buffer = await downloadItemVideo(page, item);
  if (!buffer) {
    console.warn(`[tiktok] fast path captured no media for ${url}`);
    return null;
  }

  timeLog("fast path media download", started);
  return toParsedVideo(item, buffer);
}

/** Fetches the video page HTML from inside TikTok's origin and reads its item JSON. */
async function fetchItem(page: Page, url: string): Promise<TikTokItem | null> {
  return page.evaluate(async (u) => {
    const res = await fetch(u, {
      credentials: "include",
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    if (!res.ok) return null;
    const html = await res.text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    const script = doc.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
    if (!script?.textContent) return null;
    try {
      const data = JSON.parse(script.textContent);
      return data.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct ?? null;
    } catch {
      return null;
    }
  }, url);
}

/** Every CDN URL the item says belongs to this exact video. */
function itemVideoUrls(item: TikTokItem): string[] {
  const urls: string[] = [];
  const video = item.video ?? {};
  if (video.playAddr) urls.push(String(video.playAddr));
  if (video.downloadAddr) urls.push(String(video.downloadAddr));
  for (const info of video.bitrateInfo ?? []) {
    for (const u of info?.PlayAddr?.UrlList ?? []) urls.push(String(u));
  }
  return [...new Set(urls)];
}

async function downloadItemVideo(page: Page, item: TikTokItem): Promise<Buffer | null> {
  for (const target of itemVideoUrls(item)) {
    const buffer = await fetchMediaInPage(page, target, ["video/"], FAST_VIDEO_WAIT_MS);
    if (buffer) return buffer;
  }
  return null;
}

/**
 * Issues a media request from the page (so it carries Chrome's TLS/HTTP2
 * fingerprint and TikTok cookies) and captures the response body via CDP.
 * A response only counts if it is a complete body: TikTok's CDN answers
 * ranged/partial requests on the same URL, and a truncated buffer would
 * produce an unplayable video.
 */
async function fetchMediaInPage(
  page: Page,
  target: string,
  contentTypePrefixes: string[],
  waitMs: number,
): Promise<Buffer | null> {
  const targetPath = new URL(target).pathname;
  let captured: Buffer | null = null;
  // One response is claimed first (so parallel handlers for the same URL are
  // ignored), and `finished` flips only after its body has been read -- the
  // wait loop below must not stop at the response headers.
  let claimed = false;
  let finished = false;

  const onResponse = async (res: HTTPResponse) => {
    if (claimed || finished) return;
    let path: string;
    try {
      path = new URL(res.url()).pathname;
    } catch {
      return;
    }
    if (path !== targetPath) return;
    const status = res.status();
    if (status !== 200 && status !== 206) return;
    const contentType = res.headers()["content-type"] || "";
    if (!contentTypePrefixes.some((p) => contentType.startsWith(p))) return;

    claimed = true;
    try {
      const buffer = Buffer.from(await res.buffer());
      const declared = Number(res.headers()["content-length"] ?? 0);
      const contentRange = res.headers()["content-range"];
      // A 206 from the middle of the file, or a body shorter than advertised,
      // is not the video -- let the next candidate URL try.
      if ((!contentRange || contentRange.startsWith("bytes 0-")) && !(declared > 0 && buffer.length < declared)) {
        captured = buffer;
      }
    } catch {
      // Body already gone (aborted/duplicate request) -- try next URL.
    } finally {
      finished = true;
    }
  };

  page.on("response", onResponse);
  try {
    await page.evaluate((u) => {
      fetch(u, { credentials: "include" }).catch(() => {});
    }, target);
    const deadline = Date.now() + waitMs;
    while (!captured && !finished && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
  } finally {
    page.off("response", onResponse);
  }
  return captured;
}

function toParsedVideo(item: TikTokItem, buffer: Buffer): ParsedVideo {
  return {
    id: String(item.id),
    author: String(item.author?.uniqueId ?? ""),
    description: String(item.desc ?? ""),
    duration: Number(item.video?.duration ?? 0),
    width: Number(item.video?.width ?? 0),
    height: Number(item.video?.height ?? 0),
    buffer,
  };
}

/**
 * Renders the actual video page. This is the fallback for photo posts and for
 * videos whose media can't be pulled with an in-page fetch.
 */
async function parseViaNavigation(
  page: Page,
  url: string,
  jobStart: number,
): Promise<ParsedVideo> {
  // The detail page prefetches recommended/autoplay videos in the
  // background, so several video/mp4 responses may arrive. Key each by its
  // URL and pick the one that matches this video's own metadata later.
  const capturedByUrl = new Map<string, Buffer>();
  const apiItemCapture = createApiItemCapture();

  const onVideoResponse = async (res: HTTPResponse) => {
    const ct = res.headers()["content-type"] || "";
    const resUrl = res.url();
    if (
      ct.includes("video/mp4") &&
      res.status() === 200 &&
      !capturedByUrl.has(resUrl)
    ) {
      try {
        capturedByUrl.set(resUrl, Buffer.from(await res.buffer()));
      } catch {
        // body already gone (duplicate/aborted request) -- ignore
      }
    }
  };

  page.on("response", onVideoResponse);
  page.on("response", apiItemCapture.onResponse);
  try {
    await jitter();
    await page.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: NAV_TIMEOUT_MS,
      // Look like a visitor who arrived from tiktok.com rather than
      // someone pasting a video URL cold.
      referer: "https://www.tiktok.com/",
    });
    timeLog("page.goto resolved", jobStart);

    // Metadata is embedded in the page HTML regardless of the video request
    let item = (await page.evaluate(() => {
      const script = document.getElementById(
        "__UNIVERSAL_DATA_FOR_REHYDRATION__",
      );
      if (!script) return null;
      const data = JSON.parse(script.textContent!);
      return data.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo
        ?.itemStruct ?? null;
    })) as TikTokItem | null;

    if (!item) {
      // Photo posts have no embedded item JSON -- their data instead
      // arrives via a client-side XHR captured by apiItemCapture above,
      // which may not have landed yet, so give it a moment before giving up.
      item = (await apiItemCapture.wait(API_ITEM_WAIT_MS)) as TikTokItem | null;
      timeLog(
        `api-item-capture wait resolved (source: xhr-fallback, found: ${Boolean(item)})`,
        jobStart,
      );
    }

    if (!item) {
      // Distinguish a WAF (Slardar) JS challenge from a genuinely
      // missing video, for monitoring. The challenge shell is
      // <html><head>...</head></html> with no real <body>, whereas a
      // real video page is 300-500KB+. (Don't match "slardar" -- that
      // SDK ships on legitimate pages too and gives false positives.)
      const html = await page.content();
      if (!html.includes("<body") || html.length < 5000) {
        console.warn(`[tiktok] WAF challenge hit for ${url}`);
        // Bot detection, not a missing video: a plain Error routes to
        // the generic "try again in a minute" message instead of
        // wrongly telling the user the video is private/deleted.
        throw new Error("WAF challenge served instead of the video page");
      }
      console.warn(`[tiktok] no embedded JSON (unknown cause) for ${url}`);
      throw new VideoUnavailableError(
        "No embedded video JSON -- video may be private/deleted/region-locked",
      );
    }

    if (item.imagePost?.images?.length) {
      timeLog("before parsePhotoPost", jobStart);
      const photoPostStart = Date.now();
      const result = await parsePhotoPost(item, page);
      timeLog("parsePhotoPost returned (total)", photoPostStart);
      timeLog("doParse total", jobStart);
      return result;
    }

    // The CDN URLs this video is actually served from, per its own metadata.
    // A captured response only counts if its URL is one of these, otherwise
    // it belongs to a prefetched recommendation, not the requested video.
    const knownUrls = new Set<string>(itemVideoUrls(item));

    const findMatch = (): Buffer | null => {
      for (const u of knownUrls) {
        const buf = capturedByUrl.get(u);
        if (buf) return buf;
      }
      return null;
    };

    // The video response may have arrived before metadata was evaluated, so
    // check immediately, then poll until the deadline.
    let videoBuffer = findMatch();
    const deadline = Date.now() + VIDEO_WAIT_MS;
    while (!videoBuffer && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      videoBuffer = findMatch();
    }
    if (!videoBuffer) {
      throw new Error("Metadata resolved but no video response captured");
    }

    timeLog("doParse total", jobStart);
    return toParsedVideo(item, videoBuffer);
  } finally {
    page.off("response", onVideoResponse);
    page.off("response", apiItemCapture.onResponse);
  }
}