-- Create AccessRequest table for turf owner access request & approval workflow
CREATE TABLE IF NOT EXISTS "AccessRequest" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "turfId" TEXT NOT NULL,
    "applicantName" TEXT NOT NULL,
    "applicantEmail" TEXT NOT NULL,
    "turfName" TEXT NOT NULL,
    "contactNumber" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AccessRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "AccessRequest_ownerId_turfId_status_idx" ON "AccessRequest"("ownerId", "turfId", "status");
CREATE INDEX IF NOT EXISTS "AccessRequest_status_createdAt_idx" ON "AccessRequest"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "AccessRequest_turfId_idx" ON "AccessRequest"("turfId");
CREATE UNIQUE INDEX IF NOT EXISTS "AccessRequest_ownerId_turfId_pending_key" ON "AccessRequest"("ownerId", "turfId") WHERE "status" = 'PENDING';

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AccessRequest_ownerId_fkey') THEN
        ALTER TABLE "AccessRequest"
        ADD CONSTRAINT "AccessRequest_ownerId_fkey"
        FOREIGN KEY ("ownerId") REFERENCES "TurfOwner"("id")
        ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AccessRequest_turfId_fkey') THEN
        ALTER TABLE "AccessRequest"
        ADD CONSTRAINT "AccessRequest_turfId_fkey"
        FOREIGN KEY ("turfId") REFERENCES "Turf"("id")
        ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AccessRequest_reviewedById_fkey') THEN
        ALTER TABLE "AccessRequest"
        ADD CONSTRAINT "AccessRequest_reviewedById_fkey"
        FOREIGN KEY ("reviewedById") REFERENCES "Admin"("id")
        ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
