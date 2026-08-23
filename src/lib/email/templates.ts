import { Category, ExpenseReport, Receipt, ScanStatus, User } from "@prisma/client";
import { getBranding, Branding } from "@/lib/branding";
import { formatMoney } from "@/lib/format";

export type ReceiptForEmail = Receipt & { category?: Category | null };
export type ReportForEmail = ExpenseReport & { receipts: ReceiptForEmail[] };
export type EmailContent = { subject: string; html: string; text: string };

function appUrl(): string {
  return process.env.APP_URL ?? "http://localhost:3000";
}

/**
 * Escapes text for safe interpolation into HTML. Apply to every user-controlled string
 * (report names, display names, approver comments, category names) before it goes into
 * an `html` body — never to the theme colors/URLs we control, and never to the plain
 * `text` bodies (no markup risk there).
 */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Strips CR/LF from user-controlled text before it goes into an email subject line —
 * a report name containing a newline could otherwise smuggle extra headers (header
 * injection) into a naively-constructed email. Collapses each run of line breaks to a
 * single space rather than deleting it, so words don't get jammed together.
 */
function sanitizeSubjectText(s: string): string {
  return s.replace(/[\r\n]+/g, " ");
}

function receiptAmount(r: { total: unknown; homeAmount: unknown }): number {
  return Number(r.homeAmount ?? r.total ?? 0);
}

function reportTotal(receipts: { total: unknown; homeAmount: unknown }[]): number {
  return receipts.reduce((sum, r) => sum + receiptAmount(r), 0);
}

function categoryBreakdown(receipts: ReceiptForEmail[]): { name: string; amount: number }[] {
  const totals = new Map<string, number>();
  for (const r of receipts) {
    const name = r.category?.name ?? "Uncategorized";
    totals.set(name, (totals.get(name) ?? 0) + receiptAmount(r));
  }
  return [...totals.entries()].map(([name, amount]) => ({ name, amount }));
}

async function layout(opts: { bodyHtml: string; bodyText: string }): Promise<{ html: string; text: string }> {
  const b = await getBranding();
  const logo = `${appUrl()}/branding-assets/logo-email.png`;
  const html = `
<!doctype html>
<html>
  <body style="margin:0;padding:0;background:${b.colors.surface};font-family:Arial,Helvetica,sans-serif;color:#1a1a1a;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${b.colors.surface};padding:24px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:8px;overflow:hidden;">
            <tr>
              <td style="background:${b.colors.primary};padding:20px 24px;">
                <img src="${logo}" alt="${b.productName}" height="32" style="display:block;" />
              </td>
            </tr>
            <tr>
              <td style="padding:24px;">
                ${opts.bodyHtml}
              </td>
            </tr>
            <tr>
              <td style="padding:16px 24px;background:${b.colors.surface};color:#666666;font-size:12px;">
                ${b.footerText}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`.trim();
  const text = `${opts.bodyText}\n\n${b.footerText}`;
  return { html, text };
}

function buttonHtml(b: Branding, href: string, label: string): string {
  return `<p><a href="${href}" style="display:inline-block;background:${b.colors.accent};color:${b.colors.primaryForeground};padding:10px 20px;border-radius:6px;text-decoration:none;font-weight:bold;">${label}</a></p>`;
}

export async function reportSubmittedEmail(report: ReportForEmail, owner: User, approver: User): Promise<EmailContent> {
  const b = await getBranding();
  const link = `${appUrl()}/approvals/${report.id}`;
  const total = reportTotal(report.receipts);
  const breakdown = categoryBreakdown(report.receipts);
  const subject = `[${b.productName}] Expense report "${sanitizeSubjectText(report.name)}" awaits your approval`;

  const breakdownHtmlRows = breakdown
    .map(
      (c) =>
        `<tr><td style="padding:4px 0;">${escapeHtml(c.name)}</td><td style="padding:4px 0;text-align:right;">${formatMoney(c.amount, "CAD")}</td></tr>`
    )
    .join("");
  const breakdownText = breakdown.map((c) => `  - ${c.name}: ${formatMoney(c.amount, "CAD")}`).join("\n");

  const bodyHtml = `
    <p>Hi ${escapeHtml(approver.displayName)},</p>
    <p><strong>${escapeHtml(owner.displayName)}</strong> submitted an expense report, <strong>"${escapeHtml(report.name)}"</strong>, for your approval.</p>
    <p>Total: <strong>${formatMoney(total, "CAD")}</strong> &middot; Receipts: <strong>${report.receipts.length}</strong></p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:12px 0;">${breakdownHtmlRows}</table>
    ${buttonHtml(b, link, "Review report")}
  `;
  const bodyText = [
    `Hi ${approver.displayName},`,
    ``,
    `${owner.displayName} submitted an expense report, "${report.name}", for your approval.`,
    ``,
    `Total: ${formatMoney(total, "CAD")}`,
    `Receipts: ${report.receipts.length}`,
    breakdownText ? `\nBy category:\n${breakdownText}` : "",
    ``,
    `Review it here: ${link}`,
  ].join("\n");

  const { html, text } = await layout({ bodyHtml, bodyText });
  return { subject, html, text };
}

