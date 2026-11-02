// @ts-nocheck
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import { parseDate } from "../utils/dateHelper";
import { userHasEffectivePermission } from "../config/cfoModulePermissions";
import { perfScopeOf } from "./PerformanceScope";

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

const EDITABLE_STATUSES = ["DRAFT", "RETURNED"];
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
    if (timesheet.userId !== requesterId) {
      const requester = await prisma.user.findUnique({ where: { id: requesterId }, include: { role: true } });
      if (!requester || !userHasEffectivePermission(requester, "accounting.timesheets.manage")) {
        throw Object.assign(new Error("Only the employee or an authorised timesheet approver can view this audit trail"), { statusCode: 403 });
      }
      await TimesheetService.assertApproverReach({ userId: timesheet.userId }, requesterId);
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

  static async getWeekSummary(userId: string, weekEndingInput: string | Date) {
    const bounds = weekBounds(weekEndingInput);
    const timesheet = await prisma.timesheet.findUnique({
      where: { userId_weekEnding: { userId, weekEnding: bounds.end } },
      include: { entries: { include: { project: true }, orderBy: [{ date: "asc" }, { createdAt: "asc" }] },
        approvedBy: { select: { id: true, firstName: true, lastName: true } } },
    });
    if (timesheet) return TimesheetService.withSummary(timesheet);
    return { id: null, userId, weekEnding: bounds.end, periodStart: bounds.start, periodEnd: bounds.end,
      status: "NOT_STARTED", entries: [], totalHours: 0, billableHours: 0, expectedHours: STANDARD_WEEKLY_HOURS,
      overtimeHours: 0, utilizationPercent: 0, submittedAt: null, approvedAt: null, approvedBy: null };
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

  private static async assertApproverReach(timesheet: any, approverId: string) {
    const reach = await TimesheetService.approverReach(approverId);
    if (reach.all) return;
    const owner: any = await prisma.user.findUnique({ where: { id: timesheet.userId }, select: { userDepartment: true, departmentId: true } });
    const same = (!!reach.departmentId && owner?.departmentId === reach.departmentId) || (!!owner?.userDepartment && reach.departments.includes(owner.userDepartment));
    if (!same) throw Object.assign(new Error("You can only approve timesheets from your own department"), { statusCode: 403 });
  }

  static async sendMessageToApprover(timesheetId: string, senderId: string, recipientId: string, message: string) {
    const body = String(message || "").trim();
    if (!recipientId || !body) throw Object.assign(new Error("Choose an approver and enter a message"), { statusCode: 400 });
    if (body.length > 2000) throw Object.assign(new Error("Message must be 2,000 characters or fewer"), { statusCode: 400 });
    const timesheet = await prisma.timesheet.findUnique({
      where: { id: timesheetId }, include: { user: { select: { id: true, firstName: true, lastName: true, departmentId: true, userDepartment: true } } },
    });
    if (!timesheet) throw Object.assign(new Error("Timesheet not found"), { statusCode: 404 });
    if (timesheet.userId !== senderId) throw Object.assign(new Error("You can only message an approver about your own timesheet"), { statusCode: 403 });
    const recipient = await prisma.user.findUnique({ where: { id: recipientId }, include: { role: true, department: { select: { name: true } } } });
    if (!recipient || recipient.status !== "ACTIVE") throw Object.assign(new Error("The selected approver is unavailable"), { statusCode: 404 });
    if (!userHasEffectivePermission(recipient, "accounting.timesheets.manage")) throw Object.assign(new Error("The selected user cannot approve timesheets"), { statusCode: 403 });
    await this.assertApproverReach(timesheet, recipientId);
    const sender = timesheet.user;
    const notification = await prisma.notification.create({ data: {
      userId: recipientId,
      title: `Message about ${sender.firstName} ${sender.lastName}'s timesheet`,
      message: body,
      type: "TIMESHEET_MESSAGE",
      relatedEntity: "TIMESHEET",
      relatedEntityId: timesheetId,
      data: { senderId, senderName: `${sender.firstName} ${sender.lastName}`, timesheetId },
    } });
    await TimesheetService.audit(timesheetId, senderId, "MESSAGE_SENT", `Sent message to ${recipient.firstName} ${recipient.lastName}`, { recipientId, message: body });
    return notification;
  }

  static async listPendingApproval(approverId?: string) {
    const reach = approverId ? await TimesheetService.approverReach(approverId) : { all: true, departments: [], departmentId: null };
    const scope = reach.all ? {} : { user: { OR: [...(reach.departmentId ? [{ departmentId: reach.departmentId }] : []), ...(reach.departments.length ? [{ userDepartment: { in: reach.departments } }] : []), { id: "__none__" }] } };
    const rows = await prisma.timesheet.findMany({
      where: { status: "SUBMITTED", ...scope, ...(approverId ? { userId: { not: approverId } } : {}) },
      orderBy: { submittedAt: "asc" },
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true } },
        entries: { include: { project: true }, orderBy: { date: "asc" } },
      },
    });
    return Promise.all(rows.map((row) => TimesheetService.withSummary(row)));
  }

  /**
   * A manager's team, every status, not just SUBMITTED.
   *
   * `listPendingApproval()` only ever showed items awaiting a decision — a manager could
   * approve a pending timesheet but had no way to see a report's DRAFT, APPROVED or RETURNED
   * weeks, despite the UI having a full approval-workflow panel. Scoped by department because
   * `Timesheet` carries no manager/report-line relation; `User.userDepartment` is the only
   * grouping that exists today. A manager with no department set (some exec roles) sees the
   * organisation-wide list, since the guard on this route is already an org-level "manage"
   * permission, not a department-scoped one.
   */
  static async listForManager(managerUserId: string) {
    // the same reach as approving: the whole organisation for an organisation-wide approver, otherwise one's department
    const reach = await TimesheetService.approverReach(managerUserId);
    const where = reach.all ? {} : { user: { OR: [...(reach.departmentId ? [{ departmentId: reach.departmentId }] : []), ...(reach.departments.length ? [{ userDepartment: { in: reach.departments } }] : []), { id: managerUserId }] } };

    const rows = await prisma.timesheet.findMany({
      where,
      orderBy: [{ weekEnding: "desc" }, { user: { firstName: "asc" } }],
      include: {
        user: { select: { id: true, firstName: true, lastName: true, email: true, userDepartment: true } },
        approvedBy: { select: { id: true, firstName: true, lastName: true } },
        entries: { include: { project: true }, orderBy: { date: "asc" } },
      },
    });
    return Promise.all(rows.map((row) => TimesheetService.withSummary(row)));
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
    const { start: weekStart, end: weekEnd } = weekBounds(timesheet.weekEnding);
    if (entryDate < weekStart || entryDate > weekEnd) throw new Error("Entry date must be within the selected timesheet week");

    const existing = await prisma.timesheetEntry.findFirst({
      where: {
        timesheetId, projectId: input.projectId, date: entryDate, taskId: input.taskId ?? null,
        notes: input.notes ?? null, billable: input.billable ?? false, entrySource: input.source || "MANUAL",
      },
    });

    // One day cannot hold more than 24 hours across all lines.
    const sameDay = await prisma.timesheetEntry.findMany({ where: { timesheetId, date: entryDate }, select: { id: true, hours: true } });
    const others = sameDay.filter((e) => !existing || e.id !== existing.id).reduce((a, e) => a + Number(e.hours), 0);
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
    const bounds = weekBounds(entry.timesheet.weekEnding);
    if (date < bounds.start || date > bounds.end) throw new Error("Entry date must be within the selected timesheet week");
    const sameDay = await prisma.timesheetEntry.findMany({ where: { timesheetId: entry.timesheetId, date }, select: { id: true, hours: true } });
    const otherHours = numericHours(sameDay.filter((row) => row.id !== entryId));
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

  /** DRAFT|RETURNED -> SUBMITTED. */
  static async submitTimesheet(timesheetId: string, actorId?: string) {
    const timesheet = await prisma.timesheet.findUnique({
      where: { id: timesheetId },
      include: { entries: true },
    });
    if (!timesheet) {
      throw new Error("Timesheet not found");
    }
    if (!EDITABLE_STATUSES.includes(timesheet.status)) {
      throw new Error(`Only DRAFT or RETURNED timesheets can be submitted (current status: ${timesheet.status})`);
    }
    if (!timesheet.entries.length) {
      throw new Error("Cannot submit a timesheet with no entries");
    }
    const updated = await prisma.timesheet.update({
      where: { id: timesheetId },
      data: { status: "SUBMITTED", submittedAt: new Date(), returnReason: null },
    });
    await TimesheetService.audit(timesheetId, actorId || timesheet.userId, "SUBMITTED", "Submitted timesheet for manager approval", { entryCount: timesheet.entries.length, totalHours: numericHours(timesheet.entries) });
    return updated;
  }

  /** SUBMITTED -> APPROVED. approvedById/approvedAt double as the "resolved by/at" pair for return too. */
  static async approveTimesheet(timesheetId: string, approvedById: string) {
    const timesheet = await prisma.timesheet.findUnique({ where: { id: timesheetId } });
    if (!timesheet) {
      throw new Error("Timesheet not found");
    }
    if (timesheet.status !== "SUBMITTED") {
      throw new Error(`Only SUBMITTED timesheets can be approved (current status: ${timesheet.status})`);
    }
    if (timesheet.userId === approvedById) {
      throw new Error("You cannot approve your own timesheet");
    }
    await TimesheetService.assertApproverReach(timesheet, approvedById);
    const updated = await prisma.timesheet.update({
      where: { id: timesheetId },
      data: { status: "APPROVED", approvedById, approvedAt: new Date() },
    });
    await TimesheetService.audit(timesheetId, approvedById, "APPROVED", "Approved timesheet", { employeeId: timesheet.userId });
    return updated;
  }

  /** SUBMITTED -> RETURNED (sent back to the employee for correction). */
  static async returnTimesheet(timesheetId: string, approvedById: string, reason?: string) {
    const timesheet = await prisma.timesheet.findUnique({ where: { id: timesheetId } });
    if (!timesheet) {
      throw new Error("Timesheet not found");
    }
    if (timesheet.status !== "SUBMITTED") {
      throw new Error(`Only SUBMITTED timesheets can be returned (current status: ${timesheet.status})`);
    }
    if (timesheet.userId === approvedById) {
      throw new Error("You cannot return your own timesheet");
    }
    await TimesheetService.assertApproverReach(timesheet, approvedById);
    const why = String(reason || "").trim();
    if (!why) throw new Error("Say what needs to be corrected before returning the timesheet");
    const updated = await prisma.timesheet.update({
      where: { id: timesheetId },
      data: { status: "RETURNED", approvedById, approvedAt: new Date(), returnReason: why.slice(0, 500) },
    });
    await TimesheetService.audit(timesheetId, approvedById, "RETURNED", "Returned timesheet for correction", { reason: why.slice(0, 500) });
    return updated;
  }
}
