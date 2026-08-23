export type SendSmsResult = { skipped?: true };

/**
 * Sends an SMS via Twilio's REST API.
 *
 * Env-gated: without TWILIO_ACCOUNT_SID the pipeline must still work in dev, so this
 * logs and returns { skipped: true } instead of calling out to Twilio.
 *
 * M7: that dev convenience must never reach production. If the sender credentials are
 * missing while NODE_ENV==="production" (rotated-not-redeployed key, a typo'd .env, a DR
 * rebuild), throw instead of silently skipping — a loud failure beats printing a live
 * verification code (and the recipient's phone number) to the container log.
 */
export async function sendSms(to: string, body: string): Promise<SendSmsResult> {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN not set in production — refusing to silently skip an SMS send");
    }
    console.log(`[sms] TWILIO_ACCOUNT_SID not set; skipping send to ${to} - "${body}"`);
    return { skipped: true };
  }

  const from = process.env.TWILIO_PHONE_NUMBER ?? "";
  const params = new URLSearchParams({ From: from, To: to, Body: body });
  const auth = Buffer.from(`${sid}:${token}`).toString("base64");

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });

  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error(`Twilio send failed (status ${res.status}): ${JSON.stringify(data)}`);
  }

  return {};
}
