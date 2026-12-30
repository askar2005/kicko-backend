-- Add dedicated Turf Card Image fields to Turf
ALTER TABLE "Turf"
ADD COLUMN IF NOT EXISTS "turfCardImageUrl" TEXT,
ADD COLUMN IF NOT EXISTS "turfCardImagePublicId" TEXT,
ADD COLUMN IF NOT EXISTS "turfCardUpdatedAt" TIMESTAMP(3);
