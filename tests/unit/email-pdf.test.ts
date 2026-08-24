import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  sanitizeEmailHtmlForRender,
  emailBodyPdfEnabled,
  assertWithinInputCap,
  assertWithinOutputCap,
  renderEmailHtmlToPdf,
  closeEmailPdfBrowser,
  MAX_INPUT_HTML_BYTES,
  MAX_OUTPUT_PDF_BYTES,
} from "@/lib/email-pdf";

describe("sanitizeEmailHtmlForRender (defensive strip, belt+suspenders alongside JS-disabled + request-abort)", () => {
  it("strips <script>...</script>, including its content", () => {
    expect(sanitizeEmailHtmlForRender("<p>hi</p><script>alert(1)</script><p>bye</p>")).toBe("<p>hi</p><p>bye</p>");
  });

  it("strips <iframe src=...>...</iframe>", () => {
    expect(sanitizeEmailHtmlForRender('<div><iframe src="http://evil.example"></iframe></div>')).toBe("<div></div>");
  });

  it("strips <object>...</object>", () => {
    expect(sanitizeEmailHtmlForRender('<p>a</p><object data="x.swf"></object><p>b</p>')).toBe("<p>a</p><p>b</p>");
  });

  it("strips a void <embed> tag with no matching closing tag anywhere", () => {
    expect(sanitizeEmailHtmlForRender('<p>a</p><embed src="x.swf"><p>b</p>')).toBe("<p>a</p><p>b</p>");
  });

  it("is case-insensitive", () => {
    expect(sanitizeEmailHtmlForRender("<SCRIPT>alert(1)</SCRIPT><IFrame src=x></IFrame>")).toBe("");
  });

  it("strips multiple occurrences, script and iframe mixed", () => {
    const html = '<script>a()</script><table><tr><td>Total</td></tr></table><iframe src="x"></iframe>';
    expect(sanitizeEmailHtmlForRender(html)).toBe("<table><tr><td>Total</td></tr></table>");
  });

  it("leaves ordinary receipt markup completely untouched", () => {
    const html = '<html><body><table><tr><td>DogPatch Bakehouse</td></tr><tr><td>Total</td><td>5.46</td></tr></table><img src="cid:logo"></body></html>';
    expect(sanitizeEmailHtmlForRender(html)).toBe(html);
  });

  // H7 (ReDoS): the old regex's paired alternative (`<tag...>[\s\S]*?<\/tag>`) was O(n^2) on
  // input with many complete open tags of the same name and NO matching close anywhere - each
  // occurrence's lazy quantifier scanned all the way to the end of the (shrinking) remainder
  // before falling back to the lone-tag alternative. This regression test proves the
  // non-backtracking find-all + two-pointer-merge replacement stays fast on exactly that
  // input shape, for all four dangerous tag names.
  it("H7 ReDoS regression: many complete, unclosed <script>/<iframe>/<object>/<embed> tags strip in well under 1s", () => {
    for (const tag of ["script", "iframe", "object", "embed"]) {
      const evil = `<${tag}>`.repeat(200_000);
      const start = Date.now();
      const out = sanitizeEmailHtmlForRender(evil);
      const elapsedMs = Date.now() - start;

      expect(elapsedMs).toBeLessThan(1000);
      expect(out).not.toContain(`<${tag}>`);
    }
  });

  // Unlike email-inbound.ts's htmlToText (which drops to end-of-string on a missing close,
  // since body-text extraction has no use for trailing content after a hostile
  // <script>/<style> run), email-pdf's sanitizer must preserve the ORIGINAL regex's
  // lone-tag-only removal for an unclosed tag - re-asserted here specifically against a
  // large, otherwise-legitimate-looking document with one genuinely unclosed <embed> deep
  // inside it, to prove the non-backtracking rewrite didn't change that behavior under load.
  it("preserves trailing content after a single unclosed tag even in a large document", () => {
    const filler = "<p>ordinary receipt line</p>".repeat(50_000);
    const html = `${filler}<embed src="x.swf">${filler}`;
    const out = sanitizeEmailHtmlForRender(html);
    expect(out).toBe(`${filler}${filler}`);
  });
});

describe("caps (Plan 17 Global Constraints: 2MB input pre-render, 10MB output post-render)", () => {
  it("assertWithinInputCap passes under the cap, throws over it", () => {
    expect(() => assertWithinInputCap("a".repeat(100))).not.toThrow();
    expect(() => assertWithinInputCap("a".repeat(MAX_INPUT_HTML_BYTES + 1))).toThrow(/input HTML too large/);
  });

  it("assertWithinInputCap counts UTF-8 BYTES, not JS string length", () => {
    // Each "€" is 1 UTF-16 code unit but 3 UTF-8 bytes - a string just over half the cap in
    // JS .length terms is already over the byte cap.
    const chars = Math.floor(MAX_INPUT_HTML_BYTES / 3) + 10;
    expect(() => assertWithinInputCap("€".repeat(chars))).toThrow(/input HTML too large/);
  });

  it("assertWithinOutputCap passes under the cap, throws over it", () => {
    expect(() => assertWithinOutputCap(Buffer.alloc(100))).not.toThrow();
    expect(() => assertWithinOutputCap(Buffer.alloc(MAX_OUTPUT_PDF_BYTES + 1))).toThrow(/rendered PDF too large/);
  });
});

