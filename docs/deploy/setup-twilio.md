# Setup: Twilio (SMS receipt intake + phone verification)

This wires up "text a receipt photo" intake and SMS phone verification.
For the rest of the deploy — server prep, `.env`, bringing the stack up —
see the [runbook](./runbook.md).

## Steps

1. Sign in to the [Twilio Console](https://console.twilio.com).
2. Go to **Phone Numbers** → **Buy a number**.
3. Filter to your country (Canadian numbers for a Canadian deployment) and
   confirm **MMS** capability is checked for the number before buying —
   plain SMS-only numbers cannot receive photo attachments, which breaks
   receipt intake entirely.
4. Buy the number.
5. Open the number's configuration page. Under **Messaging** →
   **A message comes in**, set:
   - Webhook: `https://<domain>/api/twilio/inbound`
   - Method: `HTTP POST`

   (Route confirmed against `src/app/api/twilio/inbound/route.ts`.)
6. Save.
7. From the Console home page, copy:
   - **Account SID** → `TWILIO_ACCOUNT_SID`
   - **Auth Token** → `TWILIO_AUTH_TOKEN`
8. Note the number you bought in E.164 format (e.g. `+15145551234`) →
   `TWILIO_PHONE_NUMBER`.

> **Warning — `APP_URL` must exactly match the public URL Twilio posts
> to, or every webhook is rejected with a 403.** The route
> (`src/app/api/twilio/inbound/route.ts`) validates Twilio's
> `X-Twilio-Signature` header by reconstructing the exact URL it expects
> the request to have come from:
>
> ```
> ${APP_URL}/api/twilio/inbound
> ```
>
> If `APP_URL` in `.env` has a trailing slash, a different scheme
> (`http` vs `https`), or a different host than what Twilio actually
> POSTs to, signature validation fails and **every** inbound text is
> rejected with `403 invalid signature` — with no bounce or error visible
> to the sender, only in the `web` container logs. Set `APP_URL` once,
> correctly, before configuring the webhook, and don't change it without
> re-checking this.

## You now have these keys set

```
TWILIO_ACCOUNT_SID=<Account SID>
TWILIO_AUTH_TOKEN=<Auth Token>
TWILIO_PHONE_NUMBER=+1<E.164 number>
```

Paste these into `.env` on the server (see the runbook's "First deploy"
section). `APP_URL` must already be set correctly (see the warning
above).

## Verification

1. Log in to the app and go to **Profile**. Verify your own phone number
   there (the `PhoneVerification` component sends a code via SMS — this
   also proves outbound SMS is working, since it uses the same Twilio
   credentials).
2. Text a photo of a receipt to the Twilio number from your verified
   phone.
3. Within a few seconds you should receive a confirmation text back, and
   the receipt should appear in your queue, unfiled, with source **SMS**.

If nothing happens, check the `web` container logs for `403 invalid
signature` (see the warning above) or `webhook not configured` (means
`TWILIO_AUTH_TOKEN` is empty).
