import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import http from 'http';
import { Server } from 'socket.io';
import rateLimit from 'express-rate-limit';
import { prisma } from './lib/prisma';
import bookingController from './controllers/bookingController';
import paymentController from './controllers/paymentController';
import turfController from './controllers/turfController';
import authController from './controllers/authController';
import bogoController from './controllers/bogoController';
import tournamentController from './controllers/tournamentController';
import slotDiscountController from './controllers/slotDiscountController';
import accessRequestController from './controllers/accessRequestController';

const app = express();

const formatMonthKey = (date: Date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
};

const formatMonthLabel = (date: Date) =>
  date.toLocaleString('en-US', { month: 'short' });

const buildMonthSeries = (months = 6) => {
  const series: Array<{ key: string; name: string; revenue: number; bookings: number }> = [];
  const now = new Date();

  for (let offset = months - 1; offset >= 0; offset -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    series.push({
      key: formatMonthKey(date),
      name: formatMonthLabel(date),
      revenue: 0,
      bookings: 0,
    });
  }

  return series;
};

const parseSlotPrices = (value: unknown): Record<string, number> => {
  if (!value) return {};

  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

    return Object.entries(parsed).reduce<Record<string, number>>((acc, [slot, price]) => {
      const amount = Number(price);
      if (Number.isFinite(amount)) {
        acc[slot] = amount;
      }
      return acc;
    }, {});
  } catch {
    return {};
  }
};

const normalizeSlotLabel = (slot: string) =>
  slot.replace(/\s*[-\u2013\u2014]\s*/, ' - ').trim();

const calculateBookingRevenue = (booking: {
  startTime: string;
  endTime: string;
  turf: { pricePerHour: number; slotPrices: string | null };
}) => {
  const slotLabel = normalizeSlotLabel(`${booking.startTime} - ${booking.endTime}`);
  const slotPrices = parseSlotPrices(booking.turf.slotPrices);
  const slotPrice = slotPrices[slotLabel];

  if (Number.isFinite(slotPrice)) {
    return slotPrice;
  }

  return Number(booking.turf.pricePerHour || 0);
};

const defaultDevOrigins = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://localhost:5175',
  'http://127.0.0.1:5175',
];

const defaultProdOrigins = [
  'https://kicko-user.vercel.app',
  'https://kicko-turf-owner.vercel.app',
  'https://kicko-admin.vercel.app',
];

const configuredCorsOrigins = [
  process.env.CORS_ORIGINS || '',
  process.env.FRONTEND_URL || '',
  process.env.OWNER_URL || '',
  process.env.ADMIN_URL || '',
]
  .join(',')
  .split(',')
  .map((origin) => origin.trim().replace(/\/$/, ''))
  .filter(Boolean);

const allowedOrigins = new Set([
  ...defaultDevOrigins,
  ...defaultProdOrigins,
  ...configuredCorsOrigins,
]);

const corsOptions: cors.CorsOptions = {
  origin: (origin, callback) => {
    const normalizedOrigin = origin ? origin.replace(/\/$/, '') : '';
    if (!normalizedOrigin || allowedOrigins.has(normalizedOrigin) || configuredCorsOrigins.includes('*')) {
      callback(null, true);
      return;
    }
    if (process.env.NODE_ENV !== 'production') {
      callback(null, true);
      return;
    }
    console.warn(`[CORS] Rejected origin: ${normalizedOrigin}`);
    callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));

// Setup Rate Limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS',
});
// Apply rate limiting middleware to all requests
app.use(limiter);

// Setup WebSockets Server
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
  },
});

io.on('connection', (socket) => {
  console.log('A user connected via WebSocket:', socket.id);
  socket.on('disconnect', () => {
    console.log('User disconnected:', socket.id);
  });
});

app.use(express.json({ limit: '1mb' }));
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ success: false, error: 'Invalid JSON request body' });
  }
  next(err);
});
const isServerless = Boolean(process.env.VERCEL);
const uploadsStaticDir = isServerless
  ? path.join('/tmp', 'uploads')
  : path.join(__dirname, '../uploads');

app.use(
  '/uploads',
  express.static(uploadsStaticDir, {
    maxAge: '7d',
    etag: true,
  })
);

// Basic health check
app.get('/', (req, res) => {
  res.send('Kicko Backend is running!');
});

// Lightweight liveness check (no DB query — safe for Render health checks)
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// Readiness check (bounded DB connectivity check)
app.get('/ready', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.status(200).json({
      status: 'ready',
      database: 'connected',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[Readiness] Database check failed:', (error as any)?.code || (error as any)?.name || 'UNKNOWN');
    res.status(503).json({
      status: 'unavailable',
      database: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }
});

app.get('/api/health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    res.json({
      status: 'ok',
      database: 'connected',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Health check database error:', error);
    res.status(503).json({
      status: 'error',
      database: 'disconnected',
      timestamp: new Date().toISOString(),
    });
  }
});

