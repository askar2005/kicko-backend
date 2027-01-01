import { Request, Response, Router } from 'express';
import { prisma } from '../lib/prisma';
import { authenticateToken, requireRole } from '../middlewares/authMiddleware';
import { hasOwnerTurfAccess } from '../utils/turfAuth';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import {
  getTurfSlotSnapshot,
  normalizeSlotLabel,
  parseBlockedSlotEntries,
  parseSlotList
} from './bookingController';

const router = Router();

// Ensure uploads directory exists (use /tmp on read-only serverless runtimes like Vercel)
const uploadsDir = process.env.VERCEL
  ? path.join('/tmp', 'uploads')
  : path.join(__dirname, '../../uploads');
try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch (err) {
  console.warn('[Uploads] Could not initialize uploads directory:', err);
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ storage });

const MAX_HERO_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_HERO_MIME_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

const heroUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_HERO_IMAGE_BYTES },
});

const detectImageExtension = (buffer: Buffer): '.jpg' | '.png' | '.webp' | null => {
  if (!buffer || buffer.length < 12) return null;
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return '.jpg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return '.png';
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  return null;
};

const safeDeleteUnusedHeroFile = (publicId: string | null | undefined, turfImagesJson: string | null | undefined) => {
  if (!publicId) return;
  const cleanName = path.basename(publicId);
  if (!cleanName) return;

  // Never delete a file that is also referenced in turf.images
  try {
    if (turfImagesJson) {
      const parsed = JSON.parse(turfImagesJson);
      if (Array.isArray(parsed) && parsed.some((img) => String(img).includes(cleanName))) {
        return;
      }
    }
  } catch {
    // ignore parse errors
  }

  const targetPath = path.join(uploadsDir, cleanName);
  if (targetPath.startsWith(uploadsDir) && fs.existsSync(targetPath)) {
    try {
      fs.unlinkSync(targetPath);
    } catch (err) {
      console.warn('Failed to remove old hero background file:', err);
    }
  }
};

// Create a new turf (by Owner)
router.post('/', authenticateToken, requireRole(['owner']), upload.array('images', 10), async (req: Request, res: Response): Promise<any> => {
  const { name, location, pricePerHour, city, area, sportType, capacity, latitude, longitude, amenities, slotPrices, activeSlots } = req.body;
  const ownerId = (req as any).user.id;

  try {
    const ownerExists = await prisma.turfOwner.findUnique({ where: { id: ownerId } });
    if (!ownerExists) {
      return res.status(404).json({ error: 'Owner account not found in database. Please log in again.' });
    }

    const files = (req as any).files as any[] || [];
    const images = files.map(file => `/uploads/${file.filename}`);

    const turf = await prisma.turf.create({
      data: {
        ownerId,
        name,
        location,
        pricePerHour: pricePerHour ? parseFloat(pricePerHour) : 0,
        city: city || null,
        area: area || null,
        sportType: sportType || null,
        capacity: capacity || null,
        latitude: latitude ? parseFloat(latitude) : null,
        longitude: longitude ? parseFloat(longitude) : null,
        amenities: amenities || null,
        images: JSON.stringify(images),
        slotPrices: slotPrices || '{}',
        activeSlots: activeSlots || '[]',
        blockedSlots: '[]',
        ownerBookedSlots: '[]'
      }
    });
    res.status(201).json(turf);
  } catch (error) {
    console.error("Create turf error:", error);
    res.status(500).json({ error: 'Failed to create turf' });
  }
});

// Get all turfs
router.get('/', async (req: Request, res: Response) => {
  try {
    const { status, ownerId } = req.query;
    const whereClause: any = {};
    if (status) {
      // Support uppercase status comparing
      whereClause.status = String(status).toUpperCase();
    }
    if (ownerId) {
      whereClause.ownerId = String(ownerId);
    }
    const turfs = await prisma.turf.findMany({
      where: whereClause,
      include: { reviews: true }
    });
    res.json(turfs);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch turfs' });
  }
});

// Get public slot availability for a turf
router.get('/:id/availability', async (req: Request, res: Response): Promise<any> => {
  try {
    const { date } = req.query;
    const turfId = String(req.params.id);
    const dateStr = date ? String(date) : undefined;
    const snapshot = await getTurfSlotSnapshot(prisma, turfId, dateStr);

    let slotPriceOverrides: Record<string, number> = {};
    if (dateStr) {
      try {
        const overrides = await prisma.slotPriceOverride.findMany({
          where: { turfId, date: dateStr },
          select: { slot: true, price: true },
        });
        for (const ov of overrides) {
          slotPriceOverrides[normalizeSlotLabel(ov.slot)] = Number(ov.price);
        }
      } catch (ovErr) {
        console.warn('Slot price overrides lookup skipped:', ovErr);
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      serverTime: snapshot.serverTime,
      istDate: snapshot.istDate,
      activeSlots: snapshot.activeSlots,
      blockedSlots: snapshot.blockedSlots,
      blockedSlotEntries: snapshot.blockedSlotEntries,
      bookedSlots: snapshot.bookedSlots,
      ownerBookedSlots: snapshot.ownerBookedSlots,
      slotStates: snapshot.slotStates,
      slotPriceOverrides,
    });
  } catch (error) {
    console.error('Fetch turf availability error:', error);
    res.status(500).json({ error: 'Failed to fetch turf availability' });
  }
});

// Get public homepage hero background for a turf
router.get('/:id/hero-background', async (req: Request, res: Response): Promise<any> => {
  try {
    const turf = await prisma.turf.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true,
        heroBackgroundImageUrl: true,
        heroBackgroundUpdatedAt: true,
      },
    });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      turfId: turf.id,
      heroBackgroundImageUrl: turf.heroBackgroundImageUrl || null,
      heroBackgroundUpdatedAt: turf.heroBackgroundUpdatedAt || null,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch hero background' });
  }
});

