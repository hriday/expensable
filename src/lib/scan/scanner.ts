import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import fs from "node:fs";
import path from "node:path";
import { extractionSchema, Extraction } from "./schema";
import { buildScanPrompt, wrapUntrustedEmailBody } from "./prompt";
import { taxSanityWarnings, TaxTypeString } from "@/lib/tax";

const MEDIA: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };

let defaultClient: Anthropic | null = null;
function client(): Anthropic {
  if (!defaultClient) defaultClient = new Anthropic();
  return defaultClient;
}

// Plan 16 Task 1: the SDK's `messages.parse` helper (node_modules/@anthropic-ai/sdk/lib/
// parser.js) THROWS a bare `AnthropicError` — not a subclass, and NOT a null
// `parsed_output` — when the model's response text fails to parse/validate against
// `output_config.format` (our zodOutputFormat). Before this fix, that throw propagated
// straight out of `attempt()`, so the existing "parsed_output was null → retry with
// feedback" path (below) never got a chance to fire for a validation failure, only for the
// (rarer) case where the response has no text content block at all. This is what
// crash-looped on the 2026-08-10 incident: a logo image made the model emit an empty
// `merchant` string, zod rejected it, and the raw zod issue dump became the job's
// `scanError` instead of triggering a retry.
//
// Every OTHER failure this call can throw (network errors, auth, rate limits, 5xx, request
// timeouts) surfaces as an `APIError` subclass — and `APIError extends AnthropicError` (see
// core/error.js), so a plain `instanceof Anthropic.AnthropicError` check would ALSO catch
// those and silently swallow transport failures that BullMQ needs to see in order to retry
// the job. Excluding the `APIError` subtree is therefore required, not just conservative.
// The message-prefix check is an extra, narrow belt: the only other bare-`AnthropicError`
// throws anywhere in this SDK version are for streaming/pagination/middleware misuse (see
// core/streaming.js, core/pagination.js, core/middleware.js) that this non-streaming
// `.parse()` call path can't reach today — checking the message anyway means a future SDK
// release adding some other bare-`AnthropicError` case here doesn't silently get treated as
// "just retry the extraction" if it isn't the structured-output failure we're targeting.
function isStructuredOutputParseError(err: unknown): boolean {
  return (
    err instanceof Anthropic.AnthropicError &&
    !(err instanceof Anthropic.APIError) &&
    /^Failed to parse structured output:/.test(err.message)
  );
}

function contentFor(filePath: string) {
  const ext = path.extname(filePath).toLowerCase();
  // Plan 16 Task 2: an email-body receipt stored as `.txt` (createReceiptFromText,
  // src/lib/receipt-files.ts) is sent as a plain text content block, not base64 image/
  // document data — the schema, retries, and tax sanity machinery downstream are otherwise
  // completely unaware this receipt didn't come from an image at all.
  if (ext === ".txt") {
    const text = fs.readFileSync(filePath, "utf-8");
    // M10: this body is attacker-authored email text — fence it in the untrusted delimiter
    // (with breakout tokens neutralized) rather than splicing it verbatim into the prompt.
    return { type: "text" as const, text: wrapUntrustedEmailBody(text) };
  }
  const data = fs.readFileSync(filePath).toString("base64");
  if (ext === ".pdf") {
    return { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data } };
  }
  const media = MEDIA[ext];
  if (!media) throw new Error(`unsupported receipt file type: ${ext}`);
  return { type: "image" as const, source: { type: "base64" as const, media_type: media as "image/jpeg", data } };
}

