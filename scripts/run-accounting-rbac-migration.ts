/**
 * Accounting role grants. Updates only the named Accounting permissions and
 * preserves every non-Accounting permission. Missing standard roles are
 * created once; custom roles and object-shaped portal policies are untouched.
 *
 * Local usage: npx ts-node --transpile-only -r dotenv/config scripts/run-accounting-rbac-migration.ts [--check]
 * Production preparation: use the reviewed manual SQL in scripts/sql/production-accounting-rbac.sql.
 */
// @ts-nocheck
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const CHECK = process.argv.includes("--check");

const K = {
  VIEW: "view_accounting", MANAGE: "manage_accounting", LV: "view_ledger", LP: "manage_ledger",
  REP: "view_financial_reports", REPM: "manage_financial_reports", BANK: "bank_reconciliation",
  PV: "accounting.period_lock.view", PM: "accounting.period_lock.manage", PA: "accounting.period_lock.audit_view",
  PO: "accounting.period_lock.override", TRV: "accounting.treasury.view", TRC: "accounting.treasury.create", TR: "accounting.treasury.manage", TRA: "accounting.treasury.approve",
  ACC: "accounting.access.manage", TV: "accounting.timesheets.view", TM: "accounting.timesheets.manage",
};
const MANAGED_ACCOUNTING = Object.values(K);
const ALL = MANAGED_ACCOUNTING.filter((key) => key !== K.TRC);
const CFO = ALL.filter((key) => key !== K.ACC);
const TIME_VIEW = [K.TV];
const TIME_MANAGER = [K.TV, K.TM];
const PREPARER = [K.VIEW, K.MANAGE, K.LV, K.REP, K.BANK, K.PV, K.TR, K.TV];
const FINANCE_MANAGER = [K.VIEW, K.MANAGE, K.LV, K.LP, K.REP, K.REPM, K.BANK, K.PV, K.PM, K.PA, K.TR, K.TRA, K.TV, K.TM];
// NVCCZ rule (2026-11): Finance Officer and Finance Assistant do everything in Accounting except approve and the Audit
// Trail. Approver keys (manage_ledger, treasury approve, period override) stay with Finance Manager / CFO, and the code
// refuses them to anyone else anyway (cfoModulePermissions ACCOUNTING_APPROVER_KEYS). Same set as
// NVCCZ_Training_Admin_Notes/accounting_roles_2026-11-29.sql.
const FINANCE_PREPARER_FULL = [K.VIEW, K.MANAGE, K.LV, K.REP, K.REPM, K.BANK, K.PV, K.PM, K.TRV, K.TRC, K.TR, K.TV];
const FINANCE_ASSISTANT = FINANCE_PREPARER_FULL;
const FINANCE_AUDITOR = [K.VIEW, K.LV, K.REP, K.PV, K.PA, K.TV];
const EXTERNAL_AUDITOR = [K.VIEW, K.LV, K.REP, K.PV, K.PA];
const PAYROLL_MANAGER = [K.VIEW, K.LV, K.TV, K.TM];
const ROLE_DEFINITIONS = [
  { name: "admin", code: "ADMIN", department: "Administration", description: "Platform administrator" },
  { name: "System Administrator", code: "SYSADMIN", department: "IT", description: "Platform administrator" },
  { name: "Super Admin", code: "SUPER_ADMIN", department: "Administration", description: "Platform super administrator" },
  { name: "Chief Financial Officer", code: "CFO", department: "Finance", description: "Chief financial officer" },
  { name: "Finance Manager", code: "FIN_MGR", department: "Finance", description: "Finance manager" },
  { name: "Accountant", code: "ACCOUNTANT", department: "Finance", description: "Accountant" },
  { name: "Finance Officer", code: "FIN_OFF", department: "Finance", description: "Finance officer" },
  { name: "Finance Assistant", code: "FIN_ASST", department: "Finance", description: "Finance assistant" },
  { name: "Internal Auditor", code: "INT_AUDITOR", department: "Finance", description: "Internal auditor" },
  { name: "External Auditor", code: "EXT_AUDITOR", department: "Finance", description: "External auditor" },
  { name: "CEO", code: "CEO", department: "Investments", description: "Chief executive officer" },
  { name: "Payroll Manager", code: "PAYROLL_MGR", department: "Human Resources", description: "Payroll manager" },
  { name: "Procurement Manager", code: "PROC_MGR", department: "Procurement", description: "Procurement manager" },
  { name: "Operations Manager", code: "OPS_MGR", department: "Operations", description: "Operations manager" },
  { name: "Operations Officer", code: "OPS_OFF", department: "Operations", description: "Operations officer" },
  { name: "Marketing Officer", code: "MKT_OFF", department: "Marketing", description: "Marketing officer" },
  { name: "Staff", code: "STAFF", department: "General", description: "General staff member" },
];

const norm = (value: unknown) => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
const ADMIN = new Set(["ADMIN", "ADMINISTRATOR", "SYSADMIN", "SYSTEM_ADMIN", "SYSTEM_ADMINISTRATOR", "SUPER_ADMIN", "SUPERADMIN"]);
const CFO_NAMES = new Set(["CFO", "CHIEF_FINANCIAL_OFFICER"]);
const FINANCE_MANAGER_NAMES = new Set(["FIN_MGR", "FINANCE_MANAGER"]);
const ACCOUNTANT_NAMES = new Set(["ACCOUNTANT"]);
const OFFICER_NAMES = new Set(["FIN_OFF", "FINANCE_OFFICER"]);
const ASSISTANT_NAMES = new Set(["FIN_ASST", "FINANCE_ASSISTANT"]);
const INTERNAL_AUDITOR_NAMES = new Set(["INT_AUDITOR", "INTERNAL_AUDITOR"]);
const EXTERNAL_AUDITOR_NAMES = new Set(["EXT_AUDITOR", "EXTERNAL_AUDITOR"]);
const PAYROLL_MANAGER_NAMES = new Set(["PAYROLL_MANAGER", "PAYROLL_MGR", "PAYROLL_ADMIN"]);
const PORTAL_ROLES = new Set(["APPLICANT", "INVESTEE", "LIMITED_PARTNER", "LP_VIEWER", "LP_INSTITUTIONAL_MANAGER", "BOARD_CHAIR", "BOARD_CHAIRMAN", "BOARD_MEMBER"]);

