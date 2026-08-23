import { getBranding } from "@/lib/branding";
import { devBypassEnabled, configuredProviders } from "@/auth.config";
import { signInWithProvider, signInWithPassword, signInWithDevBypass } from "./actions";

export const dynamic = "force-dynamic";

const ERROR_MESSAGES: Record<string, string> = {
  AccessDenied: "You're not allowed to sign in with that account.",
  CredentialsSignin: "Invalid email or password.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const b = await getBranding();
  const { error } = await searchParams;
  const errorMessage = error ? ERROR_MESSAGES[error] : undefined;
  const providers = configuredProviders();
  const oauthProviders = providers.filter((p) => p.kind === "oauth");
  const passwordProvider = providers.find((p) => p.kind === "password");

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

        {errorMessage && (
          <p className="mb-4 rounded-md border border-red-500 bg-red-50 px-3 py-2 text-sm text-red-700">
            {errorMessage}
          </p>
        )}

        {oauthProviders.length > 0 && (
          <div className="flex flex-col gap-2">
            {oauthProviders.map((p) => (
              <form key={p.id} action={signInWithProvider}>
                <input type="hidden" name="provider" value={p.id} />
                <button className="w-full rounded-md bg-brand px-4 py-2 font-medium text-brand-foreground hover:opacity-90">
                  Continue with {p.name}
                </button>
              </form>
            ))}
          </div>
        )}

        {passwordProvider && (
          <div className={oauthProviders.length > 0 ? "mt-6" : undefined}>
            {oauthProviders.length > 0 && (
              <div className="mb-4 flex items-center gap-3 text-xs text-ink-3">
                <span className="h-px flex-1 bg-line" />
                or
                <span className="h-px flex-1 bg-line" />
              </div>
            )}
            <form action={signInWithPassword} className="flex flex-col gap-2">
              <input
                type="email"
                name="email"
                placeholder="Email"
                required
                className="w-full rounded-md border border-line bg-card px-3 py-2 text-sm text-ink-1"
              />
              <input
                type="password"
                name="password"
                placeholder="Password"
                required
                className="w-full rounded-md border border-line bg-card px-3 py-2 text-sm text-ink-1"
              />
              <button className="w-full rounded-md bg-brand px-4 py-2 font-medium text-brand-foreground hover:opacity-90">
                Sign in
              </button>
            </form>
            <p className="mt-2 text-right text-xs">
              <a href="/forgot-password" className="text-ink-2 hover:underline">
                Forgot password?
              </a>
            </p>
          </div>
        )}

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
