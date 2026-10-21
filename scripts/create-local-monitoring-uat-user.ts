/** Create one synthetic Monitoring & Evaluation Officer for local browser UAT. */
import "dotenv/config";
import { randomBytes } from "crypto";
import bcrypt from "bcrypt";
import { PrismaClient } from "@prisma/client";
import { assertDevDatabase } from "./lib/assert-dev-database";

const prisma = new PrismaClient();
const email = "uat.monitoring-officer@nts.local";

async function main() {
  const url = new URL(process.env.DATABASE_URL || "");
  if (!["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
    throw new Error("This test account may only be created on a local database host.");
  }
  await assertDevDatabase(prisma, "monitoring-uat-user");

  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (existing) throw new Error(`Test account already exists: ${email}; no changes made.`);

  const role = await prisma.role.findUnique({
    where: { name: "Monitoring & Evaluation Officer" },
    select: { id: true, name: true },
  });
  const department = await prisma.department.findUnique({
    where: { name: "Operations" },
    select: { id: true },
  });
  if (!role || !department) throw new Error("The local role or Operations department is missing.");

  const password = `${randomBytes(18).toString("base64url")}!A7`;
  const user = await prisma.user.create({
    data: {
      email,
      password: await bcrypt.hash(password, 12),
      firstName: "Monitoring",
      lastName: "UAT Officer",
      roleId: role.id,
      roleCode: "MONITORING_EVALUATION",
      departmentId: department.id,
      userDepartment: "Operations",
      status: "ACTIVE",
    },
    select: { id: true },
  });

  const verified = await prisma.user.findUniqueOrThrow({
    where: { id: user.id },
    select: { email: true, roleCode: true, status: true, role: { select: { name: true } } },
  });
  if (verified.role.name !== role.name || verified.roleCode !== "MONITORING_EVALUATION") {
    throw new Error("Created account role verification failed.");
  }
  console.log(`Created local test account: ${verified.email}`);
  console.log(`Role: ${verified.role.name} (${verified.roleCode}); status: ${verified.status}`);
  console.log(`Password (shown once): ${password}`);
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
