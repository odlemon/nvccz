// Week grid "Save draft" and "Copy previous week" for tasks that have no project: their hours are task time.
jest.mock("../utils/database", () => ({
  prisma: {
    timesheet: { findUnique: jest.fn(), upsert: jest.fn() },
    timesheetEntry: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
    task: { findMany: jest.fn(), findUnique: jest.fn() },
    project: { findUnique: jest.fn() },
    $queryRawUnsafe: jest.fn(),
    $executeRawUnsafe: jest.fn(),
    $transaction: jest.fn()
  }
}));
jest.mock("../services/AuditService", () => ({ __esModule: true, default: { log: jest.fn() } }));
import { prisma } from "../utils/database";
import { TimesheetWorkspaceService as S } from "../services/TimesheetWorkspaceService";

const db = prisma as any;
const line = (date: string, hours: number, extra: any = {}) => ({ id: `l-${date}`, kind: "task", date, hours, projectId: null, taskId: "t1", source: "Manual", billable: false, notes: null, ...extra });
const inserts = () => db.$executeRawUnsafe.mock.calls.filter((c: any[]) => String(c[0]).startsWith("INSERT INTO perf_task_time_entries"));

beforeEach(() => {
  db.timesheet.findUnique.mockResolvedValue(null);
  db.timesheet.upsert.mockResolvedValue({ id: "s1" });
  db.timesheetEntry.findMany.mockResolvedValue([]);
  db.$queryRawUnsafe.mockResolvedValue([]);
  db.$transaction.mockImplementation(async (arg: any) => (typeof arg === "function" ? arg(db) : Promise.all(arg)));
  db.task.findUnique.mockResolvedValue({ goalId: "g1" });
  db.task.findMany.mockResolvedValue([{ id: "t1", goalId: "g1" }]);
  jest.spyOn(S, "auditSheet").mockResolvedValue(undefined as any);
});

describe("tasks without a project", () => {
  it("Save draft stores a typed cell as task time", async () => {
    jest.spyOn(S, "linesFor").mockResolvedValue({ sheet: null, lines: [line("2026-06-01", 1)] } as any);
    await expect(S.saveCells("u1", "2026-06-07", [{ projectId: "", taskId: "t1", date: "2026-06-02", hours: 2.5 }])).resolves.toEqual({ changed: 1 });
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0].slice(1, 7)).toEqual(["t1", "u1", "g1", "2026-06-02", 150, null]);
    expect(db.timesheetEntry.createMany).not.toHaveBeenCalled();
  });

  it("Copy previous week copies them as task time", async () => {
    jest.spyOn(S, "linesFor").mockImplementation(async (_u: string, week: string) => ({ sheet: null, lines: week === "2026-05-31" ? [line("2026-05-25", 3), line("2026-05-26", 2)] : [line("2026-06-02", 0.5)] }) as any);
    await expect(S.copyPrevious("u1", "2026-06-07", false)).resolves.toMatchObject({ copied: 2, replaced: 0 });
    // the half hour already on Tuesday stays and counts towards the copied two hours
    expect(inserts().map((c: any[]) => [c[1], c[4], c[5]])).toEqual([["t1", "2026-06-01", 180], ["t1", "2026-06-02", 90]]);
    expect(db.timesheetEntry.createMany).toHaveBeenCalledWith({ data: [] });
  });

  it("does not copy a task that has been trashed", async () => {
    db.task.findMany.mockResolvedValue([]);
    jest.spyOn(S, "linesFor").mockResolvedValue({ sheet: null, lines: [line("2026-05-25", 3)] } as any);
    await expect(S.copyPrevious("u1", "2026-06-07", false)).rejects.toThrow(/no time to copy/);
  });
});
