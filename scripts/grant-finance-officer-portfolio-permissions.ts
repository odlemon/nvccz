/**
 * Grant Finance Officer the operational Portfolio cash workflow permissions.
 *
 * This is intentionally idempotent and scoped to the canonical Finance Officer
 * role. It does not grant approval, reopen, setup-admin, or other privileged
 * controls. Use --check to preview; omit it only for an explicitly authorized
 * local/UAT role update.
 */
// @ts-nocheck
import "dotenv/config";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const CHECK = process.argv.includes("--check") || process.argv.includes("--dry-run");

const OPERATIONAL_PORTFOLIO_PERMISSIONS = [
  "investments.read",
  "sp.cash.access",
  "sp.cash.accounts.view",
  "sp.cash.accounts.manage",
  "sp.cash.position.view",
  "sp.cash.reservations.request",
  "sp.cash.reservations.release",
  "sp.cash.ledger.view",
  "sp.cash.journals.create",
  "sp.cash.imports.upload",
  "sp.cash.imports.validate",
  "sp.cash.imports.commit",
  "sp.cash.reconciliation.view",
  "sp.cash.reconciliation.run",
  "sp.cash.reconciliation.match",
  "sp.cash.reconciliation.unmatch",
  "sp.cash.exceptions.view",
  "sp.cash.exceptions.assign",
  "sp.cash.exceptions.propose",
  "sp.cash.close.precheck",
  "sp.cash.gl.export",
  "sp.cash.statements.view",
  "sp.cash.statements.generate",
] as const;

async function main() {
  const role = await prisma.role.findFirst({ where: { name: "Finance Officer" } });
  if (!role) {
    console.log("[skip] Finance Officer role not found");
    return;
  }

  const existing = Array.isArray(role.permissions) ? role.permissions : [];
  const byName = new Map(existing.filter((p) => p && p.name).map((p) => [p.name, p]));
  const missing = OPERATIONAL_PORTFOLIO_PERMISSIONS.filter((name) => byName.get(name)?.value !== true);
  const next = [...existing];
  for (const name of missing) {
    const index = next.findIndex((p) => p?.name === name);
    const entry = { name, value: true };
    if (index >= 0) next[index] = entry;
    else next.push(entry);
  }

  console.log(`[${CHECK ? "would" : "plan"}] Finance Officer: ${missing.length} portfolio permission(s) to add`);
  for (const name of missing) console.log(`  + ${name}`);
  if (!CHECK && missing.length > 0) {
    await prisma.role.update({ where: { id: role.id }, data: { permissions: next as object[] } });
    console.log(`[ok] Finance Officer updated (${next.length} total permission entries)`);
  } else if (missing.length === 0) {
    console.log("[ok] Finance Officer already has the operational portfolio permissions");
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
