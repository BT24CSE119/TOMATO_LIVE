-- AlterEnum
ALTER TYPE "OutboxStatus" ADD VALUE 'PROCESSING';

-- AlterTable
ALTER TABLE "dispatch_outbox" ADD COLUMN     "claim_expires_at" TIMESTAMP(3),
ADD COLUMN     "claimed_by" TEXT,
ADD COLUMN     "publish_attempts" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "dispatch_outbox_status_claim_expires_at_idx" ON "dispatch_outbox"("status", "claim_expires_at");
