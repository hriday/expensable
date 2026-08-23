import { simpleParser, AddressObject, Attachment } from "mailparser";
import { authenticate } from "mailauth";
import { getDomain } from "tldts";
import { ReceiptSource, Prisma, InboundEmailStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { createReceiptFromUpload, createReceiptFromText, isAllowedUploadType } from "@/lib/receipt-files";
import { findUserByInboundAddress } from "@/lib/user-emails";

export type InboundEmailResult = { accepted: number; rejectedReason?: string };

type AuthenticateResult = Awaited<ReturnType<typeof authenticate>>;

function addressesFrom(field: AddressObject | AddressObject[] | undefined): string[] {
  if (!field) return [];
  const objs = Array.isArray(field) ? field : [field];
  return objs.flatMap((o) => o.value.map((v) => v.address).filter((a): a is string => !!a));
}

/** Domain portion of an email address, lowercased. Empty string if there's no `@`. */
export function domainOf(address: string): string {
  const at = address.lastIndexOf("@");
  return at === -1 ? "" : address.slice(at + 1).toLowerCase();
}

/**
 * Registrable-domain ("relaxed"/eTLD+1) alignment (L11): two domains align when they share
 * the same registrable domain per the public suffix list — `mail.example.com` aligns with
 * `example.com` (both -> `example.com`), but a delegated subdomain at a *different*
 * registrable domain does not. Uses `tldts` (ships transitively via mailauth) for the PSL
 * lookup. Falls back to the previous label-suffix compare only for inputs `tldts` can't
 * resolve to a registrable domain (e.g. bare hostnames with no recognized suffix), so the
 * gate never gets *weaker* than before for those. Used both as the aligned-SPF leg in
 * `evaluateInboundAuth` and the aligned-DKIM check in `authenticationResultsPass`.
 */
function domainsAligned(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const ra = getDomain(a);
  const rb = getDomain(b);
  if (ra && rb) return ra === rb;
  return a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * H5 (poller auth): decides whether the tenant's own mail-flow (Microsoft EOP) authenticated
 * the sender, read out of the message's `Authentication-Results` header(s) as Graph reports
 * them. EOP strips any inbound `Authentication-Results` from external senders and stamps its
 * own authoritative one, so these values are trustworthy for a message that arrived in the
 * tenant mailbox. Accepts on a DMARC pass (which by definition already proves the header-From
 * is aligned), OR an aligned DKIM pass (a `dkim=pass` whose `header.d` registrable-aligns with
 * the sender's From domain). All header values are scanned (there can be several AR rows).
 * A pure, exported function so the poller can enforce it without a second Graph round trip and
 * it stays independently testable over canned header strings.
 */
export function authenticationResultsPass(headerValues: string[], senderDomain: string, expectedAuthservId: string): boolean {
  const domain = senderDomain.toLowerCase();
  const expected = (expectedAuthservId ?? "").trim().toLowerCase();
  // Fail closed: with no configured authserv-id we cannot tell our own EOP's authoritative
  // stamp from an attacker-embedded one, so nothing is trusted (the caller rejects).
  if (!domain || !expected) return false;
  for (const raw of headerValues) {
    const headerValue = raw ?? "";
    // RFC 7601 §5: only the receiving MTA (EOP) strips inbound AR headers bearing ITS OWN
    // authserv-id; a foreign authserv-id is preserved verbatim. An attacker can therefore
    // embed `Authentication-Results: evil.example; dmarc=pass header.from=<victim-alt>` and
    // have Graph hand it back. Pin the authserv-id (the token before the first `;`, ignoring
    // an optional version number) to our configured EOP value and evaluate ONLY matching
    // headers — every foreign-authserv-id header is ignored outright.
    if (authservIdOf(headerValue) !== expected) continue;
    const value = headerValue.toLowerCase();
    // DMARC pass implies From-alignment by definition — sufficient on its own.
    if (/\bdmarc=pass\b/.test(value)) return true;
    // Aligned DKIM: any `dkim=pass ... header.d=<domain>` whose signing domain
    // registrable-aligns with the sender's From domain.
    const dkimRe = /\bdkim=pass\b[^;]*/g;
    let m: RegExpExecArray | null;
    while ((m = dkimRe.exec(value)) !== null) {
      const dMatch = m[0].match(/header\.d=([a-z0-9.-]+)/);
      if (dMatch && domainsAligned(dMatch[1], domain)) return true;
    }
  }
  return false;
}

/**
 * The authserv-id of an `Authentication-Results` header value (RFC 7601 §2.2): the first
 * token before the first `;`, dropping an optional trailing version integer. Graph returns the
 * header value without the `Authentication-Results:` field name, so the value starts at the
 * authserv-id. Lowercased for case-insensitive comparison.
 */
function authservIdOf(headerValue: string): string {
  const beforeSemi = (headerValue.split(";")[0] ?? "").trim();
  return (beforeSemi.split(/\s+/)[0] ?? "").toLowerCase();
}

/**
 * Decides whether a mailauth `authenticate()` result is enough to trust the message's
 * envelope/header identity, per the three-leg gate documented on `handleInboundEmail`:
 * DMARC pass, OR an aligned DKIM signature, OR SPF pass aligned (relaxed) with the header
 * From domain. Extracted as a pure function (over mailauth's result shape plus the two
 * domains it needs) purely so each leg is independently testable without having to fake a
 * full SPF/DKIM/DMARC pass through mailauth itself.
 */
export function evaluateInboundAuth(
  result: Pick<AuthenticateResult, "dmarc" | "dkim" | "spf">,
  envelopeFromDomain: string,
  headerFromDomain: string
): boolean {
  // Leg 1 - DMARC pass: the strongest signal, since DMARC itself already computes
  // alignment between the header From domain and the (aligned) SPF/DKIM results.
  const dmarcPass = Boolean(result.dmarc && result.dmarc.status.result === "pass");

  // Leg 2 - aligned DKIM: a DKIM signature that both verified and whose signing domain
  // (`status.aligned`) matches the header From domain, for senders that publish DKIM but
  // no DMARC record.
  const alignedDkimPass = result.dkim.results.some((r) => r.status.result === "pass" && r.status.aligned);

  // Leg 3 - aligned SPF: an SPF pass on its own only proves the *envelope* sender's domain
  // is authorized for the connecting IP - it says nothing about the header From address an
  // attacker could forge independently. Requiring the envelope-from (or SPF-evaluated)
  // domain to align with the header From domain closes that gap while still accepting
  // SPF-only senders (e.g. default O365 tenants that don't sign with DKIM) whose envelope
  // and header domains genuinely match.
  const spfPass = Boolean(result.spf && result.spf.status.result === "pass");
  const alignedSpfPass = spfPass && domainsAligned(envelopeFromDomain, headerFromDomain);

  return dmarcPass || alignedDkimPass || alignedSpfPass;
}

/**
 * Audits an `inbound_email.rejected` event for a message that was refused before (or
 * without) matching to a registered user - actorId is null since there's no authenticated
 * actor at this point. Exported so the SMTP listener (`src/inbound-smtp.ts`) can use the
 * same audit shape for a reject path that short-circuits before `handleInboundEmail` even
 * runs (an oversized message, which is rejected unparsed).
 */
export async function auditInboundEmailRejected(from: string, reason: string): Promise<void> {
  await db.auditLog.create({
    data: {
      actorId: null,
      action: "inbound_email.rejected",
      targetType: "User",
      targetId: from || "unknown",
      detail: { from, reason },
    },
  });
}

// H6(c): a message whose `Date:` header is older than this bounded window is rejected as a
// likely DKIM replay (signatures never expire, so an old signed message can otherwise be
// re-injected forever). 14 days is comfortably longer than any realistic delivery delay for
// a receipt a user actually just sent, while still slamming the window on stale captures.
const STALE_MESSAGE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Handles a raw inbound email (called by the SMTP listener after the message body has
 * been fully received). Parses with mailparser, gates on the recipient address, verifies
 * DMARC-or-aligned-DKIM-or-aligned-SPF (unless bypassed for dev/testing - see
 * `evaluateInboundAuth` for what each leg means and why all three are needed, notably to
 * let SPF-only senders like default O365 tenants pass without DKIM/DMARC), matches the
 * sender to a registered user by primary or verified alternate email, then runs each
 * allowed-type attachment through the standard upload pipeline (ReceiptSource.EMAIL). This
 * never throws / never bounces - every rejection path resolves to an audited
 * `{ accepted: 0, rejectedReason }`, and the SMTP layer always ACKs the message regardless
 * of outcome.
 */
export async function handleInboundEmail(
  raw: Buffer,
  opts: {
    skipAuth?: boolean;
    envelopeSender?: string;
    envelopeRecipients?: string[];
    remoteAddress?: string;
    heloHostname?: string;
  } = {}
): Promise<InboundEmailResult> {
  const mail = await simpleParser(raw);
  const from = mail.from?.value?.[0]?.address ?? "";

  // C1 (CRITICAL — duplicate From): a message carrying more than one `From:` header, or a
  // single `From:` with more than one address, is fundamentally ambiguous and must be
  // rejected before any auth/identity decision. mailauth computes DKIM alignment against the
  // FIRST From address while mailparser's `mail.from.value` resolves to the LAST — so an
  // attacker who DKIM-signs for a domain they control (first From) can pass aligned-DKIM
  // while the sender-match below resolves a victim's address (last From) and files the
  // receipt into the victim's account, with no trace of the forgery in the audit trail.
  // `mail.headerLines` preserves each raw header line (duplicates included), so the count
  // catches the two-header case; `mail.from.value.length` catches the one-header-two-address
  // case. (See the identity-binding check in the auth block below, which additionally binds
  // the matched identity to mailauth's own aligned parse.)
  const fromHeaderCount = mail.headerLines.filter((h) => h.key === "from").length;
  const fromAddressCount = mail.from?.value?.length ?? 0;
  if (fromHeaderCount > 1 || fromAddressCount > 1) {
    const reason = "ambiguous From";
    await auditInboundEmailRejected(from, reason);
    return { accepted: 0, rejectedReason: reason };
  }

  // H6(c) — DKIM replay: a DKIM signature never expires, so a signed message a user sent
  // long ago can be replayed byte-for-byte forever. Reject a message whose `Date:` header is
  // older than a bounded window. (A signed replay carries the signer's original — now stale —
  // Date; a message with no Date can't be aged, so it falls through to the other replay gates:
  // the Message-ID dedupe and the signed-recipient check.)
  if (mail.date && Date.now() - mail.date.getTime() > STALE_MESSAGE_MAX_AGE_MS) {
    const reason = "stale message";
    await auditInboundEmailRejected(from, reason);
    return { accepted: 0, rejectedReason: reason };
  }

  // H6(a) — DKIM replay: the recipient gate must be satisfied by the message's own header
  // To/Cc (which a DKIM signature covers when To/Cc are in the signed header set), NOT by the
  // SMTP envelope alone. The envelope RCPT TO is client-chosen and unsigned, so a replayed
  // signed message can be re-injected with any RCPT TO — accepting on the envelope alone let
  // that replay through. Envelope recipients are therefore no longer sufficient on their own;
  // the receipts address must appear in the header To/Cc.
  const receiptsAddress = (process.env.RECEIPTS_EMAIL_ADDRESS ?? "").toLowerCase();
  const headerRecipients = [...addressesFrom(mail.to), ...addressesFrom(mail.cc)].map((a) => a.toLowerCase());
  const recipientMatch = !!receiptsAddress && headerRecipients.includes(receiptsAddress);
  if (!recipientMatch) {
    const reason = "wrong recipient";
    await auditInboundEmailRejected(from, reason);
    return { accepted: 0, rejectedReason: reason };
  }

  // L7: INBOUND_EMAIL_ALLOW_UNAUTHENTICATED is a local-dev/test convenience (skip SPF/DKIM/DMARC
  // entirely) with no legitimate production use — a prod .env carrying it forward (copy-paste,
  // stale override) would silently disable inbound-email authentication. Ignore it outright in
  // production rather than trusting the operator to have unset it.
  const allowUnauthenticatedRequested = process.env.INBOUND_EMAIL_ALLOW_UNAUTHENTICATED === "1";
  if (allowUnauthenticatedRequested && process.env.NODE_ENV === "production") {
    console.warn("[email-inbound] INBOUND_EMAIL_ALLOW_UNAUTHENTICATED=1 is set in production — ignoring it, inbound auth stays enforced");
  }
  const allowUnauthenticated = allowUnauthenticatedRequested && process.env.NODE_ENV !== "production";
  if (!opts.skipAuth && !allowUnauthenticated) {
    // Authenticate against the *envelope* sender (MAIL FROM) when the SMTP listener gives
    // us one - that's what SPF actually validates - falling back to the header From only
    // for direct/test callers that don't have an SMTP session. The header From is always
    // the identity we match against a user below, and is deliberately never the thing SPF
    // validates. `ip`/`helo` are threaded through from the SMTP session (session.
    // remoteAddress / session.hostNameAppearsAs) when available - mailauth's SPF check
    // needs the connecting IP to evaluate the sender's SPF record at all; without it SPF
    // can only ever come back "none"/"temperror", never "pass".
    const envelopeSender = opts.envelopeSender ?? from;
    const result = await authenticate(raw, {
      sender: envelopeSender,
      ...(opts.remoteAddress ? { ip: opts.remoteAddress } : {}),
      ...(opts.heloHostname ? { helo: opts.heloHostname } : {}),
    });

    // See `evaluateInboundAuth` for the three acceptance legs (DMARC / aligned DKIM /
    // aligned SPF) and why each is needed. SPF/DKIM passing on their own, *unaligned* with
    // the header From domain, do NOT prove the message legitimately came from the header
    // From address: an attacker can pass SPF/DKIM for a domain they control while forging
    // an unrelated header From address (e.g. a registered user's address at a completely
    // different domain).
    const authOk = evaluateInboundAuth(result, domainOf(envelopeSender), domainOf(from));

    // C1 (identity binding): mailauth computes DKIM alignment against its OWN parse of the
    // From header(s) — `result.dkim.headerFrom`, aligning against `headerFrom[0]`. Bind the
    // identity we file the receipt under (`from` = mail.from.value[0]) to that exact value:
    // require a single header-From equal to `from` (case-insensitive). This guarantees the
    // identity that passed auth is provably the identity matched below, closing the
    // duplicate-From split at its root even if mailparser and mailauth were ever to resolve
    // an ambiguous header differently. `result.dkim.headerFrom` is populated for every
    // message mailauth parses, signed or not (node_modules/mailauth/lib/dkim/dkim-verifier.js).
    const alignedHeaderFrom = (result.dkim?.headerFrom ?? []).map((a) => a.toLowerCase());
    const identityBound = alignedHeaderFrom.length === 1 && alignedHeaderFrom[0] === from.toLowerCase();

    if (!authOk || !identityBound) {
      const reason = "authentication failed";
      await auditInboundEmailRejected(from, reason);
      return { accepted: 0, rejectedReason: reason };
    }
  }

  // Plan 21: primary email OR a verified alternate — one shared lookup with the poller.
  const user = await findUserByInboundAddress(from);
  if (!user) {
    const reason = "unknown sender";
    await auditInboundEmailRejected(from, reason);
    return { accepted: 0, rejectedReason: reason };
  }

  // H6(b) — DKIM replay: require a Message-ID and dedupe on it (the poller's
  // `InboundEmail` unique-on-messageId row). A byte-identical replay carries the same
  // Message-ID; the unique constraint turns the second (and every subsequent) injection into
  // an audited no-op skip, so a single captured signed message can't be re-filed N times as N
  // receipts. A message with NO Message-ID would sidestep the dedupe entirely, so it's
  // rejected outright — every legitimate MUA sets a Message-ID, and it's part of the
  // DKIM-signed header set, so a replayer can't strip or rewrite it to dodge this without
  // breaking the very signature the replay relies on.
  const messageId = mail.messageId ?? "";
  if (!messageId) {
    const reason = "missing Message-ID";
    await auditInboundEmailRejected(from, reason);
    return { accepted: 0, rejectedReason: reason };
  }
  let inboundId: string;
  try {
    // Insert PENDING first, then settle to a terminal status after the attachment outcome
    // (mirroring the poller), so a zero-attachment or mid-crash message isn't permanently
    // deduped as though it had been fully PROCESSED.
    const row = await db.inboundEmail.create({
      data: { messageId, from, receivedAt: mail.date ?? new Date(), status: InboundEmailStatus.PENDING, reason: null },
    });
    inboundId = row.id;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const reason = "duplicate message";
      await auditInboundEmailRejected(from, reason);
      return { accepted: 0, rejectedReason: reason };
    }
    throw err;
  }

  const attachments = (mail.attachments ?? [])
    // L8: drop inline (cid-referenced / contentDisposition "inline") attachments — signature
    // logos and other body decoration, not receipts a user deliberately attached — matching
    // the poller's `isInline !== true` filter, so they never become billable scans/receipts.
    .filter((a: Attachment) => a.contentDisposition !== "inline" && a.related !== true)
    .map((a: Attachment) => ({
      filename: a.filename ?? null,
      contentType: a.contentType,
      bytes: a.content,
    }));

  const result = await processInboundAttachments({ id: user.id, email: user.email }, attachments, from);
  await db.inboundEmail.update({
    where: { id: inboundId },
    data:
      result.accepted > 0
        ? { status: InboundEmailStatus.PROCESSED, reason: null }
        : { status: InboundEmailStatus.REJECTED, reason: result.rejectedReason ?? "no usable attachments" },
  });
  return result;
}

/**
 * Runs a sender-matched message's attachments through the shared upload pipeline
 * (allowed-type filtering, `createReceiptFromUpload` with `ReceiptSource.EMAIL` - which
 * itself enqueues the scan job on commit and, downstream via the scan job's notification
 * wiring, the confirmation email - and the accepted/rejected audit trail). Factored out of
 * `handleInboundEmail` so the O365 mailbox poller (`src/lib/mailbox-poll.ts`) can run the
 * exact same post-sender-match logic without duplicating it: `handleInboundEmail` itself is
 * just parse-and-gate (recipient, auth, sender match) followed by a call to this. A
 * per-attachment failure (e.g. too large) doesn't abort the rest of the message - it's
 * simply not counted toward `accepted`.
 *
 * `auditFrom` is the sender address to record on the accepted/rejected audit log entry -
 * the *original* header/envelope address as the caller saw it (SMTP: the parsed header
 * From; the poller: Graph's `from.emailAddress.address`), deliberately kept distinct from
 * `user.email` (the matched account's canonical, possibly differently-cased, address) so
 * the audit trail preserves the real provenance of the message rather than silently
 * normalizing it away.
 *
 * `auditSource` (Plan 17): optional marker added to the ACCEPTED audit's `detail.source` -
 * used by mailbox-poll.ts's PDF-first body-fallback branch (passes `"body-pdf"`) to feed a
 * synthetic `email-body.pdf` "attachment" through this exact same pipeline while still
 * letting the audit trail distinguish it from a real, sender-attached file. Every existing
 * caller (SMTP's handleInboundEmail, the poller's real-attachment branch) omits it, so their
 * audit `detail` is byte-for-byte unchanged - no `source` key at all, same as before Plan 17.
 */
export async function processInboundAttachments(
  user: { id: string; email: string },
  attachments: Array<{ filename: string | null; contentType: string; bytes: Buffer }>,
  auditFrom: string,
  auditSource?: string
): Promise<InboundEmailResult> {
  const usable = attachments.filter((a) => isAllowedUploadType(a.contentType));

  let accepted = 0;
  for (const attachment of usable) {
    try {
      await createReceiptFromUpload(
        user.id,
        { name: attachment.filename ?? "attachment", type: attachment.contentType, bytes: attachment.bytes },
        ReceiptSource.EMAIL
      );
      accepted++;
    } catch {
      // Per-attachment failure (e.g. too large) doesn't abort the rest of the message.
    }
  }

  if (accepted === 0) {
    const reason = "no usable attachments";
    await db.auditLog.create({
      data: {
        actorId: user.id,
        action: "inbound_email.rejected",
        targetType: "User",
        targetId: user.id,
        detail: { from: auditFrom, reason },
      },
    });
    return { accepted: 0, rejectedReason: reason };
  }

  await db.auditLog.create({
    data: {
      actorId: user.id,
      action: "inbound_email.accepted",
      targetType: "User",
      targetId: user.id,
      detail: auditSource ? { from: auditFrom, count: accepted, source: auditSource } : { from: auditFrom, count: accepted },
    },
  });
  return { accepted };
}

// Tags whose OPEN or CLOSE marks a natural receipt-row boundary (paragraphs, table
// rows/cells, list items, headings, line breaks, table/section wrappers) — become a newline
// in stripAllTagsNonBacktracking below, so receipt lines (merchant, line items, totals)
// don't get glued into one run-on string. Any other tag (inline formatting like
// <strong>/<span>, <img>, leftover markup) is stripped to a single space instead, so
// adjacent words never get glued together either.
const LINE_BREAK_TAG_NAMES = new Set([
  "br", "p", "div", "tr", "td", "th", "li",
  "h1", "h2", "h3", "h4", "h5", "h6",
  "table", "tbody", "thead",
]);

// H7 fix round (Critical, caught in review): this used to be two separate regex passes —
// `LINE_BREAK_TAGS.replace(...)` (`<\/?(br|p|div|...)\b[^>]*>`) then a generic
// `/<[^>]+>/g` strip — and BOTH have the exact same `[^>]*`/`[^>]+`-backtracking O(n^2) shape
// already fixed for <script>/<style> above: many `<` occurrences with no `>` anywhere (e.g.
// `"<a".repeat(80_000)`, ~160KB, well under the 2MB byte cap) make the char class greedily
// consume to the end of the string then backtrack to failure at EVERY occurrence — measured
// at ~19s for that exact input on the unfixed regexes. The <script>/<style> regression tests
// only exercised tag names that happen to be ReDoS-safe by not appearing in these two
// regexes' hot path the same way; this input shape (any tag name at all, no closing `>`)
// slipped through.
//
// Replaced with a single non-backtracking pass, same design as email-pdf.ts's tag stripper:
// precompute every `>` position with ONE linear `indexOf` scan, then walk forward from each
// `<` (found via `indexOf`, cursor only ever advances) to the next `>` at or after it via a
// monotonic pointer into that precomputed list — never a fresh scan-to-end per `<`. If NO
// `>` remains anywhere in the rest of the document, the remaining text is left untouched
// (matching the original regexes' own behavior: no match anywhere means no replacement),
// not dropped. Doing LINE_BREAK_TAGS's newline-vs-space distinction and the generic strip in
// one pass is both faster and behaviorally identical to running them as two sequential
// regexes (LINE_BREAK_TAGS's own matches always fully spanned `<...>`, so nothing it
// replaced could ever also match the generic pass).
function findAllPositionsOf(html: string, char: string): number[] {
  const positions: number[] = [];
  let idx = html.indexOf(char);
  while (idx !== -1) {
    positions.push(idx);
    idx = html.indexOf(char, idx + 1);
  }
  return positions;
}

// Given a tag's inner text (the slice strictly between `<` and `>`), decides newline vs.
// space. `/^\/?([a-zA-Z0-9]+)/` is a single, unambiguous greedy quantifier over one bounded
// slice (not re-run per document position) - safe, and mirrors the original regex's
// `<\/?(name)\b` shape (optional leading `/` for a closing tag, then the bare tag name).
const TAG_NAME_RE = /^\/?([a-zA-Z0-9]+)/;

function isLineBreakTagSpan(inner: string): boolean {
  const name = TAG_NAME_RE.exec(inner)?.[1]?.toLowerCase();
  return !!name && LINE_BREAK_TAG_NAMES.has(name);
}

function stripAllTagsNonBacktracking(html: string): string {
  const gtPositions = findAllPositionsOf(html, ">");

  let result = "";
  let cursor = 0;
  let gtIdx = 0;
  for (;;) {
    const ltIdx = html.indexOf("<", cursor);
    if (ltIdx === -1) {
      result += html.slice(cursor);
      break;
    }
    result += html.slice(cursor, ltIdx);

    while (gtIdx < gtPositions.length && gtPositions[gtIdx] < ltIdx) gtIdx++;
    if (gtIdx >= gtPositions.length) {
      // No `>` anywhere for the rest of the document - nothing from here on can be a
      // complete tag, so (matching the original regexes) leave it as literal text.
      result += html.slice(ltIdx);
      break;
    }

    const gtPos = gtPositions[gtIdx];
    result += isLineBreakTagSpan(html.slice(ltIdx + 1, gtPos)) ? "\n" : " ";
    cursor = gtPos + 1;
    gtIdx++;
  }
  return result;
}

// Plan 16 Task 2 fix round (Important finding): a single choke point bounding the converted
// body's size — disk (storeReceiptText), prompt size (scanner.ts's contentFor sends the
// whole .txt as a text block), AND the scanner's up-to-3-call retry composition all key off
// this one string, so capping it here bounds all three at once rather than needing a
// separate limit at each site (the sibling image-upload path has its own cap, MAX_UPLOAD_MB,
// at the storage layer only — this is the body-text equivalent, applied earlier/upstream
// instead since there's no separate "upload size" step for a converted email body).
// Generous for any real receipt (~5k tokens) — genuine receipt emails are never remotely
// close to this.
export const MAX_BODY_TEXT_CHARS = 20_000;

const TRUNCATION_MARKER = "\n[truncated — original email body exceeded the size limit]";

// H7 (ReDoS): a hard byte budget the two backtracking-prone-in-their-old-form regexes below
// never see past — defense in depth alongside the non-backtracking scanner itself
// (stripBlockNonBacktracking), bounding total work even if some other backtracking-regex
// tag-stripping step were ever added here later. Byte-cap (not JS string length), since
// email HTML is routinely multi-byte UTF-8; slicing mid-character can leave a partial
// trailing sequence, which Buffer#toString replaces with U+FFFD — harmless for text
// extraction. Same 2MB value as email-pdf's MAX_INPUT_HTML_BYTES (both bound "how much raw
// email-body HTML this process will ever process"), but declared as its OWN constant rather
// than imported from email-pdf.ts: several tests mock "@/lib/email-pdf" wholesale (a
// reasonable thing to do — it launches a real Chromium browser), and importing a live
// binding from a module other files legitimately mock would silently break the moment a
// test's mock factory doesn't happen to re-export this unrelated constant too.
const MAX_HTML_INPUT_BYTES = 2 * 1024 * 1024; // 2MB

function capHtmlInputBytes(html: string): string {
  if (Buffer.byteLength(html, "utf-8") <= MAX_HTML_INPUT_BYTES) return html;
  return Buffer.from(html, "utf-8").subarray(0, MAX_HTML_INPUT_BYTES).toString("utf-8");
}

// H7 (ReDoS): non-backtracking replacement for the old
// `<script[\s\S]*?<\/script>` / `<style[\s\S]*?<\/style>` lazy-dotall regexes, which were
// O(n^2) on input containing many complete open tags (e.g. `<script>`) with no matching
// close anywhere — each failed match retried the lazy scan from the very next character,
// re-scanning to the end of the string every time.
//
// Built entirely on plain `String#indexOf` (NOT regex) — a first attempt here used
// `<tag\b[^>]*>` to find the open tag's own terminating `>`, which reintroduced the exact
// same O(n^2) shape: `[^>]*` backtracking-to-fail at every one of many "<script" start
// positions when the input has no `>` character anywhere at all (e.g. `"<script".repeat(N)`
// with no closing bracket ever) costs O(remaining) per position, O(n^2) total. `indexOf`
// has no backtracking to exploit — each call is a single forward scan — and mirrors the
// original regex's own semantics exactly: the "open tag" trigger is just the literal
// substring `<script`/`<style` (no requirement that it even have its own closing `>`), same
// as the original lazy-dotall pattern's `<script` prefix. The cursor only ever advances, so
// total work is bounded by the input length exactly once (one indexOf scan to find the open
// literal, at most one more to find the close literal, repeated only as many times as there
// are real open/close pairs — see the "no close" branch below for why an unclosed tag can't
// trigger a repeat scan-to-end). If an open tag is found with NO matching close anywhere
// after it, everything from that open tag to the end of the string is dropped instead of
// continuing to search (the one deliberate behavior change from the original regex, and
// exactly the fix the security review calls for — email-inbound.ts's body-text extraction
// has no legitimate use for content after an unclosed <script>/<style> anyway, and stopping
// immediately is what keeps a run of many unclosed tags from each independently triggering
// their own scan-to-end).
function stripBlockNonBacktracking(html: string, tagName: "script" | "style"): string {
  const lower = html.toLowerCase();
  const openLiteral = `<${tagName}`;
  const closeLiteral = `</${tagName}>`;

  let result = "";
  let cursor = 0;
  for (;;) {
    const openIdx = lower.indexOf(openLiteral, cursor);
    if (openIdx === -1) {
      result += html.slice(cursor);
      break;
    }
    result += html.slice(cursor, openIdx);
    const closeIdx = lower.indexOf(closeLiteral, openIdx + openLiteral.length);
    if (closeIdx === -1) break; // no close anywhere after - drop the rest, see comment above
    result += " "; // matches the original regex's `.replace(re, " ")` - never glues adjacent words
    cursor = closeIdx + closeLiteral.length;
  }
  return result;
}

// Plan 16 Task 2 (email-body receipts): converts a forwarded HTML e-receipt's body into
// plain text good enough for the scanner to read as a receipt — strips <script>/<style>
// blocks entirely (their content is never meaningful receipt text), strips all remaining
// tags, decodes the small set of HTML entities that actually show up in real e-receipts,
// and collapses per-line whitespace while dropping blank lines. A small local helper
// (no new dependency) — deliberately not a full HTML parser, since receipt emails
// (Revel/Square/airline-style) are simple enough that this covers them without one. Output is
// capped at MAX_BODY_TEXT_CHARS, with a visible truncation marker appended so both the model
// and any human reader (the .txt preview surfaces) know the text was cut short.
export function htmlToText(html: string): string {
  const withoutScriptsAndStyles = stripBlockNonBacktracking(stripBlockNonBacktracking(capHtmlInputBytes(html), "script"), "style");
  const withLineBreaks = stripAllTagsNonBacktracking(withoutScriptsAndStyles);

  const decoded = withLineBreaks
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");

  const joined = decoded
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");

  if (joined.length > MAX_BODY_TEXT_CHARS) {
    return joined.slice(0, MAX_BODY_TEXT_CHARS) + TRUNCATION_MARKER;
  }
  return joined;
}

// The minimum length (non-whitespace characters) a converted body must reach before it's
// worth storing/scanning as a receipt — short enough to catch a real (if terse) e-receipt,
// long enough to skip a one-line "your order is on its way" notification with no amounts.
export const MIN_BODY_TEXT_CHARS = 40;

/**
 * Plan 16 Task 2: the txt-body entry point, called when a sender-matched message yielded
 * zero usable attachments (after inline filtering) but has body text substantial enough to
 * read as a receipt (the ≥40-non-whitespace-char gate is the caller's job — see
 * mailbox-poll.ts — since only the caller knows whether the body was even worth converting
 * in the first place). Stores the given (already HTML-stripped) text as a `.txt` evidence
 * file via createReceiptFromText — which itself enqueues the scan job — and audits
 * `inbound_email.accepted` with a `source: "body"` marker so the audit trail distinguishes
 * a body-derived receipt from an attachment-derived one, same shape otherwise as
 * `processInboundAttachments`'s own success audit.
 */
export async function processInboundBodyText(
  user: { id: string; email: string },
  text: string,
  auditFrom: string
): Promise<InboundEmailResult> {
  await createReceiptFromText(user.id, text, ReceiptSource.EMAIL);
  await db.auditLog.create({
    data: {
      actorId: user.id,
      action: "inbound_email.accepted",
      targetType: "User",
      targetId: user.id,
      detail: { from: auditFrom, count: 1, source: "body" },
    },
  });
  return { accepted: 1 };
}
