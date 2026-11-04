/**
 * Adds the optional Document Vault link to employee expenses using direct SQL.
 * Idempotent: each column, index, and foreign key is checked independently.
 * Requires accounting_documents and expenses, created by their own migrations.
 * Run: npm run db:migrate:accounting-expense-attachments
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const table = "accounting_documents";
const column = "expense_id";
const index = "accounting_documents_expense_idx";
const foreignKey = "accounting_documents_expense_id_fkey";
const checkOnly = process.argv.includes("--check");

async function exists(sql: string, ...values: unknown[]): Promise<boolean> {
  const rows = await db.$queryRawUnsafe<Array<{ count: bigint | number }>>(sql, ...values);
  return Number(rows[0]?.count ?? 0) > 0;
}

async function main() {
  const [documentsTable, expensesTable] = await Promise.all([
    exists("SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", table),
    exists("SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", "expenses"),
  ]);
  if (!documentsTable || !expensesTable) {
    throw new Error("Prerequisite table is missing. Run the Accounting Document Vault and Expenses SQL migrations first.");
  }

  const [columnExists, indexExists, foreignKeyExists] = await Promise.all([
    exists("SELECT COUNT(*) AS count FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?", table, column),
    exists("SELECT COUNT(*) AS count FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?", table, index),
    exists("SELECT COUNT(*) AS count FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'", table, foreignKey),
  ]);
  if (checkOnly) {
    const missing = [!columnExists && `${table}.${column}`, !indexExists && index, !foreignKeyExists && foreignKey].filter(Boolean);
    if (missing.length) throw new Error(`Missing Accounting expense attachment schema: ${missing.join(", ")}`);
    console.log("[ok] Accounting expense attachment column, index, and foreign key exist");
    return;
  }

  if (!columnExists) {
    await db.$executeRawUnsafe("ALTER TABLE `accounting_documents` ADD COLUMN `expense_id` VARCHAR(191) NULL");
    console.log("[ok] added accounting_documents.expense_id");
  } else console.log("[skip] accounting_documents.expense_id exists");

  if (!indexExists) {
    await db.$executeRawUnsafe("ALTER TABLE `accounting_documents` ADD INDEX `accounting_documents_expense_idx` (`expense_id`)");
    console.log("[ok] added accounting_documents_expense_idx");
  } else console.log("[skip] accounting_documents_expense_idx exists");

  if (!foreignKeyExists) {
    await db.$executeRawUnsafe("ALTER TABLE `accounting_documents` ADD CONSTRAINT `accounting_documents_expense_id_fkey` FOREIGN KEY (`expense_id`) REFERENCES `expenses` (`id`) ON DELETE CASCADE ON UPDATE CASCADE");
    console.log("[ok] added accounting_documents_expense_id_fkey");
  } else console.log("[skip] accounting_documents_expense_id_fkey exists");

  console.log("Accounting expense attachment SQL migration complete.");
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
