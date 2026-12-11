// @ts-nocheck
import { TimesheetWorkspaceService } from "./TimesheetWorkspaceService";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { currentTenant, tenantStore } from "../utils/performanceTenant";
import { headsByDepartment } from "./PerformanceObjectiveSupport";
import { loadRatingScale } from "./performanceScorecardSupport";
import { CAPACITY_WEEKS, capacityOf, isHiddenTestName, parentLoops, scorePct, unitRatings, unitStatus } from "./performanceDepartmentRules";

const num = (v) => (v == null ? null : Number(v));
const fullName = (u) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email : null);

/** Departments are a shared table. A Performance tenant sees the departments its own people sit in (an empty one belongs to QA-01). */
export async function departmentsForTenant<T extends { id: string }>(rows: T[], tenantId: string): Promise<T[]> {
  const counts = await tenantStore.run({ tenantId: "*", bypass: true }, async () => await prisma.user.groupBy({ by: ["departmentId", "perfTenantId"], where: { departmentId: { not: null } }, _count: true }));
  const byDept = new Map<string, Set<string>>();
  for (const c of counts) { const set = byDept.get(String(c.departmentId)) || new Set<string>(); set.add(c.perfTenantId); byDept.set(String(c.departmentId), set); }
  return rows.filter((d) => (byDept.get(d.id) ? byDept.get(d.id)!.has(tenantId) : tenantId === "QA-01"));
}

