/**
 * VAT rate per currency (Accounting Settings > VAT rates). One row per currency; a currency without a row uses 15%.
 * Creates `accounting_currency_vat_rates` and seeds 15% for every active currency that has no row yet. Idempotent.
 * Run: npx ts-node scripts/run-accounting-currency-vat-migration.ts
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "crypto";

const prisma = new PrismaClient();

async function tableExists(name: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ c: bigint }>>(
    `SELECT COUNT(*) AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    name
  );
  return Number(rows[0]?.c ?? 0) > 0;
}

async function main() {
  if (!(await tableExists("accounting_currency_vat_rates"))) {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE \`accounting_currency_vat_rates\` (
        \`id\` VARCHAR(191) NOT NULL,
        \`currency_id\` VARCHAR(191) NOT NULL,
        \`rate_decimal\` DECIMAL(9,6) NOT NULL DEFAULT 0.150000,
        \`updated_by_id\` VARCHAR(191) NULL,
        \`created_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        \`updated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        PRIMARY KEY (\`id\`),
        UNIQUE INDEX \`accounting_currency_vat_rates_currency_key\` (\`currency_id\`),
        CONSTRAINT \`accounting_currency_vat_rates_currency_fk\`
          FOREIGN KEY (\`currency_id\`) REFERENCES \`currencies\`(\`id\`) ON DELETE CASCADE ON UPDATE CASCADE
      ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci
    `);
    console.log("created accounting_currency_vat_rates");
  } else {
    console.log("accounting_currency_vat_rates already exists");
  }
  const missing = await prisma.$queryRawUnsafe<Array<{ id: string; code: string }>>(
    `SELECT c.id, c.code FROM currencies c LEFT JOIN accounting_currency_vat_rates v ON v.currency_id = c.id WHERE c.isActive = 1 AND v.id IS NULL`
  );
  for (const c of missing) {
    await prisma.$executeRawUnsafe(`INSERT INTO accounting_currency_vat_rates (id, currency_id, rate_decimal) VALUES (?, ?, 0.15)`, randomUUID(), c.id);
    console.log(`seeded 15% for ${c.code}`);
  }
}

main()
  .catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
