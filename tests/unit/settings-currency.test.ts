import { describe, it, expect } from "vitest";
import { SETTINGS_KEYS } from "@/lib/settings";
describe("homeCurrency setting key", () => {
  it("is in the settings allow-list", () => {
    expect(SETTINGS_KEYS).toContain("homeCurrency");
  });
});
