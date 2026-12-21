-- CreateEnum
CREATE TYPE "OutboxStatus" AS ENUM ('PENDING', 'PUBLISHED');

-- CreateTable
CREATE TABLE "dispatch_outbox" (
    "id" TEXT NOT NULL,
    "order_id" TEXT NOT NULL,
    "excluded_rider_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "status" "OutboxStatus" NOT NULL DEFAULT 'PENDING',
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMP(3),

    CONSTRAINT "dispatch_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "dispatch_outbox_status_created_at_idx" ON "dispatch_outbox"("status", "created_at");

-- CreateIndex
CREATE INDEX "dispatch_outbox_order_id_idx" ON "dispatch_outbox"("order_id");
