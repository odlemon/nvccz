const fs = require("node:fs");
const path = require("node:path");
const mysql = require("mysql2/promise");
require("dotenv").config();

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not configured for this shell.");
  const parsed = new URL(url);
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (!/[.]?(localhost|127\.0\.0\.1)$/i.test(parsed.hostname) || database !== "arcus_dev") {
    throw new Error(`Refusing migration: expected local arcus_dev, received host=${parsed.hostname} database=${database || "(empty)"}.`);
  }
  const connection = await mysql.createConnection({
    host: parsed.hostname,
    port: Number(parsed.port || 3306),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    database,
    multipleStatements: true,
  });
  try {
    const [before] = await connection.query(
      "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = 'timesheet_entries' AND COLUMN_NAME = 'entry_source') OR (TABLE_NAME = 'timesheet_audit_events')) ORDER BY TABLE_NAME, COLUMN_NAME"
    );
    console.log("Pre-migration schema:", JSON.stringify(before));
    if (process.argv.includes("--check")) return;
    const sql = fs.readFileSync(path.join(__dirname, "sql", "timesheets_audit_source_policy.sql"), "utf8");
    await connection.query(sql);
    const [after] = await connection.query(
      "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = 'timesheet_entries' AND COLUMN_NAME = 'entry_source') OR TABLE_NAME = 'timesheet_audit_events') ORDER BY TABLE_NAME, COLUMN_NAME"
    );
    console.log("Post-migration schema:", JSON.stringify(after));
    console.log("Timesheets migration applied to local arcus_dev.");
  } finally {
    await connection.end();
  }
}

main().catch((error) => {
  console.error(error.message || error);
  process.exitCode = 1;
});
