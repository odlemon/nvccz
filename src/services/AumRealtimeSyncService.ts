import { prisma } from "../utils/database";
import { DataIntegrationService } from "./DataIntegrationService";

const AUM_CODE = "AUM_TOTAL";

function asDecimal18_6(n: number): string {
  // 6dp for AUM integrations in this codebase
  return (Math.round(n * 1_000_000) / 1_000_000).toFixed(6);
}

export class AumRealtimeSyncService {
  /**
   * Recompute AUM and persist it in:
   * - `performance_metric_snapshots` (always, even when no goal exists)
   * - all AUM-linked performance goals (when present) with `lastSyncedAt` timestamp
   *
   * Trigger this from Accounting Assets or Funds updates.
   */
  static async recomputeAndPersist(params: { source: "assets" | "funds" | "system" }) {
    const now = new Date();

    // Fast aggregates:
    // - Funds AUM: reuse existing fund-based logic (OPEN/CLOSED)
    // - Assets AUM proxy: sum currentBookValue for active in-use assets
    const [fundsAum, assetsAgg] = await Promise.all([
      DataIntegrationService.calculateAUM(),
      prisma.asset.aggregate({
        where: { isActive: true, status: "IN_USE" },
        _sum: { currentBookValue: true }
      })
    ]);

    const assetsTotal = assetsAgg._sum.currentBookValue
      ? Number(assetsAgg._sum.currentBookValue)
      : 0;
    const total = fundsAum.totalAUM.toNumber() + assetsTotal;
    const totalStr = asDecimal18_6(total);
    // Goals read the Fund AUM only (SRD: Portfolio.Fund.TotalAUM; the same figure `POST /sync-pe-portfolio-aum` stages). The cached
    // snapshot above keeps its asset proxy, but the company's own fixed assets are not assets under management.
    const fundAumStr = asDecimal18_6(fundsAum.totalAUM.toNumber());

    // Always write cached snapshot (dashboard can rely on this even when no goal exists)
    await prisma.performanceMetricSnapshot.upsert({
      where: { code: AUM_CODE },
      create: {
        code: AUM_CODE,
        value: totalStr,
        computedAt: now,
        source: params.source
      },
      update: {
        value: totalStr,
        computedAt: now,
        source: params.source
      }
    });

    // Update any linked goals (PM KPI goal rows).
    const goalRows = await prisma.performanceGoal.findMany({
      where: {
        OR: [
          { formulaType: { in: ["AUM", "AUM_TOTAL"] } },
          { kpi: { name: { equals: "Assets Under Management" } } },
          { kpi: { name: { contains: "AUM" } } }
        ]
      },
      include: {
        kpi: { select: { isReverseKpi: true } }
      }
    });

    if (goalRows.length) {
      for (const g of goalRows) {
        // The fund figure is in whole currency units; a goal measured in millions or thousands gets it in its own unit.
        const unit = String(g.targetUnit || "");
        const scale = /(^|[\s$])(m|mn|million|millions)\b/i.test(unit) ? 1e6 : /(^|[\s$])(k|thousand|thousands)\b/i.test(unit) ? 1e3 : 1;
        const goalValue = asDecimal18_6(fundsAum.totalAUM.toNumber() / scale);
        // AUM is a high-stakes Portfolio figure (SRD: a Manager or Executive approves it before the scorecard moves), so a changed
        // value is staged for approval exactly as the manual sync does; an unchanged value only refreshes the sync time.
        const approved = g.currentValue == null ? null : Number(g.currentValue);
        const unchanged = approved != null && Math.abs(approved - Number(goalValue)) < 0.000001 && !g.isPendingApproval;
        const alreadyStaged = g.isPendingApproval && g.pendingActualValue != null && Math.abs(Number(g.pendingActualValue) - Number(goalValue)) < 0.000001;
        const endpoint = g.syncEndpointPath && /\/v1\//.test(String(g.syncEndpointPath)) ? {} : { syncEndpointPath: "in-process://realtime-aum" };
        if (unchanged || alreadyStaged) {
          await prisma.performanceGoal.update({ where: { id: g.id }, data: { lastSyncedValue: goalValue, lastSyncedAt: now, ...endpoint } });
          continue;
        }
        const job = await prisma.performanceSyncJob.create({
          data: {
            goalId: g.id,
            kpiId: g.kpiId || null,
            jobType: "REALTIME_AUM",
            status: "PENDING_APPROVAL",
            approvalStatus: "PENDING_APPROVAL",
            targetEndpoint: "in-process://realtime-aum",
            payloadSummary: { goalId: g.id, goalIds: [g.id], fieldPath: "data.metrics.totalAum", syncMode: "REALTIME_AUM", extractedValue: goalValue, trigger: params.source },
            createdById: g.createdById,
            startedAt: now,
            finishedAt: now
          }
        });
        await prisma.performanceGoal.update({
          where: { id: g.id },
          data: { isPendingApproval: true, pendingActualValue: goalValue, lastSyncedValue: goalValue, lastSyncedAt: now, lastSyncJobId: job.id, ...endpoint }
        });
      }
    }

    return { totalAum: total, totalAumPrecise: totalStr, computedAt: now, updatedGoals: goalRows.length };
  }
}

