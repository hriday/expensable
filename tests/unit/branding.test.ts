import { describe, it, expect, vi, beforeEach } from "vitest";
import { parseTheme, DEFAULT_THEME, loadThemeFromDir } from "@/lib/branding";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

describe("parseTheme", () => {
  it("accepts a full valid theme", () => {
    const t = parseTheme({
      productName: "AcmeExpense",
      legalName: "Acme Corp.",
      footerText: "© Acme Corp. All rights reserved.",
      colors: { primary: "#0f4c81", primaryForeground: "#ffffff", accent: "#e8b100", surface: "#f7f8fa" },
    });
    expect(t.productName).toBe("AcmeExpense");
  });

  it("fills missing optional fields from defaults", () => {
    const t = parseTheme({ productName: "X", legalName: "X Inc." });
    expect(t.colors.primary).toBe(DEFAULT_THEME.colors.primary);
    expect(t.footerText).toContain("X Inc.");
  });

  it("rejects invalid color values", () => {
    expect(() => parseTheme({ productName: "X", legalName: "X", colors: { primary: "red;}</style>" } })).toThrow();
  });
});

describe("loadThemeFromDir", () => {
  let tempDir: string;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "branding-test-"));
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("logs error and returns defaults on invalid JSON", () => {
    const invalidJsonPath = path.join(tempDir, "theme.json");
    fs.writeFileSync(invalidJsonPath, "{ invalid json }", "utf8");

    const result = loadThemeFromDir(tempDir);

    expect(result).toEqual(DEFAULT_THEME);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "[branding] failed to load theme.json from",
      tempDir,
      "- using defaults:",
      expect.any(Error)
    );

    consoleErrorSpy.mockRestore();
    fs.rmSync(tempDir, { recursive: true });
  });

  it("logs error and returns defaults on missing file", () => {
    const result = loadThemeFromDir(tempDir);

    expect(result).toEqual(DEFAULT_THEME);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "[branding] failed to load theme.json from",
      tempDir,
      "- using defaults:",
      expect.any(Error)
    );

    consoleErrorSpy.mockRestore();
    fs.rmSync(tempDir, { recursive: true });
  });

  it("logs error and returns defaults on invalid theme schema", () => {
    const invalidThemePath = path.join(tempDir, "theme.json");
    fs.writeFileSync(invalidThemePath, JSON.stringify({ productName: "X" }), "utf8");

    const result = loadThemeFromDir(tempDir);

    expect(result).toEqual(DEFAULT_THEME);
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      "[branding] failed to load theme.json from",
      tempDir,
      "- using defaults:",
      expect.any(Error)
    );

    consoleErrorSpy.mockRestore();
    fs.rmSync(tempDir, { recursive: true });
  });
});
