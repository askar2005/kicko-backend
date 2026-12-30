-- Add dedicated homepage hero background fields to Turf
ALTER TABLE "Turf"
ADD COLUMN IF NOT EXISTS "heroBackgroundImageUrl" TEXT,
ADD COLUMN IF NOT EXISTS "heroBackgroundImagePublicId" TEXT,
ADD COLUMN IF NOT EXISTS "heroBackgroundUpdatedAt" TIMESTAMP(3);
