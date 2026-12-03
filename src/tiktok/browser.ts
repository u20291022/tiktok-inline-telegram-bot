import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, Page } from "puppeteer";
import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import {
  MAX_BROWSER_AGE_MS,
  MAX_JOBS_PER_BROWSER,
  NAV_TIMEOUT_MS,
  POOL_SIZE,
} from "./types";

// TikTok's CDN sits behind Akamai bot detection that fingerprints the
// TLS/HTTP2 handshake, so the video must be captured through a real
// Chromium instance -- plain fetch()/curl gets a 403 there.
//
// TikTok's WAF (Slardar) additionally serves a JS challenge shell for
// video-detail URLs, so the stealth plugin patches navigator.webdriver
// and other automation fingerprints to get past it.
puppeteer.use(StealthPlugin());

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

const USER_DATA_DIR = "./puppeteer-profile";

/** Random delay (ms) so consecutive requests don't look mechanically regular. */
export function jitter(minMs = 1000, maxMs = 3000): Promise<void> {
  const ms = minMs + Math.random() * (maxMs - minMs);
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Removes Chrome's session files before a launch.
 *
 * Chrome saves every open tab and restores them on the next start. With the
 * browser recycled after every job this profile had accumulated ~195
 * "tabs": each launch took ~18s, spawned ~400 processes and turned a ~8s
 * parse into ~38s.
 */
async function prepareProfile(): Promise<void> {
  const defaultDir = join(USER_DATA_DIR, "Default");
  await mkdir(defaultDir, { recursive: true });
  await rm(join(defaultDir, "Sessions"), { recursive: true, force: true });
  await rm(join(USER_DATA_DIR, "Last Session"), { force: true });
  await rm(join(USER_DATA_DIR, "Last Tabs"), { force: true });
}

export class BrowserPool {
  private browser: Browser | null = null;
  private freePages: Page[] = [];
  private pagesCreated = 0;
  private waiters: Array<(page: Page) => void> = [];
  private closed = false;
  private warmedUp = false;
  private jobsSinceLaunch = 0;
  private launchedAt = 0;
  private launching: Promise<Browser> | null = null;
  private closing: Promise<void> | null = null;

  async getBrowser(): Promise<Browser> {
    if (this.closed) throw new Error("Parser is shut down");
    if (this.browser && this.browser.connected) return this.browser;
    // Several parses can hit this at once; they must share one launch instead
    // of racing for the same profile lock.
    if (this.launching) return this.launching;
    const launching = this.launchBrowser();
    this.launching = launching;
    try {
      return await launching;
    } finally {
      if (this.launching === launching) this.launching = null;
    }
  }

  private async launchBrowser(): Promise<Browser> {
    // The previous browser may still be exiting and holding the profile lock;
    // launching now would fail with "browser is already running for <dir>".
    if (this.closing) {
      await this.closing;
      this.closing = null;
    }

    await prepareProfile();

    const browser = await puppeteer.launch({
      headless: true,
      // Persist cookies/localStorage across restarts so the browser
      // accumulates session history like a real returning visitor.
      userDataDir: USER_DATA_DIR,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        // Cut Chrome's background process/service footprint -- none of
        // this touches the request/response path or the page's JS
        // fingerprint, so it's invisible to TikTok's bot detection.
        "--disable-gpu",
        "--disable-extensions",
        "--disable-default-apps",
        "--disable-background-networking",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        "--disable-breakpad",
        "--disable-sync",
        "--disable-session-crashed-bubble",
        // Keep the on-disk HTTP cache bounded; it had grown to ~180MB in the
        // persisted profile without helping playback latencies.
        "--disk-cache-size=104857600",
        "--metrics-recording-only",
        "--mute-audio",
        "--no-first-run",
        // TikTok's page pulls in trackers/ad iframes from many origins;
        // under default site isolation each gets its own OS process, which
        // is what multiplies "chrome" entries in `ps` per open tab.
        "--disable-features=site-per-process,IsolateOrigins",
      ],
    });
    this.browser = browser;
    this.freePages = [];
    this.pagesCreated = 0;
    this.warmedUp = false;
    this.jobsSinceLaunch = 0;
    this.launchedAt = Date.now();
    return browser;
  }

  async acquirePage(): Promise<Page> {
    const browser = await this.getBrowser();
    this.jobsSinceLaunch++;
    const free = this.freePages.pop();
    if (free && !free.isClosed()) return free;
    if (this.pagesCreated < POOL_SIZE) {
      this.pagesCreated++;
      const page = await browser.newPage();
      await page.setUserAgent(UA);
      await page.setExtraHTTPHeaders({ "Accept-Language": "en-US,en;q=0.9" });
      await page.setViewport({ width: 1280, height: 800 });
      return page;
    }
    return new Promise<Page>((resolve) => this.waiters.push(resolve));
  }

  releasePage(page: Page): void {
    if (page.isClosed() || !this.browser?.connected) {
      this.pagesCreated--;
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(page);
      return;
    }
    this.freePages.push(page);
    this.recycleIfDue();
  }

  /**
   * Force-relaunches the browser once it's aged past MAX_JOBS_PER_BROWSER
   * jobs or MAX_BROWSER_AGE_MS, but only while every page is checked back in
   * -- recycling mid-parse would yank the page out from under an in-flight
   * job.
   */
  private recycleIfDue(): void {
    if (!this.browser || this.waiters.length > 0) return;
    if (this.freePages.length !== this.pagesCreated) return;
    const overJobs = this.jobsSinceLaunch >= MAX_JOBS_PER_BROWSER;
    const overAge = Date.now() - this.launchedAt >= MAX_BROWSER_AGE_MS;
    if (!overJobs && !overAge) return;

    const browser = this.browser;
    console.warn(
      `[tiktok] recycling browser (jobs=${this.jobsSinceLaunch}, ageMs=${
        Date.now() - this.launchedAt
      })`,
    );
    this.browser = null;
    this.freePages = [];
    this.pagesCreated = 0;
    this.warmedUp = false;
    // Track the shutdown so the next getBrowser() waits for the profile lock
    // to be released before launching.
    this.closing = browser.close().catch(() => {});
  }

  /**
   * Once per browser lifetime, warms up the session with a real homepage
   * visit so the first video navigation carries some browsing history
   * instead of going in cold.
   */
  async ensureWarmedUp(page: Page): Promise<void> {
    if (this.warmedUp) return;
    await page.goto("https://www.tiktok.com/", {
      waitUntil: "domcontentloaded",
      timeout: NAV_TIMEOUT_MS,
    });
    await jitter(1500, 3000);
    this.warmedUp = true;
    console.warn("[tiktok] warm-up navigation done");
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.closing) await this.closing.catch(() => {});
    this.closing = null;
    if (this.browser) {
      await this.browser.close().catch(() => {});
      this.browser = null;
    }
  }
}
