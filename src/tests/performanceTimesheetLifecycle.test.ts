import * as R from "../services/timesheetRules";

const { refuseUnlessSafe } = require("../../scripts/seed-performance-timesheets");

const line = (date: string, hours: number, extra: any = {}) => ({ date, hours, source: "Manual", goalLinked: false, billable: false, startedAt: null, ...extra });

describe("timesheet weeks in the organisation time zone", () => {
  it("rolls the day over at Harare midnight, not UTC midnight", () => {
    expect(R.orgDay(new Date("2026-12-06T21:59:00Z"))).toBe("2026-12-06");
    expect(R.orgDay(new Date("2026-12-06T22:01:00Z"))).toBe("2026-12-07");
  });

  it("keys a Monday to Sunday week by its Sunday", () => {
    expect(R.weekEndingOf("2026-12-07")).toBe("2026-12-13");
    expect(R.weekEndingOf("2026-12-13")).toBe("2026-12-13");
    expect(R.weekDays("2026-12-13")[0]).toBe("2026-12-07");
  });
});

describe("timer", () => {
  it("splits time that crosses midnight into one entry per day and week", () => {
    const parts = R.splitTimer(new Date("2026-12-06T21:00:00Z"), new Date("2026-12-06T23:30:00Z"));
    expect(parts.map((p: any) => [p.date, p.minutes])).toEqual([["2026-12-06", 60], ["2026-12-07", 90]]);
    expect(R.weekEndingOf(parts[0].date)).not.toBe(R.weekEndingOf(parts[1].date));
  });

  it("flags overlapping timer entries and accepts back to back ones", () => {
    const timer = (startedAt: string) => line("2026-12-07", 1, { source: "Timer", startedAt });
    expect(R.overlappingTimers([timer("2026-12-07T08:00:00Z"), timer("2026-12-07T09:00:00Z")])).toBe(false);
    expect(R.overlappingTimers([timer("2026-12-07T08:00:00Z"), timer("2026-12-07T08:30:00Z")])).toBe(true);
  });
});

describe("hours and submission", () => {
  it("takes quarter hours between 0 and 24 only", () => {
    expect(R.manualHoursProblem(1.25, false)).toBeFalsy();
    expect(R.manualHoursProblem(1.3, false)).toBeTruthy();
    expect(R.manualHoursProblem(25, false)).toBeTruthy();
    expect(R.manualHoursProblem(-1, false)).toBeTruthy();
    expect(R.manualHoursProblem(0, true)).toBeFalsy();
    expect(R.manualHoursProblem(0, false)).toBeTruthy();
  });

  it("totals one set of lines for the days, goal-linked hours and overtime", () => {
    const t = R.totalsOf([line("2026-12-07", 24, { goalLinked: true }), line("2026-12-08", 20)], "2026-12-13", 40);
    expect(t).toMatchObject({ logged: 44, goalLinked: 24, overtime: 4, utilisationPct: 110 });
    expect(t.byDay.reduce((a: number, b: number) => a + b, 0)).toBe(t.logged);
  });

  const check = (lines: any[], id: string, running = false) => R.submissionChecks(lines, "2026-12-13", { timerRunning: running, today: "2026-12-10", expected: 40 }).find((c: any) => c.id === id)!;

  it("blocks an empty week and a future date, and warns without blocking under 40 hours", () => {
    expect(check([], "days")).toMatchObject({ ok: false, blocking: true });
    expect(check([line("2026-12-11", 2)], "days")).toMatchObject({ ok: false, blocking: true });
    expect(check([line("2026-12-07", 8)], "hours")).toMatchObject({ ok: false, blocking: false });
  });

  it("locks submitted and approved weeks only", () => {
    expect(["DRAFT", "RETURNED", "CLARIFICATION"].every(R.isEditableStatus)).toBe(true);
    expect(["SUBMITTED", "APPROVED"].some(R.isEditableStatus)).toBe(false);
  });
});

describe("timesheet seed guard", () => {
  it("accepts the local development database", () => {
    expect(refuseUnlessSafe({ DATABASE_URL: "mysql://u:p@localhost:3306/arcus_dev" })).toBeNull();
  });

  it("refuses by default and says why", () => {
    expect(refuseUnlessSafe({})).toBeTruthy();
    expect(refuseUnlessSafe({ DATABASE_URL: "mysql://u:p@localhost:3306/nvccz_prod" })).toBeTruthy();
    expect(refuseUnlessSafe({ DATABASE_URL: "mysql://u:p@localhost:3306/arcus_dev", APP_BRAND: "nvccz" })).toBeTruthy();
    expect(refuseUnlessSafe({ DATABASE_URL: "mysql://u:p@localhost:3306/arcus_dev", FRONTEND_URL: "https://erp.nvccz.online" })).toBeTruthy();
  });
});
