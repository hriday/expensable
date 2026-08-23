import { describe, it, expect } from "vitest";
import { htmlToText } from "@/lib/email-inbound";
import { MAX_INPUT_HTML_BYTES } from "@/lib/email-pdf";

// H7 (ReDoS): the old `<script[\s\S]*?<\/script>` / `<style[\s\S]*?<\/style>` lazy-dotall
// regexes were O(n^2) on input containing many complete open tags with no matching close
// anywhere - measured on the actual regex, ~700KB of "<script" blocks hung the event loop
// for ~15s, and ~7MB (well within real mail-server limits) for hours. htmlToText now
// byte-caps its input and uses a non-backtracking scanner instead - these regression tests
// prove both defenses actually work, not just that the code compiles.
describe("htmlToText (H7 ReDoS fix)", () => {
  it("strips a huge run of complete, unclosed <script> opens in well under 1s", () => {
    // ~1.6MB - comfortably under MAX_INPUT_HTML_BYTES, so this exercises the non-backtracking
    // SCANNER itself, not just the byte-cap short-circuit.
    const evil = "<script>".repeat(200_000);
    expect(Buffer.byteLength(evil, "utf-8")).toBeLessThan(MAX_INPUT_HTML_BYTES);

    const start = Date.now();
    const out = htmlToText(evil);
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    expect(out).not.toContain("<script>");
  });

  it("handles the literal ReDoS-input shape from the security review (repeated '<script' with no closing '>' at all) in well under 1s", () => {
    const evil = "<script".repeat(200_000);
    const start = Date.now();
    expect(() => htmlToText(evil)).not.toThrow();
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("byte-caps input far larger than MAX_INPUT_HTML_BYTES and still completes in well under 1s", () => {
    // ~16MB of complete unclosed <script> tags - close to the "~7MB blocks for hours" case
    // from the security review. Only the non-backtracking fix (not the byte cap alone)
    // keeps this fast, since even a capped-then-backtracking regex over 2MB would still be
    // unacceptably slow (quadratic scaling means 2MB is still a meaningful fraction of the
    // "hours" seen at 7MB).
    const evil = "<script>".repeat(2_000_000);
    expect(Buffer.byteLength(evil, "utf-8")).toBeGreaterThan(MAX_INPUT_HTML_BYTES);

    const start = Date.now();
    const out = htmlToText(evil);
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    expect(out).not.toContain("<script>");
  });

  it("still strips complete <script>/<style> blocks (including content) when they ARE properly closed", () => {
    const html = "<html><head><style>body{color:red}</style></head><body><script>trackOrder();</script><p>Total 5.46</p></body></html>";
    const out = htmlToText(html);
    expect(out).not.toContain("trackOrder");
    expect(out).not.toContain("color:red");
    expect(out).toContain("Total 5.46");
  });

  // H7 fix round (Critical, caught in review): the <script>/<style> fix above only replaced
  // TWO of the four backtracking-prone regexes htmlToText ran - LINE_BREAK_TAGS
  // (`<\/?(br|p|div|...)\b[^>]*>`) and the generic `/<[^>]+>/g` tag strip both have the exact
  // same `[^>]*`/`[^>]+`-backtracking O(n^2) shape, and neither is specific to
  // <script>/<style> tag names, so the regression tests above (which only used
  // <script>/<style> shapes) never exercised them. Reproduced against the real unmodified
  // htmlToText before this fix: `"<a".repeat(80_000)` (~160KB, well under the byte cap)
  // hung for ~19s. These two inputs are the exact adversarial shape the finding is about.
  it("H7 fix round: '<a' repeated 80,000 times (any non-script/style tag, no closing '>') completes in well under 1s", () => {
    const evil = "<a".repeat(80_000);
    const start = Date.now();
    const out = htmlToText(evil);
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    expect(out.length).toBeGreaterThan(0);
  });

  it("H7 fix round: '<div ' repeated 100,000 times (unclosed, no '>' anywhere) completes in well under 1s", () => {
    const evil = "<div ".repeat(100_000);
    const start = Date.now();
    const out = htmlToText(evil);
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(1000);
    expect(out.length).toBeGreaterThan(0);
  });

  it("LINE_BREAK_TAGS-class tags still become newlines and other tags still become spaces (behavior preserved by the unified non-backtracking pass)", () => {
    expect(htmlToText("<div>a</div><div>b</div>")).toBe("a\nb");
    expect(htmlToText("<table><tr><td>x</td><td>y</td></tr></table>")).toBe("x\ny");
    expect(htmlToText("<p><strong>Total</strong>Due</p>")).toBe("Total Due");
    expect(htmlToText("Line1<br>Line2")).toBe("Line1\nLine2");
    // A tag name that merely starts with a LINE_BREAK_TAGS name (e.g. "trx" starts with
    // "tr") must NOT be treated as a line-break tag - exact tag-name match only, same as the
    // original regex's `\b` word-boundary requirement.
    expect(htmlToText("<trx>a</trx>b")).toBe("a b");
  });
});
