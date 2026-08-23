import { describe, it, expect } from "vitest";
import { APP_SCHEMA_VERSION } from "@/lib/version";

describe("scaffold", () => {
  it("resolves the @ alias and runs", () => {
    expect(APP_SCHEMA_VERSION).toBe(1);
  });
});
