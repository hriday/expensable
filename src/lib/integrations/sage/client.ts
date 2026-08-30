// The Sage transport seam (Sage live connector, Task 2). The adapter (Task 5) and mapping
// (Task 3) depend ONLY on this interface and never on the XML wire format — SageXmlClient
// (xml/gateway.ts) is the v1 implementation over the XML Web Services gateway; a future
// SageRestClient can implement the same interface with zero adapter changes. Mirrors how the
// Xero connector's adapter depends on the XeroClient interface, not on fetch.

export type SageBillLine = {
  glAccountNo: string;
  amount: number; // net CAD (gross minus tax)
  memo?: string;
  locationId: string; // Intacct LOCATIONID — from the receipt's entity.code
  departmentId?: string; // Intacct DEPARTMENTID — from the owner's department.code (may be absent)
  taxDetailId: string; // Intacct tax detail name (taxable or exempt)
  taxAmount: number; // CAD tax total for the line
};

export type SageBillInput = {
  vendorId: string;
  billNo: string;
  externalId: string; // persistent idempotency/dedup handle (deriveExternalId)
  currency: string; // basecurr/currency for create_bill — the org home currency (uppercase)
  postingDate: Date;
  createdDate: Date;
  description: string;
  action: "Submit" | "Draft";
  lines: SageBillLine[];
};

export interface SageClient {
  createBill(input: SageBillInput): Promise<{ recordNo: string }>;
  reverseBill(recordNo: string, dateReversed: Date): Promise<void>;
  findBillByExternalId(externalId: string): Promise<{ recordNo: string } | null>;
  findVendorId(vendorId: string): Promise<string | null>;
}

export type SageCompanyCreds = { companyId: string; userId: string; userPassword: string };

// The per-deployment web-services license. Env-only, server-only, never stored in the DB.
export function sageSenderCreds(): { senderId: string; senderPassword: string } {
  const senderId = process.env.SAGE_SENDER_ID ?? "";
  const senderPassword = process.env.SAGE_SENDER_PASSWORD ?? "";
  if (!senderId || !senderPassword) {
    throw new Error("SAGE_SENDER_ID/SAGE_SENDER_PASSWORD are not set");
  }
  return { senderId, senderPassword };
}
