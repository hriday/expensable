-- CreateTable
CREATE TABLE "BankingInfo" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "chequeImagePath" TEXT,
    "transitNumber" TEXT,
    "institutionNumber" TEXT,
    "accountNumber" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BankingInfo_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BankingInfo_userId_key" ON "BankingInfo"("userId");

-- AddForeignKey
ALTER TABLE "BankingInfo" ADD CONSTRAINT "BankingInfo_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