// Upload or replace homepage hero background (Authorized Turf Owner only)
router.put(
  '/:id/hero-background',
  authenticateToken,
  requireRole(['owner']),
  (req: Request, res: Response, next) => {
    heroUpload.single('image')(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Image size must be 5 MB or less.' });
        }
        return res.status(400).json({ error: err.message || 'Invalid image upload request.' });
      }
      next();
    });
  },
  async (req: Request, res: Response): Promise<any> => {
    try {
      const turfId = String(req.params.id);
      const authUser = (req as any).user;

      const turf = await prisma.turf.findUnique({
        where: { id: turfId },
        select: {
          id: true,
          ownerId: true,
          images: true,
          heroBackgroundImagePublicId: true,
        },
      });

      if (!turf) {
        return res.status(404).json({ error: 'Turf not found' });
      }

      const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
      if (!allowed) {
        return res.status(403).json({ error: 'You do not have access to manage this turf.' });
      }

      const file = (req as any).file as Express.Multer.File | undefined;
      if (!file || !file.buffer) {
        return res.status(400).json({ error: 'Please select an image file to upload.' });
      }

      if (!ALLOWED_HERO_MIME_TYPES.has(String(file.mimetype || '').toLowerCase())) {
        return res.status(400).json({ error: 'Only JPG, JPEG, PNG, and WebP images are supported.' });
      }

      const detectedExt = detectImageExtension(file.buffer);
      if (!detectedExt) {
        return res.status(400).json({ error: 'Invalid or corrupted image file. Only valid JPG, PNG, or WebP images are allowed.' });
      }

      const filename = `hero-${turf.id}-${Date.now()}-${Math.round(Math.random() * 1e6)}${detectedExt}`;
      const destination = path.join(uploadsDir, filename);
      fs.writeFileSync(destination, file.buffer);

      const previousPublicId = turf.heroBackgroundImagePublicId;
      const imageUrl = `/uploads/${filename}`;
      const updatedAt = new Date();

      try {
        await prisma.turf.update({
          where: { id: turf.id },
          data: {
            heroBackgroundImageUrl: imageUrl,
            heroBackgroundImagePublicId: filename,
            heroBackgroundUpdatedAt: updatedAt,
          },
        });
      } catch (dbErr) {
        // Roll back newly written file if DB update fails
        if (fs.existsSync(destination)) {
          fs.unlinkSync(destination);
        }
        throw dbErr;
      }

      if (previousPublicId && previousPublicId !== filename) {
        safeDeleteUnusedHeroFile(previousPublicId, turf.images);
      }

      res.json({
        message: 'Homepage background updated successfully.',
        heroBackgroundImageUrl: imageUrl,
        heroBackgroundImagePublicId: filename,
        heroBackgroundUpdatedAt: updatedAt,
      });
    } catch (error) {
      console.error('Upload hero background error:', error);
      res.status(500).json({ error: 'Unable to upload the image. Please try again.' });
    }
  }
);

// Remove homepage hero background (Authorized Turf Owner only)
router.delete('/:id/hero-background', authenticateToken, requireRole(['owner']), async (req: Request, res: Response): Promise<any> => {
  try {
    const turfId = String(req.params.id);
    const authUser = (req as any).user;

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: {
        id: true,
        images: true,
        heroBackgroundImagePublicId: true,
      },
    });

    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to manage this turf.' });
    }

    const previousPublicId = turf.heroBackgroundImagePublicId;

    await prisma.turf.update({
      where: { id: turf.id },
      data: {
        heroBackgroundImageUrl: null,
        heroBackgroundImagePublicId: null,
        heroBackgroundUpdatedAt: new Date(),
      },
    });

    safeDeleteUnusedHeroFile(previousPublicId, turf.images);

    res.json({
      message: 'Homepage background removed successfully.',
      heroBackgroundImageUrl: null,
    });
  } catch (error) {
    console.error('Remove hero background error:', error);
    res.status(500).json({ error: 'Failed to remove homepage background.' });
  }
});

// Get public turf card image for a turf
router.get('/:id/card-image', async (req: Request, res: Response): Promise<any> => {
  try {
    const turf = await prisma.turf.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true,
        turfCardImageUrl: true,
        turfCardUpdatedAt: true,
      },
    });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      turfId: turf.id,
      turfCardImageUrl: turf.turfCardImageUrl || null,
      turfCardUpdatedAt: turf.turfCardUpdatedAt || null,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch turf card image' });
  }
});

