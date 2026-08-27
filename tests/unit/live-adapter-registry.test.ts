import { describe, it, expect } from "vitest";
import { resolveAdapter } from "@/lib/export/registry";
import { isLive } from "@/lib/integrations/live-adapter";

describe("live adapter registry", () => {
  it("registers quickbooks-online as a live adapter", () => {
    const a = resolveAdapter("quickbooks-online");
    expect(a.kind).toBe("live");
    expect(isLive(a)).toBe(true);
  });
  it("keeps quickbooks (CSV preset) a file adapter", () => {
    expect(resolveAdapter("quickbooks").kind).toBe("file");
  });
  it("registers xero-online as a live adapter", () => {
    const a = resolveAdapter("xero-online");
    expect(a.kind).toBe("live");
    expect(isLive(a)).toBe(true);
  });
  it("keeps xero (CSV preset) a file adapter", () => {
    expect(resolveAdapter("xero").kind).toBe("file");
  });
});
