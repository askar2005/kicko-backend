import { PrismaClient } from '@prisma/client';

/**
 * Checks whether a TurfOwner is authorized to manage `turfId`:
 * either as the primary owner (`turf.ownerId === ownerId`)
 * or via an APPROVED `AccessRequest`.
 */
export const hasOwnerTurfAccess = async (
  prisma: PrismaClient,
  ownerId: string,
  turfId: string
): Promise<boolean> => {
  if (!ownerId || !turfId) return false;

  const turf = await prisma.turf.findUnique({
    where: { id: turfId },
    select: { ownerId: true },
  });

  if (!turf) return false;
  if (turf.ownerId === ownerId) return true;

  const approvedRequest = await prisma.accessRequest.findFirst({
    where: {
      ownerId,
      turfId,
      status: 'APPROVED',
    },
    select: { id: true },
  });

  return Boolean(approvedRequest);
};

/**
 * Returns all turf IDs the owner is authorized to manage
 * (owned turfs + approved access requests).
 */
export const getAuthorizedTurfIdsForOwner = async (
  prisma: PrismaClient,
  ownerId: string
): Promise<string[]> => {
  if (!ownerId) return [];

  const [ownedTurfs, approvedRequests] = await Promise.all([
    prisma.turf.findMany({
      where: { ownerId },
      select: { id: true },
    }),
    prisma.accessRequest.findMany({
      where: { ownerId, status: 'APPROVED' },
      select: { turfId: true },
    }),
  ]);

  return Array.from(
    new Set([
      ...ownedTurfs.map((t) => t.id),
      ...approvedRequests.map((r) => r.turfId),
    ])
  );
};
