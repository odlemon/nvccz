/**
 * Copies the legacy Portfolio Settings matrix into Role.permissions.
 *
 * Safe by default: without ALLOW_RBAC_MIGRATION=true it reports intended
 * changes only. It never removes an existing generic permission.
 */
import { prisma } from "../src/utils/database";

const pageMap: Record<string, string> = {
  dashboard: "dashboard",
  funds: "funds",
  "cash-accounts": "cash_accounts",
  "cash-overview": "cash_ledger",
  "cash-ledger": "cash_ledger",
  "cash-reservations": "reservations",
  "statement-imports": "statement_imports",
  reconciliations: "reconciliations",
  exceptions: "exceptions",
  "period-close": "period_close",
  "documents-vault": "documents",
  settings: "settings",
};

const asEntries = (raw: unknown) => Array.isArray(raw)
  ? raw.filter((entry: any) => entry?.name).map((entry: any) => ({ name: String(entry.name), value: entry.value === true }))
  : [];

async function main() {
  const dryRun = process.env.ALLOW_RBAC_MIGRATION !== "true";
  const roles = await prisma.role.findMany({ select: { id: true, name: true, permissions: true, portfolioSettingsPermissions: true } });
  const report: Array<{ role: string; grants: string[] }> = [];

  for (const role of roles) {
    const legacy = role.portfolioSettingsPermissions;
    if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) continue;
    const grants = new Set(asEntries(role.permissions).filter((entry) => entry.value).map((entry) => entry.name));
    const added: string[] = [];
    for (const [page, access] of Object.entries(legacy as Record<string, any>)) {
      const resource = pageMap[page];
      if (!resource) continue;
      if (access?.read === true) added.push(`portfolio.${resource}.view`);
      if (access?.write === true) added.push(`portfolio.${resource}.create`, `portfolio.${resource}.edit`);
    }
    const unique = [...new Set(added)].filter((grant) => !grants.has(grant));
    if (!unique.length) continue;
    report.push({ role: role.name, grants: unique });
    if (!dryRun) {
      await prisma.role.update({
        where: { id: role.id },
        data: { permissions: [...asEntries(role.permissions), ...unique.map((name) => ({ name, value: true }))] },
      });
    }
  }
  console.log(JSON.stringify({ dryRun, rolesChanged: report.length, report }, null, 2));
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