// Upload or replace turf card image (Authorized Turf Owner only)
router.put(
  '/:id/card-image',
  authenticateToken,
  requireRole(['owner']),
  (req: Request, res: Response, next) => {
    heroUpload.single('image')(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Image size must be 5 MB or less.' });
        }
        return res.status(400).json({ error: err.message || 'Invalid image upload request.' });
      }
      next();
    });
  },
  async (req: Request, res: Response): Promise<any> => {
    try {
      const turfId = String(req.params.id);
      const authUser = (req as any).user;

      const turf = await prisma.turf.findUnique({
        where: { id: turfId },
        select: {
          id: true,
          images: true,
          turfCardImagePublicId: true,
        },
      });

      if (!turf) {
        return res.status(404).json({ error: 'Turf not found' });
      }

      const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
      if (!allowed) {
        return res.status(403).json({ error: 'You do not have access to manage this turf.' });
      }

      const file = (req as any).file as Express.Multer.File | undefined;
      if (!file || !file.buffer) {
        return res.status(400).json({ error: 'Please select an image file to upload.' });
      }

      if (!ALLOWED_HERO_MIME_TYPES.has(String(file.mimetype || '').toLowerCase())) {
        return res.status(400).json({ error: 'Only JPG, JPEG, PNG, and WebP images are supported.' });
      }

      const detectedExt = detectImageExtension(file.buffer);
      if (!detectedExt) {
        return res.status(400).json({ error: 'Invalid or corrupted image file. Only valid JPG, PNG, or WebP images are allowed.' });
      }

      const filename = `card-${turf.id}-${Date.now()}-${Math.round(Math.random() * 1e6)}${detectedExt}`;
      const destination = path.join(uploadsDir, filename);
      fs.writeFileSync(destination, file.buffer);

      const previousPublicId = turf.turfCardImagePublicId;
      const imageUrl = `/uploads/${filename}`;
      const updatedAt = new Date();

      try {
        await prisma.turf.update({
          where: { id: turf.id },
          data: {
            turfCardImageUrl: imageUrl,
            turfCardImagePublicId: filename,
            turfCardUpdatedAt: updatedAt,
          },
        });
      } catch (dbErr) {
        if (fs.existsSync(destination)) {
          fs.unlinkSync(destination);
        }
        throw dbErr;
      }

      if (previousPublicId && previousPublicId !== filename) {
        safeDeleteUnusedHeroFile(previousPublicId, turf.images);
      }

      res.json({
        message: 'Turf card image updated successfully.',
        turfCardImageUrl: imageUrl,
        turfCardImagePublicId: filename,
        turfCardUpdatedAt: updatedAt,
      });
    } catch (error) {
      console.error('Upload turf card image error:', error);
      res.status(500).json({ error: 'Unable to upload the image. Please try again.' });
    }
  }
);

// Remove turf card image (Authorized Turf Owner only)
router.delete('/:id/card-image', authenticateToken, requireRole(['owner']), async (req: Request, res: Response): Promise<any> => {
  try {
    const turfId = String(req.params.id);
    const authUser = (req as any).user;

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: {
        id: true,
        images: true,
        turfCardImagePublicId: true,
      },
    });

    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to manage this turf.' });
    }

    const previousPublicId = turf.turfCardImagePublicId;

    await prisma.turf.update({
      where: { id: turf.id },
      data: {
        turfCardImageUrl: null,
        turfCardImagePublicId: null,
        turfCardUpdatedAt: new Date(),
      },
    });

    safeDeleteUnusedHeroFile(previousPublicId, turf.images);

    res.json({
      message: 'Turf card image removed successfully.',
      turfCardImageUrl: null,
    });
  } catch (error) {
    console.error('Remove turf card image error:', error);
    res.status(500).json({ error: 'Failed to remove turf card image.' });
  }
});

const MAX_GALLERY_IMAGES = 10;

const galleryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_HERO_IMAGE_BYTES, files: MAX_GALLERY_IMAGES },
});

const parseGalleryImages = (value: string | null | undefined): string[] => {
  if (!value) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      const url = String(item || '').trim();
      if (!url || url.startsWith('blob:') || seen.has(url)) continue;
      seen.add(url);
      result.push(url);
    }
    return result;
  } catch {
    return [];
  }
};

const safeDeleteUnusedGalleryFile = (
  imageUrl: string | null | undefined,
  turf: {
    images?: string | null;
    heroBackgroundImagePublicId?: string | null;
    turfCardImagePublicId?: string | null;
  },
  remainingImages: string[]
) => {
  if (!imageUrl || !imageUrl.startsWith('/uploads/')) return;
  const cleanName = path.basename(imageUrl.split('?')[0]);
  if (!cleanName) return;

  if (turf.heroBackgroundImagePublicId && path.basename(turf.heroBackgroundImagePublicId) === cleanName) {
    return;
  }
  if (turf.turfCardImagePublicId && path.basename(turf.turfCardImagePublicId) === cleanName) {
    return;
  }
  if (remainingImages.some((img) => img.includes(cleanName))) {
    return;
  }

  const targetPath = path.join(uploadsDir, cleanName);
  if (targetPath.startsWith(uploadsDir) && fs.existsSync(targetPath)) {
    try {
      fs.unlinkSync(targetPath);
    } catch (err) {
      console.warn('Failed to remove old gallery image file:', err);
    }
  }
};

// Get public gallery images for a turf
router.get('/:id/gallery', async (req: Request, res: Response): Promise<any> => {
  try {
    const turf = await prisma.turf.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true,
        images: true,
        updatedAt: true,
      },
    });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      turfId: turf.id,
      images: parseGalleryImages(turf.images),
      updatedAt: turf.updatedAt,
    });
  } catch (error) {
    console.error('Fetch gallery images error:', error);
    res.status(500).json({ error: 'Failed to fetch gallery images' });
  }
});