export class PerformanceOrgService {
  /**
   * One round trip for the Departments directory: leader, headcount, KPI coverage, open work, latest scorecard,
   * capacity used (approved timesheet hours, see performanceDepartmentRules) and open exceptions.
   */
  static async listDepartments(opts: { includeInactive?: boolean } = {}) {
    const departments = await prisma.department.findMany({
      where: opts.includeInactive ? {} : { isActive: true },
      orderBy: { name: "asc" }
    });
    if (!departments.length) return [];
    // Departments are shared: a tenant sees the ones its own people sit in (an empty department belongs to the default tenant).
    const tn = currentTenant();
    if (tn && !tn.bypass) {
      const mine = await departmentsForTenant(departments, tn.tenantId);
      departments.length = 0; departments.push(...mine);
      if (!departments.length) return [];
    }
    const ids = departments.map((d) => d.id);
    const names = departments.map((d) => d.name);
    // weeks ending in the last CAPACITY_WEEKS weeks, the current week included
    const since = new Date(Date.now() - (CAPACITY_WEEKS * 7 - 6) * 86400000);
    const until = new Date(Date.now() + 7 * 86400000);

    const [users, kpis, tasks, scorecards, corrective, alerts] = await Promise.all([
      prisma.user.findMany({
        where: { departmentId: { in: ids }, status: "ACTIVE" },
        select: { id: true, firstName: true, lastName: true, email: true, departmentId: true, departmentRole: true }
      }),
      prisma.kPI.findMany({ where: { isActive: true, catalogDepartmentName: { in: names } }, select: { catalogDepartmentName: true } }),
      prisma.task.findMany({ where: { department: { in: names }, stage: { not: "completed" } }, select: { department: true, stage: true } }),
      prisma.performanceScorecard.findMany({
        where: { departmentName: { in: names }, archivedAt: null },
        orderBy: { periodEnd: "desc" },
        select: { departmentName: true, status: true, finalScore: true, periodEnd: true, periodLabel: true, scorecardType: true }
      }),
      prisma.performanceCorrectiveAction.groupBy({ by: ["departmentId"], where: { departmentId: { in: ids }, status: { notIn: ["closed", "CLOSED", "resolved", "RESOLVED"] } }, _count: { _all: true } }),
      prisma.performanceAlert.groupBy({ by: ["departmentId"], where: { departmentId: { in: ids }, status: { notIn: ["resolved", "RESOLVED", "closed", "CLOSED"] } }, _count: { _all: true } })
    ]);
    const userIds = users.map((u) => u.id);
    const [sheets, employeeCards, projects, overdueActions, parents, scale] = await Promise.all([
      TimesheetWorkspaceService.approvedWeekHours(userIds, since, until),
      prisma.performanceScorecard.findMany({ where: { scorecardType: "EMPLOYEE", subjectUserId: { in: userIds }, archivedAt: null }, select: { scorecardType: true, status: true, finalScore: true, periodEnd: true, subjectUserId: true } }),
      prisma.project.findMany({ where: { departmentName: { in: names }, status: "ACTIVE", isActive: true }, select: { departmentName: true } }),
      prisma.performanceCorrectiveAction.findMany({ where: { departmentId: { in: ids }, status: { notIn: ["closed", "CLOSED", "resolved", "RESOLVED"] }, severity: { in: ["high", "critical", "HIGH", "CRITICAL"] }, targetDate: { lt: new Date() } }, select: { departmentId: true } }),
      PerformanceOrgService.parentMap(),
      loadRatingScale()
    ]);
    const sheetHours = sheets;

    // One deterministic head per department (shared with the Goals & KPIs owner rule): titled HEAD users first, then the oldest account.
    const heads = await headsByDepartment(names);
    const goalCounts = await prisma.performanceGoal.groupBy({ by: ["departmentName"], where: { departmentName: { in: names } }, _count: { _all: true } });
    return departments.map((d) => {
      const mine = users.filter((u) => u.departmentId === d.id);
      const head = heads.get(String(d.name).trim().toLowerCase()) || mine.find((u) => /HEAD|HOD/.test(String(u.departmentRole || "").toUpperCase()));
      const cards = scorecards.filter((s) => s.departmentName === d.name);
      const latest = cards.find((s) => s.finalScore != null) || null;
      const memberIds = new Set(mine.map((u) => u.id));
      const capacity = capacityOf(sheetHours.filter((s) => memberIds.has(s.userId)));
      const ratings = unitRatings([...cards.filter((c) => c.scorecardType === "DEPARTMENT"), ...employeeCards.filter((c) => memberIds.has(c.subjectUserId))]);
      const state = unitStatus({ rating: ratings.rating, capacityPct: capacity.pct, overdueActions: overdueActions.filter((c) => c.departmentId === d.id).length });
      return {
        id: d.id,
        name: d.name,
        description: d.description,
        branch: d.branch,
        isActive: d.isActive,
        leaderId: head ? head.id : null,
        leaderName: fullName(head),
        leaderTitle: head?.jobTitle || null,
        leaderPhotoUrl: head?.photoUrl || null,
        goalCount: goalCounts.find((c) => String(c.departmentName).toLowerCase() === String(d.name).toLowerCase())?._count._all || 0,
        employeeCount: mine.length,
        kpiCount: kpis.filter((k) => k.catalogDepartmentName === d.name).length,
        openTasks: tasks.filter((t) => t.department === d.name).length,
        latestScore: latest ? num(latest.finalScore) : null,
        latestScorePeriod: latest ? latest.periodLabel : null,
        scorecardSubmitted: cards.some((s) => String(s.status).toUpperCase() !== "DRAFT"),
        capacityUsedPct: capacity.pct,
        capacityPeople: capacity.people.length,
        overloadedCount: capacity.overloaded,
        scorePct: scorePct(ratings.rating, scale.max),
        previousScorePct: scorePct(ratings.previous, scale.max),
        scoreRating: ratings.rating == null ? null : Math.round(ratings.rating * 100) / 100,
        scoreBasis: ratings.basis,
        scaleMax: scale.max,
        departmentScorecard: cards.some((s) => s.scorecardType === "DEPARTMENT" && String(s.status).toUpperCase() !== "DRAFT"),
        activeProjects: projects.filter((p) => p.departmentName === d.name).length,
        status: state.status,
        statusReasons: state.reasons,
        parentId: parents.get(d.id) || null,
        isTest: isHiddenTestName(d.name),
        openCorrectiveActions: corrective.find((c) => c.departmentId === d.id)?._count._all || 0,
        openAlerts: alerts.find((c) => c.departmentId === d.id)?._count._all || 0
      };
    });
  }

