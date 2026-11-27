import { prisma } from "../utils/database";

const ACTIVE_CONTRACT_STATUS = { notIn: ["ARCHIVED", "CANCELLED"] as string[] };

export function periodsOverlap(
  aStart: Date,
  aEnd: Date,
  bStart: Date,
  bEnd: Date
): boolean {
  return aStart.getTime() <= bEnd.getTime() && aEnd.getTime() >= bStart.getTime();
}

/**
 * Active CEO performance contract overlapping a goal's date window (newest first).
 */
export async function findActiveCeoContractForGoalPeriod(
  startDate: Date,
  endDate: Date
): Promise<{ id: string; periodStart: Date; periodEnd: Date } | null> {
  const goalStart = new Date(startDate);
  const goalEnd = new Date(endDate);
  if (Number.isNaN(goalStart.getTime()) || Number.isNaN(goalEnd.getTime())) {
    return null;
  }

  const candidates = await prisma.performanceContract.findMany({
    where: {
      contractType: { in: ["CEO", "ceo"] },
      status: ACTIVE_CONTRACT_STATUS,
      periodStart: { lte: goalEnd },
      periodEnd: { gte: goalStart }
    },
    select: { id: true, periodStart: true, periodEnd: true },
    orderBy: { updatedAt: "desc" },
    take: 5
  });

  const match = candidates.find((c) =>
    periodsOverlap(c.periodStart, c.periodEnd, goalStart, goalEnd)
  );
  return match ?? null;
}

/** Resolve CEO contract id for auto-linking a company goal, or undefined if none. */
export async function resolveCeoContractIdForCompanyGoal(
  startDate: Date,
  endDate: Date
): Promise<string | undefined> {
  const pc = await findActiveCeoContractForGoalPeriod(startDate, endDate);
  return pc?.id;
}

/**
 * Link company goals to the CEO contract (idempotent).
 * PM-14-008: scope is the goals explicitly chosen (`goalIds`) or, failing that, the company goals of the
 * contract's strategy (given `strategyId`, else the newest active strategy covering the contract period).
 * Only when no strategy exists does it fall back to unlinked company goals in the period window.
 * Cancelled/archived goals are never linked.
 */
export async function syncCompanyGoalsToCeoContract(
  contractId: string,
  periodStart: Date,
  periodEnd: Date,
  opts: { strategyId?: string | null; goalIds?: string[] | null } = {}
): Promise<{ linkedCount: number; strategyId?: string | null }> {
  const windowStart = new Date(periodStart);
  const windowEnd = new Date(periodEnd);
  const excluded = { NOT: { status: { in: ["cancelled", "CANCELLED", "archived", "ARCHIVED", "deleted"] } } };
  const base: any = {
    type: "company",
    ...excluded,
    OR: [{ performanceContractId: null }, { performanceContractId: contractId }]
  };

  let strategyId: string | null = null;
  const chosen = (opts.goalIds || []).map(String).filter(Boolean);
  if (chosen.length) {
    base.id = { in: chosen };
  } else {
    if (opts.strategyId) {
      strategyId = String(opts.strategyId);
    } else {
      const strategy = await prisma.performanceStrategy.findFirst({
        where: { status: "ACTIVE", archivedAt: null, periodStart: { lte: windowEnd }, periodEnd: { gte: windowStart } },
        orderBy: { createdAt: "desc" },
        select: { id: true }
      });
      strategyId = strategy?.id || null;
    }
    if (strategyId) base.strategyId = strategyId;
    else {
      base.startDate = { lte: windowEnd };
      base.endDate = { gte: windowStart };
    }
  }

  const toLink = await prisma.performanceGoal.findMany({ where: base, select: { id: true } });
  if (!toLink.length) {
    return { linkedCount: 0, strategyId };
  }

  const result = await prisma.performanceGoal.updateMany({
    where: { id: { in: toLink.map((g) => g.id) } },
    data: { performanceContractId: contractId }
  });

  return { linkedCount: result.count, strategyId };
}