// Upload multiple gallery images and append to existing gallery (Authorized Turf Owner only)
router.post(
  '/:id/gallery',
  authenticateToken,
  requireRole(['owner']),
  (req: Request, res: Response, next) => {
    galleryUpload.array('images', MAX_GALLERY_IMAGES)(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Each image must be 5 MB or less.' });
        }
        if (err.code === 'LIMIT_FILE_COUNT') {
          return res.status(400).json({ error: `You can upload up to ${MAX_GALLERY_IMAGES} images at a time.` });
        }
        return res.status(400).json({ error: err.message || 'Invalid gallery upload request.' });
      }
      next();
    });
  },
  async (req: Request, res: Response): Promise<any> => {
    try {
      const turfId = String(req.params.id);
      const authUser = (req as any).user;

      const turf = await prisma.turf.findUnique({
        where: { id: turfId },
        select: {
          id: true,
          images: true,
        },
      });

      if (!turf) {
        return res.status(404).json({ error: 'Turf not found' });
      }

      const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
      if (!allowed) {
        return res.status(403).json({ error: 'You do not have access to manage this turf.' });
      }

      const files = ((req as any).files as Express.Multer.File[]) || [];
      if (files.length === 0) {
        return res.status(400).json({ error: 'Please select at least one image to upload.' });
      }

      const existingImages = parseGalleryImages(turf.images);
      if (existingImages.length + files.length > MAX_GALLERY_IMAGES) {
        return res.status(400).json({
          error: `Maximum ${MAX_GALLERY_IMAGES} gallery images allowed. You currently have ${existingImages.length}.`,
        });
      }

      const writtenFiles: string[] = [];
      const uploadedUrls: string[] = [];

      try {
        for (const file of files) {
          if (!file || !file.buffer) {
            throw new Error('INVALID_FILE: One of the selected files is empty.');
          }
          if (!ALLOWED_HERO_MIME_TYPES.has(String(file.mimetype || '').toLowerCase())) {
            throw new Error('INVALID_FILE: Only JPG, JPEG, PNG, and WebP images are supported.');
          }
          const detectedExt = detectImageExtension(file.buffer);
          if (!detectedExt) {
            throw new Error('INVALID_FILE: One of the files is invalid or corrupted. Only valid JPG, PNG, or WebP images are allowed.');
          }

          const filename = `gallery-${turf.id}-${Date.now()}-${Math.round(Math.random() * 1e6)}${detectedExt}`;
          const destination = path.join(uploadsDir, filename);
          fs.writeFileSync(destination, file.buffer);
          writtenFiles.push(destination);
          uploadedUrls.push(`/uploads/${filename}`);
        }

        const nextImages = [...existingImages, ...uploadedUrls];
        const updatedTurf = await prisma.turf.update({
          where: { id: turf.id },
          data: { images: JSON.stringify(nextImages) },
          select: { id: true, images: true, updatedAt: true },
        });

        res.status(201).json({
          message: `${uploadedUrls.length} gallery image${uploadedUrls.length > 1 ? 's' : ''} uploaded successfully.`,
          uploadedUrls,
          images: parseGalleryImages(updatedTurf.images),
          updatedAt: updatedTurf.updatedAt,
        });
      } catch (uploadErr: any) {
        for (const filePath of writtenFiles) {
          if (fs.existsSync(filePath)) {
            try {
              fs.unlinkSync(filePath);
            } catch {
              // ignore cleanup errors
            }
          }
        }
        const msg = String(uploadErr?.message || '');
        if (msg.startsWith('INVALID_FILE:')) {
          return res.status(400).json({ error: msg.replace('INVALID_FILE:', '').trim() });
        }
        throw uploadErr;
      }
    } catch (error) {
      console.error('Upload gallery images error:', error);
      res.status(500).json({ error: 'Unable to upload gallery images. Please try again.' });
    }
  }
);

// Replace a single gallery image in place (Authorized Turf Owner only)
router.put(
  '/:id/gallery/replace',
  authenticateToken,
  requireRole(['owner']),
  (req: Request, res: Response, next) => {
    heroUpload.single('image')(req, res, (err: any) => {
      if (err) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(400).json({ error: 'Image size must be 5 MB or less.' });
        }
        return res.status(400).json({ error: err.message || 'Invalid image upload request.' });
      }
      next();
    });
  },
  async (req: Request, res: Response): Promise<any> => {
    try {
      const turfId = String(req.params.id);
      const authUser = (req as any).user;
      const oldImageUrl = String(req.body?.oldImageUrl || '').trim();

      if (!oldImageUrl) {
        return res.status(400).json({ error: 'oldImageUrl is required.' });
      }

      const turf = await prisma.turf.findUnique({
        where: { id: turfId },
        select: {
          id: true,
          images: true,
          heroBackgroundImagePublicId: true,
          turfCardImagePublicId: true,
        },
      });

      if (!turf) {
        return res.status(404).json({ error: 'Turf not found' });
      }

      const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
      if (!allowed) {
        return res.status(403).json({ error: 'You do not have access to manage this turf.' });
      }

      const file = (req as any).file as Express.Multer.File | undefined;
      if (!file || !file.buffer) {
        return res.status(400).json({ error: 'Please select a replacement image file.' });
      }
      if (!ALLOWED_HERO_MIME_TYPES.has(String(file.mimetype || '').toLowerCase())) {
        return res.status(400).json({ error: 'Only JPG, JPEG, PNG, and WebP images are supported.' });
      }
      const detectedExt = detectImageExtension(file.buffer);
      if (!detectedExt) {
        return res.status(400).json({ error: 'Invalid or corrupted image file. Only valid JPG, PNG, or WebP images are allowed.' });
      }

      const existingImages = parseGalleryImages(turf.images);
      const targetIndex = existingImages.indexOf(oldImageUrl);
      if (targetIndex === -1) {
        return res.status(404).json({ error: 'Original gallery image not found.' });
      }

      const filename = `gallery-${turf.id}-${Date.now()}-${Math.round(Math.random() * 1e6)}${detectedExt}`;
      const destination = path.join(uploadsDir, filename);
      fs.writeFileSync(destination, file.buffer);
      const newImageUrl = `/uploads/${filename}`;

      const nextImages = [...existingImages];
      nextImages[targetIndex] = newImageUrl;

      let updatedTurf;
      try {
        updatedTurf = await prisma.turf.update({
          where: { id: turf.id },
          data: { images: JSON.stringify(nextImages) },
          select: { id: true, images: true, updatedAt: true },
        });
      } catch (dbErr) {
        if (fs.existsSync(destination)) fs.unlinkSync(destination);
        throw dbErr;
      }

      safeDeleteUnusedGalleryFile(oldImageUrl, turf, nextImages);

      res.json({
        message: 'Gallery image replaced successfully.',
        oldImageUrl,
        newImageUrl,
        images: parseGalleryImages(updatedTurf.images),
        updatedAt: updatedTurf.updatedAt,
      });
    } catch (error) {
      console.error('Replace gallery image error:', error);
      res.status(500).json({ error: 'Failed to replace gallery image.' });
    }
  }
);

