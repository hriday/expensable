import fs from "node:fs";
import puppeteer from "puppeteer-core";
import type { Browser, Page, HTTPRequest } from "puppeteer-core";

// Plan 17 (user request: "The email that comes in can be converted to pdf so that the
// receipt integrity is maintained"): renders a forwarded receipt email's HTML body to a
// faithful PDF via headless Chromium, so the evidence looks like the original email rather
// than a plain-text strip. The rendered PDF then flows through the SAME
// `processInboundAttachments` pipeline a real email attachment uses (see mailbox-poll.ts) -
// storage, receipt creation, entity stamping, PDF viewing, and PDF scanning are all already
// built for that path. This module owns only the render itself: the browser's lifecycle,
// the security posture, and the two size caps. On ANY failure here (disabled, missing
// binary, render error, over-cap), the caller falls back to Plan 16's `.txt` flow - an email
// must never be rejected because rendering broke.
//
// The raw original HTML is deliberately NEVER persisted anywhere (not as a file, not in the
// DB) - once rendered, the PDF bytes ARE the evidence. Storing the raw HTML alongside would
// duplicate an externally-sourced payload for no benefit and only widen what a compromised
// mailbox could smuggle onto disk.

// Pre-render cap (Plan 17 Global Constraints): a hostile/malformed email body must never be
// handed to Chromium unbounded - checked in bytes (not JS string length) since email HTML is
// often multi-byte UTF-8.
export const MAX_INPUT_HTML_BYTES = 2 * 1024 * 1024; // 2MB

// Post-render cap: a rendered PDF this large is almost certainly pathological (huge inlined
// content, a rendering bug) rather than a genuine receipt - over-cap is treated exactly like
// a render failure by the caller (fall back to `.txt`).
export const MAX_OUTPUT_PDF_BYTES = 10 * 1024 * 1024; // 10MB

// Both caps are their own small, pure, exported functions (rather than inlined checks) so
// the exact boundary behavior is unit-testable without ever touching a real browser - the
// deterministic test suite (tests/unit/email-pdf.test.ts) is what carries the correctness
// load here per the plan, with the real-Chromium tests reserved for what only a real render
// can prove (valid PDF bytes, every request actually aborted).
export function assertWithinInputCap(html: string): void {
  const bytes = Buffer.byteLength(html, "utf-8");
  if (bytes > MAX_INPUT_HTML_BYTES) {
    throw new Error(`email-pdf: input HTML too large (${bytes} bytes, cap ${MAX_INPUT_HTML_BYTES})`);
  }
}

export function assertWithinOutputCap(pdf: Buffer): void {
  if (pdf.length > MAX_OUTPUT_PDF_BYTES) {
    throw new Error(`email-pdf: rendered PDF too large (${pdf.length} bytes, cap ${MAX_OUTPUT_PDF_BYTES})`);
  }
}

// Hard wall-clock timeout for the ENTIRE render (page creation through `page.pdf()`), not
// just any single Puppeteer call - a wedged/hung Chromium must not stall the poll-inbox job
// (concurrency 1) indefinitely.
export const RENDER_TIMEOUT_MS = 15_000;

// Defensive strip of executable/embeddable-content tags (Global Constraints: "belt +
// suspenders even though JS is off") - matches either a full open/close pair with any
// content between them (script/iframe/object normally have a closing tag) OR a lone
// open/self-closing tag with no matching close anywhere after it (embed is a void element in
// HTML5, and malformed/truncated email HTML can leave any of these unclosed). The primary
// defenses are `page.setJavaScriptEnabled(false)` and aborting every network request below -
// this strip can't be bypassed to regain code execution even if it missed something, but it
// keeps obviously-dangerous markup out of what Chromium ever parses at all.
//
// H7 (ReDoS): the pair alternative above (`<tag...>[\s\S]*?<\/tag>`) is O(n^2) on input
// containing many complete open tags of the same name with NO matching close ANYWHERE in
// the string — for each occurrence, the lazy quantifier has to scan all the way to the end
// of the (shrinking) remainder before falling back to the lone-tag alternative.
//
// Replaced below with a scanner built entirely on plain `String#indexOf` (never regex
// backtracking) that finds every open-literal, close-tag, and `>` position with ONE linear
// pass each, then merges them with monotonic pointers that only ever advance forward. A
// first attempt here used `<tag\b[^>]*>` (a regex) to find each open tag's own terminating
// `>` - that reintroduces the EXACT same O(n^2) shape one level down: `[^>]*` backtracks to
// failure at every one of many "<script" start positions when the document has no `>`
// character anywhere at all (e.g. `"<script".repeat(N)` with no closing bracket ever),
// costing O(remaining) per position. Using a precomputed, sorted `>`-position list plus a
// monotonic pointer (same trick as the open/close merge itself) finds the same position
// without ever re-scanning. This preserves the ORIGINAL alternation's exact behavior (a
// matched pair removes the whole span including its content; an unmatched open tag removes
// only itself, keeping everything after it — see the `<embed>`-with-no-close test) while
// being algorithmically safe against every input shape that made the original regex
// dangerous, including "no `>` anywhere at all".
const DANGEROUS_TAGS = ["script", "iframe", "object", "embed"] as const;

