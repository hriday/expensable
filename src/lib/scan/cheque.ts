import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

// Mirrors src/lib/scan/scanner.ts's structure for a second, narrower extraction task:
// reading the MICR-encoded numbers off a Canadian void cheque.

export const chequeSchema = z.object({
  transitNumber: z.string().regex(/^\d{5}$/).nullable(),
  institutionNumber: z.string().regex(/^\d{3}$/).nullable(),
  accountNumber: z.string().regex(/^\d{5,12}$/).nullable(),
});

export type ChequeExtraction = z.infer<typeof chequeSchema>;

const MEDIA: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };

let defaultClient: Anthropic | null = null;
function client(): Anthropic {
  if (!defaultClient) defaultClient = new Anthropic();
  return defaultClient;
}

function contentFor(filePath: string, bytesOverride?: Buffer) {
  const ext = path.extname(filePath).toLowerCase();
  // The cheque file on disk is encrypted at rest (H4); callers that already hold the plaintext
  // bytes pass them here so we never read (and would fail to decode) the ciphertext.
  const data = (bytesOverride ?? fs.readFileSync(filePath)).toString("base64");
  if (ext === ".pdf") {
    return { type: "document" as const, source: { type: "base64" as const, media_type: "application/pdf" as const, data } };
  }
  const media = MEDIA[ext];
  if (!media) throw new Error(`unsupported cheque file type: ${ext}`);
  return { type: "image" as const, source: { type: "base64" as const, media_type: media as "image/jpeg", data } };
}

const PROMPT = `You are reading a voided Canadian bank cheque to extract the three MICR-encoded routing numbers printed along the bottom edge of the cheque, in this left-to-right order: cheque number, transit number (branch), institution number (bank), account number.

Rules:
- transitNumber: the 5-digit branch transit number (e.g. "00152"). Null if unreadable or not present.
- institutionNumber: the 3-digit financial institution number (e.g. "004" for TD, "003" for RBC, "006" for National Bank, "010" for CIBC, "016" for HSBC, "030" for BMO, "039" for Laurentian, "540" for Manulife). Null if unreadable or not present.
- accountNumber: the account number, 5-12 digits, immediately following the institution number in the MICR line (ignore the leading cheque number and any trailing symbols). Null if unreadable or not present.

Do not invent digits. If a number is smudged, cropped, or otherwise not confidently readable, return null for that field rather than guessing.`;

export async function scanCheque(filePath: string, injectedClient?: Anthropic, plaintextBytes?: Buffer): Promise<ChequeExtraction> {
  const anthropic = injectedClient ?? client();
  const model = process.env.CLAUDE_SCAN_MODEL ?? "claude-opus-5";
  const block = contentFor(filePath, plaintextBytes);

  const attempt = async (extra?: string) => {
    const response = await anthropic.messages.parse({
      model,
      max_tokens: 1024,
      output_config: { effort: "low", format: zodOutputFormat(chequeSchema) },
      system: PROMPT,
      messages: [{
        role: "user",
        content: [block, { type: "text", text: extra ?? "Extract the transit, institution, and account numbers from this void cheque." }],
      }],
    });
    if (response.stop_reason === "refusal") throw new ChequeScanRefusedError();
    return response.parsed_output as ChequeExtraction | null;
  };

  const first = await attempt();
  if (first) return chequeSchema.parse(first);
  const second = await attempt("Extract the transit, institution, and account numbers. Your previous output did not match the required schema — follow the schema exactly, using null for unknown fields.");
  if (second) return chequeSchema.parse(second);
  throw new Error("scan produced no schema-valid output after retry");
}

export class ChequeScanRefusedError extends Error {
  constructor() { super("scan request was refused by the model's safety system"); }
}
