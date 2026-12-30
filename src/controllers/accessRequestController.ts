import { Request, Response, Router } from 'express';
import { PrismaClient } from '@prisma/client';
import { authenticateToken, requireRole, AuthenticatedRequest } from '../middlewares/authMiddleware';
import { hasOwnerTurfAccess } from '../utils/turfAuth';

const router = Router();
const prisma = new PrismaClient();

// ==========================================
// TURF OWNER ENDPOINTS
// ==========================================

// GET /api/access-requests/my-status?turfId=...
router.get('/my-status', authenticateToken, requireRole(['owner']), async (req: AuthenticatedRequest, res: Response): Promise<any> => {
  try {
    const ownerId = req.user?.id;
    const turfId = String(req.query.turfId || '').trim();

    if (!ownerId) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!turfId) {
      return res.status(400).json({ error: 'turfId query parameter is required' });
    }

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: { id: true, name: true, location: true, status: true, ownerId: true },
    });

    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const authorized = await hasOwnerTurfAccess(prisma, ownerId, turfId);
    const latestRequest = await prisma.accessRequest.findFirst({
      where: { ownerId, turfId },
      orderBy: { createdAt: 'desc' },
      include: {
        reviewedBy: {
          select: { id: true, name: true, email: true },
        },
      },
    });

    res.json({
      authorized,
      turf: {
        id: turf.id,
        name: turf.name,
        location: turf.location,
        status: turf.status,
      },
      request: latestRequest,
    });
  } catch (error) {
    console.error('Error checking access request status:', error);
    res.status(500).json({ error: 'Failed to check access request status' });
  }
});

// POST /api/access-requests - Submit a new access request
router.post('/', authenticateToken, requireRole(['owner']), async (req: AuthenticatedRequest, res: Response): Promise<any> => {
  try {
    const ownerId = req.user?.id;
    if (!ownerId) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const owner = await prisma.turfOwner.findUnique({
      where: { id: ownerId },
      select: { id: true, name: true, email: true, phone: true },
    });
    if (!owner) {
      return res.status(401).json({ error: 'Owner account not found. Please log in again.' });
    }

    const turfId = String(req.body.turfId || '').trim();
    const applicantName = String(req.body.applicantName || owner.name || '').trim();
    const turfNameInput = String(req.body.turfName || '').trim();
    const contactNumber = String(req.body.contactNumber || owner.phone || '').trim();
    const reason = String(req.body.reason || '').trim();

    if (!turfId || !applicantName || !contactNumber || !reason) {
      return res.status(400).json({
        error: 'turfId, full name, contact number, and reason are required.',
      });
    }

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: { id: true, name: true, ownerId: true },
    });
    if (!turf) {
      return res.status(404).json({ error: 'Requested turf was not found.' });
    }

    const alreadyAuthorized = await hasOwnerTurfAccess(prisma, owner.id, turf.id);
    if (alreadyAuthorized) {
      return res.status(409).json({
        error: 'You already have access to manage this turf.',
      });
    }

    const existingPending = await prisma.accessRequest.findFirst({
      where: {
        ownerId: owner.id,
        turfId: turf.id,
        status: 'PENDING',
      },
    });
    if (existingPending) {
      return res.status(409).json({
        error: 'You already have a pending access request for this turf.',
        request: existingPending,
      });
    }

    const created = await prisma.accessRequest.create({
      data: {
        ownerId: owner.id,
        turfId: turf.id,
        applicantName,
        applicantEmail: owner.email,
        turfName: turfNameInput || turf.name,
        contactNumber,
        reason,
        status: 'PENDING',
      },
    });

    res.status(201).json({
      message: 'Access request submitted successfully.',
      request: created,
    });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      return res.status(409).json({
        error: 'You already have a pending access request for this turf.',
      });
    }
    console.error('Error creating access request:', error);
    res.status(500).json({ error: 'Failed to submit access request' });
  }
});

// ==========================================
// MAIN ADMIN ENDPOINTS
// ==========================================

