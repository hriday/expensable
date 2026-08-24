import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { AddressInfo } from "node:net";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";
import { PrismaClient, ReceiptSource } from "@prisma/client";
import { Queue, Worker } from "bullmq";
import { QUEUE_SCAN, connectionOptions, closeQueues } from "@/lib/queue";
import { startInboundSmtp } from "@/inbound-smtp";
import { handleInboundEmail, evaluateInboundAuth, htmlToText, MIN_BODY_TEXT_CHARS, MAX_BODY_TEXT_CHARS } from "@/lib/email-inbound";
import type { SMTPServer } from "smtp-server";

// Plan 21: mkVerifiedAlt goes through the real addAlternateEmail, which sends the verification
// code via SMTP2GO — mock the mailer so these intake tests can never send real email.
vi.mock("@/lib/email/smtp2go", () => ({ sendEmail: vi.fn().mockResolvedValue({ skipped: true }) }));

import { addAlternateEmail, confirmAlternateEmail } from "@/lib/user-emails";

const db = new PrismaClient();

let tmpDir: string;
let server: SMTPServer;
let port: number;

const RECEIPTS_ADDRESS = "receipts@inbound-test.local";

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "email-inbound-test-"));
  process.env.RECEIPTS_DIR = tmpDir;
  process.env.RECEIPTS_EMAIL_ADDRESS = RECEIPTS_ADDRESS;
  vi.stubEnv("INBOUND_EMAIL_ALLOW_UNAUTHENTICATED", "1");

  server = startInboundSmtp(0);
  await new Promise<void>((resolve) => server.server.once("listening", resolve));
  port = (server.server.address() as AddressInfo).port;
});

// F1 fix (deploy-flexibility final review): a test in this file that accepts a receipt but
// doesn't drain its scan job (e.g. the CC'd-delivery case) would otherwise leave a stale job
// sitting in the shared `scan-receipt` Redis queue for the NEXT test's drainOneScanJob() to
// pop instead of its own just-enqueued job (drainOneScanJob grabs whatever's first, FIFO) -
// a cross-test/cross-file ID-mismatch flake. Obliterating before every test guarantees each
// drainOneScanJob() call only ever sees jobs that test itself enqueued.
beforeEach(async () => {
  const q = new Queue(QUEUE_SCAN, { connection: connectionOptions() });
  await q.obliterate({ force: true });
  await q.close();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();

  const q = new Queue(QUEUE_SCAN, { connection: connectionOptions() });
  await q.obliterate({ force: true });
  await q.close();
  await closeQueues();
});

const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function mkUser(tag: string) {
  return db.user.create({
    data: {
      email: `${tag}-${Date.now()}-${Math.random()}@ei.test`,
      displayName: tag,
    },
  });
}

async function mkVerifiedAlt(userId: string, tag: string): Promise<string> {
  const addr = `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@personal-ei.test`;
  const view = await addAlternateEmail(userId, addr);
  const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });
  await confirmAlternateEmail(userId, view.id, row.code);
  return addr;
}

function transport() {
  return nodemailer.createTransport({ host: "127.0.0.1", port, secure: false, ignoreTLS: true, tls: { rejectUnauthorized: false } });
}

async function drainOneScanJob(): Promise<string | null> {
  return new Promise((resolve) => {
    const worker = new Worker(
      QUEUE_SCAN,
      async (job) => {
        resolve(job.data.receiptId);
        await worker.close();
      },
      { connection: connectionOptions() }
    );
    setTimeout(() => resolve(null), 2000);
  });
}

