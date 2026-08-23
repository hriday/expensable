import { describe, it, expect } from "vitest";
import { normalizePhone } from "@/lib/phone";

describe("normalizePhone", () => {
  it("accepts a bare 10-digit North American number and prepends +1", () => {
    expect(normalizePhone("4165551234")).toBe("+14165551234");
  });

  it("strips spaces, dashes, and parens from a bare 10-digit number", () => {
    expect(normalizePhone("(416) 555-1234")).toBe("+14165551234");
    expect(normalizePhone("416 555 1234")).toBe("+14165551234");
    expect(normalizePhone("416-555-1234")).toBe("+14165551234");
  });

  it("passes through a well-formed E.164 number unchanged", () => {
    expect(normalizePhone("+14165551234")).toBe("+14165551234");
  });

  it("strips separators from an E.164-with-punctuation input", () => {
    expect(normalizePhone("+1 (416) 555-1234")).toBe("+14165551234");
  });

  it("accepts a non-North-American E.164 number as-is", () => {
    expect(normalizePhone("+442071234567")).toBe("+442071234567");
  });

  it("rejects too few digits", () => {
    expect(() => normalizePhone("12345")).toThrow(/invalid phone/);
  });

  it("rejects too many digits for a bare number", () => {
    expect(() => normalizePhone("123456789012")).toThrow(/invalid phone/);
  });

  it("rejects a + with no digits", () => {
    expect(() => normalizePhone("+")).toThrow(/invalid phone/);
  });

  it("rejects a + starting with 0", () => {
    expect(() => normalizePhone("+0141234567")).toThrow(/invalid phone/);
  });

  it("rejects non-numeric input", () => {
    expect(() => normalizePhone("not-a-phone")).toThrow(/invalid phone/);
  });

  it("rejects an empty string", () => {
    expect(() => normalizePhone("")).toThrow(/invalid phone/);
  });
});