/**
 * Dual-approval (Plan 14 Task 2): sent to the resolved second approver(s) once a report's
 * first approval has been recorded — the report is still SUBMITTED, awaiting the second,
 * distinct approval. Structurally mirrors reportSubmittedEmail (same greeting/breakdown/CTA
 * shape, same /approvals/{id} link — the second approver decides through the same
 * DecidePanel), just worded for "first approval given, your turn" rather than "new report
 * submitted".
 */
export async function reportFirstApprovedEmail(
  report: ReportForEmail,
  owner: User,
  secondApprover: User
): Promise<EmailContent> {
  const b = await getBranding();
  const link = `${appUrl()}/approvals/${report.id}`;
  const total = reportTotal(report.receipts);
  const breakdown = categoryBreakdown(report.receipts);
  const subject = `[${b.productName}] Expense report "${sanitizeSubjectText(report.name)}" needs your (second) approval`;

  const breakdownHtmlRows = breakdown
    .map(
      (c) =>
        `<tr><td style="padding:4px 0;">${escapeHtml(c.name)}</td><td style="padding:4px 0;text-align:right;">${formatMoney(c.amount, "CAD")}</td></tr>`
    )
    .join("");
  const breakdownText = breakdown.map((c) => `  - ${c.name}: ${formatMoney(c.amount, "CAD")}`).join("\n");

  const bodyHtml = `
    <p>Hi ${escapeHtml(secondApprover.displayName)},</p>
    <p><strong>${escapeHtml(owner.displayName)}</strong>'s expense report, <strong>"${escapeHtml(report.name)}"</strong>, has been first-approved and now needs a second, independent approval before it's finalized.</p>
    <p>Total: <strong>${formatMoney(total, "CAD")}</strong> &middot; Receipts: <strong>${report.receipts.length}</strong></p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:12px 0;">${breakdownHtmlRows}</table>
    ${buttonHtml(b, link, "Review report")}
  `;
  const bodyText = [
    `Hi ${secondApprover.displayName},`,
    ``,
    `${owner.displayName}'s expense report, "${report.name}", has been first-approved and now needs a second, independent approval before it's finalized.`,
    ``,
    `Total: ${formatMoney(total, "CAD")}`,
    `Receipts: ${report.receipts.length}`,
    breakdownText ? `\nBy category:\n${breakdownText}` : "",
    ``,
    `Review it here: ${link}`,
  ].join("\n");

  const { html, text } = await layout({ bodyHtml, bodyText });
  return { subject, html, text };
}

/**
 * Scan-completion confirmation, sent to the owner of an SMS- or email-sourced receipt
 * once `processScanJob` finishes. Branches on scanStatus: SCANNED gets the merchant/total
 * summary, FAILED gets the "enter it manually" nudge — mirrors the SMS copy in
 * `send-notification`'s job so both channels read as one message.
 */
export async function receiptScannedEmail(receipt: Receipt, owner: User): Promise<EmailContent> {
  const b = await getBranding();
  const link = `${appUrl()}/receipts/${receipt.id}`;
  const merchant = receipt.merchant ?? "your receipt";

  if (receipt.scanStatus === ScanStatus.FAILED) {
    const subject = `[${b.productName}] We couldn't read your receipt`;
    const bodyHtml = `
      <p>Hi ${escapeHtml(owner.displayName)},</p>
      <p>We couldn't read that receipt — open the link below to enter it manually.</p>
      ${buttonHtml(b, link, "Enter receipt manually")}
    `;
    const bodyText = [
      `Hi ${owner.displayName},`,
      ``,
      `We couldn't read that receipt — open ${link} to enter it manually.`,
    ].join("\n");
    const { html, text } = await layout({ bodyHtml, bodyText });
    return { subject, html, text };
  }

  const amount = receipt.total != null && receipt.currency ? formatMoney(receipt.total.toString(), receipt.currency) : null;
  const subject = `[${b.productName}] Receipt received — ${sanitizeSubjectText(merchant)}`;
  const bodyHtml = `
    <p>Hi ${escapeHtml(owner.displayName)},</p>
    <p>We scanned your receipt from <strong>${escapeHtml(merchant)}</strong>${amount ? ` for <strong>${escapeHtml(amount)}</strong>` : ""}. It's waiting in your receipts.</p>
    ${buttonHtml(b, link, "View receipt")}
  `;
  const bodyText = [
    `Hi ${owner.displayName},`,
    ``,
    `We scanned your receipt from ${merchant}${amount ? ` for ${amount}` : ""}. It's waiting in your receipts.`,
    ``,
    `View it here: ${link}`,
  ].join("\n");
  const { html, text } = await layout({ bodyHtml, bodyText });
  return { subject, html, text };
}

