// @ts-nocheck
/**
 * Performance task controls (UAT workstream 07, Kanban tasks & alerts).
 *  - deadline sweep: amber warning inside the policy window (taskAmberWindowDays), red flag once overdue; one notice per
 *    task, zone and due date (PerformanceNotificationCentre dedupe), completed work is never warned.
 *  - team board: the manager's authorised team tasks with assignee / priority / stage filters and status counts.
 *  - reopen requests: a completed goal-linked task is reopened only after the assigning manager (or HR) approves.
 *  - time entries: minutes logged against a task, its employee and its strategic parent goal; edits keep the prior value.
 *  - evidence lock: a goal-linked task inside the period of a locked (signed) review cannot be deleted or changed.
 * Tables: migration 20261128100000_perf_task_controls.
 */
import { uatNow } from "../utils/uatHarness";
import { maybeDoubleRun } from "../utils/qaFaults";
import { randomUUID } from "crypto";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { perfActor, reportUserIds, departmentUserIds } from "./PerformanceScope";
import { normaliseTaskStage } from "./TaskCollaborationService";
import { TaskAccess } from "./TaskAccess";
import { TimesheetWorkspaceService } from "./TimesheetWorkspaceService";
import { orgDay, splitTimer } from "./timesheetRules";

export class TaskControlError extends Error {
  statusCode: number;
  code?: string;
  extra?: any;
  constructor(message: string, statusCode = 400, code?: string, extra?: any) { super(message); this.statusCode = statusCode; this.code = code; this.extra = extra; }
}
const rows = (sql: string, ...p: any[]) => prisma.$queryRawUnsafe<any[]>(sql, ...p);
const exec = (sql: string, ...p: any[]) => prisma.$executeRawUnsafe(sql, ...p);
const day = (d: any) => new Date(d).toISOString().slice(0, 10);
const nameOf = (u: any) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || u.id : null);
const team = (t: any) => (Array.isArray(t?.team) ? t.team.map((m: any) => String(typeof m === "string" ? m : m?.id ?? m?.userId ?? "")).filter(Boolean) : []);
// HR as its own word in the role name (HR/M&E Manager, HR Officer) counts as HR, the same rule as the settings guard (DEF-016)
const HR_ROLE = /^(admin|super admin|hr manager|ceo|system administrator)$|(^|[^a-z])hr([^a-z]|$)/i;
const OPEN = (t: any) => !t.isTrashed && !["completed", "archived"].includes(normaliseTaskStage(t.stage));
const realStage = (t: any) => {
  const s = normaliseTaskStage(t.stage);
  if (s === "overdue" && /^overdue_[a-z_]+$/.test(String(t.overdueStatus || "")) && t.overdueStatus !== "overdue_overdue") return String(t.overdueStatus).slice(8);
  return s;
};

async function loadActor(userOrId: any) {
  const id = typeof userOrId === "string" ? userOrId : userOrId?.id;
  return id ? prisma.user.findUnique({ where: { id }, include: { role: true } }) : null;
}
const isHrLike = (u: any) => !!u && (HR_ROLE.test(String(u.role?.name || "")) || /^(HEAD|HOD|DEPUTY)$/i.test(String(u.departmentRole || "")));

/** Parent chain of a goal, top first (the breadcrumb shown on the board and the time form). */
async function goalBreadcrumb(goalId: string | null) {
  const out: any[] = [];
  let id = goalId;
  for (let i = 0; id && i < 8; i++) {
    const g = await prisma.performanceGoal.findUnique({ where: { id }, select: { id: true, title: true, parentGoalId: true } });
    if (!g) break;
    out.unshift({ id: g.id, title: g.title });
    id = g.parentGoalId;
  }
  return out;
}