// Save, reorder, set primary, or remove gallery images (Authorized Turf Owner only)
router.put('/:id/gallery', authenticateToken, requireRole(['owner']), async (req: Request, res: Response): Promise<any> => {
  try {
    const turfId = String(req.params.id);
    const authUser = (req as any).user;
    const rawImages = req.body?.images;

    if (!Array.isArray(rawImages)) {
      return res.status(400).json({ error: 'images must be an array of image URLs.' });
    }

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: {
        id: true,
        images: true,
        heroBackgroundImagePublicId: true,
        turfCardImagePublicId: true,
      },
    });

    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to manage this turf.' });
    }

    const nextImages: string[] = [];
    const seen = new Set<string>();
    for (const item of rawImages) {
      const url = String(item || '').trim();
      if (!url) continue;
      if (url.startsWith('blob:') || url.startsWith('data:')) {
        return res.status(400).json({ error: 'Temporary blob or data URLs cannot be saved to the gallery.' });
      }
      if (!seen.has(url)) {
        seen.add(url);
        nextImages.push(url);
      }
    }

    if (nextImages.length > MAX_GALLERY_IMAGES) {
      return res.status(400).json({ error: `Maximum ${MAX_GALLERY_IMAGES} gallery images allowed.` });
    }

    const previousImages = parseGalleryImages(turf.images);
    const removedImages = previousImages.filter((url) => !seen.has(url));

    const updatedTurf = await prisma.turf.update({
      where: { id: turf.id },
      data: { images: JSON.stringify(nextImages) },
      select: { id: true, images: true, updatedAt: true },
    });

    for (const removed of removedImages) {
      safeDeleteUnusedGalleryFile(removed, turf, nextImages);
    }

    res.json({
      message: 'Gallery updated successfully.',
      images: parseGalleryImages(updatedTurf.images),
      updatedAt: updatedTurf.updatedAt,
    });
  } catch (error) {
    console.error('Update gallery images error:', error);
    res.status(500).json({ error: 'Failed to update gallery images.' });
  }
});

// Delete a single gallery image (Authorized Turf Owner only)
router.delete('/:id/gallery', authenticateToken, requireRole(['owner']), async (req: Request, res: Response): Promise<any> => {
  try {
    const turfId = String(req.params.id);
    const authUser = (req as any).user;
    const imageUrl = String(req.body?.imageUrl || req.query?.imageUrl || '').trim();

    if (!imageUrl) {
      return res.status(400).json({ error: 'imageUrl is required.' });
    }

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: {
        id: true,
        images: true,
        heroBackgroundImagePublicId: true,
        turfCardImagePublicId: true,
      },
    });

    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to manage this turf.' });
    }

    const existingImages = parseGalleryImages(turf.images);
    const nextImages = existingImages.filter((url) => url !== imageUrl);

    const updatedTurf = await prisma.turf.update({
      where: { id: turf.id },
      data: { images: JSON.stringify(nextImages) },
      select: { id: true, images: true, updatedAt: true },
    });

    safeDeleteUnusedGalleryFile(imageUrl, turf, nextImages);

    res.json({
      message: 'Gallery image removed successfully.',
      images: parseGalleryImages(updatedTurf.images),
      updatedAt: updatedTurf.updatedAt,
    });
  } catch (error) {
    console.error('Delete gallery image error:', error);
    res.status(500).json({ error: 'Failed to remove gallery image.' });
  }
});

// Get individual slot price overrides for a turf on a given date (public)
router.get('/:id/slot-prices', async (req: Request, res: Response): Promise<any> => {
  try {
    const turfId = String(req.params.id);
    const date = String(req.query.date || '').trim();
    if (!date) {
      return res.status(400).json({ error: 'date query parameter is required (YYYY-MM-DD).' });
    }

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: { id: true, pricePerHour: true, slotPrices: true },
    });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    let baseSlotPrices: Record<string, number> = {};
    try {
      if (turf.slotPrices) {
        const parsed = typeof turf.slotPrices === 'string' ? JSON.parse(turf.slotPrices) : turf.slotPrices;
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed)) {
            const num = Number(v);
            if (Number.isFinite(num)) baseSlotPrices[normalizeSlotLabel(k)] = num;
          }
        }
      }
    } catch {
      // ignore invalid JSON
    }

    const rows = await prisma.slotPriceOverride.findMany({
      where: { turfId, date },
      select: { slot: true, price: true },
    });
    const overrides: Record<string, number> = {};
    for (const row of rows) {
      overrides[normalizeSlotLabel(row.slot)] = Number(row.price);
    }

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      turfId,
      date,
      defaultPrice: Number(turf.pricePerHour || 0),
      baseSlotPrices,
      overrides,
    });
  } catch (error) {
    console.error('Fetch slot prices error:', error);
    res.status(500).json({ error: 'Failed to fetch slot prices.' });
  }
});

