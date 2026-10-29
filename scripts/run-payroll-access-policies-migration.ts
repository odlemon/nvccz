/** Idempotently creates Payroll-only roles, versions, and user assignments. */
import "dotenv/config"
import { PrismaClient } from "@prisma/client"
const prisma = new PrismaClient()
const checkOnly = process.argv.includes("--check")

async function count(sql: string, ...params: string[]) {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: bigint | number }>>(sql, ...params)
  return Number(rows[0]?.n ?? 0)
}
async function tableExists(table: string) {
  return (await count("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", table)) > 0
}
async function constraintExists(table: string, name: string) {
  return (await count("SELECT COUNT(*) AS n FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME=? AND CONSTRAINT_NAME=?", table, name)) > 0
}

async function main() {
  const tables = ["payroll_access_roles", "payroll_access_role_versions", "payroll_access_role_assignments"]
  if (checkOnly) {
    const missing = []
    for (const table of tables) if (!(await tableExists(table))) missing.push(table)
    const expectedConstraints = [
      ["payroll_access_role_versions", "payroll_access_role_versions_role_id_fkey"],
      ["payroll_access_roles", "payroll_access_roles_active_version_id_fkey"],
      ["payroll_access_roles", "payroll_access_roles_draft_version_id_fkey"],
      ["payroll_access_role_assignments", "payroll_access_role_assignments_user_id_fkey"],
      ["payroll_access_role_assignments", "payroll_access_role_assignments_role_id_fkey"],
    ] as const
    for (const [table, constraint] of expectedConstraints) if (!(await constraintExists(table, constraint))) missing.push(`${table}.${constraint}`)
    if (missing.length) throw new Error(`Missing Payroll access tables: ${missing.join(", ")}`)
    console.log("[ok] Payroll access policy tables and foreign keys exist")
    return
  }
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS payroll_access_roles (
    id VARCHAR(191) NOT NULL, name VARCHAR(100) NOT NULL, description VARCHAR(500) NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'draft', revision INTEGER NOT NULL DEFAULT 0,
    active_version_id VARCHAR(191) NULL, draft_version_id VARCHAR(191) NULL,
    created_by_id VARCHAR(191) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id), UNIQUE INDEX payroll_access_roles_name_key (name), UNIQUE INDEX payroll_access_roles_active_version_id_key (active_version_id), UNIQUE INDEX payroll_access_roles_draft_version_id_key (draft_version_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS payroll_access_role_versions (
    id VARCHAR(191) NOT NULL, role_id VARCHAR(191) NOT NULL, version INTEGER NOT NULL, permissions JSON NOT NULL,
    state VARCHAR(16) NOT NULL DEFAULT 'draft', created_by_id VARCHAR(191) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id), UNIQUE INDEX payroll_access_role_versions_role_id_version_key (role_id, version), INDEX payroll_access_role_versions_role_id_state_idx (role_id, state)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS payroll_access_role_assignments (
    id VARCHAR(191) NOT NULL, user_id VARCHAR(191) NOT NULL, role_id VARCHAR(191) NOT NULL, assigned_by_id VARCHAR(191) NOT NULL,
    revision INTEGER NOT NULL DEFAULT 0, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at DATETIME(3) NOT NULL,
    PRIMARY KEY (id), UNIQUE INDEX payroll_access_role_assignments_user_id_key (user_id), INDEX payroll_access_role_assignments_role_id_idx (role_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`)
  const fks: Array<[string, string, string]> = [
    ["payroll_access_role_versions", "payroll_access_role_versions_role_id_fkey", "FOREIGN KEY (role_id) REFERENCES payroll_access_roles(id) ON DELETE NO ACTION ON UPDATE NO ACTION"],
    ["payroll_access_roles", "payroll_access_roles_active_version_id_fkey", "FOREIGN KEY (active_version_id) REFERENCES payroll_access_role_versions(id) ON DELETE NO ACTION ON UPDATE NO ACTION"],
    ["payroll_access_roles", "payroll_access_roles_draft_version_id_fkey", "FOREIGN KEY (draft_version_id) REFERENCES payroll_access_role_versions(id) ON DELETE NO ACTION ON UPDATE NO ACTION"],
    ["payroll_access_role_assignments", "payroll_access_role_assignments_user_id_fkey", "FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION"],
    ["payroll_access_role_assignments", "payroll_access_role_assignments_role_id_fkey", "FOREIGN KEY (role_id) REFERENCES payroll_access_roles(id) ON DELETE CASCADE ON UPDATE NO ACTION"],
  ]
  for (const [table, name, definition] of fks) if (!(await constraintExists(table, name))) await prisma.$executeRawUnsafe(`ALTER TABLE \`${table}\` ADD CONSTRAINT \`${name}\` ${definition}`)
  for (const table of tables) if (!(await tableExists(table))) throw new Error(`Migration did not create ${table}`)
  console.log("[ok] Payroll access policy tables and foreign keys are ready")
}
main().catch((error) => { console.error("Payroll access policy migration failed:", error); process.exitCode = 1 }).finally(() => prisma.$disconnect())
