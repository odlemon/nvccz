/**
 * Reset the documented local synthetic admin account.
 * Requires UAT_TEST_PASSWORD and refuses non-development databases.
 */
// @ts-nocheck
import "dotenv/config";
import bcrypt from "bcrypt";
import { PrismaClient } from "@prisma/client";
import { assertDevDatabase } from "./lib/assert-dev-database";

const prisma = new PrismaClient() as any;
const email = "admin@nts.com";
const password = process.env.UAT_TEST_PASSWORD;

async function main() {
  if (!password) throw new Error("UAT_TEST_PASSWORD is required");
  await assertDevDatabase(prisma, "reset-local-uat-admin");
  const hash = await bcrypt.hash(password, 10);
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (user) {
    await prisma.user.update({ where: { id: user.id }, data: { password: hash, status: "ACTIVE" } });
    console.log("Local synthetic admin password reset successfully.");
    return;
  }
  const role = await prisma.role.findFirst({ where: { name: { in: ["admin", "CEO"] } }, select: { id: true, name: true } });
  const department = await prisma.department.findFirst({ where: { name: { in: ["Operations", "Investments"] } }, select: { id: true, name: true } });
  if (!role || !department) throw new Error("Required local admin role or department was not found");
  await prisma.user.create({ data: {
    email, password: hash, firstName: "Synthetic", lastName: "Admin",
    roleId: role.id, departmentId: department.id, roleCode: role.name,
    userDepartment: department.name, status: "ACTIVE",
  } });
  console.log("Local synthetic admin account created with the supplied test password.");
}

main().catch((error) => {
  console.error(`[reset-local-uat-admin] FAILED: ${error?.message || error}`);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
