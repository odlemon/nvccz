import { capacityOf, isHiddenTestName, parentLoops, scorePct, unitRatings, unitStatus } from "../services/performanceDepartmentRules";

const card = (scorecardType: string, status: string, finalScore: number, periodEnd: string, subjectUserId?: string) => ({ scorecardType, status, finalScore, periodEnd, subjectUserId });

describe("Department figures", () => {
  test("score is a share of the rating scale and ignores drafts", () => {
    const r = unitRatings([card("DEPARTMENT", "DRAFT", 6, "2026-12-31"), card("DEPARTMENT", "FINAL", 4.5, "2026-06-30"), card("DEPARTMENT", "LOCKED", 3, "2025-12-31")]);
    expect([r.rating, r.previous]).toEqual([4.5, 3]);
    expect(scorePct(r.rating, 6)).toBe(75);
    expect(scorePct(null, 6)).toBeNull();
  });
  test("without a department scorecard, each person's latest final one is averaged", () => {
    const r = unitRatings([card("EMPLOYEE", "FINAL", 4, "2026-06-30", "a"), card("EMPLOYEE", "FINAL", 2, "2025-06-30", "a"), card("EMPLOYEE", "FINAL", 5, "2026-06-30", "b")]);
    expect([r.rating, r.previous]).toEqual([4.5, 2]);
  });
  test("capacity counts only weeks that have an approved timesheet", () => {
    const c = capacityOf([{ userId: "a", hours: 40 }, { userId: "a", hours: 44 }, { userId: "b", hours: 30 }]);
    expect(c.pct).toBe(95);
    expect(c.overloaded).toBe(1);
    expect(capacityOf([]).pct).toBeNull();
  });
  test("status rule", () => {
    expect(unitStatus({ rating: 3.4, capacityPct: null, overdueActions: 0 }).status).toBe("At Risk");
    expect(unitStatus({ rating: 4, capacityPct: 100.1, overdueActions: 0 }).status).toBe("At Risk");
    expect(unitStatus({ rating: 4, capacityPct: 80, overdueActions: 1 }).status).toBe("At Risk");
    expect(unitStatus({ rating: 3.5, capacityPct: 100, overdueActions: 0 }).status).toBe("On Track");
    expect(unitStatus({ rating: null, capacityPct: null, overdueActions: 0 }).status).toBe("Not assessed");
  });
  test("parent loops and test names", () => {
    const parents = new Map<string, string | null>([["a", null], ["b", "a"], ["c", "b"]]);
    expect(parentLoops("a", "c", parents)).toBe(true);
    expect(parentLoops("c", "a", parents)).toBe(false);
    expect(["Finance PM-01-003", "Finance UAT-003", "AGENT-TEST-X", "UAT Finance"].every(isHiddenTestName)).toBe(true);
    expect(["Finance", "Human Resources", "IT"].some(isHiddenTestName)).toBe(false);
  });
});
