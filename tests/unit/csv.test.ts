import { describe, it, expect } from "vitest";
import { toCsv } from "@/lib/csv";

describe("toCsv", () => {
  it("prefixes a UTF-8 BOM", () => {
    const csv = toCsv([], [{ key: "a", label: "A" }]);
    expect(csv.startsWith("﻿")).toBe(true);
  });

  it("writes a header row from column labels and CRLF-terminated rows", () => {
    const csv = toCsv(
      [{ a: "1", b: "2" }],
      [
        { key: "a", label: "Alpha" },
        { key: "b", label: "Beta" },
      ]
    );
    expect(csv).toBe("﻿Alpha,Beta\r\n1,2\r\n");
  });

  it("quotes fields containing commas, quotes, or newlines and doubles embedded quotes", () => {
    const csv = toCsv([{ a: 'He said "hi", then left\nnext line' }], [{ key: "a", label: "A" }]);
    expect(csv).toBe('﻿A\r\n"He said ""hi"", then left\nnext line"\r\n');
  });

  it("quotes fields containing a bare carriage return", () => {
    const csv = toCsv([{ a: "line1\rline2" }], [{ key: "a", label: "A" }]);
    expect(csv).toBe('﻿A\r\n"line1\rline2"\r\n');
  });

  it("renders null/undefined as empty fields", () => {
    const csv = toCsv(
      [{ a: null, b: undefined }],
      [
        { key: "a", label: "A" },
        { key: "b", label: "B" },
      ]
    );
    expect(csv).toBe("﻿A,B\r\n,\r\n");
  });

  it("renders numbers as plain 2dp strings without currency formatting", () => {
    const csv = toCsv([{ amount: 1234.5 }], [{ key: "amount", label: "Amount" }]);
    expect(csv).toBe("﻿Amount\r\n1234.5\r\n");
  });

  it("handles an empty rows array (header only)", () => {
    const csv = toCsv([], [{ key: "a", label: "A" }]);
    expect(csv).toBe("﻿A\r\n");
  });

  it("does not quote a field that only contains other punctuation", () => {
    const csv = toCsv([{ a: "Air Canada - YYZ" }], [{ key: "a", label: "A" }]);
    expect(csv).toBe("﻿A\r\nAir Canada - YYZ\r\n");
  });

  it("preserves column order as given, independent of row key order", () => {
    const csv = toCsv(
      [{ b: "2", a: "1" }],
      [
        { key: "a", label: "Alpha" },
        { key: "b", label: "Beta" },
      ]
    );
    expect(csv).toBe("﻿Alpha,Beta\r\n1,2\r\n");
  });

  describe("formula injection guard", () => {
    it("prefixes a leading single-quote on a field starting with =", () => {
      const csv = toCsv([{ a: "=SUM(A1:A2)" }], [{ key: "a", label: "A" }]);
      expect(csv).toBe("﻿A\r\n'=SUM(A1:A2)\r\n");
    });

    it("prefixes and RFC4180-quotes a formula field that also needs quoting", () => {
      const csv = toCsv([{ a: '=HYPERLINK("http://evil.com","click")' }], [{ key: "a", label: "A" }]);
      expect(csv).toBe('﻿A\r\n"\'=HYPERLINK(""http://evil.com"",""click"")"\r\n');
    });

    it("prefixes fields starting with +, -, or @", () => {
      expect(toCsv([{ a: "+1234" }], [{ key: "a", label: "A" }])).toBe("﻿A\r\n'+1234\r\n");
      expect(toCsv([{ a: "-not-a-number" }], [{ key: "a", label: "A" }])).toBe("﻿A\r\n'-not-a-number\r\n");
      expect(toCsv([{ a: "@mention" }], [{ key: "a", label: "A" }])).toBe("﻿A\r\n'@mention\r\n");
    });

    it("does NOT prefix a pure numeric string, e.g. a negative amount from .toFixed(2)", () => {
      const csv = toCsv([{ amount: "-12.50" }], [{ key: "amount", label: "Amount" }]);
      expect(csv).toBe("﻿Amount\r\n-12.50\r\n");
    });

    it("does not prefix a pure integer string", () => {
      const csv = toCsv([{ amount: "42" }], [{ key: "amount", label: "Amount" }]);
      expect(csv).toBe("﻿Amount\r\n42\r\n");
    });

    it("neutralizes a value with a leading TAB before a formula (L4)", () => {
      // The guard prefix is applied; the tab is not itself a NEEDS_QUOTING char, so no quoting.
      const csv = toCsv([{ a: "\t=1+1" }], [{ key: "a", label: "A" }]);
      expect(csv).toBe("﻿A\r\n'\t=1+1\r\n");
    });

    it("neutralizes a value with a leading CR before a formula (L4)", () => {
      // A bare CR also triggers NEEDS_QUOTING, so the guarded value gets RFC4180-quoted.
      const csv = toCsv([{ a: "\r=cmd" }], [{ key: "a", label: "A" }]);
      expect(csv).toBe('﻿A\r\n"\'\r=cmd"\r\n');
    });
  });
});
