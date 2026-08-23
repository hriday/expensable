import { SMTPServer } from "smtp-server";
import { handleInboundEmail, auditInboundEmailRejected } from "@/lib/email-inbound";

/**
 * Tracks cumulative bytes for a single inbound message's DATA phase and reports whether
 * each chunk should still be retained. Once cumulative bytes exceed `maxBytes` it flips
 * to "over limit" and stays there for the rest of the message - the caller must release
 * whatever it had already buffered at that point (not just stop appending new chunks),
 * since the goal is bounded *retained* memory, not merely a bounded final buffer size.
 *
 * Deliberately factored out of `onData` below so the bounded-memory property is testable
 * in isolation (see tests/unit/inbound-smtp-size-guard.test.ts) without spinning up a real
 * SMTP connection.
 */
export function createSizeGuard(maxBytes: number) {
  let bytes = 0;
  let overLimit = false;
  return {
    /** Call once per chunk with its length. Returns false once the running total exceeds
     * maxBytes - that chunk (and every one after it) must not be retained. */
    admit(chunkLength: number): boolean {
      if (overLimit) return false;
      bytes += chunkLength;
      if (bytes > maxBytes) {
        overLimit = true;
        return false;
      }
      return true;
    },
    get overLimit(): boolean {
      return overLimit;
    },
  };
}

/**
 * Starts the worker-hosted SMTP receiver for email-a-receipt intake. Accepts mail on
 * `port` (MX for RECEIPTS_EMAIL_ADDRESS is expected to point here, typically via a
 * SMTP_INBOUND_PORT -> 25 mapping at the network layer). AUTH is disabled - inbound mail
 * is unauthenticated at the SMTP layer; sender legitimacy is established afterwards via
 * SPF/DKIM/DMARC (mailauth) inside `handleInboundEmail`.
 *
 * The server always ACKs (`callback()` with no error) once the message body has been
 * collected, regardless of what `handleInboundEmail` decides - rejections are handled
 * and audited internally, never bounced back to the sending MTA (bouncing to a spoofed
 * or malicious sender is exactly the "backscatter" behavior we want to avoid).
 */
export function startInboundSmtp(port: number): SMTPServer {
  // Cap the DATA phase at 2x the per-attachment upload limit (covers base64 encoding
  // overhead plus headers/multipart boundaries for a single reasonably-sized attachment)
  // to bound how much of an inbound message this process will buffer in memory - without
  // this, a sender could stream an unbounded body and exhaust worker memory. `hideSize`
  // keeps the limit off the wire (no SIZE= advertised in EHLO, no early 552 on MAIL FROM)
  // so an oversized message is still accepted, fully drained, and rejected/audited inside
  // our own handler rather than bounced at the protocol level - consistent with "never
  // bounce" for every other rejection reason.
  const maxBytes = Number(process.env.MAX_UPLOAD_MB ?? 15) * 1024 * 1024 * 2;

  const server = new SMTPServer({
    disabledCommands: ["AUTH"],
    size: maxBytes,
    hideSize: true,
    // M11: unlimited concurrent connections meant 200 slow, deliberately-slow-drip 29MB
    // DATA streams could retain ~6GB in this process (which also hosts Chromium for the
    // email-body PDF render) with no credential needed — set a hard cap on simultaneous
    // clients, plus a per-socket idle timeout so a connection that opens and then never
    // sends (or trickles) DATA can't hold a slot indefinitely.
    maxClients: 20,
    socketTimeout: 30_000,
    onData(stream, session, callback) {
      const chunks: Buffer[] = [];
      // `size`/`stream.sizeExceeded` on the smtp-server stream is advisory only - it flags
      // the overage but keeps emitting `data` events for the rest of the body, so relying
      // on it alone (checked only in the `end` handler, after unconditionally pushing every
      // chunk into `chunks`) would still buffer the entire oversized message in memory
      // before we ever look at the flag. The actual bound has to live in the `data`
      // handler itself, via `createSizeGuard`: once bytes cross `maxBytes` we release
      // whatever's already buffered and stop retaining further chunks, while still
      // draining the stream (no `pause`/backpressure applied) so the connection doesn't
      // stall.
      const guard = createSizeGuard(maxBytes);
      stream.on("data", (chunk: Buffer) => {
        if (!guard.admit(chunk.length)) {
          chunks.length = 0; // release whatever was buffered so far
          return;
        }
        chunks.push(chunk);
      });
      stream.on("end", () => {
        const envelopeSender = session.envelope.mailFrom ? session.envelope.mailFrom.address : undefined;
        const envelopeRecipients = session.envelope.rcptTo.map((r) => r.address);
        // session.remoteAddress is always populated by smtp-server; session.hostNameAppearsAs
        // defaults to `false` until a HELO/EHLO is seen, so normalize the falsy case to
        // undefined rather than threading a literal `false` through as a hostname.
        const remoteAddress = session.remoteAddress || undefined;
        const heloHostname = session.hostNameAppearsAs || undefined;

        if (guard.overLimit || stream.sizeExceeded) {
          // Don't bother parsing a message we've already truncated - mailparser would
          // just see a cut-off body. Audit against the envelope sender (the only identity
          // we have at this point) and accept without further processing.
          auditInboundEmailRejected(envelopeSender ?? "", "message too large")
            .catch((err) => {
              console.error("[inbound-smtp] failed to audit oversized message:", err instanceof Error ? err.message : err);
            })
            .finally(() => callback());
          return;
        }

        const raw = Buffer.concat(chunks);
        handleInboundEmail(raw, { envelopeSender, envelopeRecipients, remoteAddress, heloHostname })
          .catch((err) => {
            console.error("[inbound-smtp] handleInboundEmail failed:", err instanceof Error ? err.message : err);
          })
          .finally(() => callback());
      });
      stream.on("error", (err) => {
        console.error("[inbound-smtp] stream error:", err.message);
        callback();
      });
    },
  });
  server.on("error", (err) => console.error("[inbound-smtp] server error:", err.message));
  server.listen(port);
  return server;
}
