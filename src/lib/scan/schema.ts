import { z } from "zod";

export const extractionSchema = z.object({
  // Nullable (Plan 16 Task 1): a genuinely unreadable image (inline email logo, signature,
  // blank page) has no merchant to report — null lets the model say so honestly instead of
  // being forced into a fabricated or empty string (which used to crash-loop the scan job;
  // see scanner.ts's content guard, which treats null merchant + a $0 total + no line items
  // as "not a receipt"). Receipt.merchant/merchantNormalized are already nullable columns.
  // An empty string is still rejected — .min(1) only relaxes for the null branch.
  merchant: z.string().min(1).nullable(),
  merchantNormalized: z.string().min(1).nullable(),
  purchaseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  jurisdiction: z.string().regex(/^[A-Z]{2}$/).nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  // Nullable (Plan 16 Task 1 fix round 1): forcing a number here meant an unreadable image
  // had no way to express "no total visible" except a hallucinated value — which silently
  // defeated the content guard below (scanner.ts). null means "not determinable"; 0 stays a
  // legal, distinct value for a genuinely $0 receipt.
  total: z.number().nullable(),
  // Gratuity, when the receipt shows one (printed Tip line, or a handwritten tip/total on a
  // merchant copy) — already included in `total`. Null when the receipt shows no tip at all
  // (never a fabricated 0). Plan 15 Task 2.
  tip: z.number().nullable(),
  lineItems: z.array(z.object({
    description: z.string().min(1),
    quantity: z.number(),
    amount: z.number(),
  })),
  taxes: z.array(z.object({
    type: z.enum(["GST", "HST", "PST", "QST", "US_SALES_TAX", "VAT", "OTHER"]),
    amount: z.number(),
    rate: z.number().nullable(),
    registrationNumber: z.string().nullable(),
  })),
  suggestedCategoryName: z.string().nullable(),
  notes: z.string().nullable(),
});

export type Extraction = z.infer<typeof extractionSchema>;