// Set or update individual slot price for a specific date and slot (Authorized Turf Owner only)
router.put('/:id/slot-price', authenticateToken, requireRole(['owner']), async (req: Request, res: Response): Promise<any> => {
  try {
    const turfId = String(req.params.id);
    const authUser = (req as any).user;
    const date = String(req.body?.date || '').trim();
    const rawSlot = String(req.body?.slot || '').trim();
    const numericPrice = Number(req.body?.price);

    if (!date || !rawSlot) {
      return res.status(400).json({ error: 'date and slot are required.' });
    }
    if (!Number.isFinite(numericPrice) || numericPrice <= 0 || numericPrice > 1000000) {
      return res.status(400).json({ error: 'Price must be a valid positive amount up to ₹10,00,000.' });
    }

    const roundedPrice = Math.round(numericPrice * 100) / 100;
    const slot = normalizeSlotLabel(rawSlot);

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: { id: true, activeSlots: true },
    });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to manage this turf.' });
    }

    const activeSlots = parseSlotList(turf.activeSlots);
    if (activeSlots.length > 0 && !new Set(activeSlots).has(slot)) {
      return res.status(400).json({ error: 'This slot is not part of the turf schedule.' });
    }

    const snapshot = await getTurfSlotSnapshot(prisma, turf.id, date);
    const state = snapshot.slotStates.find((item) => item.slot === slot)?.state || 'OPEN';
    if (state !== 'OPEN') {
      return res.status(409).json({
        error: `Cannot edit price for a slot that is currently ${state.toLowerCase().replace('_', ' ')}. Only future available slots can be updated.`,
      });
    }

    const saved = await prisma.slotPriceOverride.upsert({
      where: { turfId_date_slot: { turfId: turf.id, date, slot } },
      create: { turfId: turf.id, date, slot, price: roundedPrice },
      update: { price: roundedPrice },
    });

    res.json({
      message: 'Slot price updated successfully.',
      override: { date: saved.date, slot: saved.slot, price: saved.price },
    });
  } catch (error) {
    console.error('Update slot price error:', error);
    res.status(500).json({ error: 'Failed to update slot price.' });
  }
});

// Reset individual slot price override back to default (Authorized Turf Owner only)
router.delete('/:id/slot-price', authenticateToken, requireRole(['owner']), async (req: Request, res: Response): Promise<any> => {
  try {
    const turfId = String(req.params.id);
    const authUser = (req as any).user;
    const date = String(req.body?.date || req.query?.date || '').trim();
    const rawSlot = String(req.body?.slot || req.query?.slot || '').trim();

    if (!date || !rawSlot) {
      return res.status(400).json({ error: 'date and slot are required.' });
    }

    const slot = normalizeSlotLabel(rawSlot);
    const turf = await prisma.turf.findUnique({ where: { id: turfId }, select: { id: true } });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to manage this turf.' });
    }

    const snapshot = await getTurfSlotSnapshot(prisma, turf.id, date);
    const state = snapshot.slotStates.find((item) => item.slot === slot)?.state || 'OPEN';
    if (state !== 'OPEN') {
      return res.status(409).json({
        error: `Cannot reset price for a slot that is currently ${state.toLowerCase().replace('_', ' ')}.`,
      });
    }

    await prisma.slotPriceOverride.deleteMany({
      where: { turfId: turf.id, date, slot },
    });

    res.json({
      message: 'Slot price reset to default.',
      date,
      slot,
    });
  } catch (error) {
    console.error('Reset slot price error:', error);
    res.status(500).json({ error: 'Failed to reset slot price.' });
  }
});

// Get single turf
router.get('/:id', async (req: Request, res: Response): Promise<any> => {
  try {
    const turf = await prisma.turf.findUnique({
      where: { id: String(req.params.id) },
      include: { reviews: true }
    });
    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(turf);
  } catch (error) {
    console.error('Fetch single turf error:', error);
    res.status(500).json({ error: 'Failed to fetch turf' });
  }
});

// Update blocked slots (Owner)
router.put('/:id/blocked-slots', authenticateToken, requireRole(['owner']), async (req: Request, res: Response): Promise<any> => {
  try {
    const { blockedSlots, date } = req.body;
    const authUser = (req as any).user;

    if (!Array.isArray(blockedSlots)) {
      return res.status(400).json({ error: 'blockedSlots must be an array' });
    }

    const normalizedDate = String(date || '').trim();
    if (!normalizedDate) {
      return res.status(400).json({ error: 'date is required to update blocked slots' });
    }

    const turf = await prisma.turf.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true,
        ownerId: true,
        activeSlots: true
      }
    });

    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to manage this turf.' });
    }

    const activeSlots = parseSlotList(turf.activeSlots);
    const activeSet = new Set(activeSlots);
    const snapshot = await getTurfSlotSnapshot(prisma, turf.id, normalizedDate);
    const currentStates = new Map(snapshot.slotStates.map((item) => [item.slot, item.state]));
    const normalizedBlockedSlots = Array.from(
      new Set(
        blockedSlots
          .map((slot) => normalizeSlotLabel(String(slot)))
          .filter((slot) => slot.length > 0)
      )
    ).filter((slot) => activeSlots.length === 0 || activeSet.has(slot));

    const invalidRequestedSlots = normalizedBlockedSlots.filter((slot) => {
      const state = currentStates.get(slot);
      return state === 'BOOKED' || state === 'OWNER_BOOKED';
    });

    if (invalidRequestedSlots.length > 0) {
      return res.status(400).json({
        error: `Cannot block slots that are already booked: ${invalidRequestedSlots.join(', ')}`
      });
    }

    const slotPairs = normalizedBlockedSlots.map((slot) => {
      const [startTime, endTime] = slot.split(' - ').map((part) => part.trim());
      return { startTime, endTime };
    });

    const bookedConflicts = await prisma.booking.findMany({
      where: {
        turfId: turf.id,
        status: 'CONFIRMED',
        date: normalizedDate,
        OR: slotPairs.map((pair) => ({
          startTime: pair.startTime,
          endTime: pair.endTime,
        }))
      },
      select: { id: true }
    });

    if (bookedConflicts.length > 0) {
      return res.status(400).json({
        error: 'Cannot block a slot that already has customer bookings.'
      });
    }

    const ownerHoldConflicts = snapshot.ownerBookedSlots.filter((hold) =>
      hold.date === normalizedDate && normalizedBlockedSlots.includes(hold.slot)
    );

    if (ownerHoldConflicts.length > 0) {
      return res.status(400).json({
        error: 'Cannot block a slot that is currently marked as owner booked.'
      });
    }

    const existingBlockedEntries = parseBlockedSlotEntries((turf as any).blockedSlots);
    const preservedBlockedEntries = existingBlockedEntries.filter((entry) => {
      const entryDate = String(entry.date || '').trim();
      return entryDate && entryDate !== normalizedDate;
    });

    const updatedBlockedEntries = [
      ...preservedBlockedEntries,
      ...normalizedBlockedSlots.map((slot) => ({ slot, date: normalizedDate }))
    ];

    const updatedTurf = await prisma.turf.update({
      where: { id: turf.id },
      data: {
        blockedSlots: JSON.stringify(updatedBlockedEntries)
      }
    });

    const freshSnapshot = await getTurfSlotSnapshot(prisma, turf.id, normalizedDate);

    res.json({
      ...updatedTurf,
      blockedSlots: freshSnapshot.blockedSlots,
      blockedSlotEntries: updatedBlockedEntries,
      slotStates: freshSnapshot.slotStates
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update blocked slots' });
  }
});