export async function scanReceiptFile(
  filePath: string,
  categories: Array<{ name: string; description: string }>,
  injectedClient?: Anthropic
): Promise<Extraction> {
  const anthropic = injectedClient ?? client();
  const model = process.env.CLAUDE_SCAN_MODEL ?? "claude-opus-5";
  const block = contentFor(filePath);
  const prompt = buildScanPrompt(categories);

  const attempt = async (extra?: string) => {
    let response;
    try {
      response = await anthropic.messages.parse({
        model,
        max_tokens: 8192,
        output_config: { effort: "low", format: zodOutputFormat(extractionSchema) },
        system: prompt,
        messages: [{
          role: "user",
          content: [block, { type: "text", text: extra ?? "Extract this receipt." }],
        }],
      });
    } catch (err) {
      if (isStructuredOutputParseError(err)) return null; // falls into the same retry-with-feedback path as a structurally-empty parse
      throw err; // network/API errors must still propagate so BullMQ retries the transport failure
    }
    if (response.stop_reason === "refusal") throw new ScanRefusedError();
    return response.parsed_output as Extraction | null;
  };

  let extraction: Extraction;
  const first = await attempt();
  if (first) {
    extraction = extractionSchema.parse(first);
  } else {
    const second = await attempt("Extract this receipt. Your previous output did not match the required schema — follow the schema exactly, using null for unknown fields.");
    if (!second) throw new Error("scan produced no schema-valid output after retry");
    extraction = extractionSchema.parse(second);
  }

  // Unreadable-image content guard (Plan 16 Task 1, fix round 1): a schema-VALID extraction
  // can still carry no actual receipt content — e.g. an inline email logo, a signature
  // image, a blank page. merchant/merchantNormalized AND total are all nullable (see
  // schema.ts) precisely so the model can honestly report "nothing readable here" instead
  // of being forced to invent a non-empty string or a fabricated total — the original
  // `total === 0` heuristic (fix round 1 review) was an unverified proxy: nothing in the
  // prompt told the model 0 meant "not found", so a hallucinated non-zero total on a blank
  // image could silently defeat the guard. `total === 0` is kept alongside `=== null` as a
  // belt, not the primary signal, since a genuinely free/complimentary receipt could still
  // legitimately print $0.00 with no merchant/line items in some edge case.
  // Deliberately checked BEFORE the tax re-read retry below, and does not feed into it —
  // there's nothing tax-shaped to re-read on a non-receipt image, so this must throw
  // immediately rather than spend a third model call re-asking for taxes that don't exist.
  if (extraction.merchant === null && (extraction.total === null || extraction.total === 0) && extraction.lineItems.length === 0) {
    throw new ScanUnreadableError("no receipt content found in this image");
  }

  // Tax re-read retry (Plan 15 Task 2): composes with the schema retry above (worst case:
  // 1 initial + 1 schema retry + 1 tax retry = 3 calls, bounded). Only fires when the
  // tip-aware sanity check actually has something to say — which taxSanityWarnings itself
  // already scopes to Canadian jurisdictions (foreign/unknown jurisdictions always return
  // []), so there's no separate jurisdiction check needed here, and zero added cost on the
  // warning-free happy path.
  let warnings = taxSanityWarnings(warningsInputFor(extraction));
  if (warnings.length > 0) {
    const retryPrompt = `Extract this receipt. Your extracted taxes did not reconcile: ${warnings.join("; ")}. Re-read the printed tax lines character by character; do not infer or compute tax amounts — transcribe them.`;
    const retryRaw = await attempt(retryPrompt);
    if (retryRaw) {
      const retryExtraction = extractionSchema.parse(retryRaw);
      const retryWarnings = taxSanityWarnings(warningsInputFor(retryExtraction));
      // Keep whichever attempt has FEWER warnings; a tie goes to the retry (the later
      // attempt) per the plan's tie-break rule.
      if (retryWarnings.length <= warnings.length) {
        extraction = retryExtraction;
        warnings = retryWarnings;
      }
    }
  }

  return extraction;
}

function warningsInputFor(ex: Extraction) {
  return {
    jurisdiction: ex.jurisdiction,
    total: ex.total,
    tip: ex.tip,
    taxes: ex.taxes.map((t) => ({ type: t.type as TaxTypeString, amount: t.amount })),
  };
}

export class ScanRefusedError extends Error {
  constructor() { super("scan request was refused by the model's safety system"); }
}

// Plan 16 Task 1: a schema-valid extraction with no actual receipt content (see the content
// guard above) — surfaces verbatim as the receipt's `scanError` through the existing
// FAILED path (src/jobs/scan-receipt.ts catches any thrown Error and persists
// `err.message`), so a logo/blank image reads as "no receipt content found in this image"
// instead of a raw zod issue dump.
export class ScanUnreadableError extends Error {}
