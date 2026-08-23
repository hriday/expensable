-- AlterTable
ALTER TABLE "ExpenseReport" ADD COLUMN     "sageBillDate" TEXT,
ADD COLUMN     "sageBillSeq" INTEGER,
ADD COLUMN     "sageBillNo" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "ExpenseReport_sageBillNo_key" ON "ExpenseReport"("sageBillNo");

-- CreateIndex
CREATE UNIQUE INDEX "ExpenseReport_sageBillDate_sageBillSeq_key" ON "ExpenseReport"("sageBillDate", "sageBillSeq");