describe("startInboundSmtp / handleInboundEmail (SMTP path)", () => {
  it("registered sender + PNG attachment -> Receipt EMAIL, scan enqueued, accepted audit", async () => {
    const user = await mkUser("accept");

    await transport().sendMail({
      from: user.email,
      to: RECEIPTS_ADDRESS,
      subject: "My receipt",
      text: "attached",
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
    });

    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    expect(receipt.source).toBe(ReceiptSource.EMAIL);
    expect(fs.existsSync(receipt.imagePath)).toBe(true);

    const receiptId = await drainOneScanJob();
    expect(receiptId).toBe(receipt.id);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit).not.toBeNull();
    expect(audit!.detail).toMatchObject({ from: user.email, count: 1 });
  });

  it("CC'd delivery (receipts address only in Cc, not To) -> accepted", async () => {
    const user = await mkUser("ccaccept");

    await transport().sendMail({
      from: user.email,
      to: `someone-else-${Date.now()}@ei.test`,
      cc: RECEIPTS_ADDRESS,
      subject: "My receipt (cc)",
      text: "attached",
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
    });

    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    expect(receipt.source).toBe(ReceiptSource.EMAIL);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit).not.toBeNull();
  });

  it("(H6a) envelope-only delivery (receipts address in the RCPT TO but neither To nor Cc) -> REJECTED 'wrong recipient' (DKIM-replay hardening: the signed header must name the receipts box, not just the client-chosen envelope)", async () => {
    const user = await mkUser("bccreject");
    const otherTo = `someone-else-${Date.now()}@ei.test`;

    await transport().sendMail({
      from: user.email,
      to: otherTo,
      subject: "My receipt (envelope only)",
      text: "attached",
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
      envelope: { from: user.email, to: [otherTo, RECEIPTS_ADDRESS] },
    });

    // The receipts address rode only on the SMTP envelope (RCPT TO), which is unsigned and
    // client-chosen — a replayed signed message could carry any RCPT TO — so it's no longer a
    // sufficient recipient signal: no receipt is filed.
    expect(await db.receipt.findFirst({ where: { ownerId: user.id } })).toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { action: "inbound_email.rejected", detail: { path: ["from"], equals: user.email } },
    });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { reason: string }).reason).toBe("wrong recipient");
  });

  it("unknown sender -> rejected audit, no receipt", async () => {
    const unknownFrom = `stranger-${Date.now()}@ei.test`;

    await transport().sendMail({
      from: unknownFrom,
      to: RECEIPTS_ADDRESS,
      subject: "My receipt",
      text: "attached",
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
    });

    const receipt = await db.receipt.findFirst({ where: { imagePath: { contains: unknownFrom } } });
    expect(receipt).toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { action: "inbound_email.rejected", detail: { path: ["from"], equals: unknownFrom } },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorId).toBeNull();
    expect((audit!.detail as { reason: string }).reason).toMatch(/unknown sender/);
  });

  it("(Plan 21) VERIFIED alternate sender -> attributed to the owner, audit `from` = the personal address", async () => {
    const user = await mkUser("altok");
    const alt = await mkVerifiedAlt(user.id, "altok");

    await transport().sendMail({
      from: alt,
      to: RECEIPTS_ADDRESS,
      subject: "From my gmail",
      text: "attached",
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
    });

    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    expect(receipt.source).toBe(ReceiptSource.EMAIL);
    await drainOneScanJob();
    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit?.detail).toMatchObject({ from: alt, count: 1 });
  });

  it("(Plan 21) PENDING (unverified) alternate sender -> 'unknown sender', no receipt", async () => {
    const user = await mkUser("altpending");
    const addr = `pending-${Date.now()}@personal-ei.test`;
    await addAlternateEmail(user.id, addr);

    await transport().sendMail({
      from: addr,
      to: RECEIPTS_ADDRESS,
      subject: "Not yet verified",
      text: "attached",
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
    });

    expect(await db.receipt.findFirst({ where: { ownerId: user.id } })).toBeNull();
    const audit = await db.auditLog.findFirst({
      where: { action: "inbound_email.rejected", detail: { path: ["from"], equals: addr } },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorId).toBeNull();
    expect((audit!.detail as { reason: string }).reason).toMatch(/unknown sender/);
  });

  it("no attachments -> rejected audit, no receipt", async () => {
    const user = await mkUser("noattach");

    await transport().sendMail({
      from: user.email,
      to: RECEIPTS_ADDRESS,
      subject: "My receipt",
      text: "no attachment here",
    });

    const receipt = await db.receipt.findFirst({ where: { ownerId: user.id } });
    expect(receipt).toBeNull();

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.rejected" } });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { reason: string }).reason).toMatch(/no usable attachments/);
  });

  // C1 (CRITICAL regression): the duplicate-From forgery. A message with two `From:` headers
  // is fundamentally ambiguous — mailauth aligns DKIM against the FIRST From while mailparser's
  // mail.from.value resolves to the LAST — so without the guard the attachment would be filed
  // as the LAST-From (victim) user's receipt. It must be rejected outright, filing nothing.
  it("(C1) duplicate From header -> REJECTED 'ambiguous From', NOT filed to the second-From (victim) user, no receipt", async () => {
    const victim = await mkUser("c1victim");

    // Build a normal victim-from message with a real PNG attachment, then PREPEND an
    // attacker-controlled `From:` so the raw message now carries TWO From headers (attacker
    // first, victim last). Without the C1 guard, mail.from.value resolves to the victim (last)
    // and the attachment lands as the victim's receipt.
    const base = await new MailComposer({
      from: victim.email,
      to: RECEIPTS_ADDRESS,
      subject: "forged receipt",
      text: "receipt body",
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
    })
      .compile()
      .build();
    const raw = Buffer.concat([Buffer.from("From: attacker@evil.com\r\n"), base]);

    const result = await handleInboundEmail(raw, { skipAuth: true, envelopeRecipients: [RECEIPTS_ADDRESS] });
    expect(result.accepted).toBe(0);
    expect(result.rejectedReason).toBe("ambiguous From");

    // The victim never gets a forged receipt.
    expect(await db.receipt.findFirst({ where: { ownerId: victim.id } })).toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { action: "inbound_email.rejected", detail: { path: ["reason"], equals: "ambiguous From" } },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorId).toBeNull();
  });

  // H6(b) (DKIM replay): a byte-identical replay carries the same Message-ID, so the second
  // (and every subsequent) injection is deduped away — one captured signed message can't be
  // re-filed N times as N receipts.
  it("(H6b) byte-identical replay (same Message-ID) is deduped -> exactly one receipt, the replay skipped as 'duplicate message'", async () => {
    const user = await mkUser("replay");

    const raw = await new MailComposer({
      from: user.email,
      to: RECEIPTS_ADDRESS,
      subject: "replayable receipt",
      text: "receipt body",
      messageId: `<replay-${Date.now()}-${Math.random()}@ei.test>`,
      date: new Date(),
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
    })
      .compile()
      .build();

    const first = await handleInboundEmail(raw, { skipAuth: true, envelopeRecipients: [RECEIPTS_ADDRESS] });
    expect(first.accepted).toBe(1);

    // Same raw bytes, replayed.
    const second = await handleInboundEmail(raw, { skipAuth: true, envelopeRecipients: [RECEIPTS_ADDRESS] });
    expect(second.accepted).toBe(0);
    expect(second.rejectedReason).toBe("duplicate message");

    expect(await db.receipt.count({ where: { ownerId: user.id } })).toBe(1);
  });

  // H6(b) (fix round 1): a message with NO Message-ID would sidestep the dedupe entirely, so
  // it's rejected outright — every legitimate MUA sets one, and it's part of the DKIM-signed
  // header set, so a replayer can't strip it to dodge the dedupe without breaking the signature.
  it("(H6b) message with no Message-ID header -> REJECTED 'missing Message-ID', no receipt", async () => {
    const user = await mkUser("nomid");

    const built = await new MailComposer({
      from: user.email,
      to: RECEIPTS_ADDRESS,
      subject: "no message id",
      text: "receipt body",
      attachments: [{ filename: "receipt.png", content: FIXTURE_PNG, contentType: "image/png" }],
    })
      .compile()
      .build();
    // MailComposer auto-inserts a Message-ID; strip that header line so the message has none.
    const raw = Buffer.from(built.toString("utf8").replace(/^Message-ID:.*\r?\n/im, ""), "utf8");

    const result = await handleInboundEmail(raw, { skipAuth: true, envelopeRecipients: [RECEIPTS_ADDRESS] });
    expect(result.accepted).toBe(0);
    expect(result.rejectedReason).toBe("missing Message-ID");
    expect(await db.receipt.findFirst({ where: { ownerId: user.id } })).toBeNull();
  });
});

