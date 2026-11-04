import "dotenv/config"
import { PrismaClient } from "@prisma/client"

const prisma = new PrismaClient()
const checkOnly = process.argv.includes("--check")

async function main() {
  const rows = await prisma.$queryRawUnsafe<Array<{ count: bigint | number }>>(
    `SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'payroll_report_runs'`,
  )
  if (Number(rows[0]?.count || 0) > 0) {
    const foreignKeys = await prisma.$queryRawUnsafe<Array<{ count: bigint | number }>>(
      `SELECT COUNT(*) AS count FROM information_schema.table_constraints WHERE constraint_schema = DATABASE() AND table_name = 'payroll_report_runs' AND constraint_name = 'payroll_report_runs_generated_by_id_fkey'`,
    )
    if (Number(foreignKeys[0]?.count || 0) === 0) throw new Error("payroll_report_runs is missing its generated_by_id foreign key")
    console.log("[ok] payroll_report_runs and its generated_by_id foreign key exist")
    return
  }
  if (checkOnly) throw new Error("Missing Payroll reports table: payroll_report_runs")
  await prisma.$executeRawUnsafe(`
    CREATE TABLE \`payroll_report_runs\` (
      \`id\` VARCHAR(191) NOT NULL,
      \`report_type\` VARCHAR(48) NOT NULL,
      \`report_name\` VARCHAR(191) NOT NULL,
      \`period_start\` DATE NOT NULL,
      \`period_end\` DATE NOT NULL,
      \`currency_code\` VARCHAR(8) NULL,
      \`filters\` JSON NOT NULL,
      \`columns\` JSON NOT NULL,
      \`rows\` JSON NOT NULL,
      \`generated_by_id\` VARCHAR(191) NOT NULL,
      \`generated_at\` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (\`id\`),
      KEY \`payroll_report_runs_generated_by_id_generated_at_idx\` (\`generated_by_id\`, \`generated_at\`),
      KEY \`payroll_report_runs_report_type_period_start_period_end_idx\` (\`report_type\`, \`period_start\`, \`period_end\`),
      CONSTRAINT \`payroll_report_runs_generated_by_id_fkey\` FOREIGN KEY (\`generated_by_id\`) REFERENCES \`users\` (\`id\`) ON DELETE RESTRICT ON UPDATE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `)
  console.log("[ok] payroll_report_runs created; no rows seeded")
}

main().catch((error) => { console.error(error); process.exitCode = 1 }).finally(() => prisma.$disconnect())
