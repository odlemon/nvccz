// @ts-nocheck
/** One business unit's workspace (Departments > Open workspace): only records, no modelled figures. */
import { TimesheetWorkspaceService } from "./TimesheetWorkspaceService";
import { prisma } from "../utils/database";
import { CAPACITY_WEEKS, capacityOf, mean } from "./performanceDepartmentRules";

const nameOf = (u) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email : null);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const CLOSED_TASK = ["completed", "archived"];
const PRIORITY = { critical: 0, urgent: 0, high: 1, medium: 2, normal: 2, low: 3 };

export async function departmentDetail(unit: any) {
  const members = await prisma.user.findMany({ where: { departmentId: unit.id, status: "ACTIVE" }, select: { id: true, firstName: true, lastName: true, email: true, jobTitle: true, departmentRole: true, reportingManagerId: true } });
  const ids = members.map((m) => m.id);
  const now = new Date();
  const since = new Date(now.getTime() - (CAPACITY_WEEKS * 7 - 6) * 86400000);
  const [tasks, reviews, deptCards, empCards, kpis, projects, risks, actions, sheets] = await Promise.all([
    prisma.task.findMany({ where: { department: unit.name, isTrashed: false }, select: { id: true, title: true, stage: true, date: true, priority: true, team: true } }),
    prisma.performanceReview.findMany({ where: { revieweeId: { in: ids } }, orderBy: { updatedAt: "desc" }, select: { id: true, title: true, status: true, stage: true, revieweeId: true, reviewPeriod: true } }),
    prisma.performanceScorecard.findMany({ where: { scorecardType: "DEPARTMENT", departmentName: unit.name, archivedAt: null }, orderBy: { periodEnd: "desc" }, select: { id: true, scorecardType: true, status: true, finalScore: true, periodLabel: true, periodEnd: true, subjectUserId: true } }),
    prisma.performanceScorecard.findMany({ where: { scorecardType: "EMPLOYEE", subjectUserId: { in: ids }, archivedAt: null }, orderBy: { periodEnd: "desc" }, take: 50, select: { id: true, scorecardType: true, status: true, finalScore: true, periodLabel: true, periodEnd: true, subjectUserId: true } }),
    prisma.kPI.findMany({ where: { isActive: true, catalogDepartmentName: unit.name }, orderBy: { name: "asc" }, select: { id: true, code: true, name: true, ownerId: true, evidenceRule: true, approvalStatus: true } }),
    prisma.project.findMany({ where: { departmentName: unit.name }, orderBy: { name: "asc" }, select: { id: true, code: true, name: true, status: true, endDate: true } }),
    prisma.performanceRisk.findMany({ where: { departmentId: unit.id, status: { notIn: ["closed", "CLOSED"] } }, select: { id: true, reference: true, title: true, status: true, inherentLikelihood: true, inherentImpact: true, residualLikelihood: true, residualImpact: true, appetiteLimit: true } }),
    prisma.performanceCorrectiveAction.findMany({ where: { departmentId: unit.id }, orderBy: { updatedAt: "desc" }, select: { id: true, reference: true, title: true, severity: true, status: true, targetDate: true } }),
    TimesheetWorkspaceService.approvedWeekHours(ids, since, new Date(now.getTime() + 7 * 86400000))
  ]);
  const person = new Map(members.map((m) => [m.id, nameOf(m)]));
  const live = tasks.filter((t) => t.stage !== "archived");
  const open = live.filter((t) => !CLOSED_TASK.includes(t.stage));
  const overdue = open.filter((t) => t.stage === "overdue" || (t.date && t.date < now));
  const done = live.filter((t) => t.stage === "completed");

  // Delivery trend: of the tasks due in each of the last 7 months, the share now completed.
  const trend = [];
  for (let i = 6; i >= 0; i--) {
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1));
    const due = live.filter((t) => t.date >= from && t.date < to);
    const completed = due.filter((t) => t.stage === "completed").length;
    trend.push({ month: from.toISOString().slice(0, 7), due: due.length, completed, pct: pct(completed, due.length), tasks: due.slice(0, 50).map((t) => ({ id: t.id, title: t.title, stage: t.stage })) });
  }

  const load = new Map();
  for (const t of open) for (const m of Array.isArray(t.team) ? t.team : []) {
    const id = String(typeof m === "string" ? m : m?.id ?? m?.userId ?? "");
    if (person.has(id)) load.set(id, (load.get(id) || 0) + 1);
  }
  const workloads = [...load.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, count]) => ({ id, name: person.get(id), openTasks: count, sharePct: pct(count, open.length) }));
  const critical = [...open].sort((a, b) => Number(overdue.includes(b)) - Number(overdue.includes(a)) || (PRIORITY[String(a.priority).toLowerCase()] ?? 2) - (PRIORITY[String(b.priority).toLowerCase()] ?? 2) || +a.date - +b.date)
    .slice(0, 5).map((t) => ({ id: t.id, title: t.title, stage: t.stage, priority: t.priority, due: t.date, overdue: overdue.includes(t) }));

  const reviewRows = reviews.filter((r) => !/CANCEL/i.test(r.status));
  const reviewsDone = reviewRows.filter((r) => /FINALI[SZ]ED|COMPLETED/i.test(r.status)).length;
  const openActions = actions.filter((c) => !/^(closed|resolved)$/i.test(c.status));
  const lateActions = openActions.filter((c) => c.targetDate && c.targetDate < now);

  const check = (name, rule, ok, result) => ({ name, rule, state: ok === null ? "Not applicable" : ok ? "Passed" : "Requires attention", result });
  const controls = [
    check("Department leader", "A head of department is assigned", !!unit.leaderId, unit.leaderName || "None assigned"),
    check("Scorecard submission", "A department scorecard beyond draft", unit.departmentScorecard, unit.departmentScorecard ? "Submitted" : "Not submitted"),
    check("KPI ownership", "Every active KPI has an owner", kpis.length ? kpis.every((k) => k.ownerId) : null, `${kpis.filter((k) => k.ownerId).length} of ${kpis.length}`),
    check("Evidence rule", "Every active KPI states its evidence rule", kpis.length ? kpis.every((k) => k.evidenceRule) : null, `${kpis.filter((k) => k.evidenceRule).length} of ${kpis.length}`),
    check("Corrective actions", "No open action is past its target date", openActions.length ? !lateActions.length : null, `${lateActions.length} overdue of ${openActions.length} open`)
  ];

  const audit = await prisma.auditLog.findMany({
    where: { OR: [{ entityType: { in: ["Department", "DepartmentHead"] }, entityId: unit.id }, { entityType: "ReportingLine", entityId: { in: ids } }] },
    orderBy: { createdAt: "desc" }, take: 100, select: { id: true, action: true, entityType: true, entityId: true, userId: true, createdAt: true, newValues: true }
  });
  const actors = await prisma.user.findMany({ where: { id: { in: [...new Set(audit.map((a) => a.userId).filter(Boolean))] } }, select: { id: true, firstName: true, lastName: true, email: true } });
  const history = audit.map((a) => ({
    id: a.id, at: a.createdAt, by: nameOf(actors.find((u) => u.id === a.userId)) || "System",
    text: a.entityType === "DepartmentHead" ? "Head of department changed"
      : a.entityType === "ReportingLine" ? `Reporting line changed for ${person.get(a.entityId) || "a member"}`
      : a.action === "CREATE" ? "Department created"
      : a.newValues && Object.keys(a.newValues).join() === "parentId" ? "Parent unit changed" : "Department details updated"
  }));

  const capacity = capacityOf(sheets);
  const completionPct = pct(done.length, live.length);
  const reviewPct = pct(reviewsDone, reviewRows.length);
  const healthParts = [unit.scorePct, completionPct, reviewPct].filter((v) => v != null);

  return {
    unit,
    people: members.map((m) => ({ id: m.id, name: nameOf(m), jobTitle: m.jobTitle, departmentRole: m.departmentRole, reportingManagerId: m.reportingManagerId, reportsTo: person.get(m.reportingManagerId) || null, hours: capacity.people.find((p) => p.userId === m.id) || null }))
      .sort((a, b) => Number(b.departmentRole === "HEAD") - Number(a.departmentRole === "HEAD") || String(a.name).localeCompare(String(b.name))),
    capacity: { pct: capacity.pct, overloaded: capacity.overloaded, people: capacity.people.map((p) => ({ ...p, name: person.get(p.userId) })) },
    tasks: { total: live.length, completed: done.length, open: open.length, overdue: overdue.length, completionPct, trend, critical, workloads },
    reviews: { total: reviewRows.length, completed: reviewsDone, pct: reviewPct, rows: reviewRows.slice(0, 10).map((r) => ({ id: r.id, title: r.title, status: r.status, reviewee: person.get(r.revieweeId), period: r.reviewPeriod })) },
    scorecards: [...deptCards, ...empCards].slice(0, 12).map((s) => ({ id: s.id, type: s.scorecardType, status: s.status, period: s.periodLabel, rating: s.finalScore == null ? null : Number(s.finalScore), subject: s.subjectUserId ? person.get(s.subjectUserId) : unit.name })),
    kpis,
    projects,
    risks: risks.map((r) => ({ id: r.id, reference: r.reference, title: r.title, status: r.status, score: (r.residualLikelihood ?? r.inherentLikelihood) * (r.residualImpact ?? r.inherentImpact), appetite: r.appetiteLimit })).sort((a, b) => b.score - a.score),
    actions: openActions.map((c) => ({ ...c, overdue: lateActions.includes(c) })),
    controls,
    evidencePct: pct(kpis.filter((k) => k.evidenceRule).length, kpis.length),
    healthPct: healthParts.length ? Math.round(mean(healthParts) * 10) / 10 : null,
    history,
    historyActors: new Set(audit.map((a) => a.userId).filter(Boolean)).size
  };
}