  private static clean(input: any, requireName: boolean) {
    const out: any = {};
    if (input.name !== undefined || requireName) {
      const name = String(input.name ?? "").trim();
      if (!name) throw new Error("Department name is required.");
      if (name.length > 120) throw new Error("Department name must be 120 characters or fewer.");
      out.name = name;
    }
    if (input.description !== undefined) out.description = String(input.description ?? "").trim() || null;
    if (input.branch !== undefined) out.branch = String(input.branch ?? "").trim() || null;
    if (input.isActive !== undefined) out.isActive = !!input.isActive;
    return out;
  }

  static async createDepartment(input: any, actor: any) {
    const data = PerformanceOrgService.clean(input || {}, true);
    if (await prisma.department.findUnique({ where: { name: data.name } })) throw new Error("A department with this name already exists.");
    if (input?.parentId) await PerformanceOrgService.checkParent(null, String(input.parentId));
    const row = await prisma.department.create({ data });
    await AuditService.log({ userId: actor.id, action: "CREATE", entityType: "Department", entityId: row.id, newValues: row });
    if (input?.parentId) await PerformanceOrgService.setParent(row.id, String(input.parentId), actor);
    if (input?.headUserId) await PerformanceOrgService.setHead(row, String(input.headUserId), actor);
    return { ...row, headUserId: input?.headUserId || null };
  }

