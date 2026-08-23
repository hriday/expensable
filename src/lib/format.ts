export function formatMoney(amount: string | number, currency: string): string {
  const value = typeof amount === "string" ? Number(amount) : amount;
  const formatted = new Intl.NumberFormat("en-CA", { style: "currency", currency }).format(value);
  return `${formatted} ${currency}`;
}