app.get('/api/admin/dashboard-metrics', async (req, res) => {
  try {
    const months = buildMonthSeries(6);
    const bookings = await prisma.booking.findMany({
      where: { status: 'CONFIRMED' },
      select: {
        createdAt: true,
        startTime: true,
        endTime: true,
        turf: {
          select: {
            pricePerHour: true,
            slotPrices: true
          }
        }
      }
    });

    for (const booking of bookings) {
      const bookingDate = new Date(booking.createdAt);
      const monthKey = formatMonthKey(bookingDate);
      const monthBucket = months.find((item) => item.key === monthKey);
      if (!monthBucket) continue;

      monthBucket.bookings += 1;
      monthBucket.revenue += calculateBookingRevenue(booking);
    }

    const [activeUsers, approvedTurfs] = await Promise.all([
      prisma.user.count(),
      prisma.turf.count({ where: { status: 'APPROVED' } })
    ]);

    res.json({
      revenueData: months.map(({ name, revenue }) => ({
        name,
        revenue: Math.round(revenue)
      })),
      bookingData: months.map(({ name, bookings }) => ({
        name,
        bookings
      })),
      summary: {
        activeUsers,
        approvedTurfs,
        pendingSettlements: 0,
        refundRatio: '0.0%'
      }
    });
  } catch (error) {
    console.error('Dashboard metrics error:', error);
    res.status(500).json({ error: 'Failed to fetch dashboard metrics' });
  }
});

// Routes
app.use('/api/bookings', bookingController);
app.use('/api/payments', paymentController);
app.use('/api/turfs', turfController);
app.use('/api/auth', authController);
app.use('/api/bogo-offers', bogoController);
app.use('/api/tournaments', tournamentController);
app.use('/api/slot-discounts', slotDiscountController);
app.use('/api/access-requests', accessRequestController);

app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Unhandled backend error:', err);
  if (res.headersSent) return;
  res.status(err?.status || 500).json({
    error: err?.message || 'Internal server error',
  });
});

const PORT = process.env.PORT || 5000;

const ensureDatabaseSchema = async () => {
  try {
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Booking"
      ADD COLUMN IF NOT EXISTS "isBogo" BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "bogoOfferId" TEXT,
      ADD COLUMN IF NOT EXISTS "freeSlot" TEXT,
      ADD COLUMN IF NOT EXISTS "discountAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "discountPercentage" DOUBLE PRECISION NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS "slotDiscountId" TEXT,
      ADD COLUMN IF NOT EXISTS "originalAmount" DOUBLE PRECISION;
    `);
    await prisma.$executeRawUnsafe(`
      ALTER TABLE "Turf"
      ADD COLUMN IF NOT EXISTS "heroBackgroundImageUrl" TEXT,
      ADD COLUMN IF NOT EXISTS "heroBackgroundImagePublicId" TEXT,
      ADD COLUMN IF NOT EXISTS "heroBackgroundUpdatedAt" TIMESTAMP(3),
      ADD COLUMN IF NOT EXISTS "turfCardImageUrl" TEXT,
      ADD COLUMN IF NOT EXISTS "turfCardImagePublicId" TEXT,
      ADD COLUMN IF NOT EXISTS "turfCardUpdatedAt" TIMESTAMP(3);
    `);
    await prisma.$executeRawUnsafe(`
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
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "AccessRequest_ownerId_turfId_status_idx" ON "AccessRequest"("ownerId", "turfId", "status");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE INDEX IF NOT EXISTS "AccessRequest_status_createdAt_idx" ON "AccessRequest"("status", "createdAt");
    `);
    await prisma.$executeRawUnsafe(`
      CREATE UNIQUE INDEX IF NOT EXISTS "AccessRequest_ownerId_turfId_pending_key" ON "AccessRequest"("ownerId", "turfId") WHERE "status" = 'PENDING';
    `);
  } catch (error) {
    console.warn('Database schema self-check skipped or failed:', error);
  }
};

if (!isServerless) {
  ensureDatabaseSchema().finally(() => {
    server.listen(Number(PORT), '0.0.0.0', () => {
      console.log(`Server is running on port ${PORT} (env=${process.env.NODE_ENV || 'development'})`);
    });
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}. Closing server gracefully...`);
    server.close(async () => {
      try {
        await prisma.$disconnect();
      } finally {
        process.exit(0);
      }
    });
  };

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

process.on('unhandledRejection', (reason) => {
  console.error('[Process] Unhandled promise rejection:', reason instanceof Error ? reason.message : reason);
});
process.on('uncaughtException', (error) => {
  console.error('[Process] Uncaught exception:', error.message);
  if (!isServerless) {
    process.exit(1);
  }
});

export { app };
export default app;




