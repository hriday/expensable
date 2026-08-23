import { Prisma, InboundEmailStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { graphEnabled, graphFetch, graphMissingConfigReasons } from "@/lib/graph";
import { enqueueInboundRejectedEmail } from "@/lib/queue";
import {
  processInboundAttachments,
  processInboundBodyText,
  auditInboundEmailRejected,
  authenticationResultsPass,
  domainOf,
  htmlToText,
  MIN_BODY_TEXT_CHARS,
} from "@/lib/email-inbound";
import { renderEmailHtmlToPdf, emailBodyPdfEnabled } from "@/lib/email-pdf";
import { findUserByInboundAddress } from "@/lib/user-emails";

type GraphMessage = {
  id: string;
  internetMessageId: string;
  from?: { emailAddress?: { name?: string; address?: string } };
  receivedDateTime: string;
  hasAttachments: boolean;
  // Plan 16 Task 2: fetched alongside the rest of the message (added to the $select below)
  // so the body-text fallback never needs a second Graph round trip — "the poll already has
  // the message." contentType is "html" | "text" per Graph; content is HTML markup in the
  // (overwhelmingly common) "html" case, run through htmlToText either way since a plain
  // "text" body is already safe input for it (no tags to strip).
  body?: { contentType?: string; content?: string };
  // H5 (poller auth): the message's raw internet headers, fetched via the $select below so the
  // poller can read the tenant EOP's `Authentication-Results` stamp without a second Graph
  // round trip. Each entry is a `{ name, value }` header pair; there can be several
  // `Authentication-Results` rows (EOP + ARC), all of which are scanned.
  internetMessageHeaders?: Array<{ name?: string; value?: string }>;
};

type GraphFileAttachment = {
  "@odata.type": string;
  name: string;
  contentType: string;
  contentBytes?: string;
  // Graph flags logo/signature images embedded in the HTML body (referenced via cid:) as
  // isInline: true — decoration, not a receipt a user attached on purpose. Optional/absent
  // means "not inline" (a real, deliberately-attached file), same as Graph's own default.
  isInline?: boolean;
  // L9: Graph returns this on every attachment (the base Attachment resource's own `size`
  // property) without needing an explicit $select. Checked BEFORE `contentBytes` is
  // base64-decoded below, so an oversized attachment's payload is never even decoded into
  // memory, let alone written to disk / handed to sharp or heic-convert.
  size?: number;
};

// Reason used both when there were never any attachments/body worth trying, AND when the
// body fallback was attempted but the converted text didn't clear MIN_BODY_TEXT_CHARS —
// one reason string for "nothing usable anywhere in this message," per the plan.
const NO_RECEIPT_CONTENT_REASON = "no receipt content (no usable attachments, empty body)";

type GraphFolder = { id: string; displayName: string };

type TerminalFolder = "Processed" | "Rejected";

const STUCK_PENDING_THRESHOLD_MS = 24 * 60 * 60 * 1000;

// In-module cache of the mailbox's Processed/Rejected child folder ids, so a busy poll
// doesn't re-list/re-create them per message. Cleared implicitly on process restart -
// deliberately not exported/persisted, since re-resolving on the next poll is cheap and
// correct even if the folders were renamed/deleted out of band.
const folderIdCache = new Map<TerminalFolder, string>();

function mailbox(): string {
  return process.env.RECEIPTS_MAILBOX ?? "";
}

/** The message's sender address exactly as Graph reported it (trimmed only - no case
 * normalization), used both as the dedupe row's provenance and the audit trail's `from`.
 * Sender-matching against `User.email` is case-insensitive at the query layer, so callers
 * don't need to lowercase this themselves. */
function rawFromAddress(message: GraphMessage): string {
  return (message.from?.emailAddress?.address ?? "").trim();
}

async function ensureFolder(name: TerminalFolder): Promise<string | null> {
  const cached = folderIdCache.get(name);
  if (cached) return cached;

  try {
    const listRes = await graphFetch(
      `/users/${encodeURIComponent(mailbox())}/mailFolders?$filter=${encodeURIComponent(`displayName eq '${name}'`)}`
    );
    const listJson = (await listRes.json()) as { value: GraphFolder[] };
    let folder = listJson.value.find((f) => f.displayName === name);
    if (!folder) {
      const createRes = await graphFetch(`/users/${encodeURIComponent(mailbox())}/mailFolders`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName: name }),
      });
      folder = (await createRes.json()) as GraphFolder;
    }
    folderIdCache.set(name, folder.id);
    return folder.id;
  } catch (err) {
    console.error(`mailbox-poll: failed to resolve "${name}" folder`, err);
    return null;
  }
}

