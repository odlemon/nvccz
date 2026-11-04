/**
 * Assign an existing role to one existing user.
 *
 * Safe by default: prints the proposed change and performs no write.
 * Apply explicitly with:
 *   ts-node scripts/assign-role.ts --email <user-email> --role-code MONITORING_EVALUATION --apply
 *
 * The operator must select the intended DATABASE_URL separately. Never pass secrets
 * in source control or logs. Verify the target environment before using --apply.
 */
import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { getRoleByCode } from "../src/config/hardcodedRoles";

const prisma = new PrismaClient();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const email = arg("--email")?.trim().toLowerCase();
  const roleCode = arg("--role-code")?.trim();
  const apply = process.argv.includes("--apply");

  if (!email || !roleCode) {
    throw new Error("Usage: --email <user-email> --role-code <role-code> [--apply]");
  }

  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, email: true, firstName: true, lastName: true, roleCode: true, role: { select: { name: true } } },
  });
  if (!user) throw new Error(`User not found: ${email}`);

  const definition = getRoleByCode(roleCode);
  const role = await prisma.role.findUnique({
    where: { name: definition?.name ?? roleCode },
    select: { id: true, name: true },
  });
  if (!role) throw new Error(`Role not found: ${roleCode}`);

  console.log(JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    user: { id: user.id, email: user.email, name: `${user.firstName} ${user.lastName}` },
    before: { roleCode: user.roleCode, roleName: user.role?.name ?? null },
    after: { roleCode, roleName: role.name },
  }, null, 2));

  if (!apply) return;
  if (process.env.ALLOW_ROLE_ASSIGNMENT_WRITE !== "true") {
    throw new Error("Refusing write: set ALLOW_ROLE_ASSIGNMENT_WRITE=true in the operator environment");
  }

  await prisma.user.update({ where: { id: user.id }, data: { roleId: role.id, roleCode } });
  console.log("Role assignment applied.");
}

main().catch((error) => {
  console.error(`[assign-role] FAILED: ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