// Collects every non-overlapping occurrence of `needle` in `haystack` via plain
// (non-regex, non-backtracking) `indexOf` calls whose start position only ever advances -
// one linear pass regardless of how many occurrences exist or how far apart they are.
function findAllLiteralPositions(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return positions;
}

// Every `>` character's position in `html` (original casing - `>` isn't case-sensitive, so
// this doesn't need the lowercased copy). One O(n) scan.
function findAllGtPositions(html: string): number[] {
  const positions: number[] = [];
  let idx = html.indexOf(">");
  while (idx !== -1) {
    positions.push(idx);
    idx = html.indexOf(">", idx + 1);
  }
  return positions;
}

// Strips every occurrence of a single tag name, non-backtracking. `opens`, the close-tag
// positions, and `gtPositions` are each collected with ONE linear pass up front (never
// re-scanned per occurrence); `closeIdx`/`gtIdx` only ever advance forward across the whole
// loop, so the merge itself is O(opens + closes + gts) - this is what avoids the O(n^2)
// "scan to end of string for every unclosed occurrence" failure mode of the original
// lazy-dotall regex.
function stripTagNonBacktracking(html: string, tagName: string, gtPositions: number[]): string {
  const lower = html.toLowerCase();
  const openLiteral = `<${tagName}`;
  const closeLiteral = `</${tagName}>`;

  const opens = findAllLiteralPositions(lower, openLiteral);
  if (opens.length === 0) return html;
  const closes = findAllLiteralPositions(lower, closeLiteral);

  let result = "";
  let cursor = 0;
  let closeIdx = 0;
  let gtIdx = 0;
  for (const openStart of opens) {
    if (openStart < cursor) continue; // consumed as part of a previous match's removed span

    // Find this open tag's own terminating `>` via the precomputed, sorted position list -
    // a monotonic pointer walk, not a fresh scan per occurrence (see the comment above).
    while (gtIdx < gtPositions.length && gtPositions[gtIdx] < openStart + openLiteral.length) gtIdx++;
    if (gtIdx >= gtPositions.length) {
      // No `>` anywhere for the rest of the document - nothing from here on can be a
      // complete tag at all, so there's nothing left to strip; stop rather than treating the
      // remainder as strippable.
      result += html.slice(cursor);
      cursor = html.length;
      break;
    }
    const openEnd = gtPositions[gtIdx] + 1;

    result += html.slice(cursor, openStart);

    while (closeIdx < closes.length && closes[closeIdx] < openEnd) closeIdx++;
    if (closeIdx < closes.length) {
      // Matching close tag found later in the string - remove the whole [open...close]
      // span, mirroring the original regex's paired alternative.
      cursor = closes[closeIdx] + closeLiteral.length;
      closeIdx++;
    } else {
      // No close tag left anywhere after this open tag - remove only the open tag itself
      // (the original regex's lone/self-closing alternative) and keep scanning after it.
      cursor = openEnd;
    }
  }
  result += html.slice(cursor);
  return result;
}

export function sanitizeEmailHtmlForRender(html: string): string {
  return DANGEROUS_TAGS.reduce((acc, tag) => stripTagNonBacktracking(acc, tag, findAllGtPositions(acc)), html);
}