describe("startInboundSmtp (oversized message)", () => {
  let sizeServer: SMTPServer;
  let sizePort: number;
  let origMaxUploadMb: string | undefined;

  beforeAll(async () => {
    origMaxUploadMb = process.env.MAX_UPLOAD_MB;
    // startInboundSmtp reads MAX_UPLOAD_MB at construction time to size the SMTP DATA cap
    // (2x this, per src/inbound-smtp.ts) - shrink it so an easy-to-construct payload trips
    // the limit. A dedicated server/env (rather than stubbing the shared one above) keeps
    // this from affecting the other tests' cap.
    process.env.MAX_UPLOAD_MB = "0.001"; // ~1KB -> ~2KB SMTP size cap
    sizeServer = startInboundSmtp(0);
    await new Promise<void>((resolve) => sizeServer.server.once("listening", resolve));
    sizePort = (sizeServer.server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    // process.env values are always strings - `= undefined` would coerce to the literal
    // string "undefined" instead of clearing it, so delete when nothing was set originally.
    if (origMaxUploadMb === undefined) delete process.env.MAX_UPLOAD_MB;
    else process.env.MAX_UPLOAD_MB = origMaxUploadMb;
    await new Promise<void>((resolve) => sizeServer.close(() => resolve()));
  });

  it("rejects an oversized message without parsing it, and audits 'message too large'", async () => {
    const user = await mkUser("oversized");
    // hideSize keeps the SIZE extension off the wire, so nodemailer sends this normally
    // instead of refusing client-side - the server drains it, flags overLimit (via
    // createSizeGuard - see tests/unit/inbound-smtp-size-guard.test.ts for the isolated
    // bounded-memory unit coverage), and rejects/audits without ever handing it to
    // mailparser. Several times the ~2KB cap (not just barely over it) so this also
    // exercises draining a payload well beyond what a naive off-by-one check would catch.
    const big = Buffer.alloc(64 * 1024, 1);

    await nodemailer
      .createTransport({ host: "127.0.0.1", port: sizePort, secure: false, ignoreTLS: true, tls: { rejectUnauthorized: false } })
      .sendMail({
        from: user.email,
        to: RECEIPTS_ADDRESS,
        subject: "Too big",
        attachments: [{ filename: "big.png", content: big, contentType: "image/png" }],
      });

    const receipt = await db.receipt.findFirst({ where: { ownerId: user.id } });
    expect(receipt).toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { action: "inbound_email.rejected", detail: { path: ["from"], equals: user.email } },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorId).toBeNull();
    expect((audit!.detail as { reason: string }).reason).toBe("message too large");
  });
});