function roleTokens(role: any) {
  return new Set([norm(role.name), norm(role.code)]);
}

function grantsForRole(role: any): string[] {
  const tokens = roleTokens(role);
  const matches = (values: Set<string>) => [...tokens].some((token) => values.has(token));
  if (matches(ADMIN)) return ALL;
  if (matches(CFO_NAMES)) return CFO;
  if (tokens.has("CEO")) return ALL; // Explicit task override: CEO has all Accounting permissions.
  if (matches(FINANCE_MANAGER_NAMES)) return FINANCE_MANAGER;
  if (matches(OFFICER_NAMES)) return FINANCE_PREPARER_FULL;
  if (matches(ACCOUNTANT_NAMES)) return PREPARER;
  if (matches(ASSISTANT_NAMES)) return FINANCE_ASSISTANT;
  if (matches(INTERNAL_AUDITOR_NAMES)) return FINANCE_AUDITOR;
  if (matches(EXTERNAL_AUDITOR_NAMES)) return EXTERNAL_AUDITOR;
  if (matches(PAYROLL_MANAGER_NAMES)) return PAYROLL_MANAGER;
  if (tokens.has("FIN_MEM") || tokens.has("FINANCE_MEMBER")) return [K.VIEW, K.LV];
  if (tokens.has("CIO")) return [K.VIEW, K.REP];
  if (tokens.has("FORECAST_LOCK") || tokens.has("FP_A_VERSION_LOCK_AUTHORITY")) return [K.VIEW, K.REP, K.PV];
  if (tokens.has("MKT_OFF") || tokens.has("MARKETING_OFFICER") || [...tokens].some((t) => PORTAL_ROLES.has(t))) return [];

  // The Accounting guide does not assign general Accounting keys to other
  // Finance roles. Non-Finance internal staff receive timesheet access only;
  // managers can approve their team's weeks.
  if (String(role.department || "").trim().toUpperCase() === "FINANCE") return [];
  const manager = [...tokens].some((token) => token.endsWith("_MGR") || token.endsWith("_MANAGER")) || /\bmanager\b/i.test(role.name || "");
  return manager ? TIME_MANAGER : TIME_VIEW;
}

function roleExists(role: any, definitions: any[]) {
  const name = norm(role.name), code = norm(role.code);
  return definitions.some((definition) => name === norm(definition.name) || code === norm(definition.code));
}

async function ensureRoles() {
  let roles = await prisma.role.findMany({ orderBy: { name: "asc" } });
  const existingNames = new Set(roles.map((role) => norm(role.name)));
  const existingCodes = new Set(roles.map((role) => norm(role.code)));
  let created = 0;
  for (const definition of ROLE_DEFINITIONS) {
    if (existingNames.has(norm(definition.name)) || existingCodes.has(norm(definition.code))) continue;
    console.log(`[${CHECK ? "would create" : "create"}] ${definition.name} (${definition.code})`);
    if (!CHECK) {
      await prisma.role.create({ data: { ...definition, level: 1, permissions: [] } });
      created += 1;
      existingNames.add(norm(definition.name));
      existingCodes.add(norm(definition.code));
    }
  }
  if (!CHECK && created) roles = await prisma.role.findMany({ orderBy: { name: "asc" } });
  return { roles, created };
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required; this script only runs against a local development database.");
  const host = new URL(databaseUrl).hostname.toLowerCase();
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new Error(`Refusing non-local database host '${host}'. Use the separately reviewed manual SQL for production preparation.`);
  }

  const { roles, created } = await ensureRoles();
  let changed = 0;
  let skipped = 0;
  for (const role of roles) {
    if (role.permissions != null && !Array.isArray(role.permissions)) { skipped += 1; continue; }
    if (String(role.description || "").startsWith("Custom performance role")) { skipped += 1; continue; }
    const before = Array.isArray(role.permissions) ? role.permissions.filter((entry) => entry && typeof entry === "object" && entry.name) : [];
    const desired = grantsForRole(role);
    const next = before.filter((entry) => !MANAGED_ACCOUNTING.includes(entry.name));
    for (const key of desired) next.push({ name: key, value: true });
    const currentManaged = before.filter((entry) => MANAGED_ACCOUNTING.includes(entry.name)).map((entry) => ({ name: entry.name, value: entry.value === true })).sort((a, b) => a.name.localeCompare(b.name));
    const targetManaged = desired.map((name) => ({ name, value: true })).sort((a, b) => a.name.localeCompare(b.name));
    if (JSON.stringify(currentManaged) === JSON.stringify(targetManaged)) continue;
    console.log(`[${CHECK ? "would update" : "update"}] ${role.name}: ${targetManaged.map((entry) => entry.name).join(", ") || "no Accounting grants"}`);
    changed += 1;
    if (!CHECK) await prisma.role.update({ where: { id: role.id }, data: { permissions: next } });
  }
  console.log(`\n[acct-rbac] ${CHECK ? "would create" : "created"} ${created} role(s); ${CHECK ? "would update" : "updated"} ${changed} role(s); skipped ${skipped} custom/portal role(s).`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