describe("emailBodyPdfEnabled (env gate)", () => {
  // Scoped to this describe block only - NOT a top-level afterEach, which would also fire
  // after each test inside the "real Chromium render" describe below and undo ITS beforeAll
  // env stub before its later tests run (the bug that broke this file on the first pass).
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("explicit EMAIL_BODY_PDF=false disables it even with a real binary at CHROMIUM_PATH", () => {
    const tmpBinary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "email-pdf-test-")), "fake-chromium");
    fs.writeFileSync(tmpBinary, "");
    vi.stubEnv("CHROMIUM_PATH", tmpBinary);
    vi.stubEnv("EMAIL_BODY_PDF", "false");
    expect(emailBodyPdfEnabled()).toBe(false);
  });

  it("default ON: true as soon as CHROMIUM_PATH points at a real file, no explicit env needed", () => {
    const tmpBinary = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "email-pdf-test-")), "fake-chromium");
    fs.writeFileSync(tmpBinary, "");
    vi.stubEnv("CHROMIUM_PATH", tmpBinary);
    vi.stubEnv("EMAIL_BODY_PDF", "");
    expect(emailBodyPdfEnabled()).toBe(true);
  });

  it("false when CHROMIUM_PATH doesn't point at a real file and there's no well-known binary either", () => {
    vi.stubEnv("CHROMIUM_PATH", "/definitely/does/not/exist/chromium-binary");
    // Only assert false if this host genuinely has no well-known-path binary either - keeps
    // this test honest (not host-dependent) rather than assuming macOS/CI never has one.
    const wellKnownExists = fs.existsSync("/usr/bin/chromium");
    expect(emailBodyPdfEnabled()).toBe(wellKnownExists);
  });
});

describe("renderEmailHtmlToPdf: input cap short-circuits before ever touching a browser", () => {
  it("throws on oversized input without launching Chromium (CHROMIUM_PATH left unset/invalid)", async () => {
    vi.stubEnv("CHROMIUM_PATH", "/definitely/does/not/exist/chromium-binary");
    try {
      await expect(renderEmailHtmlToPdf("a".repeat(MAX_INPUT_HTML_BYTES + 1))).rejects.toThrow(/input HTML too large/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// Plan 17: "check for a usable Chromium/Chrome binary... do NOT download one; if Chrome
// exists, point CHROMIUM_PATH at it for a real local render test and report the result; if
// not, the skipIf tests skip and say so." Checks a short list of well-known locations
// (env override, this Mac's installed Google Chrome, common Linux/Docker paths) - never
// downloads anything itself.
function findLocalBrowserBinary(): string | null {
  const candidates = [
    process.env.CHROMIUM_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ].filter((p): p is string => !!p);
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

const LOCAL_BROWSER = findLocalBrowserBinary();
console.log(
  LOCAL_BROWSER && process.env.CI
    ? "[email-pdf.test.ts] running in CI - real-Chromium render tests are SKIPPED (sandboxed browser launch is unreliable on CI runners; deterministic sanitizer/caps/env-gate tests above still run)"
    : LOCAL_BROWSER
      ? `[email-pdf.test.ts] real-Chromium render tests WILL run against: ${LOCAL_BROWSER}`
      : "[email-pdf.test.ts] no local Chromium/Chrome binary found - real-Chromium render tests are SKIPPED (deterministic tests above still cover sanitizer/caps/env-gate)"
);

describe.skipIf(!LOCAL_BROWSER || process.env.CI)("real Chromium render (only runs when a local binary is found - see console output above for which)", () => {
  beforeAll(() => {
    vi.stubEnv("CHROMIUM_PATH", LOCAL_BROWSER!);
  });

  afterAll(async () => {
    await closeEmailPdfBrowser();
    vi.unstubAllEnvs();
  });

  it("renders simple sanitized receipt HTML to valid, non-trivial PDF bytes", async () => {
    const html = "<html><body><table><tr><td>DogPatch Bakehouse</td></tr><tr><td>Total</td><td>5.46</td></tr></table></body></html>";
    const pdf = await renderEmailHtmlToPdf(html);
    expect(pdf.subarray(0, 4).toString("latin1")).toBe("%PDF"); // PDF magic bytes
    expect(pdf.length).toBeGreaterThan(100);
    expect(pdf.length).toBeLessThan(MAX_OUTPUT_PDF_BYTES);
  }, 30000);

  it("aborts EVERY network request the email body references - a local tracker/image URL never receives a hit", async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits++;
      res.writeHead(200, { "Content-Type": "image/png" });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const html = `<html><body><img src="http://127.0.0.1:${port}/tracker.png"><p>Receipt</p></body></html>`;
      const pdf = await renderEmailHtmlToPdf(html);
      expect(pdf.subarray(0, 4).toString("latin1")).toBe("%PDF");
      expect(hits).toBe(0); // the request-interception abort must have blocked it entirely
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30000);

  it("survives closeEmailPdfBrowser() mid-lifecycle - the next render relaunches a fresh browser", async () => {
    const first = await renderEmailHtmlToPdf("<p>first</p>");
    expect(first.subarray(0, 4).toString("latin1")).toBe("%PDF");

    await closeEmailPdfBrowser();

    const second = await renderEmailHtmlToPdf("<p>second, after a fresh relaunch</p>");
    expect(second.subarray(0, 4).toString("latin1")).toBe("%PDF");
  }, 30000);
});
