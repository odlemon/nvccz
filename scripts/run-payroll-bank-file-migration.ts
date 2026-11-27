// @ts-nocheck
/**
 * Payroll bank file tables (payroll_bank_files, payroll_bank_file_profile_rules).
 *
 * Guarded: only 127.0.0.1:3306, database arcus_dev (default) or arcus_uat (UAT_TARGET=uat).
 * Production is never targeted by this runner; apply scripts/sql/payroll_bank_files.sql there only after approval.
 * Idempotent (CREATE TABLE IF NOT EXISTS).
 *
 * Run: npx ts-node --transpile-only scripts/run-payroll-bank-file-migration.ts
 *      UAT_TARGET=uat npx ts-node --transpile-only scripts/run-payroll-bank-file-migration.ts
 */
import fs from "fs";
import path from "path";
import { prisma, assertArcusDev } from "./uat/uat-lib";

async function main() {
  await assertArcusDev("payroll-bank-file-migration");
  const sql = fs.readFileSync(path.resolve(__dirname, "sql", "payroll_bank_files.sql"), "utf8");
  const statements = sql.split(/;\s*$/m).map((s) => s.replace(/^--.*$/gm, "").trim()).filter(Boolean);
  for (const stmt of statements) await prisma.$executeRawUnsafe(stmt);
  // Additive column (PAY-FX-007): added only when missing, existing profiles default to USD.
  const hasCurrency = await prisma.$queryRawUnsafe(
    "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'payroll_bank_file_profile_rules' AND column_name = 'payment_currency'",
  );
  if (!Number(hasCurrency[0]?.n)) {
    await prisma.$executeRawUnsafe("ALTER TABLE payroll_bank_file_profile_rules ADD COLUMN payment_currency VARCHAR(3) NOT NULL DEFAULT 'USD' AFTER branch_code_length");
    console.log("added payroll_bank_file_profile_rules.payment_currency");
  }
  const rows = await prisma.$queryRawUnsafe(
    "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('payroll_bank_files','payroll_bank_file_profile_rules')",
  );
  console.log("tables present:", rows.map((r) => r.t).sort().join(", "));
}

main().catch((e) => { console.error("[payroll-bank-file-migration] FAILED:", e.message || e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
