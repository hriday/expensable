import { PrismaClient, Role, ReceiptSource, ScanStatus, TaxType, ReportStatus } from "@prisma/client";
import fs from "node:fs";
import path from "node:path";
import { DIMENSION_ENTITIES, DIMENSION_DEPARTMENTS } from "./dimensions-seed-data";

const db = new PrismaClient();

export async function seedBaseData(prisma: PrismaClient = db) {
  await prisma.appSetting.upsert({
    where: { key: "homeCurrency" },
    // Default reporting currency for a fresh install. CAD by default (this app's
    // tax model is GST/HST/QST + CRA ITCs); change it via the config-import bundle
    // (general.homeCurrency) or by editing this AppSetting.
    create: { key: "homeCurrency", value: "CAD" },
    update: {},
  });

  // Dimensions (Plan 13; genericized OSS Spec A Task 1) — idempotent upsert by code. The
  // sage_dimensions migration itself no longer inserts any dimension rows (see that
  // migration's file header) - this upsert is now the sole seeder, run once by `migrate
  // deploy` in docker/entrypoint-web.sh. Re-running seed on a database that already has
  // these rows (e.g. any post-deploy environment) only syncs the name — the update branch
  // deliberately never touches isDefault. The atomic flip (updateEntity's
  // partial-unique-index-backed transaction) is the only supported way to change which
  // entity is default post-deploy, so a re-seed must never silently reset it.
  for (const e of DIMENSION_ENTITIES) {
    await prisma.entity.upsert({
      where: { code: e.code },
      create: { name: e.name, code: e.code, isDefault: e.isDefault },
      update: { name: e.name },
    });
  }
  for (const d of DIMENSION_DEPARTMENTS) {
    await prisma.department.upsert({
      where: { code: d.code },
      create: { code: d.code, name: d.name },
      update: { name: d.name },
    });
  }
}