/**
 * Plan 16 Task 2: sent to a MATCHED sender (never an unknown one — see mailbox-poll.ts,
 * which only enqueues this after a sender-matched message is rejected) whose forwarded
 * email yielded no usable receipt — no attachment, or an attachment that was all inline
 * decoration (logos/signatures), and no body text substantial enough to read as a receipt
 * either. Deliberately short and plain, per the plan's exact copy.
 */
export async function inboundRejectedEmail(user: User): Promise<EmailContent> {
  const b = await getBranding();
  const subject = `[${b.productName}] We couldn't find a receipt in your email`;
  const bodyHtml = `
    <p>Hi ${escapeHtml(user.displayName)},</p>
    <p>We couldn't find a receipt in your email — attach a photo or PDF, or forward an email containing the receipt text.</p>
  `;
  const bodyText = [
    `Hi ${user.displayName},`,
    ``,
    `We couldn't find a receipt in your email — attach a photo or PDF, or forward an email containing the receipt text.`,
  ].join("\n");
  const { html, text } = await layout({ bodyHtml, bodyText });
  return { subject, html, text };
}

/**
 * Plan 21: 6-digit verification code for an alternate receipt email. Sent to the NEW
 * address (not the user's primary) — the recipient may not be the account holder if
 * someone typed the wrong address, hence the "if you didn't request this" line. The code
 * is the only secret; the sender name is deliberately included so a mistyped-recipient
 * knows whose account tried to claim their address.
 */
export async function alternateEmailVerificationEmail(displayName: string, code: string): Promise<EmailContent> {
  const b = await getBranding();
  const subject = `[${b.productName}] Verify your email address`;
  const bodyHtml = `
    <p>Hi ${escapeHtml(displayName)},</p>
    <p>Enter this code in ${escapeHtml(b.productName)} to add this address to your account, so receipts you send from it are added to your expenses:</p>
    <p style="font-size:24px;letter-spacing:4px;font-weight:bold;">${escapeHtml(code)}</p>
    <p>The code expires in 10 minutes. This address can't be used to sign in.</p>
    <p>If you didn't request this, ignore this email — nothing will change.</p>
  `;
  const bodyText = [
    `Hi ${displayName},`,
    ``,
    `Enter this code in ${b.productName} to add this address to your account, so receipts you send from it are added to your expenses:`,
    ``,
    `  ${code}`,
    ``,
    `The code expires in 10 minutes. This address can't be used to sign in.`,
    `If you didn't request this, ignore this email — nothing will change.`,
  ].join("\n");
  const { html, text } = await layout({ bodyHtml, bodyText });
  return { subject, html, text };
}

export async function reportDecidedEmail(report: ReportForEmail, owner: User): Promise<EmailContent> {
  const b = await getBranding();
  const link = `${appUrl()}/reports/${report.id}`;
  const total = reportTotal(report.receipts);
  const decision = report.status === "APPROVED" ? "approved" : "rejected";
  const subject = `[${b.productName}] Expense report "${sanitizeSubjectText(report.name)}" was ${decision}`;

  const commentHtml = report.approverComment
    ? `<p><strong>Comment:</strong> ${escapeHtml(report.approverComment)}</p>`
    : "";
  const commentText = report.approverComment ? `\nComment: ${report.approverComment}` : "";

  const bodyHtml = `
    <p>Hi ${escapeHtml(owner.displayName)},</p>
    <p>Your expense report <strong>"${escapeHtml(report.name)}"</strong> was <strong>${decision}</strong>.</p>
    <p>Total: <strong>${formatMoney(total, "CAD")}</strong></p>
    ${commentHtml}
    ${buttonHtml(b, link, "View report")}
  `;
  const bodyText = [
    `Hi ${owner.displayName},`,
    ``,
    `Your expense report "${report.name}" was ${decision}.`,
    ``,
    `Total: ${formatMoney(total, "CAD")}`,
    commentText,
    ``,
    `View it here: ${link}`,
  ].join("\n");

  const { html, text } = await layout({ bodyHtml, bodyText });
  return { subject, html, text };
}
