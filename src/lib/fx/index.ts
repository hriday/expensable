import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { FxProvider } from "./types";
import { oandaProvider } from "./oanda";
import { xeProvider } from "./xe";
import { freecurrencyProvider } from "./freecurrencyapi";

function provider(): FxProvider {
  const choice = process.env.FX_PROVIDER ?? "freecurrencyapi";
  if (choice === "xe") return xeProvider;
  if (choice === "oanda") return oandaProvider;
  return freecurrencyProvider;
}

export async function getCadRate(date: string, from: string): Promise<{ rate: number; provider: string }> {
  const day = new Date(`${date}T00:00:00Z`);
  const cached = await db.fxRate.findUnique({
    where: { date_fromCurrency_toCurrency: { date: day, fromCurrency: from, toCurrency: "CAD" } },
  });
  if (cached) return { rate: Number(cached.rate), provider: cached.provider };
  const p = provider();
  const rate = await p.getRate(date, from, "CAD");
  await db.fxRate.upsert({
    where: { date_fromCurrency_toCurrency: { date: day, fromCurrency: from, toCurrency: "CAD" } },
    create: { date: day, fromCurrency: from, toCurrency: "CAD", rate: rate.toFixed(6), provider: p.name },
    update: {},
  });
  return { rate, provider: p.name };
}

export function toCad(amount: Prisma.Decimal | number | string, rate: number): string {
  return (Number(amount) * rate).toFixed(2);
}

export async function applyFxToReceipt(receiptId: string): Promise<void> {
  const receipt = await db.receipt.findUniqueOrThrow({ where: { id: receiptId }, include: { taxes: true } });
  if (!receipt.currency || receipt.currency === "CAD" || receipt.fxManual) return;
  if (!receipt.purchaseDate || receipt.total == null) return; // needs review first; FX re-runs on edit
  const date = receipt.purchaseDate.toISOString().slice(0, 10);
  const { rate, provider: providerName } = await getCadRate(date, receipt.currency);
  await db.$transaction([
    db.receipt.update({
      where: { id: receiptId },
      data: {
        fxRate: rate.toFixed(6),
        fxRateDate: receipt.purchaseDate,
        fxProvider: providerName,
        homeAmount: toCad(receipt.total, rate),
      },
    }),
    ...receipt.taxes.map((t) =>
      db.receiptTax.update({ where: { id: t.id }, data: { homeAmount: toCad(t.amount, rate) } })
    ),
  ]);
}