function receiptsDir(): string {
  return path.resolve(process.env.RECEIPTS_DIR ?? "./data/receipts");
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// A minimal receipt-look image: white background, monospace text lines
// (merchant header / line items / tax line / total). Good enough to be
// visually recognizable when clicked through in the demo UI.
function receiptSvg(lines: string[]): string {
  const width = 320;
  const lineHeight = 18;
  const topPad = 32;
  const height = topPad + lines.length * lineHeight + 16;
  const textLines = lines
    .map(
      (line, i) =>
        `<text x="16" y="${topPad + i * lineHeight}" font-family="monospace" font-size="13" fill="#111111">${escapeXml(line)}</text>`
    )
    .join("\n  ");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="#ffffff"/>
  ${textLines}
</svg>
`;
}

function daysAgo(n: number): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d;
}

// Idempotent: keyed by email for users, by (owner, merchantNormalized) /
// (owner, scanStatus+scanError) for receipts, and by (owner, name) for
// reports. Safe to run more than once.
export async function seedDemoData(prisma: PrismaClient = db) {
  await seedBaseData(prisma);

  const mealsCategory = await prisma.category.upsert({
    where: { name: "Meals" },
    create: { name: "Meals", description: "Meals and entertainment", glCode: null },
    update: {},
  });
  const travelCategory = await prisma.category.upsert({
    where: { name: "Travel" },
    create: { name: "Travel", description: "Flights, hotels, transport", glCode: null },
    update: {},
  });
  const defaultEntity = await prisma.entity.findFirstOrThrow({ where: { isDefault: true } });

  const bob = await prisma.user.upsert({
    where: { email: "bob@example.com" },
    create: { email: "bob@example.com", displayName: "Bob Brown", role: Role.EMPLOYEE },
    update: { displayName: "Bob Brown", role: Role.EMPLOYEE },
  });

  const alice = await prisma.user.upsert({
    where: { email: "alice@example.com" },
    create: { email: "alice@example.com", displayName: "Alice Anderson", role: Role.EMPLOYEE, managerId: bob.id },
    update: { displayName: "Alice Anderson", role: Role.EMPLOYEE, managerId: bob.id },
  });

  const carol = await prisma.user.upsert({
    where: { email: "carol@example.com" },
    create: { email: "carol@example.com", displayName: "Carol Clark", role: Role.FINANCE },
    update: { displayName: "Carol Clark", role: Role.FINANCE },
  });

  const admin = await prisma.user.upsert({
    where: { email: "admin@example.com" },
    create: { email: "admin@example.com", displayName: "Admin", role: Role.ADMIN },
    update: { displayName: "Admin", role: Role.ADMIN },
  });

  // --- Receipt images -------------------------------------------------
  const userDir = path.join(receiptsDir(), alice.id);
  fs.mkdirSync(userDir, { recursive: true });

  const timHortonsSvgPath = path.join(userDir, "demo-tim-hortons.svg");
  fs.writeFileSync(
    timHortonsSvgPath,
    receiptSvg([
      "TIM HORTONS",
      "Toronto, ON",
      "----------------------------",
      "1 Coffee Lg           2.19",
      "1 Bagel BLT            5.99",
      "1 Muffin                2.79",
      "----------------------------",
      "Subtotal              10.97",
      "HST 13%                 1.43",
      "TOTAL                  12.43",
    ])
  );

  const deltaSvgPath = path.join(userDir, "demo-delta.svg");
  fs.writeFileSync(
    deltaSvgPath,
    receiptSvg([
      "DELTA AIR LINES",
      "Seattle, WA US",
      "----------------------------",
      "YYC-SEA Economy      390.40",
      "----------------------------",
      "Subtotal             390.40",
      "US Sales Tax          22.10",
      "TOTAL                412.50",
    ])
  );

  // A third, generic receipt image. Reused below for the FAILED scan —
  // a real "too blurry to read" upload doesn't need a bespoke render.
  const genericSvgPath = path.join(userDir, "demo-generic.svg");
  fs.writeFileSync(
    genericSvgPath,
    receiptSvg([
      "RECEIPT",
      "----------------------------",
      "Item                    0.00",
      "----------------------------",
      "TOTAL                   0.00",
    ])
  );

  // --- Receipts ---------------------------------------------------------
  let receipt1 = await prisma.receipt.findFirst({
    where: { ownerId: alice.id, merchantNormalized: "Tim Hortons" },
  });
  if (!receipt1) {
    receipt1 = await prisma.receipt.create({
      data: {
        ownerId: alice.id,
        entityId: defaultEntity.id,
        imagePath: timHortonsSvgPath,
        source: ReceiptSource.WEB,
        scanStatus: ScanStatus.SCANNED,
        merchant: "Tim Hortons",
        merchantNormalized: "Tim Hortons",
        purchaseDate: daysAgo(2),
        jurisdiction: "ON",
        currency: "CAD",
        total: "12.43",
        categoryId: mealsCategory.id,
        suggestedCategoryId: mealsCategory.id,
        reason: "Team breakfast",
        taxes: {
          create: [{ type: TaxType.HST, amount: "1.43", reclaimable: true }],
        },
      },
    });
  }

  let receipt2 = await prisma.receipt.findFirst({
    where: { ownerId: alice.id, merchantNormalized: "Delta Air Lines" },
  });
  if (!receipt2) {
    receipt2 = await prisma.receipt.create({
      data: {
        ownerId: alice.id,
        entityId: defaultEntity.id,
        imagePath: deltaSvgPath,
        source: ReceiptSource.WEB,
        scanStatus: ScanStatus.SCANNED,
        merchant: "Delta Air Lines",
        merchantNormalized: "Delta Air Lines",
        purchaseDate: daysAgo(5),
        jurisdiction: "US",
        currency: "USD",
        total: "412.50",
        fxRate: "1.4037",
        fxProvider: "freecurrencyapi",
        homeAmount: "579.02",
        categoryId: travelCategory.id,
        suggestedCategoryId: travelCategory.id,
        reason: "Flight YYC-SEA — client visit",
        taxes: {
          create: [
            {
              type: TaxType.US_SALES_TAX,
              amount: "22.10",
              homeAmount: "31.02",
              reclaimable: false,
            },
          ],
        },
      },
    });
  }

  let receipt3 = await prisma.receipt.findFirst({
    where: { ownerId: alice.id, scanStatus: ScanStatus.FAILED, scanError: "image too blurry to read" },
  });
  if (!receipt3) {
    receipt3 = await prisma.receipt.create({
      data: {
        ownerId: alice.id,
        entityId: defaultEntity.id,
        imagePath: genericSvgPath,
        source: ReceiptSource.WEB,
        scanStatus: ScanStatus.FAILED,
        scanError: "image too blurry to read",
      },
    });
  }

  // --- Reports ------------------------------------------------------------
  let draftReport = await prisma.expenseReport.findFirst({
    where: { ownerId: alice.id, name: "Client visit — Seattle" },
  });
  if (!draftReport) {
    draftReport = await prisma.expenseReport.create({
      data: { name: "Client visit — Seattle", ownerId: alice.id, status: ReportStatus.DRAFT },
    });
  }
  if (receipt2.reportId !== draftReport.id) {
    await prisma.receipt.update({ where: { id: receipt2.id }, data: { reportId: draftReport.id } });
  }

  let submittedReport = await prisma.expenseReport.findFirst({
    where: { ownerId: alice.id, name: "July team meals" },
  });
  if (!submittedReport) {
    submittedReport = await prisma.expenseReport.create({
      data: {
        name: "July team meals",
        ownerId: alice.id,
        status: ReportStatus.SUBMITTED,
        submittedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      },
    });
  }
  if (receipt1.reportId !== submittedReport.id) {
    await prisma.receipt.update({ where: { id: receipt1.id }, data: { reportId: submittedReport.id } });
  }

  const summary = [
    { entity: "User", name: bob.displayName, detail: `${bob.email} (${bob.role}, manages Alice)` },
    { entity: "User", name: alice.displayName, detail: `${alice.email} (${alice.role}, reports to Bob)` },
    { entity: "User", name: carol.displayName, detail: `${carol.email} (${carol.role})` },
    { entity: "User", name: admin.displayName, detail: `${admin.email} (${admin.role})` },
    { entity: "Receipt", name: "Tim Hortons", detail: "SCANNED, CAD 12.43, HST 1.43 reclaimable, Meals" },
    { entity: "Receipt", name: "Delta Air Lines", detail: "SCANNED, USD 412.50 -> home 579.02, Travel" },
    { entity: "Receipt", name: "(blurry upload)", detail: "FAILED: image too blurry to read" },
    { entity: "Report", name: draftReport.name, detail: `DRAFT, owner Alice, 1 receipt` },
    {
      entity: "Report",
      name: submittedReport.name,
      detail: `SUBMITTED, owner Alice, 1 receipt, ready for Bob to approve`,
    },
  ];
  console.table(summary);

  return { bob, alice, carol, admin, receipt1, receipt2, receipt3, draftReport, submittedReport };
}

export async function main() {
  await seedBaseData();
  if (process.env.SEED_DEMO === "1") {
    await seedDemoData();
  }
}

// Only auto-run when executed directly (`tsx prisma/seed.ts` / `npm run db:seed`),
// not when imported by tests.
const isMain = (() => {
  try {
    return import.meta.url === `file://${process.argv[1]}`;
  } catch {
    return false;
  }
})();

if (isMain) {
  main().finally(() => db.$disconnect());
}
