import { describe, it, expect } from "vitest";
import { formatMoney } from "@/lib/format";

describe("formatMoney", () => {
  it("formats a string CAD amount", () => {
    expect(formatMoney("1234.5", "CAD")).toBe("$1,234.50 CAD");
  });

  it("formats a string EUR amount", () => {
    expect(formatMoney("12", "EUR")).toBe("€12.00 EUR");
  });

  it("formats a numeric amount", () => {
    expect(formatMoney(9.5, "USD")).toBe("US$9.50 USD");
  });
});
