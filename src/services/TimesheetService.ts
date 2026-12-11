// @ts-nocheck
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import { parseDate } from "../utils/dateHelper";
import { perfScopeOf } from "./PerformanceScope";
import * as rules from "./timesheetRules";
import { TimesheetWorkspaceService } from "./TimesheetWorkspaceService";

/**
 * The week-ending and entry dates are DATE columns. parseDate() anchors a date-only string at noon UTC, and a
 * DATE column never equals a noon timestamp, so lookups by that value missed the row that had just been saved
 * (a second entry in a week hit the unique index instead of updating). Dates are compared at UTC midnight.
 */
function asDateOnly(input: string | Date): Date {
  const d = new Date(parseDate(input));
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

export type UpsertEntryInput = {
  projectId: string;
  date: string | Date;
  hours: number | string;
  billable?: boolean;
  notes?: string | null;
  taskId?: string | null;
  source?: "MANUAL" | "TIMER";
};

const EDITABLE_STATUSES = rules.EDITABLE_STATUSES;
// Existing Timesheets UI identifies 40 hours as a standard week; expose this through the API.
const STANDARD_WEEKLY_HOURS = 40;

function weekBounds(weekEnding: string | Date) {
  const end = asDateOnly(weekEnding);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - 6);
  return { start, end };
}

function numericHours(entries: Array<{ hours: any }>) {
  return entries.reduce((sum, entry) => sum + Number(entry.hours || 0), 0);
}

export class TimesheetService {
  static policy() {
    return { expectedWeeklyHours: STANDARD_WEEKLY_HOURS, expectedDailyHours: 8, standardWorkDays: 5 };
  }

  private static async audit(timesheetId: string, actorId: string | null, action: string, description: string, details?: any) {
    const actor = actorId ? await prisma.user.findUnique({ where: { id: actorId }, select: { firstName: true, lastName: true, email: true } }) : null;
    return prisma.timesheetAuditEvent.create({ data: {
      timesheetId, actorId,
      actorName: actor ? [actor.firstName, actor.lastName].filter(Boolean).join(" ") || actor.email : "System",
      action, description: description.slice(0, 500), details: details ?? undefined,
    } });
  }

  private static async withSummary(timesheet: any) {
    const entries = timesheet.entries || [];
    const totalHours = numericHours(entries);
    const billableHours = numericHours(entries.filter((entry: any) => entry.billable));
    const bounds = weekBounds(timesheet.weekEnding);
    return { ...timesheet, periodStart: bounds.start, periodEnd: bounds.end, totalHours, billableHours,
      expectedHours: STANDARD_WEEKLY_HOURS, overtimeHours: Math.max(0, totalHours - STANDARD_WEEKLY_HOURS),
      utilizationPercent: (totalHours / STANDARD_WEEKLY_HOURS) * 100 };
  }

