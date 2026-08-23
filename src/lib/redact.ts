// M6: redact PII from AuditLog `detail` before it reaches an AUDITOR-facing surface — the
// yearly archive package (audit-log.csv, shipped to an external accountant/CRA) and the live
// auditor report view. AuditLog.detail sweeps in employee phone numbers, third-party sender
// phone/email addresses, and raw provider error/response bodies; none of that belongs in an
// external audit package.
//
// Redaction is key-based and recursive, so it's robust to nesting and never depends on the
// action string. Banking's `{ changed: ["accountNumber", ...] }` carries FIELD NAMES only (no
// values) and hits none of the PII keys, so it passes through untouched — we deliberately do
// not over-redact non-PII.

// Keys whose string value is a phone number → keep last 4 digits, mask the rest.
const PHONE_KEYS = new Set(["phone"]);
// Keys whose string value is an email/address → keep the first local char + domain, mask the rest.
const EMAIL_KEYS = new Set(["from", "to", "email"]);
// Keys carrying provider error strings / raw response bodies → strip entirely.
const STRIP_KEYS = new Set(["error", "response", "rawResponse", "body"]);

export function maskPhone(value: string): string {
  const digits = value.replace(/\D/g, "");
  if (digits.length === 0) return "***";
  const last4 = digits.slice(-4);
  // Preserve a leading "+" and one country-code digit when present (e.g. "+1***4821").
  const cc = value.startsWith("+") && digits.length > 4 ? `+${digits.slice(0, 1)}` : "";
  return `${cc}***${last4}`;
}

export function maskEmail(value: string): string {
  const at = value.indexOf("@");
  if (at <= 0) return value.length <= 1 ? "***" : `${value[0]}***`;
  return `${value[0]}***${value.slice(at)}`;
}

/**
 * Returns a redacted copy of an AuditLog `detail` value. `action` is accepted for context (and
 * future action-specific rules) but redaction is purely key-based today. Non-object details
 * (null, strings, numbers) are returned unchanged — the PII always lives under a named key.
 */
export function redactAuditDetail(action: string, detail: unknown): unknown {
  void action;
  return redactValue(detail);
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value === null || typeof value !== "object") return value;

  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (STRIP_KEYS.has(key)) {
      out[key] = "[redacted]";
    } else if (typeof v === "string" && PHONE_KEYS.has(key)) {
      out[key] = maskPhone(v);
    } else if (typeof v === "string" && EMAIL_KEYS.has(key)) {
      out[key] = maskEmail(v);
    } else {
      out[key] = redactValue(v);
    }
  }
  return out;
}
