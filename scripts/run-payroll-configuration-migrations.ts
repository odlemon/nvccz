import "dotenv/config"
import { PrismaClient } from "@prisma/client"

const prisma = new PrismaClient()
const checkOnly = process.argv.includes("--check")

async function count(sql: string, ...params: string[]) {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint | number }>>(sql, ...params)
  return Number(rows[0]?.n ?? 0)
}

async function tableExists(table: string) {
  return (await count(
    "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
    table,
  )) > 0
}

async function columnExists(table: string, column: string) {
  return (await count(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?",
    table,
    column,
  )) > 0
}

async function constraintExists(table: string, name: string) {
  return (await count(
    "SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=?",
    table,
    name,
  )) > 0
}

async function ensureColumn(table: string, column: string, definition: string) {
  if (!(await columnExists(table, column))) {
    await prisma.$executeRawUnsafe(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`)
  }
}

async function main() {
  const payGroupsExist = await tableExists("payroll_pay_groups")
  const allowanceTypesExist = await tableExists("allowance_types")
  const deductionTypesExist = await tableExists("deduction_types")
  if (!payGroupsExist || !allowanceTypesExist || !deductionTypesExist) {
    throw new Error("Required Payroll configuration tables are missing; deploy the matching Payroll schema baseline first.")
  }

  if (checkOnly) {
    const missing: string[] = []
    if (!(await tableExists("payroll_pay_group_currencies"))) missing.push("payroll_pay_group_currencies")
    if (!(await constraintExists("payroll_pay_group_currencies", "payroll_pay_group_currencies_pay_group_id_fkey"))) {
      missing.push("payroll_pay_group_currencies.payroll_pay_group_currencies_pay_group_id_fkey")
    }
    for (const [table, column] of [
      ["allowance_types", "gl_account_id"],
      ["deduction_types", "gl_account_id"],
      ["allowance_types", "calculation_method"],
      ["allowance_types", "calculation_rate"],
    ]) {
      if (!(await columnExists(table, column))) missing.push(`${table}.${column}`)
    }
    if (await tableExists("payroll_pay_group_currencies")) {
      const unbackfilled = await count(`SELECT COUNT(*) AS n FROM payroll_pay_groups pg
        LEFT JOIN payroll_pay_group_currencies pgc ON pgc.pay_group_id = pg.id AND pgc.currency_code = pg.currency_code
        WHERE pg.currency_code IS NOT NULL AND pg.currency_code <> '' AND pgc.id IS NULL`)
      if (unbackfilled > 0) missing.push(`${unbackfilled} legacy pay-group currencies not backfilled`)
    }
    if (missing.length) throw new Error(`Missing Payroll configuration schema: ${missing.join(", ")}`)
    console.log("[ok] Payroll configuration tables, columns, foreign key, and legacy currency backfill are ready")
    return
  }

  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS payroll_pay_group_currencies (
    id VARCHAR(191) NOT NULL,
    pay_group_id VARCHAR(191) NOT NULL,
    currency_code VARCHAR(8) NOT NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE INDEX payroll_pay_group_currencies_pay_group_id_currency_code_key (pay_group_id, currency_code),
    INDEX payroll_pay_group_currencies_currency_code_idx (currency_code),
    CONSTRAINT payroll_pay_group_currencies_pay_group_id_fkey FOREIGN KEY (pay_group_id) REFERENCES payroll_pay_groups(id) ON DELETE CASCADE ON UPDATE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
  if (!(await constraintExists("payroll_pay_group_currencies", "payroll_pay_group_currencies_pay_group_id_fkey"))) {
    await prisma.$executeRawUnsafe(`ALTER TABLE payroll_pay_group_currencies
      ADD CONSTRAINT payroll_pay_group_currencies_pay_group_id_fkey
      FOREIGN KEY (pay_group_id) REFERENCES payroll_pay_groups(id) ON DELETE CASCADE ON UPDATE CASCADE`)
  }

  await ensureColumn("allowance_types", "gl_account_id", "VARCHAR(191) NULL")
  await ensureColumn("deduction_types", "gl_account_id", "VARCHAR(191) NULL")
  await ensureColumn("allowance_types", "calculation_method", "VARCHAR(24) NOT NULL DEFAULT 'FIXED'")
  await ensureColumn("allowance_types", "calculation_rate", "DECIMAL(8,4) NULL")

  await prisma.$executeRawUnsafe(`INSERT IGNORE INTO payroll_pay_group_currencies (id, pay_group_id, currency_code)
    SELECT CONCAT('LEGACY-', id), id, currency_code FROM payroll_pay_groups
    WHERE currency_code IS NOT NULL AND currency_code <> ''`)

  const missing: string[] = []
  if (!(await tableExists("payroll_pay_group_currencies"))) missing.push("payroll_pay_group_currencies")
  for (const [table, column] of [
    ["allowance_types", "gl_account_id"],
    ["deduction_types", "gl_account_id"],
    ["allowance_types", "calculation_method"],
    ["allowance_types", "calculation_rate"],
  ]) {
    if (!(await columnExists(table, column))) missing.push(`${table}.${column}`)
  }
  if (missing.length) throw new Error(`Payroll configuration migration is incomplete: ${missing.join(", ")}`)
  console.log("[ok] Payroll configuration schema is ready; legacy pay-group currencies were backfilled")
}

main()
  .catch((error) => {
    console.error("Payroll configuration migration failed:", error)
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