  private static async assertTaskProject(taskId: string | null | undefined, projectId: string) {
    if (!taskId) return;
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { id: true, title: true, projectId: true, isTrashed: true } });
    if (!task || task.isTrashed) throw new Error("Choose an active task from the task list");
    if (task.projectId && task.projectId !== projectId) throw new Error("The selected task belongs to a different project");
  }

  static async listAuditEvents(timesheetId: string, requesterId: string) {
    const timesheet = await prisma.timesheet.findUnique({ where: { id: timesheetId }, select: { id: true, userId: true } });
    if (!timesheet) throw Object.assign(new Error("Timesheet not found"), { statusCode: 404 });
    if (timesheet.userId !== requesterId && !(await TimesheetWorkspaceService.canDecide(requesterId, timesheet.userId)) && !(await TimesheetWorkspaceService.canReopen(requesterId, timesheet.userId))) {
      throw Object.assign(new Error("Only the employee or an authorised timesheet approver can view this audit trail"), { statusCode: 403 });
    }
    return prisma.timesheetAuditEvent.findMany({ where: { timesheetId }, orderBy: { createdAt: "asc" },
      select: { id: true, actorId: true, actorName: true, action: true, description: true, details: true, createdAt: true } });
  }

  /** Plain lookup by id (with entries), used by the controller for ownership checks before submit. */
  static async getTimesheetById(id: string) {
    return prisma.timesheet.findUnique({
      where: { id },
      include: { entries: { include: { project: true }, orderBy: { date: "asc" } } },
    });
  }

  /** Fetch the user's timesheet for a given week-ending date, creating a DRAFT one if absent. */
  static async getOrCreateTimesheet(userId: string, weekEnding: string | Date) {
    const weekEndingDate = asDateOnly(weekEnding);
    return prisma.timesheet.upsert({
      where: { userId_weekEnding: { userId, weekEnding: weekEndingDate } },
      update: {},
      create: { userId, weekEnding: weekEndingDate },
      include: {
        entries: { include: { project: true }, orderBy: { date: "asc" } },
      },
    });
  }

  /** Save an empty draft explicitly; a read of the week remains side-effect free. */
  static async saveEmptyDraft(userId: string, weekEnding: string | Date) {
    const timesheet = await TimesheetService.getOrCreateTimesheet(userId, weekEnding);
    if (!EDITABLE_STATUSES.includes(timesheet.status)) {
      throw Object.assign(new Error(`Cannot save a draft while this timesheet is ${timesheet.status}`), { statusCode: 409 });
    }
    await TimesheetService.audit(timesheet.id, userId, "DRAFT_SAVED", "Saved an empty timesheet draft", { entryCount: timesheet.entries.length });
    return TimesheetService.withSummary(timesheet);
  }

  /** Time recorded against Performance tasks (manually or with the task timer) in the week: shown read-only beside the timesheet, never written into it. */
  static async taskTimeForWeek(userId: string, start: Date, end: Date) {
    try {
      const day = (d: Date) => d.toISOString().slice(0, 10);
      const rows: any[] = await prisma.$queryRawUnsafe(
        "SELECT e.entry_date, e.task_id, e.minutes, e.note, t.title FROM perf_task_time_entries e LEFT JOIN tasks t ON t.id = e.task_id WHERE e.user_id=? AND e.entry_date>=? AND e.entry_date<=? ORDER BY e.entry_date ASC, e.created_at ASC",
        userId, day(start), day(end));
      return rows.map((r) => ({ date: new Date(r.entry_date).toISOString().slice(0, 10), taskId: r.task_id, taskTitle: r.title || "Task", minutes: Number(r.minutes), note: r.note || null }));
    } catch { return []; }
  }

  static async getWeekSummary(userId: string, weekEndingInput: string | Date) {
    const bounds = weekBounds(weekEndingInput);
    const taskTime = await TimesheetService.taskTimeForWeek(userId, bounds.start, bounds.end);
    const taskTimeMinutes = taskTime.reduce((sum, e) => sum + e.minutes, 0);
    const timesheet = await prisma.timesheet.findUnique({
      where: { userId_weekEnding: { userId, weekEnding: bounds.end } },
      include: { entries: { include: { project: true }, orderBy: [{ date: "asc" }, { createdAt: "asc" }] },
        approvedBy: { select: { id: true, firstName: true, lastName: true } } },
    });
    if (timesheet) return { ...(await TimesheetService.withSummary(timesheet)), taskTime, taskTimeMinutes };
    return { id: null, userId, weekEnding: bounds.end, periodStart: bounds.start, periodEnd: bounds.end,
      status: "NOT_STARTED", entries: [], totalHours: 0, billableHours: 0, expectedHours: STANDARD_WEEKLY_HOURS,
      overtimeHours: 0, utilizationPercent: 0, submittedAt: null, approvedAt: null, approvedBy: null, taskTime, taskTimeMinutes };
  }

  static async listTimesheetsForUser(userId: string) {
    const rows = await prisma.timesheet.findMany({
      where: { userId },
      orderBy: { weekEnding: "desc" },
      include: {
        entries: { include: { project: true }, orderBy: { date: "asc" } },
        approvedBy: { select: { id: true, firstName: true, lastName: true } },
      },
    });
    return Promise.all(rows.map((row) => TimesheetService.withSummary(row)));
  }

  /** Timesheets awaiting a manager decision (SUBMITTED). */
  /**
   * Who may approve or return someone's timesheet: someone in the same department (the approval guard already required
   * accounting.timesheets.manage), or an organisation-wide approver — the
   * Performance organisation scope. Never one's own. Without this a manager could approve another department's week by id.
   */
  static async approverReach(approverId: string): Promise<{ all: boolean; departments: string[]; departmentId: string | null }> {
    const u: any = await prisma.user.findUnique({ where: { id: approverId }, include: { role: true, department: { select: { name: true } } } });
    if (!u) return { all: false, departments: [], departmentId: null };
    if (perfScopeOf(u) === "organization") return { all: true, departments: [], departmentId: null };
    const names = [u.userDepartment, u.department?.name].filter(Boolean).map((x: string) => String(x));
    return { all: false, departments: [...new Set(names)], departmentId: u.departmentId || null };
  }

  static async sendMessageToApprover(timesheetId: string, senderId: string, recipientId: string, message: string) {
    return TimesheetWorkspaceService.message(senderId, timesheetId, recipientId || null, message);
  }

  static async listPendingApproval(approverId?: string) {
    const rows = await prisma.timesheet.findMany({
      where: { status: "SUBMITTED", ...(approverId ? { userId: { not: approverId } } : {}) },
      orderBy: { submittedAt: "asc" },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
        entries: { include: { project: true }, orderBy: { date: "asc" } },
      },
    });
    return Promise.all((await TimesheetService.decidable(rows, approverId)).map((row) => TimesheetService.withSummary(row)));
  }

  private static async decidable(rows: any[], approverId?: string, includeOwn = false) {
    if (!approverId) return rows;
    const may = new Map<string, boolean>();
    for (const id of new Set<string>(rows.map((r) => r.userId))) may.set(id, id === approverId ? includeOwn : await TimesheetWorkspaceService.canDecide(approverId, id));
    return rows.filter((r) => may.get(r.userId));
  }

  /** A manager's team, every status (their own weeks included), scoped by the same rule as approving. */
  static async listForManager(managerUserId: string) {
    const rows = await prisma.timesheet.findMany({
      orderBy: [{ weekEnding: "desc" }, { user: { firstName: "asc" } }],
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true, userDepartment: true } },
        approvedBy: { select: { id: true, firstName: true, lastName: true } },
        entries: { include: { project: true }, orderBy: { date: "asc" } },
      },
    });
    return Promise.all((await TimesheetService.decidable(rows, managerUserId, true)).map((row) => TimesheetService.withSummary(row)));
  }

  /**
   * Create or update the entry for (timesheet, project, date). No DB-level unique constraint
   * backs this triple (not part of the sketched schema), so this does an application-level
   * find-then-write rather than a single atomic `upsert()`.
   */
  static async upsertEntry(timesheetId: string, input: UpsertEntryInput, actorId?: string) {
    const timesheet = await prisma.timesheet.findUnique({ where: { id: timesheetId } });
    if (!timesheet) {
      throw new Error("Timesheet not found");
    }
    if (!EDITABLE_STATUSES.includes(timesheet.status)) {
      throw new Error(`Cannot edit entries on a ${timesheet.status} timesheet`);
    }
    if (!input.projectId) {
      throw new Error("projectId is required");
    }
    const project = await prisma.project.findUnique({ where: { id: input.projectId } });
    if (!project) {
      throw new Error("Project not found");
    }
    await TimesheetService.assertTaskProject(input.taskId, input.projectId);

    const hoursDec = new Decimal(input.hours);
    if (hoursDec.lessThanOrEqualTo(0) || hoursDec.greaterThan(24)) {
      throw new Error("hours must be greater than 0 and no more than 24");
    }
    const entryDate = asDateOnly(input.date);
    TimesheetWorkspaceService.assertNotFuture(entryDate.toISOString().slice(0, 10));
    if ((input.source || "MANUAL") === "MANUAL") {
      const problem = rules.manualHoursProblem(input.hours);
      if (problem) throw new Error(problem);
    }
    const { start: weekStart, end: weekEnd } = weekBounds(timesheet.weekEnding);
    if (entryDate < weekStart || entryDate > weekEnd) throw new Error("Entry date must be within the selected timesheet week");

    const existing = await prisma.timesheetEntry.findFirst({
      where: {
        timesheetId, projectId: input.projectId, date: entryDate, taskId: input.taskId ?? null,
        notes: input.notes ?? null, billable: input.billable ?? false, entrySource: input.source || "MANUAL",
      },
    });

    // One day cannot hold more than 24 hours across all lines.
    const others = await TimesheetWorkspaceService.dayTotal(timesheet.userId, entryDate.toISOString().slice(0, 10), existing ? [existing.id] : []);
    if (others + Number(hoursDec) > 24) throw new Error(`That day would total ${others + Number(hoursDec)} hours. A day holds at most 24.`);

    if (existing) {
      const saved = await prisma.timesheetEntry.update({
        where: { id: existing.id },
        data: {
          hours: hoursDec,
          billable: input.billable ?? existing.billable,
          notes: input.notes !== undefined ? input.notes : existing.notes,
          taskId: input.taskId !== undefined ? input.taskId : existing.taskId,
          entrySource: input.source || existing.entrySource,
        },
        include: { project: true },
      });
      await TimesheetService.audit(timesheetId, actorId || timesheet.userId, "ENTRY_UPDATED", `Updated ${Number(hoursDec).toFixed(2)} hours for ${project.name}`, { entryId: saved.id, date: entryDate.toISOString().slice(0, 10), hours: Number(hoursDec), billable: saved.billable, source: saved.entrySource });
      return saved;
    }

    const saved = await prisma.timesheetEntry.create({
      data: {
        timesheetId,
        projectId: input.projectId,
        date: entryDate,
        hours: hoursDec,
        billable: input.billable ?? false,
        notes: input.notes ?? null,
        taskId: input.taskId ?? null,
        entrySource: input.source || "MANUAL",
      },
      include: { project: true },
    });
    await TimesheetService.audit(timesheetId, actorId || timesheet.userId, "ENTRY_CREATED", `Added ${Number(hoursDec).toFixed(2)} hours for ${project.name}`, { entryId: saved.id, date: entryDate.toISOString().slice(0, 10), hours: Number(hoursDec), billable: saved.billable, source: saved.entrySource });
    return saved;
  }

  static async updateEntry(entryId: string, userId: string, input: UpsertEntryInput) {
    const entry = await prisma.timesheetEntry.findUnique({ where: { id: entryId }, include: { timesheet: true, project: true } });
    if (!entry) throw Object.assign(new Error("Entry not found"), { statusCode: 404 });
    if (entry.timesheet.userId !== userId) throw Object.assign(new Error("You can only change your own timesheet"), { statusCode: 403 });
    if (!EDITABLE_STATUSES.includes(entry.timesheet.status)) throw new Error(`Cannot edit entries on a ${entry.timesheet.status} timesheet`);
    if (!input.projectId) throw new Error("projectId is required");
    const project = await prisma.project.findUnique({ where: { id: input.projectId } });
    if (!project) throw new Error("Project not found");
    await TimesheetService.assertTaskProject(input.taskId, input.projectId);
    const hours = new Decimal(input.hours);
    if (hours.lessThanOrEqualTo(0) || hours.greaterThan(24)) throw new Error("hours must be greater than 0 and no more than 24");
    const date = asDateOnly(input.date);
    TimesheetWorkspaceService.assertNotFuture(date.toISOString().slice(0, 10));
    if ((input.source || entry.entrySource) === "MANUAL") {
      const problem = rules.manualHoursProblem(input.hours);
      if (problem) throw new Error(problem);
    }
    const bounds = weekBounds(entry.timesheet.weekEnding);
    if (date < bounds.start || date > bounds.end) throw new Error("Entry date must be within the selected timesheet week");
    const otherHours = await TimesheetWorkspaceService.dayTotal(userId, date.toISOString().slice(0, 10), [entryId]);
    if (otherHours + Number(hours) > 24) throw new Error(`That day would total ${otherHours + Number(hours)} hours. A day holds at most 24.`);
    const saved = await prisma.timesheetEntry.update({ where: { id: entryId }, data: {
      projectId: input.projectId, date, hours, billable: input.billable ?? entry.billable,
      notes: input.notes !== undefined ? input.notes : entry.notes,
      taskId: input.taskId !== undefined ? input.taskId : entry.taskId,
      entrySource: input.source || entry.entrySource,
    }, include: { project: true } });
    await TimesheetService.audit(entry.timesheetId, userId, "ENTRY_UPDATED", `Updated ${Number(hours).toFixed(2)} hours for ${project.name}`, { entryId, date: date.toISOString().slice(0, 10), hours: Number(hours), billable: saved.billable, source: saved.entrySource });
    return saved;
  }

  /** Remove one line from a week that is still editable. */
  static async deleteEntry(entryId: string, userId: string) {
    const entry = await prisma.timesheetEntry.findUnique({ where: { id: entryId }, include: { timesheet: true, project: true } });
    if (!entry) throw new Error("Entry not found");
    if (entry.timesheet.userId !== userId) throw new Error("You can only change your own timesheet");
    if (!EDITABLE_STATUSES.includes(entry.timesheet.status)) throw new Error(`Cannot edit entries on a ${entry.timesheet.status} timesheet`);
    await TimesheetService.audit(entry.timesheetId, userId, "ENTRY_DELETED", `Removed ${Number(entry.hours).toFixed(2)} hours from ${entry.project?.name || "project"}`, { entryId, date: entry.date.toISOString().slice(0, 10), hours: Number(entry.hours) });
    await prisma.timesheetEntry.delete({ where: { id: entryId } });
    return { id: entryId };
  }

  /** DRAFT | RETURNED | CLARIFICATION -> SUBMITTED, and the decisions on it: see TimesheetWorkspaceService. */
  static async submitTimesheet(timesheetId: string, actorId?: string, reason?: string) {
    const timesheet = await prisma.timesheet.findUnique({ where: { id: timesheetId }, select: { userId: true } });
    if (!timesheet) throw new Error("Timesheet not found");
    return TimesheetWorkspaceService.submit(actorId || timesheet.userId, timesheetId, reason);
  }

  static async approveTimesheet(timesheetId: string, approvedById: string, comment?: string) {
    return TimesheetWorkspaceService.decide(approvedById, timesheetId, "APPROVED", comment);
  }

  /** Rejected: the week unlocks for the employee to correct. */
  static async returnTimesheet(timesheetId: string, approvedById: string, reason?: string) {
    return TimesheetWorkspaceService.decide(approvedById, timesheetId, "RETURNED", reason);
  }
}
