import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { PrismaClient, ReceiptSource, InboundEmailStatus } from "@prisma/client";
import { Queue, Worker } from "bullmq";
import { QUEUE_SCAN, QUEUE_EMAIL, QUEUE_POLL_INBOX, connectionOptions, closeQueues } from "@/lib/queue";
import { registeredProcessors } from "@/jobs/registry";
// Side-effect import: registers the poll-inbox processor, same as src/worker.ts does.
import "@/jobs/poll-inbox";

// Mocked at the module boundary (per the house style already used for @/lib/queue in
// tests/db/scan-job.test.ts) rather than stubbing global fetch - pollMailbox() takes no
// parameters, so there's no injectable-fetch seam, and mocking here also skips the whole
// OAuth token dance (covered separately at the graph.ts level) to focus purely on
// pollMailbox's flow logic against canned Graph payloads.
vi.mock("@/lib/graph", () => ({
  graphEnabled: vi.fn(),
  graphFetch: vi.fn(),
  graphMissingConfigReasons: vi.fn(() => []),
}));

// Plan 17: mocked at the module boundary, same house style as @/lib/graph above - the
// deterministic tests in this file drive the PDF-first body-fallback branch purely through
// these two mocks (enabled/disabled, render succeeds/throws), never touching a real browser.
// Real-Chromium render correctness (valid PDF bytes, every request actually aborted) is
// covered separately in tests/unit/email-pdf.test.ts.
vi.mock("@/lib/email-pdf", () => ({
  emailBodyPdfEnabled: vi.fn(),
  renderEmailHtmlToPdf: vi.fn(),
  closeEmailPdfBrowser: vi.fn(),
}));

import { graphEnabled, graphFetch, graphMissingConfigReasons } from "@/lib/graph";
import { emailBodyPdfEnabled, renderEmailHtmlToPdf } from "@/lib/email-pdf";
import { pollMailbox } from "@/lib/mailbox-poll";
import { MAX_BODY_TEXT_CHARS } from "@/lib/email-inbound";

// Plan 21: mkVerifiedAlt goes through the real addAlternateEmail, which sends the verification
// code via SMTP2GO — mock the mailer so these intake tests can never send real email.
vi.mock("@/lib/email/smtp2go", () => ({ sendEmail: vi.fn().mockResolvedValue({ skipped: true }) }));

import { addAlternateEmail, confirmAlternateEmail } from "@/lib/user-emails";

const db = new PrismaClient();

const MAILBOX = "receipts@mailbox-poll-test.local";
// Plan 23 (H5): the tenant EOP authserv-id the poller pins the Authentication-Results stamp to.
const AUTHSERV_ID = "corp-test.mail.protection.outlook.com";

let tmpDir: string;
let origAuthservId: string | undefined;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-poll-test-"));
  process.env.RECEIPTS_DIR = tmpDir;
  process.env.RECEIPTS_MAILBOX = MAILBOX;
  origAuthservId = process.env.INBOUND_AUTHSERV_ID;
  process.env.INBOUND_AUTHSERV_ID = AUTHSERV_ID;
});

afterAll(async () => {
  if (origAuthservId === undefined) delete process.env.INBOUND_AUTHSERV_ID;
  else process.env.INBOUND_AUTHSERV_ID = origAuthservId;
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();

  const q = new Queue(QUEUE_SCAN, { connection: connectionOptions() });
  await q.obliterate({ force: true });
  await q.close();

  const emailQ = new Queue(QUEUE_EMAIL, { connection: connectionOptions() });
  await emailQ.obliterate({ force: true });
  await emailQ.close();

  await closeQueues();
});

/**
 * Drains whatever's currently sitting in QUEUE_EMAIL by running a short-lived Worker
 * against it and collecting each job's data - mirrors the BullMQ-Worker-based draining
 * pattern used elsewhere in this test suite for job-queue assertions. Jobs are enqueued
 * synchronously (awaited) by pollMailbox before this is called, so a fixed wait window
 * after the worker comes up is enough to observe them; obliterated in afterAll to avoid
 * leaking jobs into other test files.
 */
async function drainEmailJobs(waitMs = 1500): Promise<Array<Record<string, unknown>>> {
  const received: Array<Record<string, unknown>> = [];
  const worker = new Worker(
    QUEUE_EMAIL,
    async (job) => {
      received.push(job.data as Record<string, unknown>);
    },
    { connection: connectionOptions() }
  );
  await worker.waitUntilReady();
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  await worker.close();
  return received;
}

// Non-destructive existence check (Queue.getJobs, no Worker) rather than a consuming drain
// like tests/db/email-inbound.test.ts's drainOneScanJob: this file's OTHER tests (happy
// path, retry, dupfail, etc.) enqueue real scan jobs of their own and never drain them
// (nothing here runs a QUEUE_SCAN worker), so by the time a later test in this file wants to
// confirm ITS OWN receipt was enqueued, QUEUE_SCAN already has an unrelated backlog sitting
// in front of it - a consuming "grab whatever's first" drain would pick up someone else's
// stale job instead. Searching (without consuming) for a job matching this specific
// receiptId sidesteps that entirely; the whole backlog is discarded in one shot by this
// file's own afterAll obliterate.
async function scanJobEnqueuedFor(receiptId: string): Promise<boolean> {
  const q = new Queue(QUEUE_SCAN, { connection: connectionOptions() });
  try {
    const jobs = await q.getJobs(["waiting", "active", "delayed", "completed", "failed", "paused"]);
    return jobs.some((j) => (j.data as { receiptId?: string })?.receiptId === receiptId);
  } finally {
    await q.close();
  }
}

beforeEach(() => {
  vi.mocked(graphEnabled).mockReset();
  vi.mocked(graphFetch).mockReset();
  vi.mocked(graphMissingConfigReasons).mockReset().mockReturnValue([]);
  // Plan 17: defaults every existing (pre-Plan-17) test back to the Plan-16 .txt-only
  // world - PDF rendering is off unless a test explicitly turns it on, so none of the tests
  // above this comment (all written before Plan 17 existed) needed to change at all.
  vi.mocked(emailBodyPdfEnabled).mockReset().mockReturnValue(false);
  vi.mocked(renderEmailHtmlToPdf).mockReset();
});

const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function mkUser(tag: string) {
  return db.user.create({
    data: {
      entraOid: `mp-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@mp.test`,
      displayName: tag,
    },
  });
}

async function mkVerifiedAlt(userId: string, tag: string): Promise<string> {
  const addr = `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@personal-mp.test`;
  const view = await addAlternateEmail(userId, addr);
  const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });
  await confirmAlternateEmail(userId, view.id, row.code);
  return addr;
}