async function markRead(messageId: string): Promise<void> {
  try {
    await graphFetch(`/users/${encodeURIComponent(mailbox())}/messages/${messageId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ isRead: true }),
    });
  } catch (err) {
    console.error("mailbox-poll: failed to mark message read", err);
  }
}

// Best-effort: move a message to its terminal folder, falling back to just marking it read
// if the folder can't be resolved or the move itself fails. Never throws - a folder-move
// failure must not abort the batch, and the message's InboundEmail row (already committed
// with its final status) is the source of truth either way.
async function moveToFolder(messageId: string, name: TerminalFolder): Promise<void> {
  const folderId = await ensureFolder(name);
  if (folderId) {
    try {
      await graphFetch(`/users/${encodeURIComponent(mailbox())}/messages/${messageId}/move`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ destinationId: folderId }),
      });
      return;
    } catch (err) {
      console.error(`mailbox-poll: failed to move message to ${name}`, err);
    }
  }
  await markRead(messageId);
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

/**
 * Runs the full sender-match + attachment pipeline for a message whose `InboundEmail`
 * dedupe row already exists (`inboundId`, currently PENDING) - shared by both a fresh
 * message (row just inserted) and a reprocessed PENDING duplicate (a prior attempt crashed,
 * or hit a transient failure, before reaching a terminal status). Always ends by writing
 * the row's terminal status/reason and moving the message to the matching folder.
 */
async function processMessage(message: GraphMessage, inboundId: string): Promise<"processed" | "rejected"> {
  const auditFrom = rawFromAddress(message);

  // Plan 21: primary email OR a verified alternate — one shared lookup with the SMTP path.
  const user = await findUserByInboundAddress(auditFrom);
  if (!user) {
    const reason = "unknown sender";
    await db.inboundEmail.update({ where: { id: inboundId }, data: { status: InboundEmailStatus.REJECTED, reason } });
    await auditInboundEmailRejected(auditFrom, reason);
    await moveToFolder(message.id, "Rejected");
    return "rejected";
  }

  // H5 (poller auth): unlike the SMTP path, the poller never ran SPF/DKIM/DMARC itself — it
  // trusted Graph's `from` outright. That was defensible while every matched sender was a
  // tenant-domain address protected by Microsoft EOP anti-spoof, but Plan 21 broke that by
  // matching verified ALTERNATE addresses at third-party domains (personal Gmail/etc.), which
  // EOP does not authoritatively protect against external→external spoofing. So for a sender
  // matched via an alternate (i.e. the From isn't the account's primary tenant address),
  // require a DMARC pass OR an aligned-DKIM pass in the tenant EOP's `Authentication-Results`
  // stamp before filing anything — mirroring the SMTP path's reject-on-auth-failure. Primary
  // tenant-domain senders stay covered by EOP and are unaffected.
  const matchedAlternate = auditFrom.trim().toLowerCase() !== user.email.toLowerCase();
  if (matchedAlternate) {
    // The `Authentication-Results` stamp is only trustworthy when we can pin it to OUR EOP's
    // authserv-id (RFC 7601 §5 — EOP strips only its own; a foreign authserv-id is preserved
    // and could be attacker-forged). With `INBOUND_AUTHSERV_ID` unset we can't make that
    // distinction, so we fail closed: an alternate-matched sender is rejected as
    // "authentication unverifiable" (operators must configure the id to enable the path).
    const expectedAuthservId = (process.env.INBOUND_AUTHSERV_ID ?? "").trim();
    if (!expectedAuthservId) {
      const reason = "authentication unverifiable";
      await db.inboundEmail.update({ where: { id: inboundId }, data: { status: InboundEmailStatus.REJECTED, reason } });
      await auditInboundEmailRejected(auditFrom, reason);
      await moveToFolder(message.id, "Rejected");
      return "rejected";
    }
    const authResultsHeaders = (message.internetMessageHeaders ?? [])
      .filter((h) => (h.name ?? "").toLowerCase() === "authentication-results")
      .map((h) => h.value ?? "");
    if (!authenticationResultsPass(authResultsHeaders, domainOf(auditFrom), expectedAuthservId)) {
      const reason = "authentication failed";
      await db.inboundEmail.update({ where: { id: inboundId }, data: { status: InboundEmailStatus.REJECTED, reason } });
      await auditInboundEmailRejected(auditFrom, reason);
      await moveToFolder(message.id, "Rejected");
      return "rejected";
    }
  }

  let attachments: Array<{ filename: string | null; contentType: string; bytes: Buffer }> = [];
  if (message.hasAttachments) {
    const attRes = await graphFetch(`/users/${encodeURIComponent(mailbox())}/messages/${message.id}/attachments`);
    const attJson = (await attRes.json()) as { value: GraphFileAttachment[] };
    // L9: skip anything over MAX_UPLOAD_MB using Graph's own reported `size` BEFORE
    // base64-decoding `contentBytes` below — a message with many/large attachments must not
    // have every one of them decoded into memory just to find out storeReceiptUpload was
    // always going to reject it on size.
    const maxAttachmentBytes = Number(process.env.MAX_UPLOAD_MB ?? 15) * 1024 * 1024;
    attachments = (attJson.value ?? [])
      // isInline: true means decoration (a logo/signature the client rendered inline via
      // cid: reference), not a receipt the user deliberately attached — excluded from the
      // candidate set entirely, same as the plan's binding rule.
      .filter((a) => a["@odata.type"] === "#microsoft.graph.fileAttachment" && a.isInline !== true)
      .filter((a) => {
        if (typeof a.size === "number" && a.size > maxAttachmentBytes) {
          console.warn(`mailbox-poll: skipping oversized attachment "${a.name}" (${a.size} bytes > ${maxAttachmentBytes})`);
          return false;
        }
        return true;
      })
      .map((a) => ({ filename: a.name ?? null, contentType: a.contentType, bytes: Buffer.from(a.contentBytes ?? "", "base64") }));
  }

  const userRef = { id: user.id, email: user.email };
  let result = await processInboundAttachments(userRef, attachments, auditFrom);

  // Body fallback: only attempted once attachment processing yielded nothing usable
  // (inline-only, no attachments at all, or every attachment individually rejected) — a
  // message with a real accepted attachment never touches the body at all.
  if (result.accepted === 0) {
    const bodyHtml = message.body?.content ?? "";
    // H7: htmlToText is now bounded (byte-capped input, non-backtracking scanner) and should
    // never throw or hang — but this body-convert step is exactly the one the security
    // review found could leave a message's InboundEmail row stuck PENDING forever (a thrown/
    // failed convert here used to propagate past this function, skip the terminal-status
    // write below, and replay the same body on every future poll — "permanent
    // self-restoring outage"). Defense in depth: any throw here is caught and turned into an
    // explicit REJECTED outcome via the normal `result.accepted === 0` path below, rather
    // than ever reaching pollMailbox's outer catch with the row left PENDING.
    let bodyText: string | null = null;
    try {
      bodyText = htmlToText(bodyHtml);
    } catch (err) {
      console.error("mailbox-poll: htmlToText failed, rejecting message body", err instanceof Error ? err.message : err);
    }

    if (bodyText === null) {
      result = { accepted: 0, rejectedReason: "body conversion failed" };
    } else if (bodyText.replace(/\s/g, "").length >= MIN_BODY_TEXT_CHARS) {
      // Plan 17 (user request: "converted to pdf so that the receipt integrity is
      // maintained"): PDF-first — render the email body to a faithful PDF and feed it
      // through the SAME attachment pipeline a real attachment uses (dedupe/audit/rejection
      // semantics identical, just a synthetic filename/bytes), with the accepted audit
      // tagged `source: "body-pdf"` to distinguish it from a sender-attached file. On ANY
      // failure here — the feature disabled, no Chromium binary, a render error, or an
      // over-cap input/output — this falls straight through to the unchanged Plan-16 `.txt`
      // path below. An email must never be rejected because rendering broke.
      if (emailBodyPdfEnabled()) {
        try {
          const pdfBytes = await renderEmailHtmlToPdf(bodyHtml);
          result = await processInboundAttachments(
            userRef,
            [{ filename: "email-body.pdf", contentType: "application/pdf", bytes: pdfBytes }],
            auditFrom,
            "body-pdf"
          );
        } catch (err) {
          // Per-message, every time — see the render-timeout/over-cap/crash cases this can
          // represent, none of which are a static fact about the deployment.
          console.warn(
            "mailbox-poll: email-body PDF render failed, falling back to text",
            err instanceof Error ? err.message : err
          );
        }
      } else if (!warnedPdfUnavailable) {
        warnedPdfUnavailable = true;
        console.warn("mailbox-poll: email-body PDF rendering unavailable (disabled or no Chromium binary found) — using text fallback");
      }
      if (result.accepted === 0) {
        result = await processInboundBodyText(userRef, bodyText, auditFrom);
      }
    } else {
      result = { accepted: 0, rejectedReason: NO_RECEIPT_CONTENT_REASON };
    }
  }

  if (result.accepted === 0) {
    const reason = result.rejectedReason ?? NO_RECEIPT_CONTENT_REASON;
    await db.inboundEmail.update({ where: { id: inboundId }, data: { status: InboundEmailStatus.REJECTED, reason } });
    await moveToFolder(message.id, "Rejected");
    // Rejection notice (Plan 16 Task 2): only ever reaches here for a MATCHED sender (an
    // unknown sender returns earlier, above, before `user` is even resolved) — never
    // backscatter to an address that isn't a registered user. Best-effort: an enqueue
    // failure here must not turn an already-recorded REJECTED/moved message into a
    // whole-message processing failure (which would leave the dedupe row PENDING and
    // reprocess it on the next poll, duplicating the very notification this is trying not
    // to lose).
    try {
      await enqueueInboundRejectedEmail(user.id);
    } catch (err) {
      console.error("mailbox-poll: failed to enqueue inbound-rejected notification", err);
    }
    return "rejected";
  }

  await db.inboundEmail.update({ where: { id: inboundId }, data: { status: InboundEmailStatus.PROCESSED, reason: null } });
  await moveToFolder(message.id, "Processed");
  return "processed";
}

// Handles the P2002 (duplicate internetMessageId) branch of the dedupe insert: a prior poll
// already claimed this message. A PENDING row means that prior attempt crashed (or hit a
// transient failure) before reaching a terminal status - it's not "safely resolved", so
// this reprocesses the message fully, keyed to the existing row, rather than silently
// abandoning it (the alternative - marking it read without ever finishing - would lose the
// message forever). A terminal row (PROCESSED/REJECTED) means a prior attempt already
// finished; only the folder move needs replaying, without re-running the pipeline.
async function resolveDuplicate(message: GraphMessage): Promise<"processed" | "rejected" | "skipped"> {
  const existing = await db.inboundEmail.findUnique({ where: { messageId: message.internetMessageId } });
  if (!existing) {
    // Vanishingly unlikely (the row that just P2002'd was deleted out from under us) - fail
    // safe by marking read rather than looping forever on it.
    await markRead(message.id);
    return "skipped";
  }
  if (existing.status === InboundEmailStatus.PENDING) {
    return processMessage(message, existing.id);
  }
  await moveToFolder(message.id, existing.status === InboundEmailStatus.PROCESSED ? "Processed" : "Rejected");
  return "skipped";
}

// Logs (at most) one warning line per poll when InboundEmail rows have been stuck PENDING
// for more than 24h - a signal that messages are silently failing to reach a terminal
// state poll after poll (e.g. a persistent Graph/DB issue) and need human attention. Never
// includes addresses or message content, only counts/ages.
async function warnStuckPendingRows(): Promise<void> {
  const cutoff = new Date(Date.now() - STUCK_PENDING_THRESHOLD_MS);
  const oldest = await db.inboundEmail.findFirst({
    where: { status: InboundEmailStatus.PENDING, createdAt: { lt: cutoff } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  if (!oldest) return;

  const count = await db.inboundEmail.count({ where: { status: InboundEmailStatus.PENDING, createdAt: { lt: cutoff } } });
  const oldestAgeHours = (Date.now() - oldest.createdAt.getTime()) / (60 * 60 * 1000);
  console.warn(`mailbox-poll: ${count} InboundEmail row(s) stuck PENDING for >24h (oldest ${oldestAgeHours.toFixed(1)}h)`);
}

// Set once a process has warned about EMAIL_POLL_ENABLED=1 with an incomplete Graph config
// (see the graphEnabled()-false branch in pollMailbox below) - a misconfiguration that
// would otherwise poll forever, silently returning {0,0,0}, with zero signal that anything
// is wrong (exactly the state .env.production.example ships in before RECEIPTS_MAILBOX is
// filled in). Deliberately process-lifetime rather than per-poll: the config isn't going to
// fix itself between polls on a fixed schedule, so repeating the same warning every
// interval would just be log noise.
let warnedMissingConfig = false;

// Plan 17: set once a process has warned that email-body PDF rendering is unavailable
// (EMAIL_BODY_PDF=false, or no Chromium binary found) — same "process-lifetime, not
// per-message" reasoning as warnedMissingConfig above: this is a static config state that
// isn't going to change between polls, so repeating the warning on every tax-silent body
// email would just be log noise. A genuine render FAILURE (the binary exists and the gate is
// on, but a specific render threw/timed out/went over-cap) is logged every time instead —
// see the catch block below — since that's a per-message signal worth seeing each time it
// happens, not a static fact about the deployment.
let warnedPdfUnavailable = false;

/**
 * Polls the shared receipts mailbox (Microsoft Graph) for unread messages and runs each one
 * through the same sender-match + attachment pipeline as the SMTP intake path
 * (`processInboundAttachments`). No-op `{0,0,0}` (zero Graph calls) unless `graphEnabled()` -
 * except that when the feature flag is on (`EMAIL_POLL_ENABLED=1`) but `graphEnabled()` is
 * still false (an incomplete config - missing mailbox/credentials/malformed issuer), this
 * logs one warning per process naming which piece is missing before returning the same
 * no-op result, so a misconfigured-but-enabled deployment doesn't poll forever in silence.
 *
 * Per message: (1) insert an `InboundEmail` dedupe row keyed on `internetMessageId`,
 * status PENDING, BEFORE anything else - a unique violation means a previous poll already
 * claimed this message (see `resolveDuplicate` for how a PENDING vs. terminal existing row
 * is handled). (2) `processMessage` sender-matches against `User.email`, fetches
 * attachments (if any) and runs them through `processInboundAttachments`, then writes the
 * row's terminal status/reason and moves the message to `Processed` or `Rejected`.
 *
 * A per-message failure is logged and does not abort the batch; the message is left unread
 * and its dedupe row PENDING, so the next poll's dedupe insert P2002s and fully reprocesses
 * it via `resolveDuplicate` -> `processMessage`, rather than silently dropping it. That
 * reprocessing does reopen a narrow window (a crash between receipt creation and the row's
 * terminal-status update, on *this* attempt, would make the *next* attempt re-create the
 * receipts) - an accepted trade against the alternative of losing the message outright,
 * since duplicate receipts are user-visible and deletable.
 */
export async function pollMailbox(): Promise<{ processed: number; rejected: number; skipped: number }> {
  if (!graphEnabled()) {
    if (process.env.EMAIL_POLL_ENABLED === "1" && !warnedMissingConfig) {
      warnedMissingConfig = true;
      console.warn(`mailbox-poll: EMAIL_POLL_ENABLED=1 but polling can't start - ${graphMissingConfigReasons().join("; ")}`);
    }
    return { processed: 0, rejected: 0, skipped: 0 };
  }

  await warnStuckPendingRows();

  let processed = 0;
  let rejected = 0;
  let skipped = 0;

  let messages: GraphMessage[];
  try {
    const res = await graphFetch(
      `/users/${encodeURIComponent(mailbox())}/mailFolders/inbox/messages?$filter=isRead eq false&$select=id,internetMessageId,from,receivedDateTime,hasAttachments,body,internetMessageHeaders&$top=25`
    );
    const json = (await res.json()) as { value: GraphMessage[] };
    messages = json.value ?? [];
  } catch (err) {
    console.error("mailbox-poll: failed to list unread messages", err);
    return { processed: 0, rejected: 0, skipped: 0 };
  }

  for (const message of messages) {
    const from = rawFromAddress(message);

    let inbound: { id: string };
    try {
      inbound = await db.inboundEmail.create({
        data: {
          messageId: message.internetMessageId,
          from,
          receivedAt: new Date(message.receivedDateTime),
          status: InboundEmailStatus.PENDING,
          reason: null,
        },
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        try {
          const outcome = await resolveDuplicate(message);
          if (outcome === "processed") processed++;
          else if (outcome === "rejected") rejected++;
          else skipped++;
        } catch (dupErr) {
          // Same contract as the fresh-row path below: a failure while reprocessing a
          // PENDING duplicate must not abort the rest of the batch. The row (already
          // existing, PENDING) is left as-is - the next poll's P2002 hit reprocesses it
          // again via resolveDuplicate, same as any other stuck-PENDING row.
          console.error("mailbox-poll: failed to reprocess duplicate message", message.id, dupErr);
        }
      } else {
        console.error("mailbox-poll: failed to record dedupe row", err);
      }
      continue;
    }

    try {
      const outcome = await processMessage(message, inbound.id);
      if (outcome === "processed") processed++;
      else rejected++;
    } catch (err) {
      // Leaves the message unread (nothing here touches Graph read/folder state) and the
      // dedupe row PENDING - the next poll's dedupe insert P2002s and resolveDuplicate
      // reprocesses it fully via processMessage above.
      console.error("mailbox-poll: failed to process message", message.id, err);
    }
  }

  return { processed, rejected, skipped };
}
