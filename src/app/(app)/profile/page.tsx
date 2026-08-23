import { redirect } from "next/navigation";
import { requireUser } from "@/lib/authz";
import { db } from "@/lib/db";
import { PhoneVerification } from "@/components/PhoneVerification";
import { BankingSection } from "@/components/BankingSection";
import { AlternateEmails } from "@/components/AlternateEmails";
import { listAlternateEmails } from "@/lib/user-emails";
import { TripManager } from "@/components/TripManager";
import { listTrips } from "@/lib/trips";

export default async function ProfilePage() {
  const sessionUser = await requireUser();
  const user = await db.user.findUnique({
    where: { id: sessionUser.id },
    select: {
      email: true,
      displayName: true,
      role: true,
      phone: true,
      phoneVerifiedAt: true,
      manager: { select: { displayName: true } },
    },
  });
  if (!user) redirect("/login");

  const alternateEmails = await listAlternateEmails(sessionUser.id);
  const trips = await listTrips(sessionUser.id);

  return (
    <div>
      <h1 className="text-2xl font-semibold">Profile</h1>

      <div className="mt-6 space-y-6">
        <section className="rounded-xl bg-card p-4 shadow-sm">
          <h2 className="text-sm font-semibold text-ink-1">Account</h2>
          <dl className="mt-3 space-y-2 text-sm">
            <div className="flex justify-between gap-4">
              <dt className="text-ink-3">Name</dt>
              <dd className="text-ink-1">{user.displayName}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-3">Email</dt>
              <dd className="text-ink-1">{user.email}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-3">Role</dt>
              <dd className="text-ink-1">{user.role}</dd>
            </div>
            <div className="flex justify-between gap-4">
              <dt className="text-ink-3">Manager</dt>
              <dd className="text-ink-1">{user.manager?.displayName ?? "None"}</dd>
            </div>
          </dl>
        </section>

        <PhoneVerification
          initialPhone={user.phone}
          initialVerifiedAt={user.phoneVerifiedAt ? user.phoneVerifiedAt.toISOString() : null}
        />

        <AlternateEmails
          initial={alternateEmails.map((e) => ({ id: e.id, email: e.email, verifiedAt: e.verifiedAt ? e.verifiedAt.toISOString() : null }))}
        />

        <BankingSection />

        <TripManager
          initial={trips.map((t) => ({
            id: t.id,
            name: t.name,
            label: t.label,
            destination: t.destination,
            startDate: t.startDate?.toISOString().slice(0, 10) ?? null,
            endDate: t.endDate?.toISOString().slice(0, 10) ?? null,
            active: t.active,
            receiptCount: t.receiptCount,
          }))}
        />
      </div>
    </div>
  );
}