// Manage owner temporary booked slots for offline holds
const normalizeOfflinePhone = (value: unknown): string | null => {
  const digits = String(value || '').replace(/\D/g, '');
  let national = digits;
  if (digits.length === 12 && digits.startsWith('91')) national = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) national = digits.slice(1);
  if (!/^[6-9]\d{9}$/.test(national)) return null;
  return `+91${national}`;
};

const isValidOfflineEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

router.put('/:id/owner-booked-slot', authenticateToken, requireRole(['owner']), async (req: Request, res: Response): Promise<any> => {
  try {
    const { date, slot, status, customerName, customerPhone, customerEmail } = req.body as {
      date?: string;
      slot?: string;
      status?: 'BOOKED' | 'OPEN';
      customerName?: string;
      customerPhone?: string;
      customerEmail?: string;
    };
    const authUser = (req as any).user;

    if (!date || !slot || !status) {
      return res.status(400).json({ error: 'date, slot, and status are required' });
    }

    const turf = await prisma.turf.findUnique({
      where: { id: String(req.params.id) },
      select: {
        id: true,
        ownerId: true,
        pricePerHour: true,
        slotPrices: true,
        activeSlots: true,
        ownerBookedSlots: true
      }
    });

    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    const allowed = await hasOwnerTurfAccess(prisma, authUser.id, turf.id);
    if (!allowed) {
      return res.status(403).json({ error: 'You do not have access to manage this turf.' });
    }

    const normalizedDate = String(date).trim();
    const normalizedSlot = normalizeSlotLabel(slot);
    const [startTime = '', endTime = ''] = normalizedSlot.split(' - ').map((s) => s.trim());
    const activeSlots = parseSlotList(turf.activeSlots);
    if (activeSlots.length > 0 && !new Set(activeSlots).has(normalizedSlot)) {
      return res.status(400).json({ error: 'This slot is not available in the approved turf schedule.' });
    }

    const snapshot = await getTurfSlotSnapshot(prisma, turf.id, normalizedDate);
    const currentState = snapshot.slotStates.find((item) => item.slot === normalizedSlot)?.state || 'OPEN';

    if (status === 'BOOKED') {
      if (currentState === 'BOOKED') {
        return res.status(409).json({ error: 'This slot is already booked by a customer.' });
      }
      if (currentState === 'BLOCKED') {
        return res.status(409).json({ error: 'Unblock this slot before creating a manual booking.' });
      }
      if (currentState === 'OWNER_BOOKED') {
        return res.status(409).json({ error: 'This slot is already booked offline.' });
      }

      const cleanName = String(customerName || '').trim();
      const cleanEmail = String(customerEmail || '').trim().toLowerCase();
      const cleanPhone = normalizeOfflinePhone(customerPhone);

      if (!cleanName) {
        return res.status(400).json({ error: 'Customer full name is required.' });
      }
      if (!cleanPhone) {
        return res.status(400).json({ error: 'Please enter a valid 10-digit Indian mobile number (+91).' });
      }
      if (!cleanEmail || !isValidOfflineEmail(cleanEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }

      // Resolve slot end datetime in Asia/Kolkata (+05:30), rolling midnight-crossing slots (e.g. 23:00 - 00:00) to next day
      const [startH = 0, startM = 0] = startTime.split(':').map(Number);
      const [endH = 0, endM = 0] = endTime.split(':').map(Number);
      const startMinutes = startH * 60 + startM;
      const endMinutes = endH * 60 + endM;
      const releaseAt = new Date(`${normalizedDate}T${endTime}:00+05:30`);
      if (endMinutes <= startMinutes && !Number.isNaN(releaseAt.getTime())) {
        releaseAt.setDate(releaseAt.getDate() + 1);
      }
      if (Number.isNaN(releaseAt.getTime()) || releaseAt.getTime() <= Date.now()) {
        return res.status(400).json({ error: 'Cannot create a manual booking for a past slot.' });
      }

      // Compute authoritative server-side slot price (override -> slotPrices -> pricePerHour)
      let resolvedPrice = Number(turf.pricePerHour || 0);
      try {
        if (turf.slotPrices) {
          const parsed = typeof turf.slotPrices === 'string' ? JSON.parse(turf.slotPrices) : turf.slotPrices;
          if (parsed && typeof parsed === 'object') {
            for (const [k, v] of Object.entries(parsed)) {
              if (normalizeSlotLabel(k) === normalizedSlot && Number.isFinite(Number(v))) {
                resolvedPrice = Number(v);
              }
            }
          }
        }
      } catch {
        // ignore invalid JSON
      }
      const override = await prisma.slotPriceOverride.findUnique({
        where: { turfId_date_slot: { turfId: turf.id, date: normalizedDate, slot: normalizedSlot } },
        select: { price: true },
      });
      if (override && Number.isFinite(Number(override.price))) {
        resolvedPrice = Number(override.price);
      }

      const activeOwnerBookedSlots = snapshot.ownerBookedSlots.filter((hold) => {
        return !(hold.date === normalizedDate && hold.slot === normalizedSlot);
      });
      activeOwnerBookedSlots.push({
        slot: normalizedSlot,
        date: normalizedDate,
        releaseAt: releaseAt.toISOString(),
      });

      const txResult = await prisma.$transaction(async (tx) => {
        const existing = await tx.booking.findUnique({
          where: {
            turfId_date_startTime_endTime: {
              turfId: turf.id,
              date: normalizedDate,
              startTime,
              endTime,
            },
          },
        });
        if (existing && existing.status !== 'CANCELLED') {
          throw new Error('SLOT_CONFLICT');
        }

        const booking = existing
          ? await tx.booking.update({
              where: { id: existing.id },
              data: {
                userId: null,
                status: 'CONFIRMED',
                transactionMode: 'OFFLINE',
                offlineCustomerName: cleanName,
                offlineCustomerPhone: cleanPhone,
                offlineCustomerEmail: cleanEmail,
                offlineAmount: resolvedPrice,
                originalAmount: resolvedPrice,
                createdByOwnerId: authUser.id,
                paymentOrderId: null,
                paymentId: null,
                paymentStatus: 'UNPAID',
                isBogo: false,
                bogoOfferId: null,
                freeSlot: null,
                discountAmount: 0,
                discountPercentage: 0,
                slotDiscountId: null,
              },
            })
          : await tx.booking.create({
              data: {
                userId: null,
                turfId: turf.id,
                date: normalizedDate,
                startTime,
                endTime,
                status: 'CONFIRMED',
                transactionMode: 'OFFLINE',
                offlineCustomerName: cleanName,
                offlineCustomerPhone: cleanPhone,
                offlineCustomerEmail: cleanEmail,
                offlineAmount: resolvedPrice,
                originalAmount: resolvedPrice,
                createdByOwnerId: authUser.id,
                paymentStatus: 'UNPAID',
              },
            });

        const updatedTurf = await tx.turf.update({
          where: { id: turf.id },
          data: { ownerBookedSlots: JSON.stringify(activeOwnerBookedSlots) },
        });

        return { booking, updatedTurf };
      });

      return res.json({
        ...txResult.updatedTurf,
        booking: txResult.booking,
        ownerBookedSlots: activeOwnerBookedSlots,
        slotStates: (await getTurfSlotSnapshot(prisma, turf.id, normalizedDate)).slotStates,
      });
    }

    // status === 'OPEN' -> Release owner-booked slot & cancel matching OFFLINE booking record
    const activeOwnerBookedSlots = snapshot.ownerBookedSlots.filter((hold) => {
      return !(hold.date === normalizedDate && hold.slot === normalizedSlot);
    });

    const savedTurf = await prisma.$transaction(async (tx) => {
      await tx.booking.updateMany({
        where: {
          turfId: turf.id,
          date: normalizedDate,
          startTime,
          endTime,
          transactionMode: 'OFFLINE',
          status: 'CONFIRMED',
        },
        data: { status: 'CANCELLED' },
      });

      return tx.turf.update({
        where: { id: turf.id },
        data: { ownerBookedSlots: JSON.stringify(activeOwnerBookedSlots) },
      });
    });

    res.json({
      ...savedTurf,
      ownerBookedSlots: activeOwnerBookedSlots,
      slotStates: (await getTurfSlotSnapshot(prisma, turf.id, normalizedDate)).slotStates,
    });
  } catch (error: any) {
    if (error?.message === 'SLOT_CONFLICT' || error?.code === 'P2002') {
      return res.status(409).json({ error: 'This slot was just booked. Please refresh and choose another slot.' });
    }
    console.error('Update owner booked slot error:', error);
    res.status(500).json({ error: 'Failed to update owner booked slot' });
  }
});

// Update turf status (for Super Admin)
router.put('/:id/status', authenticateToken, requireRole(['admin']), async (req: Request, res: Response): Promise<any> => {
  try {
    const { status } = req.body;
    if (!status || !['PENDING', 'APPROVED', 'REJECTED'].includes(status.toUpperCase())) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    
    const turf = await prisma.turf.update({
      where: { id: String(req.params.id) },
      data: { status: status.toUpperCase() }
    });
    res.json(turf);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update turf status' });
  }
});

// Delete turf (for Super Admin)
router.delete('/:id', authenticateToken, requireRole(['admin']), async (req: Request, res: Response): Promise<any> => {
  try {
    const turfId = String(req.params.id);

    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: { id: true }
    });

    if (!turf) {
      return res.status(404).json({ error: 'Turf not found' });
    }

    await prisma.$transaction([
      prisma.review.deleteMany({ where: { turfId } }),
      prisma.booking.deleteMany({ where: { turfId } }),
      prisma.turf.delete({ where: { id: turfId } }),
    ]);

    res.json({ success: true, message: 'Turf deleted successfully' });
  } catch (error) {
    console.error('Delete turf error:', error);
    res.status(500).json({ error: 'Failed to delete turf' });
  }
});

// Get turf reviews
router.get('/:id/reviews', async (req: Request, res: Response) => {
  try {
    const reviews = await prisma.review.findMany({
      where: { turfId: String(req.params.id) },
      include: { user: { select: { name: true } } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(reviews);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch reviews' });
  }
});

// Post a review
router.post('/:id/reviews', async (req: Request, res: Response): Promise<any> => {
  try {
    const { userId, rating, comment } = req.body;
    const turfId = String(req.params.id);

    // Check if user already reviewed
    const existing = await prisma.review.findUnique({
      where: {
        userId_turfId: { userId, turfId }
      }
    });

    if (existing) {
      return res.status(400).json({ error: 'You have already reviewed this turf.' });
    }

    const review = await prisma.review.create({
      data: { rating, comment, userId, turfId }
    });
    res.status(201).json(review);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create review' });
  }
});

export default router;