describe("handleInboundEmail (mailauth reject path)", () => {
  it("rejects with 'authentication failed' when SPF/DKIM can't be verified and the escape hatch is off (also exercises the DMARC/aligned-DKIM gate: an unsigned message has neither a DMARC pass nor an aligned DKIM signature)", async () => {
    vi.stubEnv("INBOUND_EMAIL_ALLOW_UNAUTHENTICATED", "0");
    const from = `unsigned-${Date.now()}@ei.test`;

    const raw = await new MailComposer({
      from,
      to: RECEIPTS_ADDRESS,
      subject: "Unsigned",
      text: "no dkim, no spf-verifiable envelope",
    })
      .compile()
      .build();

    const result = await handleInboundEmail(raw);
    expect(result.accepted).toBe(0);
    expect(result.rejectedReason).toBe("authentication failed");

    const audit = await db.auditLog.findFirst({
      where: { action: "inbound_email.rejected", detail: { path: ["from"], equals: from } },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorId).toBeNull();
    expect((audit!.detail as { reason: string }).reason).toBe("authentication failed");

    vi.stubEnv("INBOUND_EMAIL_ALLOW_UNAUTHENTICATED", "1");
  });

  it("rejects with 'wrong recipient' when the recipient isn't RECEIPTS_EMAIL_ADDRESS", async () => {
    const raw = await new MailComposer({
      from: "someone@ei.test",
      to: "not-receipts@ei.test",
      subject: "Wrong box",
      text: "hi",
    })
      .compile()
      .build();

    const result = await handleInboundEmail(raw, { skipAuth: true });
    expect(result.accepted).toBe(0);
    expect(result.rejectedReason).toBe("wrong recipient");
  });
});

describe("evaluateInboundAuth (pure gate logic over mailauth's result shape)", () => {
  // Builds just enough of mailauth's AuthenticateResult shape for evaluateInboundAuth to
  // read - it only ever touches dmarc.status.result, dkim.results[].status.{result,
  // aligned}, and spf.status.result.
  function authResult(opts: { dmarc?: boolean; dkimAligned?: boolean; spf?: boolean }): Parameters<typeof evaluateInboundAuth>[0] {
    return {
      dmarc: opts.dmarc ? { status: { result: "pass" } } : false,
      dkim: { results: opts.dkimAligned ? [{ status: { result: "pass", aligned: true } }] : [] },
      spf: opts.spf ? { status: { result: "pass" } } : false,
    } as unknown as Parameters<typeof evaluateInboundAuth>[0];
  }

  it("accepts on a DMARC pass alone, regardless of domain alignment inputs", () => {
    expect(evaluateInboundAuth(authResult({ dmarc: true }), "attacker.example", "victim.example")).toBe(true);
  });

  it("accepts on an aligned DKIM pass alone, regardless of domain alignment inputs", () => {
    expect(evaluateInboundAuth(authResult({ dkimAligned: true }), "attacker.example", "victim.example")).toBe(true);
  });

  it("accepts an SPF pass when the envelope-from domain aligns (exact match) with the header From domain", () => {
    expect(evaluateInboundAuth(authResult({ spf: true }), "example.com", "example.com")).toBe(true);
  });

  it("accepts an SPF pass when the envelope-from domain is a subdomain of the header From domain (relaxed alignment)", () => {
    expect(evaluateInboundAuth(authResult({ spf: true }), "mail.example.com", "example.com")).toBe(true);
  });

  it("rejects an SPF pass when the envelope-from and header From domains are UNALIGNED", () => {
    expect(evaluateInboundAuth(authResult({ spf: true }), "attacker.example", "victim.example")).toBe(false);
  });

  it("rejects when nothing (DMARC, aligned DKIM, aligned SPF) passes", () => {
    expect(evaluateInboundAuth(authResult({}), "attacker.example", "victim.example")).toBe(false);
  });
});

// Plan 16 Task 2: pure-function tests for the HTML->text helper backing email-body
// receipts, co-located here (per the evaluateInboundAuth precedent above) since both are
// pure functions exported from this module rather than DB-touching flows.
describe("htmlToText", () => {
  // Same Revel-style fixture used by tests/db/mailbox-poll.test.ts's body-receipt tests -
  // echoes the live incident this task fixes.
  const REVEL_HTML_BODY = `
    <html>
      <head><style>body { font-family: sans-serif; }</style></head>
      <body>
        <table>
          <tr><td>DogPatch Bakehouse</td></tr>
          <tr><td>SML AMERICANO</td><td>4.75</td></tr>
          <tr><td>SFO EE</td><td>0.24</td></tr>
          <tr><td>Sales Tax (9.38%)</td><td>0.47</td></tr>
          <tr><td><strong>Total</strong></td><td>5.46</td></tr>
        </table>
        <script>trackOrder();</script>
      </body>
    </html>
  `;

  it("strips <script> and <style> blocks entirely, including their content", () => {
    const out = htmlToText(REVEL_HTML_BODY);
    expect(out).not.toContain("trackOrder");
    expect(out).not.toContain("font-family");
  });

  it("converts table/row/cell tags to newlines (each <td> its own line) rather than gluing every row into one run-on string", () => {
    const out = htmlToText(REVEL_HTML_BODY);
    const lines = out.split("\n");
    // Each <td> is itself a LINE_BREAK_TAGS entry, so a row's cells land on separate lines
    // (not merged) - the plan only requires the stored text to *contain* every value, which
    // it does, in source order.
    expect(lines).toContain("DogPatch Bakehouse");
    expect(lines).toContain("SML AMERICANO");
    expect(lines).toContain("4.75");
    expect(lines).toContain("SFO EE");
    expect(lines).toContain("0.24");
    expect(lines.some((l) => l.includes("Sales Tax") && l.includes("9.38%"))).toBe(true);
    expect(lines).toContain("0.47");
    expect(lines).toContain("Total");
    expect(lines).toContain("5.46");
  });

  it("strips inline tags (e.g. <strong>) to a space rather than gluing adjacent words together", () => {
    expect(htmlToText("<p><strong>Total</strong>Due</p>")).toBe("Total Due");
  });

  it("decodes the common HTML entities", () => {
    expect(htmlToText("<p>Fish &amp; Chips &nbsp; &lt;tax&gt; &quot;total&quot; &#39;s&#39;</p>")).toBe(
      `Fish & Chips <tax> "total" 's'`
    );
  });

  it("collapses per-line whitespace and drops blank lines", () => {
    expect(htmlToText("<p>  a   b  </p><p>   </p><p>c</p>")).toBe("a b\nc");
  });

  it("returns empty string for empty/whitespace-only input", () => {
    expect(htmlToText("")).toBe("");
    expect(htmlToText("   <p></p>  ")).toBe("");
  });

  it("MIN_BODY_TEXT_CHARS gate: the Revel fixture clears it, a trivial body doesn't", () => {
    const revelChars = htmlToText(REVEL_HTML_BODY).replace(/\s/g, "").length;
    expect(revelChars).toBeGreaterThanOrEqual(MIN_BODY_TEXT_CHARS);

    const trivialChars = htmlToText("<html><body><p>Thanks!</p></body></html>").replace(/\s/g, "").length;
    expect(trivialChars).toBeLessThan(MIN_BODY_TEXT_CHARS);
  });

  // Fix round (Important finding): a single choke point (htmlToText's OUTPUT) bounds disk
  // usage, prompt size, and the scanner's up-to-3-call retry composition all at once - an
  // oversized/malicious body must never blow past MAX_BODY_TEXT_CHARS, and the truncation
  // must be visible to both the model and any human reader of the stored .txt.
  it("MAX_BODY_TEXT_CHARS cap: an oversized body is truncated with a visible marker appended", () => {
    // Each synthetic "line" is its own <p> so line-collapsing can't quietly shrink this back
    // under the cap - well over MAX_BODY_TEXT_CHARS before truncation.
    const hugeHtml = Array.from({ length: 3000 }, (_, i) => `<p>line ${i} 0123456789</p>`).join("");
    const out = htmlToText(hugeHtml);

    expect(out.length).toBeLessThanOrEqual(MAX_BODY_TEXT_CHARS + "\n[truncated — original email body exceeded the size limit]".length);
    expect(out).toContain("[truncated — original email body exceeded the size limit]");
    expect(out.startsWith("line 0 0123456789")).toBe(true);
  });

  it("does NOT append the truncation marker when the body is under the cap", () => {
    expect(htmlToText(REVEL_HTML_BODY)).not.toContain("truncated");
  });
});
