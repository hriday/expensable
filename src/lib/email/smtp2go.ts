export type SendEmailInput = {
  to: string[];
  subject: string;
  html: string;
  text: string;
};

export type SendEmailResult = { skipped?: true };

/**
 * Sends an email via SMTP2Go's transactional email API.
 *
 * Env-gated: without SMTP2GO_API_KEY the pipeline must still work in dev, so this
 * logs and returns { skipped: true } instead of calling out to SMTP2Go.
 *
 * M7: that dev convenience must never reach production. If the sender key is missing
 * while NODE_ENV==="production" (rotated-not-redeployed key, a typo'd .env, a DR rebuild),
 * throw instead of silently skipping — a loud failure beats a live verification code (or
 * silently-dropped mail) never reaching anyone, with only a log line to notice it by.
 */
export async function sendEmail({ to, subject, html, text }: SendEmailInput): Promise<SendEmailResult> {
  const apiKey = process.env.SMTP2GO_API_KEY;
  if (!apiKey) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("SMTP2GO_API_KEY not set in production — refusing to silently skip an email send");
    }
    console.log(`[email] SMTP2GO_API_KEY not set; skipping send to ${to.join(", ")} - "${subject}"`);
    return { skipped: true };
  }

  const sender = process.env.EMAIL_FROM ?? "expenses@example.com";
  const res = await fetch("https://api.smtp2go.com/v3/email/send", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Smtp2go-Api-Key": apiKey,
    },
    body: JSON.stringify({ sender, to, subject, html_body: html, text_body: text }),
  });

  const data = await res.json();
  // SMTP2Go's actual API response is enveloped (`{ request_id, data: { succeeded, failed,
  // failures } }`); fall back to a flat shape for resilience against a differently-shaped
  // response (and to keep older stubs/tests working).
  const failed = data?.data?.failed ?? data?.failed;
  if (!res.ok || failed > 0) {
    const failures = data?.data?.failures ?? data?.failures;
    const failuresDetail = failures ? ` failures: ${JSON.stringify(failures)}` : "";
    throw new Error(`SMTP2Go send failed (status ${res.status}): ${JSON.stringify(data)}${failuresDetail}`);
  }

  return {};
}
