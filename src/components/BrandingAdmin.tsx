"use client";
import { useState } from "react";

type Colors = { primary: string; primaryForeground: string; accent: string; surface: string };

// Maps each uploadable branding asset to the path that serves it (branding-assets/[asset]
// keeps "logo-email.png" as its literal route key, not "logo-email") and the accepted MIME
// types for its upload input (favicon alone also accepts .ico; logo-email is PNG-only —
// Outlook desktop can't render WebP and the asset is always served back as logo-email.png).
const ASSET_KEYS: Array<{ key: "logo" | "logo-email" | "favicon" | "login-bg"; label: string; assetPath: string; accept: string; hint?: string }> = [
  { key: "logo", label: "Logo", assetPath: "logo", accept: "image/png,image/jpeg,image/webp" },
  { key: "logo-email", label: "Email logo", assetPath: "logo-email.png", accept: "image/png", hint: "PNG only" },
  { key: "favicon", label: "Favicon", assetPath: "favicon", accept: "image/png,image/jpeg,image/webp,image/x-icon" },
  { key: "login-bg", label: "Login background", assetPath: "login-bg", accept: "image/png,image/jpeg,image/webp" },
];

export function BrandingAdmin({ initialColors }: { initialColors: Colors }) {
  const [colors, setColors] = useState(initialColors);
  const [savingColors, setSavingColors] = useState(false);
  const [colorsSaved, setColorsSaved] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Bumped on every successful upload to cache-bust the <img> previews (the asset route
  // itself now serves a short max-age, but the browser's own <img> cache still needs a
  // fresh URL to refetch immediately).
  const [cacheBust, setCacheBust] = useState(() => Date.now());

  async function handleUpload(key: string, e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(key);
    setError(null);
    try {
      const formData = new FormData();
      formData.append("key", key);
      formData.append("file", file);
      const res = await fetch("/api/admin/branding", { method: "POST", body: formData });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "Upload failed — your session may have expired; reload the page.");
        return;
      }
      setCacheBust(Date.now());
    } catch {
      setError("Upload failed — check your connection");
    } finally {
      setUploading(null);
    }
  }

  async function saveColors(e: React.FormEvent) {
    e.preventDefault();
    setSavingColors(true);
    setColorsSaved(false);
    setError(null);
    try {
      const res = await fetch("/api/admin/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          brandPrimary: colors.primary,
          brandPrimaryForeground: colors.primaryForeground,
          brandAccent: colors.accent,
          brandSurface: colors.surface,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
        return;
      }
      setColorsSaved(true);
    } catch {
      setError("Request failed — check your connection");
    } finally {
      setSavingColors(false);
    }
  }

  return (
    <div className="flex max-w-2xl flex-col gap-8">
      {error && <p className="rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <section>
        <h2 className="mb-2 text-sm font-semibold text-ink-1">Assets</h2>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          {ASSET_KEYS.map(({ key, label, assetPath, accept, hint }) => (
            <div key={key} className="rounded-xl bg-card p-3 text-center shadow-sm">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={`/branding-assets/${assetPath}?v=${cacheBust}`}
                alt={label}
                className="mx-auto mb-2 h-12 max-w-full object-contain"
                onError={(e) => {
                  (e.target as HTMLImageElement).style.visibility = "hidden";
                }}
                onLoad={(e) => {
                  (e.target as HTMLImageElement).style.visibility = "visible";
                }}
              />
              <p className="mb-2 text-xs font-medium text-ink-2">{label}</p>
              {hint && <p className="mb-2 text-[11px] text-ink-3">{hint}</p>}
              <label className="inline-block cursor-pointer rounded bg-brand px-2 py-1 text-xs font-medium text-brand-foreground hover:opacity-90">
                {uploading === key ? "Uploading…" : "Upload"}
                <input
                  type="file"
                  accept={accept}
                  className="hidden"
                  disabled={uploading !== null}
                  onChange={(e) => handleUpload(key, e)}
                />
              </label>
            </div>
          ))}
        </div>
      </section>

      <section>
        <h2 className="mb-2 text-sm font-semibold text-ink-1">Colors</h2>
        <form onSubmit={saveColors} className="flex flex-col gap-4">
          <div className="flex flex-wrap gap-6">
            <label className="flex flex-col items-start gap-1 text-sm">
              Primary
              <input
                type="color"
                value={colors.primary}
                onChange={(e) => { setColors((c) => ({ ...c, primary: e.target.value })); setColorsSaved(false); }}
                className="h-9 w-16 rounded border border-line p-1"
              />
            </label>
            <label className="flex flex-col items-start gap-1 text-sm">
              Primary foreground
              <input
                type="color"
                value={colors.primaryForeground}
                onChange={(e) => { setColors((c) => ({ ...c, primaryForeground: e.target.value })); setColorsSaved(false); }}
                className="h-9 w-16 rounded border border-line p-1"
              />
            </label>
            <label className="flex flex-col items-start gap-1 text-sm">
              Accent
              <input
                type="color"
                value={colors.accent}
                onChange={(e) => { setColors((c) => ({ ...c, accent: e.target.value })); setColorsSaved(false); }}
                className="h-9 w-16 rounded border border-line p-1"
              />
            </label>
            <label className="flex flex-col items-start gap-1 text-sm">
              Surface
              <input
                type="color"
                value={colors.surface}
                onChange={(e) => { setColors((c) => ({ ...c, surface: e.target.value })); setColorsSaved(false); }}
                className="h-9 w-16 rounded border border-line p-1"
              />
            </label>
          </div>
          <div className="flex items-center gap-3">
            <button
              disabled={savingColors}
              className="rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
            >
              {savingColors ? "Saving…" : "Save colors"}
            </button>
            {colorsSaved && <span className="text-sm text-status-success">Saved!</span>}
          </div>
        </form>
      </section>
    </div>
  );
}