  static async updateDepartment(id: string, input: any, actor: any) {
    const current = await prisma.department.findUnique({ where: { id } });
    if (!current) throw new Error("Department not found.");
    const data = PerformanceOrgService.clean(input || {}, false);
    const parentId = input?.parentId === undefined ? undefined : input.parentId ? String(input.parentId) : null;
    if (parentId) await PerformanceOrgService.checkParent(id, parentId);
    if (parentId !== undefined && !Object.keys(data).length && input?.headUserId === undefined) {
      await PerformanceOrgService.setParent(id, parentId, actor);
      return { ...current, parentId };
    }
    if (input?.headUserId !== undefined && !Object.keys(data).length) {
      if (!input.headUserId) throw new Error("Choose the head of department.");
      await PerformanceOrgService.setHead(current, String(input.headUserId), actor);
      return { ...current, headUserId: input.headUserId };
    }
    if (!Object.keys(data).length) throw new Error("Nothing to update.");
    if (data.name && data.name !== current.name && (await prisma.department.findUnique({ where: { name: data.name } }))) {
      throw new Error("A department with this name already exists.");
    }
    if (data.isActive === false && current.isActive) {
      const n = await prisma.user.count({ where: { departmentId: id, status: "ACTIVE" } });
      if (n > 0 && input?.confirmWithPeople !== true) throw new Error(`Move the ${n} active employee${n === 1 ? "" : "s"} out of ${current.name} before deactivating it.`);
    }
    // Users carry the department name as a denormalised label too; keep it in step with a rename.
    const row = await prisma.department.update({ where: { id }, data });
    if (data.name && data.name !== current.name) {
      await prisma.user.updateMany({ where: { departmentId: id }, data: { userDepartment: data.name } });
    }
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "Department", entityId: id, oldValues: current, newValues: row });
    if (parentId !== undefined) await PerformanceOrgService.setParent(id, parentId, actor);
    if (input?.headUserId) await PerformanceOrgService.setHead(row, String(input.headUserId), actor);
    return row;
  }

  /** Read and written with SQL so a server whose client was generated before the column existed keeps working. */
  static async parentMap(): Promise<Map<string, string | null>> {
    const rows: any[] = await prisma.$queryRawUnsafe("SELECT id, parent_id FROM departments");
    return new Map(rows.map((r) => [String(r.id), r.parent_id ? String(r.parent_id) : null]));
  }
  private static async checkParent(id: string | null, parentId: string) {
    const parent = await prisma.department.findUnique({ where: { id: parentId }, select: { isActive: true } });
    if (!parent || !parent.isActive) throw new Error("Choose an active parent unit.");
    if (id && parentLoops(id, parentId, await PerformanceOrgService.parentMap())) throw new Error("A unit cannot sit under itself or under one of its own sub-units.");
  }
  private static async setParent(id: string, parentId: string | null, actor: any) {
    const before = (await PerformanceOrgService.parentMap()).get(id) || null;
    if (before === parentId) return;
    await prisma.$executeRawUnsafe("UPDATE departments SET parent_id = ? WHERE id = ?", parentId, id);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "Department", entityId: id, oldValues: { parentId: before }, newValues: { parentId } });
  }

  /** Makes a user the department's head: they join the department as HEAD; a previous head stays on as a member. */
  private static async setHead(dept: any, userId: string, actor: any) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, status: true, departmentId: true, departmentRole: true } });
    if (!u || u.status !== "ACTIVE") throw new Error("The head of department must be an active user.");
    const previous = await prisma.user.findMany({ where: { departmentId: dept.id, departmentRole: "HEAD", id: { not: userId } }, select: { id: true } });
    await prisma.$transaction([
      prisma.user.updateMany({ where: { id: { in: previous.map((p) => p.id) } }, data: { departmentRole: "MEMBER" } }),
      prisma.user.update({ where: { id: userId }, data: { departmentId: dept.id, userDepartment: dept.name, departmentRole: "HEAD" } })
    ]);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "DepartmentHead", entityId: dept.id, oldValues: { headUserIds: previous.map((p) => p.id), userDepartmentId: u.departmentId, userDepartmentRole: u.departmentRole }, newValues: { headUserId: userId } });
  }

  private static person(u: any) {
    if (!u) return null;
    return { id: u.id, name: fullName(u), email: u.email, jobTitle: u.jobTitle || null, role: u.role?.name || null, departmentId: u.departmentId || null, departmentName: u.department?.name || u.userDepartment || null, departmentRole: u.departmentRole || null, reportingManagerId: u.reportingManagerId || null };
  }
  private static PERSON_SELECT = { id: true, firstName: true, lastName: true, email: true, jobTitle: true, status: true, departmentId: true, userDepartment: true, departmentRole: true, reportingManagerId: true, role: { select: { name: true } }, department: { select: { name: true } } };

  /**
   * Set where someone sits: their department, their role in it, and who they report to (UAT PM-01-003).
   * Refuses a reporting line that would loop back to the person, and audits old and new values.
   */
  static async setReporting(userId: string, input: any, actor: any) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: PerformanceOrgService.PERSON_SELECT });
    if (!u) throw new Error("Person not found.");
    const data: any = {};
    if (input.reportingManagerId !== undefined) {
      const m = input.reportingManagerId ? String(input.reportingManagerId) : null;
      if (m) {
        if (m === userId) throw new Error("A person cannot report to themselves.");
        const mgr = await prisma.user.findUnique({ where: { id: m }, select: { id: true, status: true } });
        if (!mgr || mgr.status !== "ACTIVE") throw new Error("The manager must be an active user.");
        let cursor: string | null = m;
        for (let i = 0; cursor && i < 50; i++) {
          if (cursor === userId) throw new Error("This reporting line is circular: the chosen manager already reports to this person.");
          const up = await prisma.user.findUnique({ where: { id: cursor }, select: { reportingManagerId: true } });
          cursor = up?.reportingManagerId || null;
        }
      }
      data.reportingManagerId = m;
    }
    if (input.departmentId !== undefined) {
      if (!input.departmentId) { data.departmentId = null; data.userDepartment = null; }
      else {
        const d = await prisma.department.findUnique({ where: { id: String(input.departmentId) } });
        if (!d || !d.isActive) throw new Error("Choose an active department.");
        data.departmentId = d.id; data.userDepartment = d.name;
      }
    }
    if (input.departmentRole !== undefined) {
      const r = String(input.departmentRole || "MEMBER").toUpperCase();
      if (!["HEAD", "MANAGER", "MEMBER"].includes(r)) throw new Error("Department role must be Head, Manager or Member.");
      data.departmentRole = r;
    }
    if (!Object.keys(data).length) throw new Error("Nothing to update.");
    await prisma.user.update({ where: { id: userId }, data });
    const after = await prisma.user.findUnique({ where: { id: userId }, select: PerformanceOrgService.PERSON_SELECT });
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "ReportingLine", entityId: userId,
      oldValues: { reportingManagerId: u.reportingManagerId, departmentId: u.departmentId, departmentRole: u.departmentRole },
      newValues: { reportingManagerId: after.reportingManagerId, departmentId: after.departmentId, departmentRole: after.departmentRole } });
    return PerformanceOrgService.profile(userId);
  }

  /** A person's place in the organisation: department and head, the chain up to the top, and their direct reports. */
  static async profile(userId: string) {
    const u = await prisma.user.findUnique({ where: { id: userId }, select: PerformanceOrgService.PERSON_SELECT });
    if (!u) throw new Error("Person not found.");
    const chain = [];
    const seen = new Set([u.id]);
    let cursor = u.reportingManagerId;
    while (cursor && !seen.has(cursor) && chain.length < 20) {
      seen.add(cursor);
      const m = await prisma.user.findUnique({ where: { id: cursor }, select: PerformanceOrgService.PERSON_SELECT });
      if (!m) break;
      chain.push(PerformanceOrgService.person(m));
      cursor = m.reportingManagerId;
    }
    const reports = await prisma.user.findMany({ where: { reportingManagerId: u.id, status: "ACTIVE" }, select: PerformanceOrgService.PERSON_SELECT, orderBy: { firstName: "asc" } });
    const head = u.departmentId ? await prisma.user.findFirst({ where: { departmentId: u.departmentId, departmentRole: "HEAD", status: "ACTIVE" }, select: PerformanceOrgService.PERSON_SELECT }) : null;
    return { ...PerformanceOrgService.person(u), departmentHead: PerformanceOrgService.person(head), chain, directReports: reports.map((r) => PerformanceOrgService.person(r)) };
  }

  /**
   * The reporting tree. With a department: its people, rooted at whoever has no manager inside the department.
   * Without: everyone on a reporting line (has a manager or has reports).
   */
  static async hierarchy(opts: { departmentId?: string } = {}) {
    let people;
    if (opts.departmentId) {
      people = await prisma.user.findMany({ where: { departmentId: opts.departmentId, status: "ACTIVE" }, select: PerformanceOrgService.PERSON_SELECT });
    } else {
      const linked = await prisma.user.findMany({ where: { reportingManagerId: { not: null }, status: "ACTIVE" }, select: PerformanceOrgService.PERSON_SELECT });
      const mgrIds = [...new Set(linked.map((l) => l.reportingManagerId))].filter((id) => !linked.some((l) => l.id === id));
      const mgrs = mgrIds.length ? await prisma.user.findMany({ where: { id: { in: mgrIds } }, select: PerformanceOrgService.PERSON_SELECT }) : [];
      people = [...linked, ...mgrs];
    }
    const byId = new Map(people.map((p) => [p.id, { ...PerformanceOrgService.person(p), children: [] }]));
    const roots = [];
    for (const n of byId.values()) {
      const parent = n.reportingManagerId ? byId.get(n.reportingManagerId) : null;
      if (parent && parent !== n) parent.children.push(n); else roots.push(n);
    }
    const sort = (list) => { list.sort((a, b) => (a.departmentRole === "HEAD" ? -1 : 0) - (b.departmentRole === "HEAD" ? -1 : 0) || String(a.name).localeCompare(String(b.name))); list.forEach((c) => sort(c.children)); return list; };
    return { total: byId.size, roots: sort(roots) };
  }
}
