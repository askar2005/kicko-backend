import 'dotenv/config';
import bcrypt from 'bcrypt';
import { PrismaClient } from '@prisma/client';

/**
 * Secure one-time provisioning script for the dedicated ANT Turf owner account.
 *
 * Usage:
 *   npx ts-node scripts/provision-ant-owner.ts \
 *     --name "Owner Name" \
 *     --email "owner@example.com" \
 *     --password "<secure-password>" \
 *     --turfId "a51a6002-efb0-4573-9a6b-977103a51eeb" \
 *     --confirm
 */
const parseArgs = (argv: string[]) => {
  const args: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i++;
    }
  }
  return args;
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const name = String(args.name || '').trim();
  const email = String(args.email || '').trim().toLowerCase();
  const password = String(args.password || '');
  const phone = args.phone ? String(args.phone).trim() : null;
  const turfId = String(args.turfId || '').trim();
  const confirmed = Boolean(args.confirm);

  if (!email || !password || !turfId) {
    console.error(
      'Missing required arguments. Provide --email, --password, --turfId, and --confirm.'
    );
    process.exit(1);
  }

  if (password.length < 6) {
    console.error('Password must be at least 6 characters long.');
    process.exit(1);
  }

  if (!confirmed) {
    console.error(
      'Explicit confirmation required: re-run with --confirm to update owner credentials and turf association.'
    );
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    const turf = await prisma.turf.findUnique({
      where: { id: turfId },
      select: { id: true, name: true, ownerId: true },
    });

    if (!turf) {
      console.error(`Turf with ID "${turfId}" was not found.`);
      process.exit(1);
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const existingOwner = await prisma.turfOwner.findUnique({
      where: { email },
      select: { id: true, name: true, email: true },
    });

    let ownerId: string;
    if (existingOwner) {
      const updatedOwner = await prisma.turfOwner.update({
        where: { id: existingOwner.id },
        data: {
          ...(name ? { name } : {}),
          ...(phone ? { phone } : {}),
          password: hashedPassword,
        },
        select: { id: true, name: true, email: true },
      });
      ownerId = updatedOwner.id;
      console.log(`Updated existing TurfOwner: ${updatedOwner.email} (${updatedOwner.id})`);
    } else {
      const createdOwner = await prisma.turfOwner.create({
        data: {
          name: name || `${turf.name} Owner`,
          email,
          phone,
          password: hashedPassword,
        },
        select: { id: true, name: true, email: true },
      });
      ownerId = createdOwner.id;
      console.log(`Created new TurfOwner: ${createdOwner.email} (${createdOwner.id})`);
    }

    if (turf.ownerId !== ownerId) {
      await prisma.turf.update({
        where: { id: turf.id },
        data: { ownerId },
      });
      console.log(`Associated Turf "${turf.name}" (${turf.id}) with ownerId ${ownerId}.`);
    } else {
      console.log(`Turf "${turf.name}" (${turf.id}) is already associated with ownerId ${ownerId}.`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Provisioning failed:', err);
  process.exit(1);
});
