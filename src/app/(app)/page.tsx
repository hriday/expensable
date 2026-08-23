import Link from "next/link";
import { requireUser } from "@/lib/authz";
import { db } from "@/lib/db";
import { ReceiptList } from "@/components/ReceiptList";

export default async function ExpensesPage() {
  const sessionUser = await requireUser();
  const user = await db.user.findUnique({
    where: { id: sessionUser.id },
    select: { phoneVerifiedAt: true },
  });

  const smsNumber = process.env.TWILIO_PHONE_NUMBER?.trim() || null;
  const receiptsEmail = process.env.RECEIPTS_EMAIL_ADDRESS?.trim() || null;
  const hasVerifiedPhone = user?.phoneVerifiedAt != null;

  return (
    <div>
      <h1 className="text-2xl font-semibold">Receipts</h1>
      <p className="mt-1 text-sm text-ink-2">
        Upload receipts here or text them to your company number.
      </p>

      {(smsNumber || receiptsEmail) && (
        <div className="mt-4 rounded-xl bg-card p-4 text-sm shadow-sm">
          <h2 className="text-sm font-semibold text-ink-1">Send receipts without logging in</h2>
          <ul className="mt-2 space-y-1 text-ink-2">
            {smsNumber && (
              <li>
                Text your receipts to {smsNumber}
                {!hasVerifiedPhone && (
                  <>
                    {" — "}
                    <Link href="/profile" className="font-medium text-brand-link hover:underline">
                      verify your number first
                    </Link>
                  </>
                )}
                .
              </li>
            )}
            {receiptsEmail && <li>Email them to {receiptsEmail}.</li>}
          </ul>
        </div>
      )}

      <div className="mt-6">
        <ReceiptList />
      </div>
    </div>
  );
}
