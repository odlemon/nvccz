import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { FpaWorkflowService } from "../src/services/fpa/FpaWorkflowService";
import { assertDevDatabase } from "./lib/assert-dev-database";

const prisma = new PrismaClient();
const cycleId = "cmvcjtlw7008run44agy8p693";
const targetEmail = "uat.finance-owner@nts.local";

async function main() {
  await assertDevDatabase(prisma, "assign-local-finance-owner");
  const admin = await prisma.user.findUnique({ where: { email: "uat.admin@nts.local" }, include: { role: true } });
  const target = await prisma.user.findUnique({ where: { email: targetEmail }, select: { id: true, email: true } });
  const owner = await prisma.planningBudgetCycleOwner.findFirst({ where: { cycleId }, select: { taskId: true } });
  if (!admin || !target || !owner?.taskId) throw new Error("Missing local admin, Finance Owner, or Finance task.");

  await FpaWorkflowService.reassign(
    owner.taskId,
    { assigneeId: target.id, comment: "Local synthetic UAT: assign Finance Owner for Day 6 submission test." },
    admin,
    "127.0.0.1",
  );
  await prisma.planningBudgetCycleOwner.updateMany({
    where: { cycleId, taskId: owner.taskId },
    data: { assigneeId: target.id },
  });
  console.log(`Assigned local Finance Owner to the Day 6 Finance task: ${target.email}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
