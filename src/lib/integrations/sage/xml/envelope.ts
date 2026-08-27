// Pure XML layer for the Sage Intacct XML Web Services gateway (Sage live connector, Task 1):
// builds the <request> envelope and parses the <response>, turning any Intacct fault into a
// thrown SageApiError. Kept pure (no fetch, no db) so it is trivially unit-testable and so the
// gateway (Task 2) can own only the HTTP + session concerns. Never interpolate a raw value into
// XML without escapeXml() — creds, memos, and report names can all contain XML metacharacters.
import { XMLParser } from "fast-xml-parser";

export class SageApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SageApiError";
  }
}

export function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function xmlDateFields(d: Date): { year: string; month: string; day: string } {
  return {
    year: String(d.getUTCFullYear()),
    month: String(d.getUTCMonth() + 1).padStart(2, "0"),
    day: String(d.getUTCDate()).padStart(2, "0"),
  };
}

export type SageAuth =
  | { sessionid: string }
  | { login: { userId: string; companyId: string; userPassword: string } };

function authXml(auth: SageAuth): string {
  if ("sessionid" in auth) {
    return `<sessionid>${escapeXml(auth.sessionid)}</sessionid>`;
  }
  const { userId, companyId, userPassword } = auth.login;
  return `<login><userid>${escapeXml(userId)}</userid><companyid>${escapeXml(
    companyId,
  )}</companyid><password>${escapeXml(userPassword)}</password></login>`;
}

export function buildEnvelope(args: {
  senderId: string;
  senderPassword: string;
  controlId: string;
  auth: SageAuth;
  functionsXml: string;
}): string {
  const { senderId, senderPassword, controlId, auth, functionsXml } = args;
  return `<?xml version="1.0" encoding="UTF-8"?>
<request>
  <control>
    <senderid>${escapeXml(senderId)}</senderid>
    <password>${escapeXml(senderPassword)}</password>
    <controlid>${escapeXml(controlId)}</controlid>
    <uniqueid>false</uniqueid>
    <dtdversion>3.0</dtdversion>
    <includewhitespace>false</includewhitespace>
  </control>
  <operation>
    <authentication>${authXml(auth)}</authentication>
    <content>${functionsXml}</content>
  </operation>
</request>`;
}

export type SageResult = { controlId: string; key: string | null; objects: Record<string, string>[] };

const parser = new XMLParser({
  ignoreAttributes: true, // we never need attributes (count/listtype) — object rows are read by tag
  parseTagValue: false, // keep RECORDNO/key etc. as strings, never coerce to number
  trimValues: true,
});

// Intacct wraps its human-readable fault text in <errormessage><error><description2> (falling
// back to <description>). Flattens however many <error>s into one message. Never throws itself.
function faultMessage(errormessage: unknown): string {
  const errors = collectErrors(errormessage);
  const parts = errors
    .map((e) => e.description2 || e.description || e.errorno || "")
    .map((s) => String(s).trim())
    .filter(Boolean);
  return parts.length > 0 ? parts.join("; ") : "Sage Intacct request failed";
}

function collectErrors(
  errormessage: unknown,
): { description2?: string; description?: string; errorno?: string }[] {
  if (!errormessage || typeof errormessage !== "object") return [];
  const error = (errormessage as Record<string, unknown>).error;
  if (Array.isArray(error)) return error as Record<string, string>[];
  if (error && typeof error === "object") return [error as Record<string, string>];
  return [];
}

function statusFailed(node: unknown): boolean {
  return (
    !!node && typeof node === "object" && (node as Record<string, unknown>).status === "failure"
  );
}

export function parseResponse(xml: string): SageResult[] {
  const doc = parser.parse(xml) as Record<string, unknown>;
  const response = (doc.response ?? {}) as Record<string, unknown>;

  const control = (response.control ?? {}) as Record<string, unknown>;
  if (statusFailed(control)) {
    throw new SageApiError(faultMessage(control.errormessage));
  }

  const operation = (response.operation ?? {}) as Record<string, unknown>;
  const authentication = (operation.authentication ?? {}) as Record<string, unknown>;
  if (statusFailed(authentication)) {
    throw new SageApiError(faultMessage(authentication.errormessage));
  }

  const rawResults = operation.result;
  const resultNodes = (Array.isArray(rawResults) ? rawResults : rawResults ? [rawResults] : []) as Record<
    string,
    unknown
  >[];

  const out: SageResult[] = [];
  for (const result of resultNodes) {
    if (statusFailed(result)) {
      throw new SageApiError(faultMessage(result.errormessage));
    }
    out.push({
      controlId: result.controlid != null ? String(result.controlid) : "",
      key: result.key != null ? String(result.key) : null,
      objects: extractObjects(result.data),
    });
  }
  return out;
}

// A readByQuery/getAPISession result's payload is under <data>; its single child tag (e.g.
// <apbill>, <vendor>, <api>) is the object (or an array of them). Normalizes to a list of
// flat string maps of that object's scalar fields.
function extractObjects(data: unknown): Record<string, string>[] {
  if (!data || typeof data !== "object") return [];
  const rows: Record<string, string>[] = [];
  for (const value of Object.values(data as Record<string, unknown>)) {
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (item && typeof item === "object") {
        const flat: Record<string, string> = {};
        for (const [k, v] of Object.entries(item as Record<string, unknown>)) {
          if (v != null && typeof v !== "object") flat[k] = String(v);
        }
        rows.push(flat);
      }
    }
  }
  return rows;
}
