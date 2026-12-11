// @ts-nocheck
/**
 * The Performance Timesheets page (/performance/timesheets): one read model for the week and the writes behind it.
 *
 * A week's time is the union of the timesheet's own lines (timesheet_entries) and the time recorded on tasks, by hand or
 * with the shared task timer (perf_task_time_entries). Every figure on the page, the submission checks, the approval and
 * department capacity are computed from that one union, so they cannot disagree.
 */
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { userHasEffectivePermission } from "../config/cfoModulePermissions";
import { perfScopeOf, perfCan, isPerfAdmin } from "./PerformanceScope";
import * as R from "./timesheetRules";

const fail = (message: string, statusCode = 400, extra?: any) => Object.assign(new Error(message), { statusCode, ...(extra || {}) });
const nameOf = (u: any) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email : "");
const dbDay = (d: any) => new Date(d).toISOString().slice(0, 10);
const asDate = (day: string) => new Date(`${day}T00:00:00Z`);
const q = (n: number) => Array(n).fill("?").join(",");
const taskTeam = (t: any) => (Array.isArray(t?.team) ? t.team.map((m: any) => String(typeof m === "string" ? m : m?.id ?? m?.userId ?? "")) : []);

export function parseWeek(input: any): string {
  const s = String(input || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw fail("Choose a valid week.");
  return R.weekEndingOf(s);
}

const USER = { id: true, firstName: true, lastName: true, email: true, status: true, reportingManagerId: true, departmentId: true, departmentRole: true, jobTitle: true, userDepartment: true, role: { select: { name: true, permissions: true } }, department: { select: { name: true } } };
/** Performance tenancy: these routes sit outside the tenant middleware, so one tenant's weeks are kept from another here. */
const sameTenant = (a: any, b: any) => String(a?.perfTenantId || "QA-01") === String(b?.perfTenantId || "QA-01");
const loadUser = async (id: string) => (id ? prisma.user.findUnique({ where: { id }, include: { role: true, department: { select: { name: true } } } }) : null);

export class TimesheetWorkspaceService {
  // ---------------------------------------------------------------- who approves
  /** The line manager; without one, the department head; without either, the oldest active timesheet administrator. */
  static async approverFor(userId: string): Promise<{ id: string; name: string; title: string; basis: string; hasLineManager: boolean } | null> {
    const me = await loadUser(userId);
    if (!me) return null;
    const out = (u: any, basis: string, title: string) => ({ id: u.id, name: nameOf(u), title: u.jobTitle || title, basis, hasLineManager: basis === "Line manager" });
    if (me.reportingManagerId && me.reportingManagerId !== userId) {
      const m = await loadUser(me.reportingManagerId);
      if (m && m.status === "ACTIVE") return out(m, "Line manager", "Line manager");
    }
    if (me.departmentId) {
      const heads = await prisma.user.findMany({ where: { departmentId: me.departmentId, status: "ACTIVE", id: { not: userId }, departmentRole: { in: ["HEAD", "HOD"] } }, orderBy: { createdAt: "asc" }, take: 1, include: { role: true } });
      if (heads[0]) return out(heads[0], "Department head (no line manager set)", "Department head");
    }
    const everyone = await prisma.user.findMany({ where: { status: "ACTIVE", id: { not: userId } }, orderBy: { createdAt: "asc" }, include: { role: true, department: { select: { name: true } } } });
    const admin = everyone.find((u) => sameTenant(u, me) && userHasEffectivePermission(u, "accounting.timesheets.manage") && perfScopeOf(u) === "organization");
    return admin ? out(admin, "Timesheet administrator (no line manager set)", "Timesheet administrator") : null;
  }

  /** Never one's own. The line manager or resolved approver, or a timesheets.manage holder whose reach covers the person. */
  static async canDecide(actorId: string, ownerId: string): Promise<boolean> {
    if (!actorId || actorId === ownerId) return false;
    const [actor, owner] = await Promise.all([loadUser(actorId), loadUser(ownerId)]);
    if (!actor || !owner) return false;
    if (owner.reportingManagerId === actorId) return true;
    if (!sameTenant(actor, owner)) return false;
    if (userHasEffectivePermission(actor, "accounting.timesheets.manage")) {
      if (perfScopeOf(actor) === "organization") return true;
      const mine = [actor.userDepartment, actor.department?.name].filter(Boolean);
      if ((actor.departmentId && actor.departmentId === owner.departmentId) || (owner.userDepartment && mine.includes(owner.userDepartment))) return true;
    }
    return (await TimesheetWorkspaceService.approverFor(ownerId))?.id === actorId;
  }

  /** HR/M&E and administrators may reopen a submitted or approved week (never their own), with a reason. */
  static async canReopen(actorId: string, ownerId: string): Promise<boolean> {
    if (!actorId || actorId === ownerId) return false;
    const actor = await loadUser(actorId);
    if (!actor || perfScopeOf(actor) !== "organization" || !sameTenant(actor, await loadUser(ownerId))) return false;
    return isPerfAdmin(actor) || userHasEffectivePermission(actor, "accounting.timesheets.manage") || perfCan(actor, "config", "manage");
  }

  /** Is this person anyone's approver at all (opens the manager routes to a line manager without the accounting key)? */
  static async approvesSomeone(userId: string): Promise<boolean> {
    if (await prisma.user.count({ where: { reportingManagerId: userId, status: "ACTIVE" } })) return true;
    const me = await loadUser(userId);
    return !!me && ["HEAD", "HOD"].includes(String(me.departmentRole || "")) && !!me.departmentId;
  }

  /** Other people's weeks this person may see: those they could decide, and everyone's for a reopener. */
  static async teamWeeks(actorId: string) {
    const since = asDate(R.addDays(R.weekEndingOf(R.orgDay()), -7 * 12));
    const sheets = await prisma.timesheet.findMany({
      where: { userId: { not: actorId }, OR: [{ status: "SUBMITTED" }, { weekEnding: { gte: since } }] },
      orderBy: [{ weekEnding: "desc" }, { submittedAt: "asc" }],
      include: { user: { select: { id: true, firstName: true, lastName: true, email: true } } }
    });
    const allowed = new Map<string, { decide: boolean; reopen: boolean }>();
    for (const id of new Set(sheets.map((s) => s.userId))) allowed.set(id, { decide: await TimesheetWorkspaceService.canDecide(actorId, id), reopen: await TimesheetWorkspaceService.canReopen(actorId, id) });
    const visible = sheets.filter((s) => allowed.get(s.userId).decide || allowed.get(s.userId).reopen);
    const hours = await TimesheetWorkspaceService.hoursBySheet(visible);
    return visible.map((s) => ({ id: s.id, userId: s.userId, name: nameOf(s.user), weekEnding: dbDay(s.weekEnding), status: s.status, statusLabel: R.STATUS_LABEL[s.status] || s.status, submittedAt: s.submittedAt, hours: hours.get(s.id) || 0, canDecide: allowed.get(s.userId).decide && s.status === "SUBMITTED", canReopen: allowed.get(s.userId).reopen && ["SUBMITTED", "APPROVED"].includes(s.status) }));
  }

  // ---------------------------------------------------------------- hours
  /** Total hours (timesheet lines + task time) of each sheet's own week. Used by capacity and the queues. */
  static async hoursBySheet(sheets: Array<{ id: string; userId: string; weekEnding: Date }>): Promise<Map<string, number>> {
    const out = new Map<string, number>(sheets.map((s) => [s.id, 0]));
    if (!sheets.length) return out;
    const own = await prisma.timesheetEntry.groupBy({ by: ["timesheetId"], where: { timesheetId: { in: sheets.map((s) => s.id) } }, _sum: { hours: true } });
    own.forEach((r) => out.set(r.timesheetId, Number(r._sum.hours || 0)));
    const users = [...new Set(sheets.map((s) => s.userId))];
    const ends = sheets.map((s) => dbDay(s.weekEnding)).sort();
    const task = await prisma.$queryRawUnsafe<any[]>(`SELECT user_id, entry_date, minutes FROM perf_task_time_entries WHERE user_id IN (${q(users.length)}) AND entry_date BETWEEN ? AND ?`, ...users, R.addDays(ends[0], -6), ends[ends.length - 1]);
    const key = new Map(sheets.map((s) => [`${s.userId}|${dbDay(s.weekEnding)}`, s.id]));
    for (const t of task) { const id = key.get(`${t.user_id}|${R.weekEndingOf(dbDay(t.entry_date))}`); if (id) out.set(id, out.get(id) + Number(t.minutes) / 60); }
    out.forEach((v, k) => out.set(k, R.round2(v)));
    return out;
  }

  /** The utilisation ledger: approved weeks and their hours, for the people and window asked. */
  static async approvedWeekHours(userIds: string[], since: Date, until: Date) {
    const sheets = await prisma.timesheet.findMany({ where: { userId: { in: userIds }, status: "APPROVED", weekEnding: { gt: since, lt: until } }, select: { id: true, userId: true, weekEnding: true } });
    const hours = await TimesheetWorkspaceService.hoursBySheet(sheets);
    return sheets.map((s) => ({ userId: s.userId, weekEnding: dbDay(s.weekEnding), hours: hours.get(s.id) || 0 }));
  }

  static async linesFor(userId: string, weekEnding: string) {
    const days = R.weekDays(weekEnding);
    const sheet = await prisma.timesheet.findUnique({ where: { userId_weekEnding: { userId, weekEnding: asDate(weekEnding) } }, include: { entries: { orderBy: [{ date: "asc" }, { createdAt: "asc" }] }, approvedBy: { select: { id: true, firstName: true, lastName: true } } } });
    const task = await prisma.$queryRawUnsafe<any[]>("SELECT * FROM perf_task_time_entries WHERE user_id=? AND entry_date BETWEEN ? AND ? ORDER BY entry_date, created_at", userId, days[0], days[6]);
    const taskIds = [...new Set([...(sheet?.entries || []).map((e) => e.taskId), ...task.map((t) => t.task_id)].filter(Boolean))];
    const tasks = taskIds.length ? await prisma.task.findMany({ where: { id: { in: taskIds } }, select: { id: true, title: true, goalId: true, projectId: true } }) : [];
    const T = new Map(tasks.map((t) => [t.id, t]));
    const projectIds = [...new Set([...(sheet?.entries || []).map((e) => e.projectId), ...tasks.map((t) => t.projectId)].filter(Boolean))];
    const projects = projectIds.length ? await prisma.project.findMany({ where: { id: { in: projectIds } }, select: { id: true, name: true, goalId: true } }) : [];
    const P = new Map(projects.map((p) => [p.id, p]));
    // timer entries written before started_at existed are recognised by their audit row
    const logs = task.length ? await prisma.auditLog.findMany({ where: { userId, action: "TASK_TIME_LOGGED", entityId: { in: taskIds } }, select: { newValues: true } }).catch(() => []) : [];
    const timerIds = new Set(logs.map((l: any) => (l.newValues?.source === "timer" ? l.newValues?.entryId : null)).filter(Boolean));
    const line = (x: any) => {
      const t = T.get(x.taskId); const projectId = x.projectId || t?.projectId || null; const p = P.get(projectId);
      return { ...x, projectId, projectName: p?.name || "No project", taskTitle: t?.title || (x.taskId ? "Task" : "General project work"), goalLinked: !!(t?.goalId || p?.goalId) };
    };
    const lines = [
      ...(sheet?.entries || []).map((e) => line({ id: e.id, kind: "sheet", date: dbDay(e.date), hours: Number(e.hours), projectId: e.projectId, taskId: e.taskId, source: e.entrySource === "TIMER" ? "Timer" : "Manual", notes: e.notes, billable: e.billable, startedAt: null, createdAt: e.createdAt })),
      ...task.map((e) => line({ id: e.id, kind: "task", date: dbDay(e.entry_date), hours: R.round2(Number(e.minutes) / 60), projectId: null, taskId: e.task_id, source: e.started_at || timerIds.has(e.id) ? "Timer" : "Manual", notes: e.note, billable: false, startedAt: e.started_at ? new Date(e.started_at).toISOString() : null, createdAt: e.created_at }))
    ].sort((a, b) => a.date.localeCompare(b.date) || +new Date(a.startedAt || a.createdAt) - +new Date(b.startedAt || b.createdAt));
    return { sheet, lines };
  }

  static async timer(userId: string) {
    const t = (await prisma.$queryRawUnsafe<any[]>("SELECT t.task_id, t.started_at, k.title, p.name AS project FROM perf_task_timers t LEFT JOIN tasks k ON k.id=t.task_id LEFT JOIN projects p ON p.id=k.project_id WHERE t.user_id=?", userId))[0];
    const serverNow = new Date().toISOString();
    return t ? { running: true, taskId: t.task_id, taskTitle: t.title || "Task", projectName: t.project || "No project", startedAt: new Date(t.started_at).toISOString(), serverNow } : { running: false, serverNow };
  }

  // ---------------------------------------------------------------- the week
  static async view(actorId: string, weekInput: any, forUserId?: string | null) {
    const weekEnding = parseWeek(weekInput || R.orgDay());
    const userId = forUserId || actorId;
    const own = userId === actorId;
    const decide = own ? false : await TimesheetWorkspaceService.canDecide(actorId, userId);
    const reopen = own ? false : await TimesheetWorkspaceService.canReopen(actorId, userId);
    if (!own && !decide && !reopen) throw fail("You can only see your own timesheets and your team's.", 403);
    const [{ sheet, lines }, approver, owner] = await Promise.all([TimesheetWorkspaceService.linesFor(userId, weekEnding), TimesheetWorkspaceService.approverFor(userId), loadUser(userId)]);
    const status = sheet?.status || "NOT_STARTED";
    const timer = own ? await TimesheetWorkspaceService.timer(actorId) : { running: false, serverNow: new Date().toISOString() };
    const audit = sheet ? await prisma.timesheetAuditEvent.findMany({ where: { timesheetId: sheet.id }, orderBy: { createdAt: "asc" }, select: { id: true, action: true, actorId: true, actorName: true, description: true, details: true, createdAt: true } }) : [];
    const submitted = [...audit].reverse().find((a) => a.action === "SUBMITTED");
    const today = R.orgDay();
    const editable = own && R.isEditableStatus(status) && weekEnding <= R.weekEndingOf(today);
    return {
      weekEnding, weekStart: R.addDays(weekEnding, -6), days: R.weekDays(weekEnding), today, timeZone: R.ORG_TIME_ZONE,
      userId, ownerName: nameOf(owner), own,
      sheet: sheet ? { id: sheet.id, status, submittedAt: sheet.submittedAt, decidedAt: sheet.approvedAt, decidedBy: sheet.approvedBy ? nameOf(sheet.approvedBy) : null, comment: sheet.returnReason, submitReason: (submitted?.details as any)?.reason || null } : null,
      status, statusLabel: R.STATUS_LABEL[status] || status,
      lines, totals: R.totalsOf(lines, weekEnding),
      checks: R.submissionChecks(lines, weekEnding, { timerRunning: timer.running && R.weekEndingOf(R.orgDay((timer as any).startedAt)) === weekEnding, today }),
      timer, approver, audit,
      messages: audit.filter((a) => a.action === "MESSAGE_SENT").map((a) => ({ id: a.id, from: a.actorName, fromMe: a.actorId === actorId, text: (a.details as any)?.message || a.description, at: a.createdAt })),
      permissions: { edit: editable, submit: editable, decide: decide && status === "SUBMITTED", reopen: reopen && ["SUBMITTED", "APPROVED"].includes(status), message: (own && !!approver) || decide }
    };
  }

  /** Tasks the person is assigned to (open ones first) and the projects they can book general time to. */
  static async options(userId: string) {
    const assigned = await prisma.$queryRawUnsafe<any[]>("SELECT t.id, t.title, t.stage, t.project_id, t.goalId, p.name AS project FROM tasks t LEFT JOIN projects p ON p.id=t.project_id WHERE t.isTrashed=0 AND t.stage<>'archived' AND (JSON_SEARCH(t.team,'one',?) IS NOT NULL OR t.createdBy=?) ORDER BY (t.stage='completed'), p.name, t.title LIMIT 300", userId, userId);
    const projects = await prisma.project.findMany({ where: { isActive: true }, orderBy: { name: "asc" }, select: { id: true, name: true } });
    return { tasks: assigned.map((t) => ({ id: t.id, title: t.title, projectId: t.project_id, projectName: t.project || "No project", completed: t.stage === "completed", goalLinked: !!t.goalId })), projects };
  }

  // ---------------------------------------------------------------- writes
  static async assertOpen(userId: string, day: string) {
    const sheet = await prisma.timesheet.findUnique({ where: { userId_weekEnding: { userId, weekEnding: asDate(R.weekEndingOf(day)) } }, select: { status: true } });
    if (sheet && !R.isEditableStatus(sheet.status)) throw fail(`The week ending ${R.weekEndingOf(day)} is ${R.STATUS_LABEL[sheet.status].toLowerCase()} and read-only.`, 409);
  }

  static assertNotFuture(day: string) {
    if (day > R.orgDay()) throw fail("Time cannot be recorded for a future date.");
  }

  static async dayTotal(userId: string, day: string, excludeIds: string[] = []) {
    const [a, b] = await Promise.all([
      prisma.timesheetEntry.findMany({ where: { date: asDate(day), timesheet: { userId } }, select: { id: true, hours: true } }),
      prisma.$queryRawUnsafe<any[]>("SELECT id, minutes FROM perf_task_time_entries WHERE user_id=? AND entry_date=?", userId, day)
    ]);
    return R.round2(a.filter((x) => !excludeIds.includes(x.id)).reduce((n, x) => n + Number(x.hours), 0) + b.filter((x) => !excludeIds.includes(x.id)).reduce((n, x) => n + Number(x.minutes) / 60, 0));
  }

  static async ensureSheet(userId: string, weekEnding: string) {
    return prisma.timesheet.upsert({ where: { userId_weekEnding: { userId, weekEnding: asDate(weekEnding) } }, update: {}, create: { userId, weekEnding: asDate(weekEnding) } });
  }

  static async auditSheet(timesheetId: string, actorId: string, action: string, description: string, details?: any) {
    const actor = await loadUser(actorId);
    await prisma.timesheetAuditEvent.create({ data: { timesheetId, actorId, actorName: nameOf(actor) || "System", action, description: description.slice(0, 500), details: details ?? undefined } });
    await AuditService.log({ userId: actorId, action: `TIMESHEET_${action}`, entityType: "Timesheet", entityId: timesheetId, newValues: details || {} }).catch(() => undefined);
  }

  /**
   * Grid cells. A cell is the total of one (project, task, day); typing a value changes only the hand-typed part, never
   * time that came from a timer or from the task page. All cells are checked before any is written.
   */
  static async saveCells(userId: string, weekInput: any, cells: any[]) {
    const weekEnding = parseWeek(weekInput);
    if (!Array.isArray(cells) || cells.length > 500) throw fail("Send the changed cells.");
    await TimesheetWorkspaceService.assertOpen(userId, weekEnding);
    const { lines } = await TimesheetWorkspaceService.linesFor(userId, weekEnding);
    const days = R.weekDays(weekEnding);
    const plan = [];
    for (const c of cells) {
      const date = String(c.date || "").slice(0, 10);
      const value = c.hours === "" || c.hours == null ? 0 : Number(c.hours);
      if (!days.includes(date)) throw fail("A cell is outside the selected week.");
      // a task without a project keeps its hours as task time; only a task already on this week's grid can be typed into
      if (!c.projectId && !lines.some((l) => !l.projectId && l.taskId && l.taskId === c.taskId)) throw fail("This line has no project; edit it under Time entries.");
      const here = lines.filter((l) => (l.projectId || "") === (c.projectId || "") && (l.taskId || "") === (c.taskId || "") && l.date === date);
      const current = R.round2(here.reduce((n, l) => n + l.hours, 0));
      if (Math.abs(current - value) < 0.005) continue;
      const bad = R.manualHoursProblem(value, true);
      if (bad) throw fail(`${date}: ${bad}`);
      TimesheetWorkspaceService.assertNotFuture(date);
      const typed = here.filter((l) => l.kind === (c.projectId ? "sheet" : "task") && l.source === "Manual");
      const fixed = R.round2(current - typed.reduce((n, l) => n + l.hours, 0));
      const manual = R.round2(value - fixed);
      if (manual < 0) throw fail(`${date}: ${fixed}h of this cell came from the timer or the task page. Change those under Time entries.`);
      plan.push({ ...c, date, value, current, manual, typed });
    }
    for (const date of new Set(plan.map((p) => p.date))) {
      const delta = plan.filter((p) => p.date === date).reduce((n, p) => n + (p.value - p.current), 0);
      const total = R.round2((await TimesheetWorkspaceService.dayTotal(userId, date)) + delta);
      if (total > 24) throw fail(`${date} would total ${total} hours. A day holds at most 24.`);
    }
    for (const p of plan) {
      if (!p.projectId) continue;
      const project = await prisma.project.findUnique({ where: { id: p.projectId }, select: { id: true } });
      if (!project) throw fail("Project not found.");
      if (p.taskId) {
        const task = await prisma.task.findUnique({ where: { id: p.taskId }, select: { projectId: true, isTrashed: true } });
        if (!task || task.isTrashed || (task.projectId && task.projectId !== p.projectId)) throw fail("Choose an active task of that project.");
      }
    }
    if (!plan.length) return { changed: 0 };
    const sheet = await TimesheetWorkspaceService.ensureSheet(userId, weekEnding);
    await prisma.$transaction(async (tx) => {
      for (const p of plan) {
        if (!p.projectId) {
          for (const l of p.typed) await tx.$executeRawUnsafe("DELETE FROM perf_task_time_entries WHERE id=? AND user_id=?", l.id, userId);
          if (p.manual) {
            const task = await tx.task.findUnique({ where: { id: p.taskId }, select: { goalId: true } });
            const note = p.typed.map((l) => l.notes).filter(Boolean).join("; ").slice(0, 500) || null;
            await tx.$executeRawUnsafe("INSERT INTO perf_task_time_entries (id, task_id, user_id, goal_id, entry_date, minutes, note, created_at, updated_at, updated_by_id, started_at) VALUES (UUID(),?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),?,NULL)", p.taskId, userId, task?.goalId || null, p.date, Math.round(p.manual * 60), note, userId);
          }
          continue;
        }
        const [first, ...rest] = p.typed;
        if (rest.length) await tx.timesheetEntry.deleteMany({ where: { id: { in: rest.map((l) => l.id) } } });
        if (!p.manual) { if (first) await tx.timesheetEntry.delete({ where: { id: first.id } }); continue; }
        const notes = p.typed.map((l) => l.notes).filter(Boolean).join("; ").slice(0, 500) || null;
        if (first) await tx.timesheetEntry.update({ where: { id: first.id }, data: { hours: new Decimal(p.manual), notes } });
        else await tx.timesheetEntry.create({ data: { timesheetId: sheet.id, projectId: p.projectId, taskId: p.taskId || null, date: asDate(p.date), hours: new Decimal(p.manual), entrySource: "MANUAL" } });
      }
    });
    await TimesheetWorkspaceService.auditSheet(sheet.id, userId, "DRAFT_SAVED", `Saved ${plan.length} grid change${plan.length === 1 ? "" : "s"}`, { cells: plan.map((p) => ({ date: p.date, projectId: p.projectId, taskId: p.taskId || null, from: p.current, to: p.value })) });
    return { changed: plan.length };
  }

  /** Copy the previous week's lines and hours (never into a future date). Asks before replacing hand-typed lines. */
  static async copyPrevious(userId: string, weekInput: any, overwrite: boolean) {
    const weekEnding = parseWeek(weekInput);
    await TimesheetWorkspaceService.assertOpen(userId, weekEnding);
    const prev = await TimesheetWorkspaceService.linesFor(userId, R.addDays(weekEnding, -7));
    // lines of a task without a project are copied as task time; a task trashed since then is left out
    const loose = [...new Set(prev.lines.filter((l) => !l.projectId && l.taskId).map((l) => l.taskId))];
    const live = new Map((loose.length ? await prisma.task.findMany({ where: { id: { in: loose }, isTrashed: false }, select: { id: true, goalId: true } }) : []).map((t) => [t.id, t]));
    const source = prev.lines.filter((l) => l.projectId || live.has(l.taskId));
    if (!source.length) throw fail("The previous week has no time to copy.", 400);
    const cur = await TimesheetWorkspaceService.linesFor(userId, weekEnding);
    const typed = cur.lines.filter((l) => l.kind === "sheet" && l.source === "Manual");
    if (typed.length && !overwrite) throw fail(`This week already has ${typed.length} hand-entered line${typed.length === 1 ? "" : "s"}.`, 409, { code: "OVERWRITE", count: typed.length });
    const today = R.orgDay();
    const grouped = new Map<string, any>();
    let skipped = 0;
    for (const l of source) {
      const date = R.addDays(l.date, 7);
      if (date > today) { skipped++; continue; }
      const k = `${l.projectId || ""}|${l.taskId || ""}|${date}`;
      const g = grouped.get(k) || { projectId: l.projectId, taskId: l.taskId || null, date, hours: 0, billable: l.billable };
      g.hours += l.hours;
      grouped.set(k, g);
    }
    if (!grouped.size) throw fail("Every day to copy is still in the future.");
    const sheet = await TimesheetWorkspaceService.ensureSheet(userId, weekEnding);
    // timer and task-page time already on a day stays and counts towards the copied figure. For a task without a project
    // that is all its time: nothing of it is replaced, the day is only topped up
    const kept = cur.lines.filter((l) => !(l.kind === "sheet" && l.source === "Manual"));
    const rows = [...grouped.values()].map((g) => {
      const have = kept.filter((l) => (l.projectId || "") === (g.projectId || "") && (l.taskId || "") === (g.taskId || "") && l.date === g.date).reduce((n, l) => n + l.hours, 0);
      return { ...g, hours: Math.round(Math.max(0, g.hours - have) * 4) / 4 };
    }).filter((g) => g.hours > 0);
    for (const date of new Set(rows.map((r) => r.date))) {
      const total = rows.filter((r) => r.date === date).reduce((n, r) => n + r.hours, 0) + kept.filter((l) => l.date === date).reduce((n, l) => n + l.hours, 0);
      if (total > 24) throw fail(`${date} would total more than 24 hours.`);
    }
    await prisma.$transaction([
      prisma.timesheetEntry.deleteMany({ where: { id: { in: typed.map((l) => l.id) } } }),
      prisma.timesheetEntry.createMany({ data: rows.filter((r) => r.projectId).map((r) => ({ timesheetId: sheet.id, projectId: r.projectId, taskId: r.taskId, date: asDate(r.date), hours: new Decimal(r.hours), billable: !!r.billable, entrySource: "MANUAL" })) }),
      ...rows.filter((r) => !r.projectId).map((r) => prisma.$executeRawUnsafe("INSERT INTO perf_task_time_entries (id, task_id, user_id, goal_id, entry_date, minutes, note, created_at, updated_at, updated_by_id, started_at) VALUES (UUID(),?,?,?,?,?,NULL,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),?,NULL)", r.taskId, userId, live.get(r.taskId)?.goalId || null, r.date, Math.round(r.hours * 60), userId))
    ]);
    await TimesheetWorkspaceService.auditSheet(sheet.id, userId, "WEEK_COPIED", `Copied ${rows.length} line${rows.length === 1 ? "" : "s"} from the previous week`, { copied: rows.length, skippedFuture: skipped, replaced: typed.length });
    return { copied: rows.length, skippedFuture: skipped, replaced: typed.length };
  }

  private static async taskTimeRow(userId: string, id: string) {
    const e = (await prisma.$queryRawUnsafe<any[]>("SELECT * FROM perf_task_time_entries WHERE id=?", id))[0];
    if (!e) throw fail("Entry not found.", 404);
    if (e.user_id !== userId) throw fail("You can only change your own timesheet.", 403);
    await TimesheetWorkspaceService.assertOpen(userId, dbDay(e.entry_date));
    return e;
  }

  static async updateTaskTime(userId: string, id: string, body: any) {
    const e = await TimesheetWorkspaceService.taskTimeRow(userId, id);
    const date = String(body?.date || dbDay(e.entry_date)).slice(0, 10);
    const sameHours = Math.abs(Number(body?.hours) - R.round2(Number(e.minutes) / 60)) < 0.005;
    const bad = sameHours ? null : R.manualHoursProblem(body?.hours);
    if (bad) throw fail(bad);
    TimesheetWorkspaceService.assertNotFuture(date);
    if (R.weekEndingOf(date) !== R.weekEndingOf(dbDay(e.entry_date))) throw fail("Keep the entry in its own week.");
    const minutes = sameHours ? Number(e.minutes) : Math.round(Number(body.hours) * 60);
    const total = R.round2((await TimesheetWorkspaceService.dayTotal(userId, date, [id])) + minutes / 60);
    if (total > 24) throw fail(`That day would total ${total} hours. A day holds at most 24.`);
    const note = body?.notes === undefined ? e.note : String(body.notes || "").trim().slice(0, 500) || null;
    await prisma.$executeRawUnsafe("UPDATE perf_task_time_entries SET entry_date=?, minutes=?, note=?, updated_at=UTC_TIMESTAMP(3), updated_by_id=? WHERE id=?", date, minutes, note, userId, id);
    const sheet = await TimesheetWorkspaceService.ensureSheet(userId, R.weekEndingOf(date));
    await TimesheetWorkspaceService.auditSheet(sheet.id, userId, "ENTRY_UPDATED", `Changed task time on ${date} to ${R.round2(minutes / 60)} hours`, { entryId: id, date, fromMinutes: Number(e.minutes), minutes });
    return { id };
  }

  static async deleteTaskTime(userId: string, id: string) {
    const e = await TimesheetWorkspaceService.taskTimeRow(userId, id);
    const date = dbDay(e.entry_date);
    await prisma.$executeRawUnsafe("DELETE FROM perf_task_time_entries WHERE id=?", id);
    const sheet = await TimesheetWorkspaceService.ensureSheet(userId, R.weekEndingOf(date));
    await TimesheetWorkspaceService.auditSheet(sheet.id, userId, "ENTRY_DELETED", `Removed ${R.round2(Number(e.minutes) / 60)} hours of task time on ${date}`, { entryId: id, date, minutes: Number(e.minutes), taskId: e.task_id });
    return { id };
  }

  // ---------------------------------------------------------------- workflow
  static async notify(userId: string, type: string, title: string, message: string, sheet: { id: string; userId: string; weekEnding: any }, senderId: string) {
    const link = `/performance/timesheets?week=${dbDay(sheet.weekEnding)}${userId === sheet.userId ? "" : `&user=${sheet.userId}`}`;
    await prisma.notification.create({ data: { userId, title, message: message.slice(0, 2000), type, relatedEntity: "TIMESHEET", relatedEntityId: sheet.id, data: { timesheetId: sheet.id, senderId, path: link } } }).catch(() => undefined);
  }

  static async submit(userId: string, timesheetId: string, reason?: string) {
    const sheet = await prisma.timesheet.findUnique({ where: { id: timesheetId } });
    if (!sheet) throw fail("Timesheet not found", 404);
    if (sheet.userId !== userId) throw fail("You can only submit your own timesheet", 403);
    if (!R.isEditableStatus(sheet.status)) throw fail(`Only a draft, rejected or returned week can be submitted (current status: ${sheet.status})`, 409);
    const weekEnding = dbDay(sheet.weekEnding);
    const view = await TimesheetWorkspaceService.view(userId, weekEnding);
    const blocked = view.checks.filter((c) => c.blocking);
    if (blocked.length) throw fail(blocked.map((c) => c.detail).join(" "));
    const why = String(reason || "").trim().slice(0, 500);
    if (view.totals.logged < view.totals.expected && why.length < 5) throw fail(`This week has ${view.totals.logged}h of the expected ${view.totals.expected}h. Say why before submitting.`, 400, { code: "REASON_REQUIRED" });
    if (!view.approver) throw fail("No one can approve this timesheet: no line manager is set and there is no timesheet administrator. Ask HR to set your line manager.", 409);
    const n = await prisma.timesheet.updateMany({ where: { id: timesheetId, status: sheet.status }, data: { status: "SUBMITTED", submittedAt: new Date(), returnReason: null, approvedAt: null, approvedById: null } });
    if (!n.count) throw fail("This timesheet changed in the meantime. Reload and try again.", 409);
    await TimesheetWorkspaceService.auditSheet(timesheetId, userId, "SUBMITTED", `Submitted ${view.totals.logged} hours to ${view.approver.name}`, { totalHours: view.totals.logged, approverId: view.approver.id, reason: why || null, entryCount: view.lines.length });
    await TimesheetWorkspaceService.notify(view.approver.id, "TIMESHEET_SUBMITTED", `Timesheet from ${view.ownerName} is waiting for you`, `Week ending ${weekEnding}: ${view.totals.logged} hours.${why ? ` Reason for short hours: ${why}` : ""}`, sheet, userId);
    return prisma.timesheet.findUnique({ where: { id: timesheetId } });
  }

  static async decide(actorId: string, timesheetId: string, decision: "APPROVED" | "RETURNED" | "CLARIFICATION", comment?: string) {
    const sheet = await prisma.timesheet.findUnique({ where: { id: timesheetId } });
    if (!sheet) throw fail("Timesheet not found", 404);
    if (sheet.userId === actorId) throw fail("No one can approve or reject their own timesheet.", 403);
    if (!(await TimesheetWorkspaceService.canDecide(actorId, sheet.userId))) throw fail("You are not the approver for this person's timesheet.", 403);
    if (sheet.status !== "SUBMITTED") throw fail(`Only submitted timesheets can be decided (current status: ${sheet.status})`, 409);
    const why = String(comment || "").trim().slice(0, 500);
    if (decision !== "APPROVED" && !why) throw fail("Say what needs to be corrected or clarified.");
    const n = await prisma.timesheet.updateMany({ where: { id: timesheetId, status: "SUBMITTED" }, data: { status: decision, approvedById: actorId, approvedAt: new Date(), returnReason: why || null } });
    if (!n.count) throw fail("This timesheet has already been decided.", 409);
    const text = { APPROVED: ["APPROVED", "Approved timesheet", "approved"], RETURNED: ["RETURNED", "Rejected timesheet", "rejected"], CLARIFICATION: ["CLARIFICATION_REQUESTED", "Asked for clarification", "returned with a question"] }[decision];
    await TimesheetWorkspaceService.auditSheet(timesheetId, actorId, text[0], why ? `${text[1]}: ${why}` : text[1], { employeeId: sheet.userId, comment: why || null });
    await TimesheetWorkspaceService.notify(sheet.userId, `TIMESHEET_${text[0]}`, `Your timesheet was ${text[2]}`, `Week ending ${dbDay(sheet.weekEnding)}.${why ? ` ${why}` : ""}`, sheet, actorId);
    return prisma.timesheet.findUnique({ where: { id: timesheetId } });
  }

  static async reopen(actorId: string, timesheetId: string, reason?: string) {
    const sheet = await prisma.timesheet.findUnique({ where: { id: timesheetId } });
    if (!sheet) throw fail("Timesheet not found", 404);
    if (!(await TimesheetWorkspaceService.canReopen(actorId, sheet.userId))) throw fail("Only HR/M&E or an administrator can reopen a timesheet, and never their own.", 403);
    if (!["SUBMITTED", "APPROVED"].includes(sheet.status)) throw fail("Only a submitted or approved week needs reopening.", 409);
    const why = String(reason || "").trim().slice(0, 500);
    if (why.length < 5) throw fail("Give the reason for reopening.");
    await prisma.timesheet.update({ where: { id: timesheetId }, data: { status: "DRAFT", submittedAt: null, approvedAt: null, approvedById: null, returnReason: null } });
    await TimesheetWorkspaceService.auditSheet(timesheetId, actorId, "REOPENED", `Reopened: ${why}`, { from: sheet.status, reason: why });
    await TimesheetWorkspaceService.notify(sheet.userId, "TIMESHEET_REOPENED", "Your timesheet was reopened", `Week ending ${dbDay(sheet.weekEnding)}. ${why}`, sheet, actorId);
    return { id: timesheetId, status: "DRAFT" };
  }

  /** A message on the timesheet: the owner writes to their approver, an approver writes back to the owner. */
  static async message(senderId: string, timesheetId: string, recipientId: string | null, message: string) {
    const body = String(message || "").trim();
    if (!body) throw fail("Enter a message.");
    if (body.length > 2000) throw fail("Message must be 2,000 characters or fewer");
    const sheet = await prisma.timesheet.findUnique({ where: { id: timesheetId } });
    if (!sheet) throw fail("Timesheet not found", 404);
    let to = recipientId;
    if (sheet.userId === senderId) {
      to = to || (await TimesheetWorkspaceService.approverFor(senderId))?.id || null;
      if (!to) throw fail("There is no approver to message.", 409);
      if (!(await TimesheetWorkspaceService.canDecide(to, senderId))) throw fail("The selected user cannot approve this timesheet", 403);
    } else {
      if (!(await TimesheetWorkspaceService.canDecide(senderId, sheet.userId))) throw fail("You can only message about your own timesheet or one you approve.", 403);
      to = sheet.userId;
    }
    const [sender, recipient] = await Promise.all([loadUser(senderId), loadUser(to)]);
    if (!recipient || recipient.status !== "ACTIVE") throw fail("The recipient is unavailable", 404);
    await TimesheetWorkspaceService.notify(to, "TIMESHEET_MESSAGE", `Message from ${nameOf(sender)} about a timesheet`, body, sheet, senderId);
    await TimesheetWorkspaceService.auditSheet(timesheetId, senderId, "MESSAGE_SENT", `Sent message to ${nameOf(recipient)}`, { recipientId: to, message: body });
    return { sentTo: nameOf(recipient) };
  }
}
