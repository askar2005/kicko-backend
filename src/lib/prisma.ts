import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

if (!process.env.DATABASE_URL) {
  console.error('[Prisma] DATABASE_URL is missing from environment variables.');
}

declare global {
  // eslint-disable-next-line no-var
  var __kickoPrisma: PrismaClient | undefined;
}

export const prisma =
  globalThis.__kickoPrisma ||
  new PrismaClient({
    log: ['error', 'warn'],
  });

if (process.env.NODE_ENV !== 'production') {
  globalThis.__kickoPrisma = prisma;
}

export default prisma;
