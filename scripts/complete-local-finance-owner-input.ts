import { PrismaClient } from "@prisma/client";
import { FpaGridService } from "../src/services/fpa/FpaGridService";
import { FpaWorkflowService } from "../src/services/fpa/FpaWorkflowService";

const CYCLE_ID = "cmvcjtlw7008run44agy8p693";
const TASK_ID = "cmvcjtlw3008pun4466c6psk1";
const MODEL_ID = "cmuife29y0001und8unhyig36";
const VERSION_ID = "cmvcm2g9500icun4493x6zmek";
const SCENARIO_ID = "cmvcig6le002eun44maa1bv38";
const DEPARTMENT_ID = "cmtbo6qvd0000unt0aty1ykjv";
const ACTOR_EMAIL = "uat.finance-owner@nts.local";
const RUN_TAG = "20261018";
const prisma = new PrismaClient();

const REQUIRED = [
  ["COST_OF_SALES", "Cost of Sales"],
  ["PAYROLL", "Payroll"],
  ["OPERATING_EXPENSES", "Operating Expenses"],
  ["DEPARTMENTAL", "Departmental"],
  ["PROJECT", "Project"],
  ["CAPEX", "Capital Expenditure"],
  ["TAX", "Tax"],
  ["CASH_MOVEMENT", "Cash Movement"],
  ["FUNDING", "Funding"],
] as const;

async function main() {
  const dbRows = await prisma.$queryRaw<Array<{ d: string }>>`SELECT DATABASE() AS d`;
  const dbName = String(dbRows[0]?.d || "");
  if (!["nts", "arcus_dev"].includes(dbName)) throw new Error(`Refusing non-development database: ${dbName}`);
  console.log(`complete-local-finance-owner-input: database=${dbName} (dev OK)`);

  const actor = await prisma.user.findUnique({ where: { email: ACTOR_EMAIL }, include: { role: true } });
  if (!actor) throw new Error("Local Finance Owner persona is missing");

  const cycle = await prisma.planningBudgetCycle.findUnique({ where: { id: CYCLE_ID } });
  if (!cycle || cycle.modelId !== MODEL_ID) throw new Error("Target local planning cycle is missing or mismatched");
  if (cycle.versionId !== VERSION_ID || cycle.scenarioId !== SCENARIO_ID) {
    throw new Error("Target cycle version/scenario does not match the local synthetic worksheet");
  }

  const lineItems = [] as Array<{ id: string; category: string }>;
  for (const [category, label] of REQUIRED) {
    const code = `SYN_${category}_${RUN_TAG}`;
    const existing = await prisma.planningLineItem.findFirst({ where: { modelId: MODEL_ID, code } });
    const lineItem = existing || await prisma.planningLineItem.create({
      data: {
        modelId: MODEL_ID,
        code,
        name: `Synthetic ${label} ${RUN_TAG}`,
        description: "Local synthetic Day 6 Finance Owner input; no external or production data.",
        lineItemType: category === "CASH_MOVEMENT" ? "CASH" : "CURRENCY",
        category,
        dataType: "CURRENCY",
        summaryMethod: "SUM",
        currencyCode: "USD",
        decimalPlaces: 2,
        isEditable: true,
        sortOrder: 9000 + lineItems.length,
      },
    });
    lineItems.push({ id: lineItem.id, category });

    const periodDate = new Date("2026-01-01T00:00:00.000Z");
    let inputCell = await prisma.planningCell.findFirst({
      where: {
        modelId: MODEL_ID,
        versionId: VERSION_ID,
        scenarioId: SCENARIO_ID,
        lineItemId: lineItem.id,
        departmentId: DEPARTMENT_ID,
        periodDate,
      },
    });
    if (!inputCell) {
      inputCell = await prisma.planningCell.create({
        data: {
          modelId: MODEL_ID,
          versionId: VERSION_ID,
          scenarioId: SCENARIO_ID,
          lineItemId: lineItem.id,
          departmentId: DEPARTMENT_ID,
          periodDate,
          currencyCode: "USD",
          value: null,
          valueType: "INPUT",
          sourceType: "MANUAL",
          isEditable: true,
          isLocked: false,
          recordVersion: BigInt(1),
        },
      });
    }

    await FpaGridService.updateCell(
      {
        modelId: MODEL_ID,
        cellId: inputCell.id,
        cycleId: CYCLE_ID,
        versionId: VERSION_ID,
        scenarioId: SCENARIO_ID,
        lineItemId: lineItem.id,
        periodDate: "2026-01-01",
        departmentId: DEPARTMENT_ID,
        currencyCode: "USD",
        value: 1000,
      },
      actor,
      "127.0.0.1",
    );
  }

  const submitted = await FpaWorkflowService.submit(
    TASK_ID,
    actor,
    { comment: "Local synthetic Finance Owner input submitted for Day 6 UAT." },
    "127.0.0.1",
  );

  console.log(JSON.stringify({
    environment: "local synthetic",
    actorRole: actor.role?.code || actor.roleCode,
    cycleId: CYCLE_ID,
    taskId: TASK_ID,
    categoriesEntered: lineItems.map((x) => x.category),
    taskStatus: submitted.status,
  }, null, 2));
}

main().catch((error) => {
  console.error(error?.message || error);
  process.exitCode = 1;
}).finally(async () => prisma.$disconnect());
