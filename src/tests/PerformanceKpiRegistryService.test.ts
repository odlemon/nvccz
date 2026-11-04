jest.mock("../utils/database", () => ({
  prisma: {
    performanceGoal: { findMany: jest.fn() },
    kPI: { findMany: jest.fn() },
    performanceGoalProgressEvent: { findMany: jest.fn() },
  },
}));

import { prisma } from "../utils/database";
import { PerformanceKpiRegistryService } from "../services/PerformanceKpiRegistryService";

const db = prisma as unknown as {
  performanceGoal: { findMany: jest.Mock };
  kPI: { findMany: jest.Mock };
  performanceGoalProgressEvent: { findMany: jest.Mock };
};

describe("PerformanceKpiRegistryService.analytics", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    db.performanceGoal.findMany.mockResolvedValue([]);
    db.kPI.findMany.mockResolvedValue([]);
    db.performanceGoalProgressEvent.findMany.mockResolvedValue([]);
  });

  test("uses the requested YYYY-MM period", async () => {
    const result = await PerformanceKpiRegistryService.analytics("2025-03", undefined, undefined);
    expect(result.period).toBe("2025-03");
    expect(result.trend).toHaveLength(6);
    expect(result.trend[5].month).toBe("2025-03");
  });

  test("ranks reverse KPIs using lower-is-better achievement", async () => {
    db.performanceGoal.findMany.mockResolvedValue([{
      id: "goal-1", kpiId: "kpi-1", title: "Operating expense cap", departmentName: "Finance",
      scorecardPillar: "Financial", progressPercentage: 50, currentValue: 20, targetValue: 10,
      targetOperator: "<=", monetaryValue: null, percentValue: null, startDate: new Date("2025-01-01"),
      endDate: new Date("2025-12-31"), lastCheckDate: new Date("2025-03-20"), isReverseKpi: true, status: "active",
    }]);
    db.kPI.findMany.mockResolvedValue([{ id: "kpi-1", code: "EXPENSE_CAP", name: "Expense cap", scorecardPillar: "Financial", amberThreshold: 90, redThreshold: 70, isActive: true }]);
    db.performanceGoalProgressEvent.findMany.mockResolvedValue([{ goalId: "goal-1", amount: 20, recordedAt: new Date("2025-03-20") }]);

    const result = await PerformanceKpiRegistryService.analytics("2025-03", undefined, undefined);
    expect(result.top[0]).toMatchObject({ id: "kpi-1", attainment: 50, band: "off_track" });
    expect(result.trend[5].completion).toBe(50);
  });
});