export class PerformanceTaskControlService {
  // ---------------------------------------------------------------- permitted assignees (PM-07-001)
  /** Who the caller may assign to work under this goal: themselves, the goal owner, their reports (and their department when scoped so); organisation-scope users any active person. */
  static async permittedAssignees(goalId: string, user: any) {
    const goal = await prisma.performanceGoal.findUnique({ where: { id: goalId }, select: { id: true, title: true, type: true, parentGoalId: true, assignedToId: true, createdById: true, endDate: true, departmentName: true } });
    if (!goal) throw new TaskControlError("Goal not found.", 404);
    const a = await perfActor(user);
    let ids: string[];
    if (a.org || a.isAdmin) ids = (await prisma.user.findMany({ where: { status: "ACTIVE" }, select: { id: true } })).map((u) => u.id);
    else {
      const s = new Set<string>([a.id, ...(goal.assignedToId ? [goal.assignedToId] : []), ...(await reportUserIds(a.id))]);
      if (a.scope === "department") for (const id of await departmentUserIds(a)) s.add(id);
      ids = [...s];
    }
    const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, email: true } });
    const crumb = await goalBreadcrumb(goal.id);
    const parent = goal.parentGoalId ? crumb.find((g) => g.id === goal.parentGoalId) || null : null;
    return { goal: { id: goal.id, title: goal.title, type: goal.type, endDate: goal.endDate, ownerId: goal.assignedToId }, parentObjective: parent, breadcrumb: crumb, assignees: users.map((u) => ({ id: u.id, name: nameOf(u) })).sort((x, y) => String(x.name).localeCompare(String(y.name))) };
  }

  /** Refuses an assignee outside the permitted list for this goal (server side, so a tampered request fails too). */
  static async assertPermittedAssignees(goalId: string, creatorId: string, assigneeIds: string[]) {
    const creator = await prisma.user.findUnique({ where: { id: creatorId }, include: { role: true } });
    if (!creator || !assigneeIds.length) return;
    const p = await PerformanceTaskControlService.permittedAssignees(goalId, creator);
    const ok = new Set(p.assignees.map((x) => x.id));
    const bad = assigneeIds.filter((id) => !ok.has(id));
    if (bad.length) throw new TaskControlError("You can only assign work under this goal to people on your permitted assignee list.", 403);
  }

  // ---------------------------------------------------------------- task audit (PM-07-001, 002, 006, 011)
  static async taskAudit(taskId: string, user: any) {
    const task = await prisma.task.findUnique({ where: { id: taskId }, include: { goal: { select: { id: true, title: true } } } });
    if (!task) throw new TaskControlError("Task not found.", 404);
    const ids = team(task);
    const access = await TaskAccess.evaluate(task, await loadActor(user));
    if (!access.canRead) throw new TaskControlError("You cannot see the audit of this task.", 403);
    const logs = await rows("SELECT id, action, userId, oldValues, newValues, createdAt FROM audit_logs WHERE entityType='Task' AND entityId=? ORDER BY createdAt ASC, id ASC LIMIT 300", taskId);
    const uids = [...new Set([...logs.map((l) => l.userId), task.createdBy, ...ids].filter(Boolean))];
    const users = await prisma.user.findMany({ where: { id: { in: uids } }, select: { id: true, firstName: true, lastName: true, email: true } });
    const nm = new Map(users.map((u) => [u.id, nameOf(u)]));
    const j = (v: any) => (typeof v === "string" ? (() => { try { return JSON.parse(v); } catch { return v; } })() : v);
    const label: any = { TASK_CREATED: "Task created", TASK_STAGE_CHANGED: "Status changed", TASK_STAGE_UPDATE_FAILED: "Status change failed", TASK_EVIDENCE_CHANGE_REFUSED: "Change to signed evidence refused", TASK_REOPEN_REQUESTED: "Reopen requested", TASK_REOPEN_APPROVED: "Reopen approved", TASK_REOPEN_REJECTED: "Reopen declined", TASK_TIME_LOGGED: "Time recorded", TASK_TIME_CHANGED: "Time changed", TASK_DEADLINE_CHECK: "Deadline check" };
    return {
      task: { id: task.id, title: task.title, stage: normaliseTaskStage(task.stage), dueDate: day(task.date), goal: task.goal, owners: ids.map((id) => ({ id, name: nm.get(id) || null })), createdBy: task.createdBy, createdByName: nm.get(task.createdBy) || null, createdAt: task.createdAt, completedAt: (task.taskMetadata as any)?.completedAt || null },
      events: logs.map((l) => ({ id: l.id, at: l.createdAt, action: l.action, label: label[l.action] || String(l.action).replace(/_/g, " ").toLowerCase(), by: l.userId, byName: nm.get(l.userId) || null, before: j(l.oldValues), after: j(l.newValues) }))
    };
  }

  // ---------------------------------------------------------------- evidence lock (PM-07-011)
  /** The locked review this goal-linked task is evidence for (reviewee on the task, due date inside the review period). */
  static async lockingReview(task: any) {
    if (!task || !task.goalId) return null;
    const goal = await prisma.performanceGoal.findUnique({ where: { id: task.goalId }, select: { assignedToId: true } });
    const people = [...new Set([...team(task), goal?.assignedToId].filter(Boolean))];
    if (!people.length || !task.date) return null;
    const d = new Date(task.date);
    // evidence = the task, or its goal, is in the locked review's frozen quantitative snapshot
    const locked = await prisma.performanceReview.findMany({
      where: { revieweeId: { in: people }, isLocked: true, reviewStartDate: { lte: d }, reviewEndDate: { gte: d } },
      select: { id: true, title: true, reviewPeriod: true, lockedAt: true, finalizedAt: true, revieweeId: true, quantitativeSnapshot: true }
    });
    for (const r of locked) {
      const snap: any = r.quantitativeSnapshot || {};
      const inTasks = Array.isArray(snap.tasks) && snap.tasks.some((x: any) => (x?.taskId || x?.id) === task.id);
      const inGoals = Array.isArray(snap.goals) && snap.goals.some((x: any) => (x?.goalId || x?.id) === task.goalId);
      if (inTasks || inGoals) { const { quantitativeSnapshot, ...rest } = r; return rest; }
    }
    return null;
  }

  /** Refuses a delete or change of signed review evidence; the refused attempt is audited. */
  static async assertNotSignedEvidence(taskOrId: any, actorId: string | null | undefined, attempt: string, detail: any = {}) {
    const task = typeof taskOrId === "string" ? await prisma.task.findUnique({ where: { id: taskOrId } }) : taskOrId;
    const review = await PerformanceTaskControlService.lockingReview(task);
    if (!review) return;
    await AuditService.log({ userId: actorId || null, action: "TASK_EVIDENCE_CHANGE_REFUSED", entityType: "Task", entityId: String(task.id), newValues: { attempt, reviewId: review.id, reviewPeriod: review.reviewPeriod, ...detail } }).catch(() => undefined);
    throw new TaskControlError(`This task is evidence on the signed review "${review.title}" (${review.reviewPeriod}), which is locked. It cannot be ${attempt === "delete" ? "deleted" : "changed"}; raise a restatement through HR instead.`, 409);
  }

  // ---------------------------------------------------------------- completion stamp (PM-07-002)
  /** Metadata patch written with a stage change: completion time and actor, and the prior completion kept on reopen. */
  static stageMetadata(task: any, nextStage: string, actorId: string | null | undefined) {
    const meta = task.taskMetadata && typeof task.taskMetadata === "object" && !Array.isArray(task.taskMetadata) ? { ...task.taskMetadata } : {};
    const from = normaliseTaskStage(task.stage);
    const now = uatNow().toISOString();
    const history = Array.isArray(meta.stageHistory) ? meta.stageHistory.slice(-49) : [];
    history.push({ from, to: nextStage, by: actorId || null, at: now });
    meta.stageHistory = history;
    if (nextStage === "completed" && from !== "completed") { meta.completedAt = now; meta.completedById = actorId || null; }
    if (from === "completed" && nextStage !== "completed") {
      const prior = Array.isArray(meta.completionHistory) ? meta.completionHistory : [];
      if (meta.completedAt) prior.push({ completedAt: meta.completedAt, completedById: meta.completedById || null, reopenedAt: now, reopenedById: actorId || null });
      meta.completionHistory = prior;
      meta.completedAt = null; meta.completedById = null;
    }
    if (nextStage === "completed") { delete meta.deadlineZone; }
    return meta;
  }

  // ---------------------------------------------------------------- deadline sweep (PM-07-003..005)
  /**
   * Checks open performance tasks against their due date. asOf defaults to now (the scheduled run); a different date is a
   * controlled test-clock run and must name its tasks, so a simulated date never touches other people's work.
   */
  static async deadlineSweep(input: any, actor: any) {
    const asOfRaw = input?.asOf ? new Date(input.asOf) : uatNow();
    if (Number.isNaN(asOfRaw.getTime())) throw new TaskControlError("asOf must be a date.");
    const simulated = day(asOfRaw) !== day(uatNow());
    const taskIds = Array.isArray(input?.taskIds) ? input.taskIds.map(String).filter(Boolean) : [];
    if (simulated && !taskIds.length) throw new TaskControlError("A run with a simulated date must name the tasks it checks (taskIds).");
    if (actor) {
      const u = await loadActor(actor);
      const a = await perfActor(actor);
      if (!a.org && !a.isAdmin && !isHrLike(u)) throw new TaskControlError("Only HR or an administrator runs the deadline check by hand.", 403);
    }
    const { PerformancePolicyService } = await import("./PerformancePolicyService");
    // P2: an optional policy scope (e.g. a UAT fixture scope); falls back to the organisation scope.
    const pscope = String(input?.policyScope || "organisation").slice(0, 120);
    let wpol: any = await PerformancePolicyService.resolve("taskAmberWindowDays", asOfRaw, pscope);
    if (wpol.fallback && pscope !== "organisation") wpol = await PerformancePolicyService.resolve("taskAmberWindowDays", asOfRaw, "organisation");
    const windowDays = Number(wpol.value);
    const where: any = { isTrashed: false, OR: [{ goalId: { not: null } }, { isPerformanceTask: true }] };
    if (taskIds.length) where.id = { in: taskIds };
    const tasks = await prisma.task.findMany({ where, select: { id: true, title: true, date: true, stage: true, overdueStatus: true, team: true, createdBy: true, goalId: true, isTrashed: true, isOverdue: true, taskMetadata: true } });
    const { PerformanceNotificationCentre } = await import("./PerformanceNotificationCentre");
    const runId = randomUUID();
    const asOfDay = day(asOfRaw);
    const results: any[] = [];
    for (const t of tasks) {
      const due = day(t.date);
      const stage = realStage(t);
      if (!OPEN(t)) { results.push({ taskId: t.id, stage, zone: "COMPLETE", action: "NONE" }); continue; }
      const daysLeft = Math.round((+new Date(due) - +new Date(asOfDay)) / 86400000);
      const zone = daysLeft < 0 ? "RED" : daysLeft <= windowDays ? "AMBER" : "NONE";
      const meta = t.taskMetadata && typeof t.taskMetadata === "object" && !Array.isArray(t.taskMetadata) ? { ...t.taskMetadata } : {};
      if (zone === "NONE") { results.push({ taskId: t.id, stage, zone, daysLeft, action: "NONE" }); continue; }
      meta.deadlineZone = { zone, asOf: asOfDay, due, daysOverdue: zone === "RED" ? -daysLeft : 0, daysLeft: zone === "AMBER" ? daysLeft : 0, simulated, windowDays, checkedAt: new Date().toISOString() };
      const data: any = { taskMetadata: meta };
      if (zone === "RED" && !simulated && !t.isOverdue) { data.isOverdue = true; data.originalStage = stage; data.overdueStatus = `overdue_${stage}`; }
      await prisma.task.update({ where: { id: t.id }, data });
      const assignees = team(t);
      const managers = zone === "RED" ? (await prisma.user.findMany({ where: { id: { in: assignees } }, select: { reportingManagerId: true } })).map((u) => u.reportingManagerId) : [];
      const recipients = zone === "RED" ? [...assignees, t.createdBy, ...managers] : assignees.length ? assignees : [t.createdBy];
      const sent = await PerformanceNotificationCentre.send({
        userIds: recipients,
        category: zone === "RED" ? "TASK_OVERDUE" : "ROUTINE_REMINDERS",
        dedupeKey: `TASK_${zone}:${t.id}:${due}`,
        runId,
        title: zone === "RED" ? `Task overdue: ${t.title}` : `Task due soon: ${t.title}`,
        message: zone === "RED"
          ? `Task ${t.id} "${t.title}" was due ${due} and is ${-daysLeft} day${-daysLeft === 1 ? "" : "s"} overdue (Red).`
          : `Task ${t.id} "${t.title}" is due ${due}, ${daysLeft} day${daysLeft === 1 ? "" : "s"} away (Amber, ${windowDays}-day warning window).`,
        path: `/tasks?task=${t.id}`,
        relatedEntity: "Task",
        relatedEntityId: t.id,
        data: { taskId: t.id, dueDate: due, zone }
      });
      results.push({ taskId: t.id, stage, zone, daysLeft, action: "NOTIFIED", sent: sent.map((s) => ({ userId: s.userId, status: s.status })) });
    }
    // Reminders chosen on a task (taskMetadata.workspace.reminder.offsetDays: 2, 1 or 0 days before the due date): one notice per task, due date and offset.
    for (const t of tasks) {
      if (!OPEN(t)) continue;
      const ws = t.taskMetadata && typeof t.taskMetadata === "object" ? (t.taskMetadata as any).workspace : null;
      const off = ws?.reminder?.offsetDays;
      if (off === null || off === undefined || ![0, 1, 2].includes(Number(off))) continue;
      const due = day(t.date);
      if (day(new Date(+new Date(due) - Number(off) * 86400000)) !== asOfDay) continue;
      const recipients = [...team(t), ws?.reviewerId].filter(Boolean);
      const sent = await PerformanceNotificationCentre.send({
        userIds: recipients.length ? recipients : [t.createdBy], category: "ROUTINE_REMINDERS", dedupeKey: `TASK_REMINDER:${t.id}:${due}:${off}`, runId,
        title: `Reminder: ${t.title}`, message: `"${t.title}" is due ${Number(off) === 0 ? "today" : Number(off) === 1 ? "tomorrow" : "in 2 days"} (${due}).`,
        path: `/performance/tasks/${t.id}`, relatedEntity: "Task", relatedEntityId: t.id, data: { taskId: t.id, dueDate: due, reminder: Number(off) }
      }).catch(() => []);
      results.push({ taskId: t.id, stage: realStage(t), zone: "REMINDER", action: "REMINDED", sent: sent.map((x: any) => ({ userId: x.userId, status: x.status })) });
    }
    await AuditService.log({ userId: actor?.id || null, action: "TASK_DEADLINE_CHECK", entityType: "Task", entityId: runId, newValues: { asOf: asOfDay, simulated, windowDays, checked: tasks.length, amber: results.filter((r) => r.zone === "AMBER").length, red: results.filter((r) => r.zone === "RED").length } }).catch(() => undefined);
    return { runId, asOf: asOfDay, simulated, windowDays, checked: tasks.length, results };
  }

  /** The scheduler entry named in the UAT form (checkGoalStatus): the same deadline check. */
  static checkGoalStatus(input: any, actor: any) { return PerformanceTaskControlService.deadlineSweep(input, actor); }

  // ---------------------------------------------------------------- team board (PM-07-005, PM-07-008)
  static async teamBoard(user: any, q: any = {}) {
    const a = await perfActor(user);
    const people = new Set<string>([a.id, ...(await reportUserIds(a.id))]);
    if (a.scope === "department") for (const id of await departmentUserIds(a)) people.add(id);
    const all = await prisma.task.findMany({
      where: { isTrashed: false, stage: { not: "archived" }, OR: [{ goalId: { not: null } }, { isPerformanceTask: true }] },
      select: { id: true, title: true, date: true, stage: true, overdueStatus: true, isOverdue: true, priority: true, team: true, createdBy: true, goalId: true, department: true, taskMetadata: true, goal: { select: { id: true, title: true } } },
      orderBy: { date: "asc" }
    });
    const visible = all.filter((t) => a.org || t.createdBy === a.id || team(t).some((id) => people.has(id)));
    const uids = [...new Set(visible.flatMap((t) => team(t)))];
    const users = uids.length ? await prisma.user.findMany({ where: { id: { in: uids } }, select: { id: true, firstName: true, lastName: true, email: true } }) : [];
    const nm = new Map(users.map((u) => [u.id, nameOf(u)]));
    const today = day(uatNow());
    const shaped = visible.map((t) => {
      const stage = realStage(t);
      const zone = t.taskMetadata?.deadlineZone?.zone || null;
      const overdue = stage !== "completed" && (Boolean(t.isOverdue) || day(t.date) < today);
      const daysOverdue = stage === "completed" ? 0 : Math.max(0, Math.round((+new Date(today) - +new Date(day(t.date))) / 86400000));
      return { id: t.id, title: t.title, dueDate: day(t.date), daysOverdue, stage, priority: t.priority, assignees: team(t).map((id) => ({ id, name: nm.get(id) || null })), goal: t.goal, createdBy: t.createdBy, overdue, deadlineZone: stage === "completed" ? null : zone, red: stage !== "completed" && (overdue || zone === "RED") };
    });
    const f = { assignee: String(q.assignee || ""), priority: String(q.priority || "").toLowerCase(), stage: String(q.stage || "").toLowerCase() };
    const rowsOut = shaped.filter((t) => (!f.assignee || t.assignees.some((x) => x.id === f.assignee)) && (!f.priority || String(t.priority).toLowerCase() === f.priority) && (!f.stage || (f.stage === "overdue" ? t.red : t.stage === f.stage)));
    const count = (list: any[]) => ({ total: list.length, complete: list.filter((t) => t.stage === "completed").length, outstanding: list.filter((t) => t.stage !== "completed").length, red: list.filter((t) => t.red).length, amber: list.filter((t) => t.deadlineZone === "AMBER").length });
    return {
      filters: f,
      assignees: [...new Map(shaped.flatMap((t) => t.assignees).map((x) => [x.id, x])).values()].sort((x, y) => String(x.name).localeCompare(String(y.name))),
      counts: count(rowsOut),
      teamCounts: count(shaped),
      tasks: rowsOut
    };
  }

  // ---------------------------------------------------------------- reopen requests (PM-07-007)
  static async requestReopen(taskId: string, body: any, user: any) {
    const task = await prisma.task.findUnique({ where: { id: taskId } });
    if (!task || task.isTrashed) throw new TaskControlError("Task not found.", 404);
    if (!task.goalId) throw new TaskControlError("Only goal-linked work goes through a reopen request.");
    if (normaliseTaskStage(task.stage) !== "completed") throw new TaskControlError("Only a completed task can be reopened.");
    if (!(team(task).includes(user.id) || task.createdBy === user.id)) throw new TaskControlError("Only someone on the task, or the manager who assigned it, can ask to reopen it.", 403);
    const reason = String(body?.reason || "").trim();
    if (reason.length < 10) throw new TaskControlError("Give the reason for reopening (at least 10 characters).");
    await PerformanceTaskControlService.assertNotSignedEvidence(task, user.id, "reopen");
    const pending = await rows("SELECT id FROM perf_task_reopen_requests WHERE task_id=? AND status='PENDING' LIMIT 1", taskId);
    if (pending.length) throw new TaskControlError("A reopen request for this task is already waiting for approval.", 409);
    const id = randomUUID();
    await exec("INSERT INTO perf_task_reopen_requests (id, task_id, requested_by_id, reason, status, created_at) VALUES (?,?,?,?, 'PENDING', UTC_TIMESTAMP(3))", id, taskId, user.id, reason.slice(0, 1000));
    await AuditService.log({ userId: user.id, action: "TASK_REOPEN_REQUESTED", entityType: "Task", entityId: taskId, newValues: { requestId: id, reason } }).catch(() => undefined);
    const approvers = [task.createdBy].filter((x) => x && x !== user.id);
    if (approvers.length) {
      await prisma.notification.create({ data: { userId: approvers[0], title: "Task reopen needs your approval", message: `A reopen was requested for "${task.title}": ${reason.slice(0, 200)}`, type: "PERFORMANCE_TASK_REOPEN", relatedEntity: "Task", relatedEntityId: taskId, data: { taskId, requestId: id } } }).catch(() => undefined);
    }
    return PerformanceTaskControlService.reopenRequest(id);
  }

  static async reopenRequest(id: string) {
    const r = (await rows("SELECT r.*, t.title AS task_title, t.stage AS task_stage, t.createdBy AS task_creator FROM perf_task_reopen_requests r JOIN tasks t ON t.id = r.task_id WHERE r.id=?", id))[0];
    if (!r) throw new TaskControlError("Reopen request not found.", 404);
    const users = await prisma.user.findMany({ where: { id: { in: [r.requested_by_id, r.decided_by_id].filter(Boolean) } }, select: { id: true, firstName: true, lastName: true, email: true } });
    const nm = new Map(users.map((u) => [u.id, nameOf(u)]));
    return { id: r.id, taskId: r.task_id, taskTitle: r.task_title, taskStage: r.task_stage, reason: r.reason, status: r.status, requestedById: r.requested_by_id, requestedByName: nm.get(r.requested_by_id) || null, createdAt: r.created_at, decidedById: r.decided_by_id, decidedByName: r.decided_by_id ? nm.get(r.decided_by_id) || null : null, decidedAt: r.decided_at, decisionNote: r.decision_note };
  }

  static async listReopenRequests(user: any, q: any = {}) {
    const a = await perfActor(user);
    const u = await loadActor(user);
    const all = await rows("SELECT r.id, r.task_id, r.requested_by_id, t.createdBy AS task_creator FROM perf_task_reopen_requests r JOIN tasks t ON t.id = r.task_id " + (q.status ? "WHERE r.status=? " : "") + "ORDER BY r.created_at DESC LIMIT 200", ...(q.status ? [String(q.status).toUpperCase()] : []));
    const mine = all.filter((r) => a.org || isHrLike(u) || r.task_creator === user.id || r.requested_by_id === user.id).filter((r) => !q.taskId || r.task_id === q.taskId);
    return Promise.all(mine.map((r) => PerformanceTaskControlService.reopenRequest(r.id)));
  }

  static async decideReopen(id: string, body: any, user: any) {
    const r = await PerformanceTaskControlService.reopenRequest(id);
    if (r.status !== "PENDING") throw new TaskControlError("This reopen request has already been decided.", 409);
    const task = await prisma.task.findUnique({ where: { id: r.taskId } });
    const u = await loadActor(user);
    if (!(task && (task.createdBy === user.id || isHrLike(u)))) throw new TaskControlError("Only the manager who assigned this task, or HR, can approve a reopen.", 403);
    if (r.requestedById === user.id) throw new TaskControlError("You cannot approve your own reopen request; another authorised manager or HR decides it.", 403);
    const decision = String(body?.decision || "").toUpperCase();
    if (!["APPROVED", "REJECTED"].includes(decision)) throw new TaskControlError("Choose Approve or Decline.");
    const note = String(body?.note || "").trim().slice(0, 1000) || null;
    if (decision === "APPROVED") {
      const { TaskService } = await import("./TaskService");
      await TaskService.updateTaskStage(r.taskId, "in_progress", { __reopenApproved: true, reopenReason: `${r.reason} (request ${r.id}, approved${note ? ": " + note : ""})` }, user.id);
    }
    const n = await exec("UPDATE perf_task_reopen_requests SET status=?, decided_by_id=?, decided_at=UTC_TIMESTAMP(3), decision_note=? WHERE id=? AND status='PENDING'", decision, user.id, note, id);
    if (!n) throw new TaskControlError("This reopen request has already been decided.", 409);
    await AuditService.log({ userId: user.id, action: decision === "APPROVED" ? "TASK_REOPEN_APPROVED" : "TASK_REOPEN_REJECTED", entityType: "Task", entityId: r.taskId, newValues: { requestId: id, reason: r.reason, note } }).catch(() => undefined);
    if (r.requestedById !== user.id) await prisma.notification.create({ data: { userId: r.requestedById, title: decision === "APPROVED" ? "Task reopened" : "Reopen request declined", message: `"${r.taskTitle}": ${decision === "APPROVED" ? "your reopen request was approved; the task is back in progress." : "your reopen request was declined."}${note ? " " + note : ""}`, type: "PERFORMANCE_TASK_REOPEN", relatedEntity: "Task", relatedEntityId: r.taskId, data: { taskId: r.taskId, requestId: id } } }).catch(() => undefined);
    return PerformanceTaskControlService.reopenRequest(id);
  }

  // ---------------------------------------------------------------- time entries (PM-07-009)
  static async timeForTask(taskId: string, user: any) {
    const task = await prisma.task.findUnique({ where: { id: taskId }, select: { id: true, title: true, goalId: true, team: true, createdBy: true, isTrashed: true } });
    if (!task || task.isTrashed) throw new TaskControlError("That task no longer exists.", 404);
    // the time of a task is visible to the people who can see the task (it used to be open to anyone with goals.view)
    const access = await TaskAccess.evaluate(task, await loadActor(user));
    if (!access.canRead) throw new TaskControlError("You do not have access to this task.", 403);
    const entries = await rows("SELECT e.*, TRIM(CONCAT(COALESCE(u.firstName,''),' ',COALESCE(u.lastName,''))) AS user_name FROM perf_task_time_entries e LEFT JOIN users u ON u.id = e.user_id WHERE e.task_id=? ORDER BY e.entry_date DESC, e.created_at DESC", taskId);
    const changes = entries.length ? await rows(`SELECT c.*, TRIM(CONCAT(COALESCE(u.firstName,''),' ',COALESCE(u.lastName,''))) AS changed_by_name FROM perf_task_time_entry_changes c LEFT JOIN users u ON u.id = c.changed_by_id WHERE c.entry_id IN (${entries.map(() => "?").join(",")}) ORDER BY c.changed_at ASC`, ...entries.map((e) => e.id)) : [];
    const total = entries.reduce((s, e) => s + Number(e.minutes), 0);
    return {
      task: { id: task.id, title: task.title },
      goalBreadcrumb: await goalBreadcrumb(task.goalId),
      canLog: team(task).includes(user.id) || task.createdBy === user.id,
      totalMinutes: total, totalHours: Math.round((total / 60) * 100) / 100,
      entries: entries.map((e) => ({ id: e.id, taskId: e.task_id, userId: e.user_id, userName: e.user_name || null, goalId: e.goal_id, date: day(e.entry_date), minutes: Number(e.minutes), hours: Math.round((Number(e.minutes) / 60) * 100) / 100, note: e.note, createdAt: e.created_at, updatedAt: e.updated_at, changes: changes.filter((c) => c.entry_id === e.id).map((c) => ({ oldMinutes: Number(c.old_minutes), newMinutes: Number(c.new_minutes), reason: c.reason, changedById: c.changed_by_id, changedByName: c.changed_by_name || null, changedAt: c.changed_at })) }))
    };
  }

  /** Evidence lock of a task: 404 when it does not exist, 403 when the caller cannot see it. */
  static async evidenceLock(taskId: string, user: any) {
    const task = await prisma.task.findUnique({ where: { id: String(taskId) } });
    if (!task || task.isTrashed) throw new TaskControlError("That task no longer exists.", 404);
    const access = await TaskAccess.evaluate(task, await loadActor(user));
    if (!access.canRead) throw new TaskControlError("You do not have access to this task.", 403);
    return { review: await PerformanceTaskControlService.lockingReview(task) };
  }

  private static minutesOf(body: any) {
    const h = body?.hours == null || body.hours === "" ? 0 : Number(body.hours);
    const m = body?.minutes == null || body.minutes === "" ? 0 : Number(body.minutes);
    if (!Number.isFinite(h) || !Number.isFinite(m) || h < 0 || m < 0) throw new TaskControlError("Hours and minutes must be zero or more.");
    const total = Math.round(h * 60 + m);
    if (total <= 0) throw new TaskControlError("Enter the time spent (more than zero).");
    if (total > 24 * 60) throw new TaskControlError("One entry cannot exceed 24 hours.");
    return total;
  }

  /** The one place a time entry is written (manual entry and the stopped timer): same rules, same audit. */
  static async recordMinutes(task: any, user: any, v: { date: string; minutes: number; note?: string | null; source?: "manual" | "timer"; startedAt?: Date }, tx?: any) {
    // submitted and approved timesheet weeks are read-only, wherever the time is typed
    await TimesheetWorkspaceService.assertOpen(user.id, v.date);
    const id = randomUUID();
    const run = (sql: string, ...p: any[]) => (tx || prisma).$executeRawUnsafe(sql, ...p);
    await run("INSERT INTO perf_task_time_entries (id, task_id, user_id, goal_id, entry_date, minutes, note, created_at, updated_at, updated_by_id, started_at) VALUES (?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3),?,?)", id, task.id, user.id, task.goalId || null, v.date, v.minutes, String(v.note || "").trim().slice(0, 500) || null, user.id, v.startedAt || null);
    await AuditService.log({ userId: user.id, action: "TASK_TIME_LOGGED", entityType: "Task", entityId: task.id, newValues: { entryId: id, date: v.date, minutes: v.minutes, goalId: task.goalId, source: v.source || "manual" } }).catch(() => undefined);
    return id;
  }

  static async logTime(taskId: string, body: any, user: any) {
    const task = await prisma.task.findUnique({ where: { id: taskId } });
    if (!task || task.isTrashed) throw new TaskControlError("That task no longer exists.", 404);
    if (!(team(task).includes(user.id) || task.createdBy === user.id)) throw new TaskControlError("You can only record time on a task you are assigned to.", 403);
    const date = String(body?.date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(+new Date(date))) throw new TaskControlError("Choose the day the time was spent.");
    // "today" is the organisation's day (timesheetRules.ORG_TIME_ZONE)
    if (date > orgDay(uatNow())) throw new TaskControlError("Time cannot be recorded for a future day.");
    const minutes = PerformanceTaskControlService.minutesOf(body);
    const dayHours = (await TimesheetWorkspaceService.dayTotal(user.id, date)) + minutes / 60;
    if (dayHours > 24) throw new TaskControlError(`That day would total ${Math.round(dayHours * 100) / 100} hours. A day holds at most 24.`);
    await PerformanceTaskControlService.recordMinutes(task, user, { date, minutes, note: body?.note, source: "manual" });
    return PerformanceTaskControlService.timeForTask(taskId, user);
  }

  // ---------------------------------------------------------------- task timer (one running timer per person)
  static async getTimer(user: any) {
    const t = (await rows("SELECT t.task_id, t.started_at, k.title FROM perf_task_timers t LEFT JOIN tasks k ON k.id = t.task_id WHERE t.user_id=?", user.id))[0];
    const serverNow = new Date();
    if (!t) return { running: false, serverNow: serverNow.toISOString() };
    const startedAt = new Date(t.started_at);
    return { running: true, taskId: t.task_id, taskTitle: t.title || "Task", startedAt: startedAt.toISOString(), serverNow: serverNow.toISOString(), elapsedSeconds: Math.max(0, Math.floor((+serverNow - +startedAt) / 1000)) };
  }

  static async startTimer(taskId: string, body: any, user: any) {
    const task = await prisma.task.findUnique({ where: { id: taskId } });
    if (!task || task.isTrashed) throw new TaskControlError("That task no longer exists.", 404);
    if (!(team(task).includes(user.id) || task.createdBy === user.id)) throw new TaskControlError("You can only time work on a task you are assigned to.", 403);
    if (normaliseTaskStage(task.stage) === "completed") throw new TaskControlError("This task is complete. Reopen it before timing more work.", 409);
    const current = await PerformanceTaskControlService.getTimer(user);
    if (current.running) {
      if (current.taskId === taskId) throw Object.assign(new TaskControlError(`A timer is already running on "${current.taskTitle}".`, 409), { code: "TIMER_RUNNING", extra: { running: current } });
      if (body?.switch !== true) throw Object.assign(new TaskControlError(`A timer is already running on "${current.taskTitle}". Stop it first, or switch the timer to this task.`, 409), { code: "TIMER_RUNNING", extra: { running: current } });
      await PerformanceTaskControlService.stopTimer({}, user);
    }
    await TimesheetWorkspaceService.assertOpen(user.id, orgDay());
    try {
      await exec("INSERT INTO perf_task_timers (user_id, task_id, started_at, created_at) VALUES (?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))", user.id, taskId);
    } catch {
      throw Object.assign(new TaskControlError("A timer is already running. Reload to see it.", 409), { code: "TIMER_RUNNING", extra: { running: await PerformanceTaskControlService.getTimer(user) } });
    }
    await AuditService.log({ userId: user.id, action: "TASK_TIMER_STARTED", entityType: "Task", entityId: taskId, newValues: { title: task.title } }).catch(() => undefined);
    return PerformanceTaskControlService.getTimer(user);
  }

  static async stopTimer(body: any, user: any) {
    const t = (await rows("SELECT task_id, started_at FROM perf_task_timers WHERE user_id=?", user.id))[0];
    if (!t) throw new TaskControlError("No timer is running.", 409, "NO_TIMER");
    const task = await prisma.task.findUnique({ where: { id: t.task_id } });
    const startedAt = new Date(t.started_at);
    const elapsedMs = Date.now() - +startedAt;
    const minutes = Math.max(1, Math.ceil(elapsedMs / 60000));
    if (minutes > 24 * 60) {
      await exec("DELETE FROM perf_task_timers WHERE user_id=? AND task_id=? AND started_at=?", user.id, t.task_id, t.started_at);
      await AuditService.log({ userId: user.id, action: "TASK_TIMER_DISCARDED", entityType: "Task", entityId: t.task_id, newValues: { startedAt: startedAt.toISOString(), reason: "ran for more than 24 hours" } }).catch(() => undefined);
      throw new TaskControlError("The timer ran for more than 24 hours, so it was cleared. Enter the time by hand.", 409, "TIMER_TOO_LONG");
    }
    // one part per organisation day, so a run over midnight (or the week's end) lands on the right days
    const parts = splitTimer(startedAt, new Date());
    const date = parts[0].date;
    if (!task || task.isTrashed) {
      await exec("DELETE FROM perf_task_timers WHERE user_id=?", user.id);
      throw new TaskControlError("The task being timed no longer exists, so the timer was cleared.", 409, "TASK_GONE");
    }
    let entryId = "";
    await prisma.$transaction(async (tx: any) => {
      const n = await tx.$executeRawUnsafe("DELETE FROM perf_task_timers WHERE user_id=? AND task_id=? AND started_at=?", user.id, t.task_id, t.started_at);
      if (!n) throw new TaskControlError("That timer was already stopped.", 409, "NO_TIMER");
      for (const part of parts) {
        const id = await PerformanceTaskControlService.recordMinutes(task, user, { ...part, note: body?.note, source: "timer" }, tx);
        entryId = entryId || id;
      }
    });
    return { entry: { id: entryId, taskId: t.task_id, date, minutes, note: String(body?.note || "").trim().slice(0, 500) || null }, time: await PerformanceTaskControlService.timeForTask(t.task_id, user) };
  }

  static async editTime(entryId: string, body: any, user: any) {
    const e = (await rows("SELECT * FROM perf_task_time_entries WHERE id=?", entryId))[0];
    if (!e) throw new TaskControlError("Time entry not found.", 404);
    const a = await perfActor(user);
    if (e.user_id !== user.id && !a.org) throw new TaskControlError("Only the person who recorded the time can change it.", 403);
    const reason = String(body?.reason || "").trim();
    if (reason.length < 10) throw new TaskControlError("Say why the time is being changed (at least 10 characters).");
    const minutes = PerformanceTaskControlService.minutesOf(body);
    if (minutes === Number(e.minutes)) throw new TaskControlError("The time is unchanged.");
    await TimesheetWorkspaceService.assertOpen(e.user_id, day(e.entry_date));
    await exec("INSERT INTO perf_task_time_entry_changes (id, entry_id, old_minutes, new_minutes, reason, changed_by_id, changed_at) VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3))", randomUUID(), entryId, Number(e.minutes), minutes, reason.slice(0, 1000), user.id);
    await exec("UPDATE perf_task_time_entries SET minutes=?, updated_at=UTC_TIMESTAMP(3), updated_by_id=? WHERE id=?", minutes, user.id, entryId);
    await AuditService.log({ userId: user.id, action: "TASK_TIME_CHANGED", entityType: "Task", entityId: e.task_id, oldValues: { entryId, minutes: Number(e.minutes) }, newValues: { entryId, minutes, reason } }).catch(() => undefined);
    return PerformanceTaskControlService.timeForTask(e.task_id, user);
  }

  /** Strategy productivity: hours per task, rolled up to each goal once (every entry counted once). */
  static async timeReport(user: any, q: any = {}) {
    const a = await perfActor(user);
    const people = new Set<string>([a.id, ...(await reportUserIds(a.id))]);
    if (a.scope === "department") for (const id of await departmentUserIds(a)) people.add(id);
    const w: string[] = [], p: any[] = [];
    if (q.goalId) { w.push("e.goal_id=?"); p.push(String(q.goalId)); }
    if (q.from) { w.push("e.entry_date>=?"); p.push(String(q.from).slice(0, 10)); }
    if (q.to) { w.push("e.entry_date<=?"); p.push(String(q.to).slice(0, 10)); }
    const list = await rows(`SELECT e.id, e.task_id, e.user_id, e.goal_id, e.minutes, t.title AS task_title, g.title AS goal_title FROM perf_task_time_entries e JOIN tasks t ON t.id = e.task_id LEFT JOIN performance_goals g ON g.id = e.goal_id ${w.length ? "WHERE " + w.join(" AND ") : ""}`, ...p);
    const mine = list.filter((e) => a.org || people.has(e.user_id));
    const goals = new Map<string, any>();
    for (const e of mine) {
      const gk = e.goal_id || "none";
      const g = goals.get(gk) || { goalId: e.goal_id, goalTitle: e.goal_title || "No goal", minutes: 0, entryIds: new Set(), tasks: new Map() };
      if (g.entryIds.has(e.id)) continue;
      g.entryIds.add(e.id);
      g.minutes += Number(e.minutes);
      const t = g.tasks.get(e.task_id) || { taskId: e.task_id, title: e.task_title, minutes: 0 };
      t.minutes += Number(e.minutes);
      g.tasks.set(e.task_id, t);
      goals.set(gk, g);
    }
    const hrs = (m: number) => Math.round((m / 60) * 100) / 100;
    return [...goals.values()].map((g) => ({ goalId: g.goalId, goalTitle: g.goalTitle, minutes: g.minutes, hours: hrs(g.minutes), entries: g.entryIds.size, tasks: [...g.tasks.values()].map((t) => ({ ...t, hours: hrs(t.minutes) })) }));
  }
}

/** Scheduled deadline check (amber warnings, red overdue flags); the interval is the taskDeadlineCheckHours policy (default 6); PERFORMANCE_TASK_DEADLINE_JOB=off disables it. */
export function startPerformanceTaskDeadlineScheduler() {
  if (String(process.env.PERFORMANCE_TASK_DEADLINE_JOB || "").toLowerCase() === "off") return;
  const run = () => maybeDoubleRun(() => PerformanceTaskControlService.deadlineSweep({}, null)).then((s) => console.log("[task-deadlines]", JSON.stringify({ checked: s.checked, asOf: s.asOf }))).catch((e) => console.error("[task-deadlines] failed:", e?.message || e));
  const nextDelay = async () => {
    try { const { PerformancePolicyService } = await import("./PerformancePolicyService"); const p: any = await PerformancePolicyService.resolve("taskDeadlineCheckHours", uatNow(), "organisation"); const h = Number(p.value); if (Number.isFinite(h) && h >= 1) return h * 3600_000; } catch { /* default */ }
    return 6 * 3600_000;
  };
  const tick = async () => { await run(); setTimeout(tick, await nextDelay()).unref?.(); };
  setTimeout(tick, 240_000).unref?.();
}
export default PerformanceTaskControlService;
