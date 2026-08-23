"use client";

import Link from "next/link";

export default function AppError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center min-h-screen px-4">
      <div className="text-center">
        <h1 className="text-4xl font-bold text-ink-1 mb-4">Access Denied</h1>
        <p className="text-lg text-ink-2 mb-8">
          You don&apos;t have access to this page, or something went wrong.
        </p>
        <div className="flex gap-4 justify-center">
          <Link
            href="/"
            className="px-6 py-2 bg-brand text-brand-foreground rounded font-medium hover:opacity-90"
          >
            Back to Home
          </Link>
          <button
            onClick={reset}
            className="px-6 py-2 border border-line text-ink-2 rounded font-medium hover:bg-inset"
          >
            Try Again
          </button>
        </div>
      </div>
    </div>
  );
}