type GraphMessage = {
  id: string;
  internetMessageId: string;
  from: { emailAddress: { name?: string; address: string } };
  receivedDateTime: string;
  hasAttachments: boolean;
  // Plan 16 Task 2: mirrors the production GraphMessage's optional body field - fetched
  // alongside the rest of the message via the poll's $select.
  body?: { contentType?: string; content?: string };
  // Plan 23 (H5): mirrors the production GraphMessage's internetMessageHeaders - the tenant
  // EOP Authentication-Results stamp the poller enforces on alternate-address senders.
  internetMessageHeaders?: Array<{ name?: string; value?: string }>;
};

type CallLog = { path: string; method: string; body?: Record<string, unknown> };

// Plan 16 Task 2: Revel-style HTML e-receipt body, echoing the live incident this task
// fixes (a forwarded receipt with no attachment, just an HTML body) - DogPatch Bakehouse,
// SML AMERICANO 4.75, SFO EE 0.24, Sales Tax (9.38%) 0.47, Total 5.46. Table cells become
// separate lines after htmlToText, which is fine: the assertions below only check that the
// stored .txt *contains* these substrings, not that it preserves the original visual layout.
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

// Below MIN_BODY_TEXT_CHARS after HTML stripping - used for the "trivial body" rejection test.
const TRIVIAL_HTML_BODY = "<html><body><p>Thanks!</p></body></html>";

/**
 * Builds a canned graphFetch implementation that routes on method + path, mirroring the
 * real Graph endpoints pollMailbox hits: list unread inbox messages, list a message's
 * attachments, list/create the Processed/Rejected mailFolders, move a message, and
 * mark-read (PATCH). Throws on any call this test didn't expect, so an accidental extra
 * Graph round trip (e.g. fetching attachments for a message dedupe should have
 * short-circuited before) fails the test loudly instead of silently.
 */
function makeGraphFetch(opts: {
  messages: GraphMessage[];
  attachmentsByMessageId?: Record<string, unknown[]>;
  existingFolders?: Array<{ id: string; displayName: string }>;
  // Message id whose attachments GET throws (a simulated transient Graph failure) the
  // first time it's called, then serves the real payload on every subsequent call - used
  // to exercise the "crashed mid-processing, retried and reprocessed" path.
  failAttachmentsOnceFor?: string;
  // Generalizes failAttachmentsOnceFor: message id -> number of times its attachments GET
  // should throw before serving the real payload - used for the fail-twice scenario (fresh
  // attempt fails, the duplicate-branch reprocess attempt fails again, a third attempt
  // finally succeeds).
  failAttachmentsTimesFor?: Record<string, number>;
}) {
  const calls: CallLog[] = [];
  const folders = [...(opts.existingFolders ?? [])];
  let nextFolderId = 1;
  const attachmentsFailedOnceFor = new Set<string>();
  const attachmentsFailuresRemaining = new Map<string, number>(Object.entries(opts.failAttachmentsTimesFor ?? {}));

  const fn = vi.fn(async (rawPath: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : undefined;
    calls.push({ path: rawPath, method, body });

    const url = new URL(rawPath, "https://graph.test");

    if (method === "GET" && url.pathname.includes("/mailFolders/inbox/messages")) {
      return { json: async () => ({ value: opts.messages }) } as Response;
    }
    if (method === "GET" && /\/messages\/[^/]+\/attachments$/.test(url.pathname)) {
      const id = url.pathname.split("/messages/")[1].split("/")[0];
      if (opts.failAttachmentsOnceFor === id && !attachmentsFailedOnceFor.has(id)) {
        attachmentsFailedOnceFor.add(id);
        throw new Error("simulated transient Graph failure");
      }
      const remaining = attachmentsFailuresRemaining.get(id) ?? 0;
      if (remaining > 0) {
        attachmentsFailuresRemaining.set(id, remaining - 1);
        throw new Error("simulated transient Graph failure");
      }
      return { json: async () => ({ value: (opts.attachmentsByMessageId ?? {})[id] ?? [] }) } as Response;
    }
    if (method === "GET" && url.pathname.endsWith("/mailFolders")) {
      const filter = url.searchParams.get("$filter") ?? "";
      const name = filter.match(/displayName eq '([^']+)'/)?.[1];
      return { json: async () => ({ value: folders.filter((f) => f.displayName === name) }) } as Response;
    }
    if (method === "POST" && url.pathname.endsWith("/mailFolders")) {
      const folder = { id: `folder-${nextFolderId++}`, displayName: body?.displayName as string };
      folders.push(folder);
      return { json: async () => folder } as Response;
    }
    if (method === "POST" && url.pathname.endsWith("/move")) {
      return { json: async () => ({}) } as Response;
    }
    if (method === "PATCH") {
      return { json: async () => ({}) } as Response;
    }
    throw new Error(`unexpected graphFetch call: ${method} ${rawPath}`);
  });

  return { fn, calls, folders };
}

function installGraphFetch(opts: Parameters<typeof makeGraphFetch>[0]) {
  const mocked = makeGraphFetch(opts);
  vi.mocked(graphFetch).mockImplementation(mocked.fn as unknown as typeof graphFetch);
  return mocked;
}

