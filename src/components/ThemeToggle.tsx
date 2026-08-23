"use client";

import { useState } from "react";
import type { ThemePreference } from "@prisma/client";

const NEXT: Record<ThemePreference, ThemePreference> = {
  SYSTEM: "LIGHT",
  LIGHT: "DARK",
  DARK: "SYSTEM",
};

const LABEL: Record<ThemePreference, string> = {
  SYSTEM: "Auto",
  LIGHT: "Light",
  DARK: "Dark",
};

const ICON: Record<ThemePreference, string> = {
  SYSTEM: "◑", // half-filled circle
  LIGHT: "☀", // sun
  DARK: "☽", // moon
};

function applyAttribute(theme: ThemePreference) {
  if (theme === "DARK") document.documentElement.dataset.theme = "dark";
  else if (theme === "LIGHT") document.documentElement.dataset.theme = "light";
  else delete document.documentElement.dataset.theme;
}

// Three-state cycle SYSTEM -> LIGHT -> DARK -> SYSTEM. Optimistically flips the whole app
// by setting/removing document.documentElement.dataset.theme, then persists via PATCH;
// reverts both the attribute and displayed state if the request fails.
export function ThemeToggle({ initial }: { initial: ThemePreference }) {
  const [theme, setTheme] = useState<ThemePreference>(initial);
  const [pending, setPending] = useState(false);

  async function cycle() {
    if (pending) return;
    const previous = theme;
    const next = NEXT[previous];

    setTheme(next);
    applyAttribute(next);
    setPending(true);
    try {
      const res = await fetch("/api/profile/theme", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: next }),
      });
      if (!res.ok) throw new Error("theme update failed");
    } catch {
      setTheme(previous);
      applyAttribute(previous);
    } finally {
      setPending(false);
    }
  }

  return (
    <button
      type="button"
      onClick={cycle}
      className="flex items-center gap-1 text-ink-3 hover:text-brand"
      aria-label={`Theme: ${LABEL[theme]}. Click to change.`}
      title={`Theme: ${LABEL[theme]}`}
    >
      <span aria-hidden="true">{ICON[theme]}</span>
      <span>{LABEL[theme]}</span>
    </button>
  );
}
