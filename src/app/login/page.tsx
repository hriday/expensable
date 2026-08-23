import { getBranding } from "@/lib/branding";
import { devBypassEnabled } from "@/auth.config";
import { signInWithMicrosoft, signInWithDevBypass } from "./actions";

export const dynamic = "force-dynamic";

export default async function LoginPage() {
  const b = await getBranding();
  return (
    <main
      className="flex min-h-screen items-center justify-center bg-cover bg-center"
      style={{ backgroundImage: "url(/branding-assets/login-bg)" }}
    >
      <div className="w-full max-w-sm rounded-xl bg-card p-8 shadow-lg">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/branding-assets/logo" alt={b.productName} className="mb-6 h-8" />
        <h1 className="mb-2 text-xl font-semibold">{b.productName}</h1>
        <p className="mb-6 text-sm text-ink-2">Sign in with your work account to manage your expenses.</p>
        <form action={signInWithMicrosoft}>
          <button className="w-full rounded-md bg-brand px-4 py-2 font-medium text-brand-foreground hover:opacity-90">
            Sign in with Microsoft
          </button>
        </form>
        {devBypassEnabled && (
          <div className="mt-6 rounded-md border-2 border-amber-500 bg-card p-4">
            <h2 className="mb-2 text-sm font-semibold text-ink-1">Development sign-in</h2>
            <form action={signInWithDevBypass} className="flex flex-col gap-2">
              <input
                type="email"
                name="email"
                placeholder="demo user email"
                required
                className="w-full rounded-md border border-line bg-card px-3 py-2 text-sm text-ink-1"
              />
              <button className="w-full rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-white hover:opacity-90">
                Sign in as dev user
              </button>
            </form>
            <p className="mt-2 text-xs text-ink-2">Dev bypass — never enabled in production builds.</p>
          </div>
        )}
        <p className="mt-8 text-center text-xs text-ink-3">{b.footerText}</p>
      </div>
    </main>
  );
}