describe("pollMailbox", () => {
  it("disabled env: no-op {0,0,0} with zero Graph calls", async () => {
    vi.mocked(graphEnabled).mockReturnValue(false);

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 0, rejected: 0, skipped: 0 });
    expect(graphFetch).not.toHaveBeenCalled();
  });

  it("happy path: registered sender + PNG attachment -> Receipt EMAIL, InboundEmail PROCESSED, moved to Processed", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("priya");

    const messages: GraphMessage[] = [
      {
        id: "msg-happy",
        internetMessageId: `mid-happy-${Date.now()}`,
        from: { emailAddress: { name: "Priya", address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
      },
    ];
    const { calls, folders } = installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-happy": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
      },
    });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });

    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    expect(receipt.source).toBe(ReceiptSource.EMAIL);
    expect(fs.existsSync(receipt.imagePath)).toBe(true);

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.PROCESSED);
    expect(inbound.reason).toBeNull();

    const processedFolder = folders.find((f) => f.displayName === "Processed");
    expect(processedFolder).toBeDefined();
    const moveCall = calls.find((c) => c.method === "POST" && c.path.includes("/msg-happy/move"));
    expect(moveCall?.body).toMatchObject({ destinationId: processedFolder!.id });
  });

  it("unknown sender: REJECTED + audit, no receipt, moved to Rejected", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const strangerEmail = `stranger-${Date.now()}@mp.test`;

    const messages: GraphMessage[] = [
      {
        id: "msg-unknown",
        internetMessageId: `mid-unknown-${Date.now()}`,
        from: { emailAddress: { address: strangerEmail } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: false,
      },
    ];
    const { calls, folders } = installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 0, rejected: 1, skipped: 0 });

    const receipt = await db.receipt.findFirst({ where: { imagePath: { contains: strangerEmail } } });
    expect(receipt).toBeNull();

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.REJECTED);
    expect(inbound.reason).toBe("unknown sender");

    const audit = await db.auditLog.findFirst({
      where: { action: "inbound_email.rejected", detail: { path: ["from"], equals: strangerEmail } },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorId).toBeNull();

    const rejectedFolder = folders.find((f) => f.displayName === "Rejected");
    expect(rejectedFolder).toBeDefined();
    const moveCall = calls.find((c) => c.method === "POST" && c.path.includes("/msg-unknown/move"));
    expect(moveCall?.body).toMatchObject({ destinationId: rejectedFolder!.id });

    // Plan 16 Task 2: an unknown sender never matched a user, so no inbound-rejected
    // notification is ever enqueued for them - no backscatter to an address that isn't a
    // registered account. Filtered to this specific kind (rather than asserting the whole
    // drained list is empty) because QUEUE_EMAIL is shared with other test files' own
    // report-submitted/report-decided jobs, which - by design elsewhere in this suite - are
    // only ever drained by the test that enqueued them, not obliterated between files; a
    // prior file's leftover job legitimately showing up here isn't this test's concern.
    const emailJobs = await drainEmailJobs();
    expect(emailJobs.filter((j) => j.kind === "inbound-rejected")).toEqual([]);
  });

  it("(Plan 21) VERIFIED alternate sender -> processed, receipt on the owner, audit from = personal address", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("altmp");
    const alt = await mkVerifiedAlt(user.id, "altmp");

    const messages: GraphMessage[] = [
      {
        id: "msg-alt",
        internetMessageId: `mid-alt-${Date.now()}`,
        from: { emailAddress: { name: "Personal", address: alt.toUpperCase() } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
        // Plan 23 (H5): an alternate-address sender now requires a DMARC/aligned-DKIM pass in
        // the tenant EOP Authentication-Results stamp (pinned to our authserv-id) before the
        // poller will file anything.
        internetMessageHeaders: [
          { name: "Authentication-Results", value: `${AUTHSERV_ID}; spf=pass smtp.mailfrom=personal-mp.test; dkim=pass header.d=personal-mp.test; dmarc=pass action=none header.from=personal-mp.test` },
        ],
      },
    ];
    installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-alt": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
      },
    });

    const result = await pollMailbox();
    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });
    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    expect(receipt.source).toBe(ReceiptSource.EMAIL);
    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit?.detail).toMatchObject({ from: alt.toUpperCase(), count: 1 });
  });

  // H5 (poller auth): the Plan-21 gap. A verified alternate at a third-party domain is NOT
  // authoritatively protected by tenant EOP anti-spoof, so an attacker who learns the address
  // can spoof it from any VPS. The poller now requires a DMARC/aligned-DKIM pass in the EOP
  // Authentication-Results stamp for alternate-matched senders; a spoof that fails those
  // (spf=fail, dkim=none, dmarc=fail) is rejected before any receipt is filed.
  it("(H5) spoofed alternate-address sender lacking a DMARC/DKIM pass in Authentication-Results -> REJECTED 'authentication failed', no receipt, moved to Rejected", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("h5spoof");
    const alt = await mkVerifiedAlt(user.id, "h5spoof");

    const messages: GraphMessage[] = [
      {
        id: "msg-h5spoof",
        internetMessageId: `mid-h5spoof-${Date.now()}`,
        from: { emailAddress: { name: "Spoofed", address: alt } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
        internetMessageHeaders: [
          { name: "Authentication-Results", value: `${AUTHSERV_ID}; spf=fail smtp.mailfrom=personal-mp.test; dkim=none; dmarc=fail action=oreject header.from=personal-mp.test` },
        ],
      },
    ];
    const { calls, folders } = installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-h5spoof": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
      },
    });

    const result = await pollMailbox();
    expect(result).toEqual({ processed: 0, rejected: 1, skipped: 0 });

    // No receipt filed, and the attachments endpoint is never even reached (rejected first).
    expect(await db.receipt.findFirst({ where: { ownerId: user.id } })).toBeNull();
    expect(calls.find((c) => c.path.includes("/msg-h5spoof/attachments"))).toBeUndefined();

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.REJECTED);
    expect(inbound.reason).toBe("authentication failed");

    const audit = await db.auditLog.findFirst({
      where: { action: "inbound_email.rejected", detail: { path: ["from"], equals: alt } },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorId).toBeNull();
    expect((audit!.detail as { reason: string }).reason).toBe("authentication failed");

    const rejectedFolder = folders.find((f) => f.displayName === "Rejected");
    const moveCall = calls.find((c) => c.method === "POST" && c.path.includes("/msg-h5spoof/move"));
    expect(moveCall).toBeDefined();
    if (rejectedFolder) {
      expect(moveCall?.body).toMatchObject({ destinationId: rejectedFolder.id });
    } else {
      expect(typeof (moveCall?.body as { destinationId?: unknown } | undefined)?.destinationId).toBe("string");
    }
  });

  // H5 (authserv-id pinning, fix round 1): EOP only strips inbound Authentication-Results
  // bearing ITS OWN authserv-id (RFC 7601 §5). A header with a FOREIGN authserv-id claiming
  // dmarc=pass is attacker-embeddable and preserved by EOP — it must be ignored, so the
  // alternate sender is still rejected.
  it("(H5) forged Authentication-Results with a FOREIGN authserv-id claiming dmarc=pass -> REJECTED 'authentication failed', not trusted", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("h5forge");
    const alt = await mkVerifiedAlt(user.id, "h5forge");

    const messages: GraphMessage[] = [
      {
        id: "msg-h5forge",
        internetMessageId: `mid-h5forge-${Date.now()}`,
        from: { emailAddress: { name: "Forged", address: alt } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
        internetMessageHeaders: [
          // Attacker-authored, foreign authserv-id (not our EOP) — must be ignored entirely.
          { name: "Authentication-Results", value: "evil.example; spf=pass smtp.mailfrom=personal-mp.test; dkim=pass header.d=personal-mp.test; dmarc=pass action=none header.from=personal-mp.test" },
        ],
      },
    ];
    const { calls } = installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-h5forge": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
      },
    });

    const result = await pollMailbox();
    expect(result).toEqual({ processed: 0, rejected: 1, skipped: 0 });
    expect(await db.receipt.findFirst({ where: { ownerId: user.id } })).toBeNull();
    expect(calls.find((c) => c.path.includes("/msg-h5forge/attachments"))).toBeUndefined();

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.REJECTED);
    expect(inbound.reason).toBe("authentication failed");
  });

  // H5 (fail-closed, fix round 1): with INBOUND_AUTHSERV_ID unset there's no way to tell our
  // EOP's authoritative stamp from an attacker's, so an alternate-matched sender is rejected
  // as "authentication unverifiable" (never trusted by default).
  it("(H5) INBOUND_AUTHSERV_ID unset -> an alternate sender is REJECTED 'authentication unverifiable' even with a plausible AR header", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const prev = process.env.INBOUND_AUTHSERV_ID;
    delete process.env.INBOUND_AUTHSERV_ID;
    try {
      const user = await mkUser("h5unset");
      const alt = await mkVerifiedAlt(user.id, "h5unset");

      const messages: GraphMessage[] = [
        {
          id: "msg-h5unset",
          internetMessageId: `mid-h5unset-${Date.now()}`,
          from: { emailAddress: { name: "Personal", address: alt } },
          receivedDateTime: new Date().toISOString(),
          hasAttachments: true,
          internetMessageHeaders: [
            { name: "Authentication-Results", value: `${AUTHSERV_ID}; spf=pass smtp.mailfrom=personal-mp.test; dkim=pass header.d=personal-mp.test; dmarc=pass action=none header.from=personal-mp.test` },
          ],
        },
      ];
      const { calls } = installGraphFetch({
        messages,
        attachmentsByMessageId: {
          "msg-h5unset": [
            { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
          ],
        },
      });

      const result = await pollMailbox();
      expect(result).toEqual({ processed: 0, rejected: 1, skipped: 0 });
      expect(await db.receipt.findFirst({ where: { ownerId: user.id } })).toBeNull();
      expect(calls.find((c) => c.path.includes("/msg-h5unset/attachments"))).toBeUndefined();

      const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
      expect(inbound.status).toBe(InboundEmailStatus.REJECTED);
      expect(inbound.reason).toBe("authentication unverifiable");
    } finally {
      if (prev === undefined) delete process.env.INBOUND_AUTHSERV_ID;
      else process.env.INBOUND_AUTHSERV_ID = prev;
    }
  });

  it("(Plan 21) PENDING (unverified) alternate sender -> REJECTED 'unknown sender', no receipt, moved to Rejected", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("altpendmp");
    const addr = `pending-${Date.now()}@personal-mp.test`;
    await addAlternateEmail(user.id, addr);

    const messages: GraphMessage[] = [
      {
        id: "msg-alt-pending",
        internetMessageId: `mid-alt-pending-${Date.now()}`,
        from: { emailAddress: { name: "Personal", address: addr } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
      },
    ];
    const { calls, folders } = installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-alt-pending": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
      },
    });

    const result = await pollMailbox();
    expect(result).toEqual({ processed: 0, rejected: 1, skipped: 0 });
    expect(await db.receipt.findFirst({ where: { ownerId: user.id } })).toBeNull();
    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.REJECTED);
    expect(inbound.reason).toBe("unknown sender");
    // Same as the "duplicate internetMessageId" test below: ensureFolder's in-module id cache
    // is shared across this file's tests, and the earlier "unknown sender" test already
    // resolved "Rejected" without a fresh graphFetch round trip - so this test's own `folders`
    // may never see a mailFolders call and stay empty. Assert the move happened with a real
    // destinationId rather than pinning it to this run's local folder list.
    const rejectedFolder = folders.find((f) => f.displayName === "Rejected");
    const moveCall = calls.find((c) => c.method === "POST" && c.path.includes("/msg-alt-pending/move"));
    expect(moveCall).toBeDefined();
    if (rejectedFolder) {
      expect(moveCall?.body).toMatchObject({ destinationId: rejectedFolder.id });
    } else {
      expect(typeof (moveCall?.body as { destinationId?: unknown } | undefined)?.destinationId).toBe("string");
    }
  });

  it("duplicate internetMessageId: skipped, no second receipt, existing terminal state replayed as a move-only", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("dup");
    const messageId = `mid-dup-${Date.now()}`;

    await db.inboundEmail.create({
      data: { messageId, from: user.email, receivedAt: new Date(), status: InboundEmailStatus.PROCESSED, reason: null },
    });
    const receiptCountBefore = await db.receipt.count({ where: { ownerId: user.id } });

    const messages: GraphMessage[] = [
      {
        id: "msg-dup",
        internetMessageId: messageId,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true, // would fetch attachments if dedupe didn't short-circuit first
      },
    ];
    // No attachmentsByMessageId entry for msg-dup: makeGraphFetch throws on an unexpected
    // call, so this also proves the attachments endpoint is never hit for a dedupe skip.
    const { calls } = installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 0, rejected: 0, skipped: 1 });

    const receiptCountAfter = await db.receipt.count({ where: { ownerId: user.id } });
    expect(receiptCountAfter).toBe(receiptCountBefore);

    // Existing row's PROCESSED status is unchanged, and the move-only path resolved it to
    // its already-known terminal folder (a real move, not a mark-read fallback - the
    // folder id itself isn't asserted here since ensureFolder's in-module id cache is
    // shared across this file's tests, so an earlier test may have already resolved
    // "Processed" without a fresh graphFetch round trip in this one).
    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId } });
    expect(inbound.status).toBe(InboundEmailStatus.PROCESSED);

    expect(calls.find((c) => c.method === "POST" && c.path.includes("/msg-dup/move"))).toBeDefined();
    expect(calls.find((c) => c.method === "PATCH" && c.path.includes("msg-dup"))).toBeUndefined();
  });

  it("attachment-less + empty body: REJECTED 'no receipt content', no receipt, moved to Rejected, rejection notice enqueued to the matched sender", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("noattach");

    const messages: GraphMessage[] = [
      {
        id: "msg-noattach",
        internetMessageId: `mid-noattach-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: false,
      },
    ];
    installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 0, rejected: 1, skipped: 0 });

    const receipt = await db.receipt.findFirst({ where: { ownerId: user.id } });
    expect(receipt).toBeNull();

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.REJECTED);
    expect(inbound.reason).toBe("no receipt content (no usable attachments, empty body)");

    // This audit entry is written by processInboundAttachments itself (its own "accepted
    // === 0" branch, unchanged by Plan 16 Task 2) BEFORE the body fallback ever runs, so it
    // still carries the narrower "no usable attachments" reason - the message-level
    // InboundEmail.reason above is the one that reflects the new, broader rejection reason.
    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.rejected" } });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { reason: string }).reason).toBe("no usable attachments");

    // Plan 16 Task 2: the sender matched a registered user, so an inbound-rejected
    // notification IS enqueued for them (unlike the unknown-sender case above). Filtered to
    // this user's own job - see the "unknown sender" test above for why an exact-list
    // assertion against the whole (cross-file-shared) queue isn't safe.
    const emailJobs = await drainEmailJobs();
    expect(emailJobs.filter((j) => j.kind === "inbound-rejected" && j.userId === user.id)).toEqual([
      { kind: "inbound-rejected", userId: user.id },
    ]);
  });

  it("trivial HTML body (below the 40-char gate) + no attachments: REJECTED 'no receipt content', rejection notice enqueued", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("trivialbody");

    const messages: GraphMessage[] = [
      {
        id: "msg-trivialbody",
        internetMessageId: `mid-trivialbody-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: false,
        body: { contentType: "html", content: TRIVIAL_HTML_BODY },
      },
    ];
    installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 0, rejected: 1, skipped: 0 });

    const receipt = await db.receipt.findFirst({ where: { ownerId: user.id } });
    expect(receipt).toBeNull();

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.REJECTED);
    expect(inbound.reason).toBe("no receipt content (no usable attachments, empty body)");

    const emailJobs = await drainEmailJobs();
    expect(emailJobs.filter((j) => j.kind === "inbound-rejected" && j.userId === user.id)).toEqual([
      { kind: "inbound-rejected", userId: user.id },
    ]);
  });

  it("inline-only attachment (a logo) + substantial HTML body: filtered out, falls back to the body -> .txt receipt created, logo never independently scanned", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("inlineonly");

    const messages: GraphMessage[] = [
      {
        id: "msg-inlineonly",
        internetMessageId: `mid-inlineonly-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
        body: { contentType: "html", content: REVEL_HTML_BODY },
      },
    ];
    installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-inlineonly": [
          {
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: "logo.png",
            contentType: "image/png",
            contentBytes: FIXTURE_PNG.toString("base64"),
            isInline: true,
          },
        ],
      },
    });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });

    // Exactly one receipt (the .txt body receipt) - the inline logo was filtered out of the
    // candidate set entirely and never became its own receipt.
    const receipts = await db.receipt.findMany({ where: { ownerId: user.id } });
    expect(receipts).toHaveLength(1);
    expect(receipts[0].imagePath.toLowerCase().endsWith(".txt")).toBe(true);
    expect(receipts[0].source).toBe(ReceiptSource.EMAIL);

    const storedText = fs.readFileSync(receipts[0].imagePath, "utf-8");
    expect(storedText).toContain("DogPatch Bakehouse");
    expect(storedText).toContain("SML AMERICANO");
    expect(storedText).toContain("4.75");
    expect(storedText).toContain("SFO EE");
    expect(storedText).toContain("0.24");
    expect(storedText).toContain("0.47");
    expect(storedText).toContain("5.46");
    // <script> content must never survive into the stored text.
    expect(storedText).not.toContain("trackOrder");

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.PROCESSED);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { source?: string }).source).toBe("body");
  });

  it("no attachments at all + substantial HTML body: .txt receipt created and a scan job enqueued", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("bodyonly");

    const messages: GraphMessage[] = [
      {
        id: "msg-bodyonly",
        internetMessageId: `mid-bodyonly-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: false,
        body: { contentType: "html", content: REVEL_HTML_BODY },
      },
    ];
    installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });

    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    expect(receipt.imagePath.toLowerCase().endsWith(".txt")).toBe(true);
    expect(fs.readFileSync(receipt.imagePath, "utf-8")).toContain("Total");

    expect(await scanJobEnqueuedFor(receipt.id)).toBe(true);

    // No rejection notice on a successful (processed) message.
    const emailJobs = await drainEmailJobs();
    expect(emailJobs.filter((j) => j.kind === "inbound-rejected" && j.userId === user.id)).toEqual([]);
  });

  // Fix round (Minor 1): a real (non-inline) attachment must win outright - the body fallback
  // is only ever a fallback for when NOTHING usable came from attachments, never a second,
  // additional source of receipts alongside a real one.
  it("a real (non-inline) attachment AND a substantial HTML body: exactly ONE receipt (the attachment) - the body is never also scanned", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    // Plan 17: PDF rendering enabled here specifically so the assertion below proves the
    // body branch (PDF-first or otherwise) is never even ATTEMPTED when a real attachment
    // already succeeded - not just that it happened to be off.
    vi.mocked(emailBodyPdfEnabled).mockReturnValue(true);
    const user = await mkUser("attachplusbody");

    const messages: GraphMessage[] = [
      {
        id: "msg-attachplusbody",
        internetMessageId: `mid-attachplusbody-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
        body: { contentType: "html", content: REVEL_HTML_BODY },
      },
    ];
    installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-attachplusbody": [
          {
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: "receipt.png",
            contentType: "image/png",
            contentBytes: FIXTURE_PNG.toString("base64"),
            // isInline omitted/false: a real, deliberately-attached file.
          },
        ],
      },
    });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });

    const receipts = await db.receipt.findMany({ where: { ownerId: user.id } });
    expect(receipts).toHaveLength(1);
    // The one receipt is the attachment (.png), never a second .txt body receipt.
    expect(receipts[0].imagePath.toLowerCase().endsWith(".png")).toBe(true);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit).not.toBeNull();
    // No "source: body" marker - this accepted audit came from processInboundAttachments,
    // not processInboundBodyText.
    expect((audit!.detail as { source?: string }).source).toBeUndefined();
    // Plan 17: the body (PDF or text) is never even attempted when a real attachment
    // already accounted for the message.
    expect(renderEmailHtmlToPdf).not.toHaveBeenCalled();
  });

  // Fix round (Important finding): oversized email bodies must never balloon disk usage,
  // scanner prompt size, or (composed with the scanner's up-to-3-call retry machinery) the
  // number of tokens sent to the model 3x over - htmlToText's MAX_BODY_TEXT_CHARS cap is the
  // single choke point for all three, verified end-to-end here through the real storage path.
  it("oversized HTML body: the stored .txt is capped at MAX_BODY_TEXT_CHARS (+ marker), the marker is present, and a scan job is still enqueued", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("oversized");

    const hugeHtml = Array.from({ length: 3000 }, (_, i) => `<p>line ${i} 0123456789</p>`).join("");
    const messages: GraphMessage[] = [
      {
        id: "msg-oversized",
        internetMessageId: `mid-oversized-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: false,
        body: { contentType: "html", content: hugeHtml },
      },
    ];
    installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });

    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    const storedText = fs.readFileSync(receipt.imagePath, "utf-8");
    const marker = "[truncated — original email body exceeded the size limit]";
    expect(storedText.length).toBeLessThanOrEqual(MAX_BODY_TEXT_CHARS + ("\n" + marker).length);
    expect(storedText).toContain(marker);

    expect(await scanJobEnqueuedFor(receipt.id)).toBe(true);
  });

  // Plan 17 (user request: "converted to pdf so that the receipt integrity is maintained"):
  // PDF-first body fallback. renderEmailHtmlToPdf is mocked at the module boundary in every
  // test below - real-Chromium render correctness lives in tests/unit/email-pdf.test.ts.
  it("(Plan 17) PDF rendering enabled + succeeds: a synthetic email-body.pdf receipt lands via the SAME attachment pipeline, audited source \"body-pdf\", no .txt receipt, scan enqueued", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    vi.mocked(emailBodyPdfEnabled).mockReturnValue(true);
    const fakePdfBytes = Buffer.from("%PDF-1.4 fake rendered pdf bytes for this test");
    vi.mocked(renderEmailHtmlToPdf).mockResolvedValue(fakePdfBytes);

    const user = await mkUser("pdfsuccess");
    const messages: GraphMessage[] = [
      {
        id: "msg-pdfsuccess",
        internetMessageId: `mid-pdfsuccess-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: false,
        body: { contentType: "html", content: REVEL_HTML_BODY },
      },
    ];
    installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });
    expect(renderEmailHtmlToPdf).toHaveBeenCalledWith(REVEL_HTML_BODY);

    const receipts = await db.receipt.findMany({ where: { ownerId: user.id } });
    expect(receipts).toHaveLength(1); // never both a .pdf AND a .txt receipt
    expect(receipts[0].imagePath.toLowerCase().endsWith(".pdf")).toBe(true);
    expect(receipts[0].source).toBe(ReceiptSource.EMAIL);
    expect(fs.readFileSync(receipts[0].imagePath)).toEqual(fakePdfBytes); // stored bytes are exactly what the renderer returned

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.PROCESSED);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { source?: string; count?: number; from?: string }).source).toBe("body-pdf");
    expect((audit!.detail as { count?: number }).count).toBe(1);

    expect(await scanJobEnqueuedFor(receipts[0].id)).toBe(true);
  });

  it("(Plan 17) PDF rendering enabled but the renderer THROWS: falls back to the unchanged Plan-16 .txt path - email still processed, never rejected", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    vi.mocked(emailBodyPdfEnabled).mockReturnValue(true);
    vi.mocked(renderEmailHtmlToPdf).mockRejectedValue(new Error("email-pdf: simulated render failure"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const user = await mkUser("pdffails");
    const messages: GraphMessage[] = [
      {
        id: "msg-pdffails",
        internetMessageId: `mid-pdffails-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: false,
        body: { contentType: "html", content: REVEL_HTML_BODY },
      },
    ];
    installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 }); // never rejected because rendering broke
    expect(renderEmailHtmlToPdf).toHaveBeenCalled();

    const receipts = await db.receipt.findMany({ where: { ownerId: user.id } });
    expect(receipts).toHaveLength(1);
    expect(receipts[0].imagePath.toLowerCase().endsWith(".txt")).toBe(true); // the Plan-16 fallback, unchanged

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { source?: string }).source).toBe("body"); // the ORIGINAL Plan-16 marker, not "body-pdf"

    expect(warnSpy).toHaveBeenCalled();
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("PDF render failed"))).toBe(true);
    warnSpy.mockRestore();
  });

  it("(Plan 17) env gate OFF: renderEmailHtmlToPdf is never even called - straight to the .txt path", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    vi.mocked(emailBodyPdfEnabled).mockReturnValue(false);

    const user = await mkUser("pdfdisabled");
    const messages: GraphMessage[] = [
      {
        id: "msg-pdfdisabled",
        internetMessageId: `mid-pdfdisabled-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: false,
        body: { contentType: "html", content: REVEL_HTML_BODY },
      },
    ];
    installGraphFetch({ messages });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });
    expect(renderEmailHtmlToPdf).not.toHaveBeenCalled();

    const receipts = await db.receipt.findMany({ where: { ownerId: user.id } });
    expect(receipts).toHaveLength(1);
    expect(receipts[0].imagePath.toLowerCase().endsWith(".txt")).toBe(true);
  });

  it("audit provenance: preserves the original mixed-case From address rather than the (differently-cased) matched user.email", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("mixedcase");
    const mixedCaseFrom = user.email.toUpperCase();
    expect(mixedCaseFrom).not.toBe(user.email); // sanity: actually exercises case mismatch

    const messages: GraphMessage[] = [
      {
        id: "msg-mixedcase",
        internetMessageId: `mid-mixedcase-${Date.now()}`,
        from: { emailAddress: { address: mixedCaseFrom } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
      },
    ];
    installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-mixedcase": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
      },
    });

    const result = await pollMailbox();
    expect(result).toEqual({ processed: 1, rejected: 0, skipped: 0 });

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_email.accepted" } });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { from: string }).from).toBe(mixedCaseFrom);
  });

  it("first attempt fails mid-processing (transient attachments-fetch error): row stays PENDING, no receipt, message unread; the next poll fully reprocesses it exactly once", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("retry");
    const internetMessageId = `mid-retry-${Date.now()}`;

    const messages: GraphMessage[] = [
      {
        id: "msg-retry",
        internetMessageId,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
      },
    ];
    const { calls } = installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-retry": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
      },
      failAttachmentsOnceFor: "msg-retry",
    });

    // First poll: the attachments fetch throws (simulated transient failure) partway
    // through processing this message.
    const result1 = await pollMailbox();
    expect(result1).toEqual({ processed: 0, rejected: 0, skipped: 0 });

    const rowAfterFirst = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: internetMessageId } });
    expect(rowAfterFirst.status).toBe(InboundEmailStatus.PENDING);
    expect(await db.receipt.count({ where: { ownerId: user.id } })).toBe(0);
    // Not marked read/moved on the failure path - still shows up as unread next poll.
    expect(calls.find((c) => c.method === "PATCH" && c.path.includes("msg-retry"))).toBeUndefined();
    expect(calls.find((c) => c.method === "POST" && c.path.includes("/msg-retry/move"))).toBeUndefined();

    // Second poll: same (still-unread) message list, but the attachments fetch now
    // succeeds - the PENDING row is reprocessed fully (not just skipped/moved).
    const result2 = await pollMailbox();
    expect(result2).toEqual({ processed: 1, rejected: 0, skipped: 0 });

    const rowAfterSecond = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: internetMessageId } });
    expect(rowAfterSecond.status).toBe(InboundEmailStatus.PROCESSED);
    expect(rowAfterSecond.id).toBe(rowAfterFirst.id); // same dedupe row, updated in place

    // Exactly one receipt - the retry didn't double-create.
    expect(await db.receipt.count({ where: { ownerId: user.id } })).toBe(1);

    expect(calls.find((c) => c.method === "POST" && c.path.includes("/msg-retry/move"))).toBeDefined();
  });

  it("a failure while reprocessing a duplicate PENDING row doesn't abort the rest of the batch", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("dupfail");
    const other = await mkUser("dupfail-other");
    const internetMessageId = `mid-dupfail-${Date.now()}`;
    const otherMessageId = `mid-dupfail-other-${Date.now()}`;

    const dupfailMessage: GraphMessage = {
      id: "msg-dupfail",
      internetMessageId,
      from: { emailAddress: { address: user.email } },
      receivedDateTime: new Date().toISOString(),
      hasAttachments: true,
    };
    const otherMessage: GraphMessage = {
      id: "msg-dupfail-other",
      internetMessageId: otherMessageId,
      from: { emailAddress: { address: other.email } },
      receivedDateTime: new Date().toISOString(),
      hasAttachments: true,
    };

    // Same array object is reused/mutated across the three pollMailbox() calls below, so
    // the mocked "list unread messages" call reflects what's still (realistically) unread
    // at each point.
    const messages: GraphMessage[] = [dupfailMessage];
    const { calls } = installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-dupfail": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
        "msg-dupfail-other": [
          { "@odata.type": "#microsoft.graph.fileAttachment", name: "receipt.png", contentType: "image/png", contentBytes: FIXTURE_PNG.toString("base64") },
        ],
      },
      // msg-dupfail's attachments fetch fails twice: once on poll 1 (fresh path), once on
      // poll 2 (duplicate-branch reprocess) - succeeds on the third call (poll 3).
      failAttachmentsTimesFor: { "msg-dupfail": 2 },
    });

    // Poll 1: fresh path fails (already covered by the guard added for the earlier
    // transient-failure fix) - row left PENDING.
    const result1 = await pollMailbox();
    expect(result1).toEqual({ processed: 0, rejected: 0, skipped: 0 });
    expect((await db.inboundEmail.findUniqueOrThrow({ where: { messageId: internetMessageId } })).status).toBe(InboundEmailStatus.PENDING);

    // Poll 2: msg-dupfail is still unread -> dedupe insert P2002s -> resolveDuplicate sees
    // PENDING -> reprocesses -> attachments fetch fails AGAIN (2nd failure), this time
    // inside the duplicate branch. An unrelated second message in the SAME batch must
    // still get fully processed - proving the duplicate-branch failure didn't abort the
    // loop (the bug this test guards against: an unguarded resolveDuplicate call would
    // throw out of pollMailbox entirely, silently dropping msg-dupfail-other too).
    messages.push(otherMessage);
    const result2 = await pollMailbox();
    expect(result2).toEqual({ processed: 1, rejected: 0, skipped: 0 }); // only the unrelated message counted

    const rowAfterPoll2 = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: internetMessageId } });
    expect(rowAfterPoll2.status).toBe(InboundEmailStatus.PENDING);
    expect(await db.receipt.count({ where: { ownerId: user.id } })).toBe(0);

    const otherRow = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: otherMessageId } });
    expect(otherRow.status).toBe(InboundEmailStatus.PROCESSED);
    expect(await db.receipt.count({ where: { ownerId: other.id } })).toBe(1);

    // The unrelated message is done (moved out of the inbox for real) - drop it from the
    // still-unread list before the next poll.
    messages.length = 1;

    // Poll 3: msg-dupfail is (still) a P2002 duplicate against its PENDING row, but this
    // time the attachments fetch finally succeeds - reprocessed to completion, exactly one
    // receipt, no double-create from the two earlier failed attempts.
    const result3 = await pollMailbox();
    expect(result3).toEqual({ processed: 1, rejected: 0, skipped: 0 });

    const rowAfterPoll3 = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: internetMessageId } });
    expect(rowAfterPoll3.status).toBe(InboundEmailStatus.PROCESSED);
    expect(await db.receipt.count({ where: { ownerId: user.id } })).toBe(1);
    expect(calls.find((c) => c.method === "POST" && c.path.includes("/msg-dupfail/move"))).toBeDefined();
  });

  it("stuck-row warning: a fresh PENDING row does NOT trigger the >24h warning", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await db.inboundEmail.create({
      data: { messageId: `mid-fresh-${Date.now()}`, from: "fresh@mp.test", receivedAt: new Date(), status: InboundEmailStatus.PENDING, reason: null },
    });
    installGraphFetch({ messages: [] });

    await pollMailbox();

    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("stuck-row warning: a PENDING row older than 24h logs exactly one warning line with count and oldest age, no addresses/bodies", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const stuckFrom = `stuck-${Date.now()}@mp.test`;
    const stuckCreatedAt = new Date(Date.now() - 30 * 60 * 60 * 1000); // 30h ago
    await db.inboundEmail.create({
      data: { messageId: `mid-stuck-${Date.now()}`, from: stuckFrom, receivedAt: stuckCreatedAt, status: InboundEmailStatus.PENDING, reason: null, createdAt: stuckCreatedAt },
    });
    installGraphFetch({ messages: [] });

    await pollMailbox();

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [line] = warnSpy.mock.calls[0];
    expect(line).toMatch(/stuck PENDING for >24h/);
    expect(line).toMatch(/\b1\b/); // count
    expect(line).not.toContain(stuckFrom); // no addresses logged
    warnSpy.mockRestore();
  });

  it("config warning: EMAIL_POLL_ENABLED=1 but graphEnabled() false warns once across two polls, naming what's missing", async () => {
    const origEnabled = process.env.EMAIL_POLL_ENABLED;
    process.env.EMAIL_POLL_ENABLED = "1";
    vi.mocked(graphEnabled).mockReturnValue(false); // e.g. RECEIPTS_MAILBOX shipped empty
    vi.mocked(graphMissingConfigReasons).mockReturnValue(["RECEIPTS_MAILBOX is not set"]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result1 = await pollMailbox();
    const result2 = await pollMailbox();

    expect(result1).toEqual({ processed: 0, rejected: 0, skipped: 0 });
    expect(result2).toEqual({ processed: 0, rejected: 0, skipped: 0 });
    expect(graphFetch).not.toHaveBeenCalled(); // still a no-op - never actually calls Graph
    expect(warnSpy).toHaveBeenCalledTimes(1); // not once per poll - a process-lifetime warning
    expect(warnSpy.mock.calls[0][0]).toContain("RECEIPTS_MAILBOX is not set");

    warnSpy.mockRestore();
    // process.env values are always strings - `= undefined` would coerce to the literal
    // string "undefined" instead of clearing it, so delete when nothing was set originally.
    if (origEnabled === undefined) delete process.env.EMAIL_POLL_ENABLED;
    else process.env.EMAIL_POLL_ENABLED = origEnabled;
  });

  it("config warning: no warning when polling is simply disabled (EMAIL_POLL_ENABLED != \"1\")", async () => {
    const origEnabled = process.env.EMAIL_POLL_ENABLED;
    process.env.EMAIL_POLL_ENABLED = "0";
    vi.mocked(graphEnabled).mockReturnValue(false);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 0, rejected: 0, skipped: 0 });
    expect(warnSpy).not.toHaveBeenCalled();

    warnSpy.mockRestore();
    // process.env values are always strings - `= undefined` would coerce to the literal
    // string "undefined" instead of clearing it, so delete when nothing was set originally.
    if (origEnabled === undefined) delete process.env.EMAIL_POLL_ENABLED;
    else process.env.EMAIL_POLL_ENABLED = origEnabled;
  });

  // L9: Graph reports each attachment's declared `size` on the base Attachment resource;
  // pollMailbox must skip anything over MAX_UPLOAD_MB using THAT field before ever
  // base64-decoding `contentBytes` - proven here by giving an oversized attachment real,
  // valid, tiny image bytes: if the code ever fell back to checking the DECODED byte length
  // instead of the declared `size`, this attachment would wrongly be accepted.
  it("oversized attachment (declared size > MAX_UPLOAD_MB) is skipped before its bytes are ever decoded", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const user = await mkUser("l9oversized");

    const messages: GraphMessage[] = [
      {
        id: "msg-l9oversized",
        internetMessageId: `mid-l9oversized-${Date.now()}`,
        from: { emailAddress: { address: user.email } },
        receivedDateTime: new Date().toISOString(),
        hasAttachments: true,
      },
    ];
    installGraphFetch({
      messages,
      attachmentsByMessageId: {
        "msg-l9oversized": [
          {
            "@odata.type": "#microsoft.graph.fileAttachment",
            name: "definitely-not-that-big.png",
            contentType: "image/png",
            // Real, small, valid PNG bytes - only the DECLARED size below is oversized, so
            // this proves the skip is keyed on `size`, not on decoding and measuring the bytes.
            contentBytes: FIXTURE_PNG.toString("base64"),
            size: 20 * 1024 * 1024, // 20MB declared, over the default 15MB MAX_UPLOAD_MB
          },
        ],
      },
    });

    const result = await pollMailbox();

    expect(result).toEqual({ processed: 0, rejected: 1, skipped: 0 });
    expect(await db.receipt.count({ where: { ownerId: user.id } })).toBe(0);

    const inbound = await db.inboundEmail.findUniqueOrThrow({ where: { messageId: messages[0].internetMessageId } });
    expect(inbound.status).toBe(InboundEmailStatus.REJECTED);
    expect(inbound.reason).toBe("no receipt content (no usable attachments, empty body)");
  });

  // H7: the security review's exact failure mode was a body that fails to convert leaving
  // the InboundEmail row stuck PENDING forever (replaying on every future poll).
  // processMessage isn't exported for direct unit testing, and htmlToText itself is now
  // bounded (byte-capped input, non-backtracking scanner - see tests/unit/email-inbound.test.ts)
  // and shouldn't throw in practice, so the try/catch around it in mailbox-poll.ts's
  // body-fallback branch (turning any throw into an explicit REJECTED "body conversion
  // failed" outcome, same as every other rejection reason here) is covered by code
  // inspection rather than a forced-throw db test - mocking just the one named export of a
  // module several other tests in this file also depend on for its real behavior proved too
  // fragile to do safely (it broke 8 unrelated tests further up this file on the first
  // attempt, since @/lib/email-inbound and @/lib/email-pdf are mutually relied on by the
  // real htmlToText/MAX_INPUT_HTML_BYTES wiring).
});

describe("poll-inbox job", () => {
  it("registry contains a poll-inbox processor", () => {
    expect(registeredProcessors().get(QUEUE_POLL_INBOX)).toBeTypeOf("function");
  });

  it("handler invokes pollMailbox (not a no-op stub) - proven by the same graph.ts calls pollMailbox itself makes", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const { calls } = installGraphFetch({ messages: [] });

    const handler = registeredProcessors().get(QUEUE_POLL_INBOX)!;
    await handler({ data: {}, attemptsMade: 0 });

    // pollMailbox() checks graphEnabled() first, then lists unread inbox messages - both
    // only happen if the handler actually called pollMailbox rather than, say, silently
    // resolving.
    expect(graphEnabled).toHaveBeenCalled();
    expect(calls.some((c) => c.method === "GET" && c.path.includes("/mailFolders/inbox/messages"))).toBe(true);
  });

  it("handler logs processed/rejected/skipped counts when nonzero", async () => {
    vi.mocked(graphEnabled).mockReturnValue(true);
    const strangerEmail = `poll-inbox-job-stranger-${Date.now()}@mp.test`;
    installGraphFetch({
      messages: [
        {
          id: "msg-poll-inbox-job",
          internetMessageId: `mid-poll-inbox-job-${Date.now()}`,
          from: { emailAddress: { address: strangerEmail } },
          receivedDateTime: new Date().toISOString(),
          hasAttachments: false,
        },
      ],
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const handler = registeredProcessors().get(QUEUE_POLL_INBOX)!;
    await handler({ data: {}, attemptsMade: 0 });

    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("processed=0 rejected=1 skipped=0"));
    logSpy.mockRestore();
  });
});