// EMAIL_BODY_PDF default-ON resolution (Global Constraints): CHROMIUM_PATH if it points at a
// real file, else the well-known Debian package path this Dockerfile installs to. Re-checked
// on every call (not cached) - cheap (a single fs.existsSync) and correct even if the env
// changes between polls, unlike the in-process browser singleton below which IS deliberately
// cached (an expensive launch, not a cheap stat).
function resolveChromiumPath(): string | null {
  const explicit = process.env.CHROMIUM_PATH;
  if (explicit) {
    try {
      if (fs.existsSync(explicit)) return explicit;
    } catch {
      // fall through to the well-known path
    }
  }
  const wellKnown = "/usr/bin/chromium";
  try {
    if (fs.existsSync(wellKnown)) return wellKnown;
  } catch {
    // no usable binary
  }
  return null;
}

/**
 * Whether email-body PDF rendering should even be attempted. Default ON as soon as a usable
 * Chromium binary is found (CHROMIUM_PATH, else the well-known Debian path) - explicit
 * `EMAIL_BODY_PDF=false` disables it regardless of whether a binary is present. This is a
 * gate the CALLER checks before ever invoking `renderEmailHtmlToPdf` - kept separate so a
 * disabled/missing-binary environment never pays for an attempted (and doomed) browser
 * launch on every body-fallback email.
 */
export function emailBodyPdfEnabled(): boolean {
  if (process.env.EMAIL_BODY_PDF === "false") return false;
  return resolveChromiumPath() !== null;
}

// Lazy singleton, one Chromium process per worker (Global Constraints: "launch is ~1s;
// per-message launches would dominate poll time"). Deliberately a Promise (not a resolved
// Browser) cached eagerly on first call, so two renders racing during the same launch share
// the one in-flight launch rather than starting two browsers - poll-inbox runs at
// concurrency 1 (src/lib/queue.ts's workerConcurrency), so this is a defensive belt rather
// than a load-bearing lock, but costs nothing to get right.
let browserPromise: Promise<Browser> | null = null;

// headless: true is "new" headless mode in this puppeteer-core version (the old headless=
// true's replacement, previously spelled headless: "new" - that string form was removed) -
// the plan's "headless new mode" requirement, per puppeteer-core's own docs.
const BASE_LAUNCH_ARGS = ["--disable-gpu", "--disable-dev-shm-usage"];
const NO_SANDBOX_ARGS = ["--no-sandbox", "--disable-setuid-sandbox"];

/**
 * Sandbox posture (Plan 17 fix round, Important finding): Chromium's own sandbox refuses to
 * initialize as root, full stop - so root skips straight to --no-sandbox, there's no
 * sandboxed attempt worth making. As a non-root user (this Dockerfile's runtime stage now
 * runs as a fixed-UID `app` user, not root - see the Dockerfile), this tries a SANDBOXED
 * launch FIRST; only if that actually fails (e.g. the host/container's seccomp or user-
 * namespace policy blocks Chromium's sandbox setup even for a non-root user - the common case
 * under default `docker run`/compose with no extra capabilities granted) does it fall back to
 * --no-sandbox. Either way the blast radius of a renderer-level exploit (a font/codec/parser
 * bug - no JavaScript required, orthogonal to setJavaScriptEnabled(false) and the
 * request-abort below, neither of which stops a memory-safety bug in the renderer itself) is
 * now capped at the unprivileged `app` uid, never root - this is what changed the actual
 * production security posture, whether or not the sandboxed attempt itself succeeds. See the
 * fix-round report for which branch was verified to fire inside the real built image.
 */
async function launchBrowser(executablePath: string): Promise<Browser> {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  if (!isRoot) {
    try {
      return await puppeteer.launch({ executablePath, headless: true, args: BASE_LAUNCH_ARGS });
    } catch (err) {
      console.warn(
        "email-pdf: sandboxed Chromium launch failed as a non-root user, retrying with --no-sandbox",
        err instanceof Error ? err.message : err
      );
    }
  }
  return puppeteer.launch({ executablePath, headless: true, args: [...BASE_LAUNCH_ARGS, ...NO_SANDBOX_ARGS] });
}

async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    const executablePath = resolveChromiumPath();
    if (!executablePath) {
      throw new Error("email-pdf: no Chromium binary found (set CHROMIUM_PATH)");
    }
    browserPromise = launchBrowser(executablePath).catch((err: unknown) => {
      // A failed LAUNCH must not poison future attempts - clear the cached promise so the
      // next render tries again (e.g. a transient resource exhaustion).
      browserPromise = null;
      throw err;
    });
  }
  return browserPromise;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`email-pdf: ${label} exceeded ${ms}ms`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
}