// GET /api/access-requests - List all incoming access requests (Main Admin only)
router.get('/', authenticateToken, requireRole(['admin']), async (req: AuthenticatedRequest, res: Response): Promise<any> => {
  try {
    const statusFilter = req.query.status ? String(req.query.status).toUpperCase() : undefined;
    const whereClause = statusFilter && ['PENDING', 'APPROVED', 'REJECTED'].includes(statusFilter)
      ? { status: statusFilter }
      : {};

    const requests = await prisma.accessRequest.findMany({
      where: whereClause,
      include: {
        owner: {
          select: { id: true, name: true, email: true, phone: true },
        },
        turf: {
          select: { id: true, name: true, location: true, status: true },
        },
        reviewedBy: {
          select: { id: true, name: true, email: true },
        },
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    // Keep PENDING requests prominently first
    const statusRank: Record<string, number> = { PENDING: 0, APPROVED: 1, REJECTED: 2 };
    requests.sort((a, b) => {
      const rankDiff = (statusRank[a.status] ?? 9) - (statusRank[b.status] ?? 9);
      if (rankDiff !== 0) return rankDiff;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    res.json(requests);
  } catch (error) {
    console.error('Error fetching access requests:', error);
    res.status(500).json({ error: 'Failed to fetch access requests' });
  }
});

// PATCH /api/access-requests/:id/approve - Approve an access request (Main Admin only)
router.patch('/:id/approve', authenticateToken, requireRole(['admin']), async (req: AuthenticatedRequest, res: Response): Promise<any> => {
  try {
    const adminId = req.user?.id;
    const requestId = String(req.params.id);
    const reviewNote = req.body?.reviewNote ? String(req.body.reviewNote).trim() : null;

    if (!adminId) {
      return res.status(401).json({ error: 'Admin authentication required' });
    }

    const admin = await prisma.admin.findUnique({
      where: { id: adminId },
      select: { id: true, name: true, email: true },
    });
    if (!admin) {
      return res.status(403).json({ error: 'Only main administrators can approve access requests.' });
    }

    const existing = await prisma.accessRequest.findUnique({
      where: { id: requestId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Access request not found' });
    }

    if (
      existing.ownerId === admin.id ||
      existing.applicantEmail.toLowerCase() === admin.email.toLowerCase()
    ) {
      return res.status(403).json({ error: 'Administrators cannot approve their own access requests.' });
    }

    if (existing.status !== 'PENDING') {
      return res.status(409).json({ error: `Request has already been ${existing.status.toLowerCase()}.` });
    }

    const updated = await prisma.accessRequest.update({
      where: { id: requestId },
      data: {
        status: 'APPROVED',
        reviewedById: admin.id,
        reviewedAt: new Date(),
        reviewNote,
      },
      include: {
        owner: { select: { id: true, name: true, email: true, phone: true } },
        turf: { select: { id: true, name: true, location: true, status: true } },
        reviewedBy: { select: { id: true, name: true, email: true } },
      },
    });

    res.json({
      message: 'Access request approved.',
      request: updated,
    });
  } catch (error) {
    console.error('Error approving access request:', error);
    res.status(500).json({ error: 'Failed to approve access request' });
  }
});

// PATCH /api/access-requests/:id/reject - Reject an access request (Main Admin only)
router.patch('/:id/reject', authenticateToken, requireRole(['admin']), async (req: AuthenticatedRequest, res: Response): Promise<any> => {
  try {
    const adminId = req.user?.id;
    const requestId = String(req.params.id);
    const reviewNote = req.body?.reviewNote ? String(req.body.reviewNote).trim() : null;

    if (!adminId) {
      return res.status(401).json({ error: 'Admin authentication required' });
    }

    const admin = await prisma.admin.findUnique({
      where: { id: adminId },
      select: { id: true, name: true, email: true },
    });
    if (!admin) {
      return res.status(403).json({ error: 'Only main administrators can reject access requests.' });
    }

    const existing = await prisma.accessRequest.findUnique({
      where: { id: requestId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Access request not found' });
    }

    if (
      existing.ownerId === admin.id ||
      existing.applicantEmail.toLowerCase() === admin.email.toLowerCase()
    ) {
      return res.status(403).json({ error: 'Administrators cannot review their own access requests.' });
    }

    if (existing.status !== 'PENDING') {
      return res.status(409).json({ error: `Request has already been ${existing.status.toLowerCase()}.` });
    }

    const updated = await prisma.accessRequest.update({
      where: { id: requestId },
      data: {
        status: 'REJECTED',
        reviewedById: admin.id,
        reviewedAt: new Date(),
        reviewNote,
      },
      include: {
        owner: { select: { id: true, name: true, email: true, phone: true } },
        turf: { select: { id: true, name: true, location: true, status: true } },
        reviewedBy: { select: { id: true, name: true, email: true } },
      },
    });

    res.json({
      message: 'Access request rejected.',
      request: updated,
    });
  } catch (error) {
    console.error('Error rejecting access request:', error);
    res.status(500).json({ error: 'Failed to reject access request' });
  }
});

export default router;
