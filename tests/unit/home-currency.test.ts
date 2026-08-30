import { describe, it, expect } from "vitest";
import { homeCurrencyOf } from "@/lib/settings";

describe("homeCurrencyOf", () => {
  it("returns the uppercased home currency", () => {
    expect(homeCurrencyOf({ homeCurrency: "eur" })).toBe("EUR");
    expect(homeCurrencyOf({ homeCurrency: "USD" })).toBe("USD");
  });
  it("defaults to CAD when unset/empty", () => {
    expect(homeCurrencyOf({ homeCurrency: null })).toBe("CAD");
    expect(homeCurrencyOf({ homeCurrency: "" })).toBe("CAD");
  });
});