// Plan 17 fix round (Minor): how long closeEmailPdfBrowser waits for a graceful
// `browser.close()` before giving up and force-killing the underlying process instead.
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * Disposes the current browser (if any) - called both on a mid-render failure (crash
 * recovery: the next render relaunches fresh rather than reusing a possibly-wedged process)
 * and from the worker's shutdown hook (src/worker.ts). Safe to call when no browser was ever
 * launched (a no-op) and never throws (best-effort close, same contract as this codebase's
 * other best-effort external-resource cleanups).
 *
 * Bounded (Plan 17 fix round, Minor finding): a wedged Chromium can acknowledge the CDP
 * "close" call at the protocol level without its OS process ever actually exiting - `await
 * browser.close()` would then hang forever, and since this is exactly the function crash
 * recovery calls to get a FRESH browser for the next render, a hang here would itself become
 * the outage. Races the graceful close against CLOSE_TIMEOUT_MS; on timeout (or any other
 * close failure), falls through to `browser.process()?.kill("SIGKILL")` - a hard, immediate
 * kill of the underlying OS process, bypassing whatever wedged the graceful path.
 */
export async function closeEmailPdfBrowser(): Promise<void> {
  const current = browserPromise;
  if (!current) return;
  browserPromise = null;
  try {
    const browser = await current;
    await withTimeout(browser.close(), CLOSE_TIMEOUT_MS, "browser.close()").catch(() => {
      browser.process()?.kill("SIGKILL");
    });
  } catch {
    // Best-effort - the browser never successfully launched, or was already dead, either way.
  }
}

async function renderInBrowser(html: string): Promise<Buffer> {
  const browser = await getBrowser();
  let page: Page | undefined;
  try {
    page = await browser.newPage();
    // Render security (Global Constraints, non-negotiable): JavaScript fully disabled -
    // nothing in the email body can execute regardless of what the sanitizer above missed.
    await page.setJavaScriptEnabled(false);
    // ALL network requests aborted, unconditionally - page.setContent() injects HTML
    // directly (no navigation request of its own), so every request Chromium attempts from
    // here on is something the email body itself referenced (remote images, fonts, tracking
    // pixels, or a plain data exfiltration/SSRF attempt). Broken-image placeholders in the
    // rendered PDF are the accepted trade-off vs. any of that succeeding.
    await page.setRequestInterception(true);
    page.on("request", (req: HTTPRequest) => {
      req.abort().catch(() => {});
    });
    await page.setContent(html, { waitUntil: "domcontentloaded", timeout: RENDER_TIMEOUT_MS });
    const pdfBytes = await page.pdf({ format: "letter", printBackground: true, timeout: RENDER_TIMEOUT_MS });
    return Buffer.from(pdfBytes);
  } finally {
    if (page) {
      await page.close().catch(() => {});
    }
  }
}

/**
 * Renders a (sanitized) email HTML body to a PDF buffer. Throws on: input over
 * MAX_INPUT_HTML_BYTES, any Chromium/launch/render failure, the overall render exceeding
 * RENDER_TIMEOUT_MS, or the resulting PDF over MAX_OUTPUT_PDF_BYTES - every one of these is
 * the caller's cue (mailbox-poll.ts) to fall back to the Plan-16 `.txt` flow instead. A
 * browser/render-level failure (NOT a cap check, which never touches the browser at all, or
 * doesn't indicate the browser itself is unhealthy) disposes the singleton so the next
 * render relaunches fresh rather than reusing a possibly-wedged process.
 */
export async function renderEmailHtmlToPdf(html: string): Promise<Buffer> {
  assertWithinInputCap(html);

  const sanitized = sanitizeEmailHtmlForRender(html);

  let pdf: Buffer;
  try {
    pdf = await withTimeout(renderInBrowser(sanitized), RENDER_TIMEOUT_MS, "render");
  } catch (err) {
    // Crash recovery (Global Constraints): dispose the browser on any render-path failure -
    // a timeout in particular usually means Chromium itself is wedged, not just this one
    // page, so the safest recovery is a fresh process on the next attempt.
    await closeEmailPdfBrowser();
    throw err;
  }

  // The browser itself rendered successfully here - only the output being oversized doesn't
  // indicate anything wrong with the browser process, so this check deliberately sits
  // outside the try/catch above (no disposal on this branch).
  assertWithinOutputCap(pdf);
  return pdf;
}
