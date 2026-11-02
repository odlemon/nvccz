const fs = require("node:fs");
const path = require("node:path");
const mysql = require("mysql2/promise");
require("dotenv").config();
const frontendEnv = path.resolve(__dirname, "../../../nvccz-new/.env.local");
const frontendFallbackEnv = path.resolve(__dirname, "../../../nvccz-new/.env");
if (!process.env.DATABASE_URL) require("dotenv").config({ path: frontendEnv });
if (!process.env.DATABASE_URL) require("dotenv").config({ path: frontendFallbackEnv });
if (!process.env.DATABASE_URL) require("dotenv").config({ path: path.resolve(__dirname, "../../../nvccz/.env") });

async function main() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not configured for this shell.");
  const url = new URL(raw);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname) || database !== "arcus_dev") {
    throw new Error(`Refusing review schema change: expected local arcus_dev, received host=${url.hostname} database=${database || "(empty)"}.`);
  }
  const db = await mysql.createConnection({
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
    multipleStatements: true,
  });
  try {
    const [tables] = await db.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('performance_reviews','users','performance_review_nominations') ORDER BY TABLE_NAME");
    const tableNames = new Set(tables.map((r) => r.TABLE_NAME));
    if (!tableNames.has("performance_reviews") || !tableNames.has("users")) throw new Error("Expected Performance Review and User tables are missing; no changes were applied.");
    const [existing] = await db.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='performance_reviews' AND COLUMN_NAME IN ('reviewMeetingAt','employeeSignedOffAt','managerSignedOffAt')");
    const columns = new Set(existing.map((r) => r.COLUMN_NAME));
    console.log(JSON.stringify({ database, existingColumns: [...columns], nominationTableExists: tableNames.has("performance_review_nominations"), mode: process.argv.includes("--check") ? "check-only" : "apply" }));
    if (process.argv.includes("--check")) return;
    if (!columns.has("reviewMeetingAt")) await db.query("ALTER TABLE `performance_reviews` ADD COLUMN `reviewMeetingAt` DATETIME(3) NULL");
    if (!columns.has("employeeSignedOffAt")) await db.query("ALTER TABLE `performance_reviews` ADD COLUMN `employeeSignedOffAt` DATETIME(3) NULL");
    if (!columns.has("managerSignedOffAt")) await db.query("ALTER TABLE `performance_reviews` ADD COLUMN `managerSignedOffAt` DATETIME(3) NULL");
    if (!tableNames.has("performance_review_nominations")) {
      const sql = fs.readFileSync(path.join(__dirname, "sql", "performance_review_workflow.sql"), "utf8");
      const tableSql = sql.slice(sql.indexOf("CREATE TABLE"));
      await db.query(tableSql);
    }
    const [after] = await db.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='performance_reviews' AND COLUMN_NAME IN ('reviewMeetingAt','employeeSignedOffAt','managerSignedOffAt') ORDER BY COLUMN_NAME");
    const [nomination] = await db.query("SELECT COUNT(*) AS rowCount FROM `performance_review_nominations`");
    console.log(JSON.stringify({ migratedColumns: after.map((r) => r.COLUMN_NAME), nominationRowsPreserved: Number(nomination[0].rowCount) }));
  } finally {
    await db.end();
  }
}

main().catch((error) => { console.error(error.message || error); process.exitCode = 1; });
