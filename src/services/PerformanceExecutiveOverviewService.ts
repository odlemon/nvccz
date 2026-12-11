// @ts-nocheck
/**
 * Executive Overview (the Performance dashboard). Every figure is computed from people, goals, goal progress events,
 * reviews and corrective actions; nothing is seeded. The person-level cohort is what the six people filters narrow.
 *
 * GET /api/performance/executive-overview?unit=&period=&manager=&level=&band=&review=&alignment=&support=
 */
import { prisma } from "../utils/database";
import { periodRange } from "./PerformanceCommandCentreService";

const DAY = 86400000;
const TARGET = 80;
const r1 = (n) => Math.round(n * 10) / 10;
const pctOf = (a, b) => (b ? r1((a / b) * 100) : null);
const avg = (a) => (a.length ? r1(a.reduce((x, y) => x + y, 0) / a.length) : null);
const cap = (v) => Math.max(0, Math.min(100, Number(v) || 0));
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export const EXEC_DEFAULTS = {
  manager: "All managers",
  level: "All levels",
  band: "All performance bands",
  review: "All review statuses",
  alignment: "All alignment states",
  support: "All support statuses"
};

const levelOf = (u) => {
  const t = `${u.jobTitle || ""} ${u.departmentRole || ""}`.toLowerCase();
  if (/chief|head|director|executive/.test(t)) return "Executive / Head";
  if (/manager|lead/.test(t)) return "Manager";
  if (/analyst|specialist|accountant|officer|professional|engineer|advisor|consultant|lawyer/.test(t)) return "Professional";
  return "Individual Contributor";
};
const nameOf = (u) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || u.email || "—" : "—");
const initialsOf = (n) => String(n || "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join("") || "—";
const linked = (g) => !!(g.parentGoalId || g.strategicThemeId);
const progressOf = (g) => cap(g.progressPercentage);
const onTrack = (g, prog = progressOf(g)) => {
  if (g.status === "completed") return true;
  if (g.performanceRiskZone) return /green/i.test(g.performanceRiskZone);
  return prog >= 70;
};
const goalStatus = (g) => {
  const p = progressOf(g);
  if (g.status === "completed") return "On track";
  const z = String(g.performanceRiskZone || "").toUpperCase();
  if (z === "GREEN") return "On track";
  if (z === "AMBER") return "At risk";
  if (z === "RED") return "Off track";
  return p >= 70 ? "On track" : p >= 50 ? "At risk" : "Off track";
};
const ratingOf = (r) => (r.calibratedRatingValue != null ? r.calibratedRatingValue : r.ratingValue);
const bandOfRating = (v) => (v == null ? null : v >= 4 ? "Exceptional" : v === 3 ? "Solid performance" : "Needs support");
const bandOfScore = (s) => (s == null ? null : s >= 85 ? "Exceptional" : s >= 70 ? "Solid performance" : "Needs support");

function priorPeriodKey(p) {
  if (p.key === "FY") return `${p.year - 1}-FY`;
  const q = Number(p.key[1]);
  return q === 1 ? `${p.year - 1}-Q4` : `${p.year}-Q${q - 1}`;
}

export class PerformanceExecutiveOverviewService {
  static async load() {
    const [users, goalsAll, reviews, corrective, events, departments] = await Promise.all([
      prisma.user.findMany({ where: { status: "ACTIVE", userDepartment: { not: null } }, select: { id: true, firstName: true, lastName: true, email: true, userDepartment: true, departmentRole: true, jobTitle: true, reportingManagerId: true } }),
      prisma.performanceGoal.findMany({ where: { status: { not: "cancelled" } }, select: { performanceContractId: true, scorecardWeight: true, id: true, title: true, type: true, departmentName: true, progressPercentage: true, parentGoalId: true, strategicThemeId: true, startDate: true, endDate: true, status: true, assignedToId: true, performanceRiskZone: true, scorecardPillar: true, scorecardSection: true, targetValue: true, isReverseKpi: true, createdAt: true, lastCheckDate: true, _count: { select: { subGoals: true } } } }),
      prisma.performanceReview.findMany({ select: { id: true, stage: true, status: true, ratingValue: true, calibratedRatingValue: true, selfRatingValue: true, revieweeId: true, reviewerId: true, dueDate: true, createdAt: true, finalizedAt: true, completedDate: true, developmentPlan: true, scores: true } }),
      prisma.performanceCorrectiveAction.findMany({ where: { status: { not: "closed" } }, select: { id: true, ownerId: true, severity: true, status: true, sourceType: true, targetDate: true, department: { select: { name: true } } } }),
      prisma.performanceGoalProgressEvent.findMany({ select: { goalId: true, amount: true, recordedAt: true }, orderBy: { recordedAt: "asc" } }),
      prisma.department.findMany({ where: { isActive: true }, select: { name: true }, orderBy: { name: "asc" } })
    ]);
    // UAT PM-03-004: objectives of an unpublished individual/department scorecard whose weights are set but do not total 100% are invalid and stay off the executive view.
    const contractIds = [...new Set(goalsAll.map((g: any) => g.performanceContractId).filter(Boolean))] as string[];
    const contracts = contractIds.length ? await prisma.performanceContract.findMany({ where: { id: { in: contractIds } }, select: { id: true, versionNo: true, status: true, contractType: true, metadata: true } }) : [];
    const wsum = new Map<string, number>();
    goalsAll.forEach((g: any) => { if (g.performanceContractId && !(g.type === "company" && !g.scorecardSection)) wsum.set(g.performanceContractId, (wsum.get(g.performanceContractId) || 0) + Number(g.scorecardWeight || 0)); });
    const pct = (id: string) => { const x = wsum.get(id) || 0; return Math.round((x <= 1.0001 ? x * 100 : x) * 100) / 100; };
    const invalid = new Set(contracts.filter((c: any) => ["EMPLOYEE", "DEPARTMENT"].includes(String(c.contractType).toUpperCase()) && !(c.metadata && typeof c.metadata === "object" && (c.metadata.publishedVersionNo === c.versionNo || c.metadata.signedVersionNo === c.versionNo)) && c.status !== "CLOSED" && c.status !== "LOCKED" && pct(c.id) > 0 && Math.abs(pct(c.id) - 100) > 0.01).map((c: any) => c.id));
    const goals = goalsAll.filter((g: any) => !g.performanceContractId || !invalid.has(g.performanceContractId));
    const evByGoal = new Map();
    events.forEach((e) => { const a = evByGoal.get(e.goalId) || []; a.push(e); evByGoal.set(e.goalId, a); });
    const known = new Set(users.map((u) => u.id));
    const missing = [...new Set([...users.map((u) => u.reportingManagerId), ...goals.map((g) => g.assignedToId)].filter((id) => id && !known.has(id)))];
    const extra = missing.length ? await prisma.user.findMany({ where: { id: { in: missing } }, select: { id: true, firstName: true, lastName: true, email: true, userDepartment: true } }) : [];
    return { users, goals, reviews, corrective, evByGoal, departments: departments.map((d) => d.name), managersById: new Map([...users, ...extra].map((u) => [u.id, u])) };
  }

  /** People with their period attributes (score, band, review status, alignment, level, manager, support). */
  static people(db, p) {
    const overlaps = (g) => new Date(g.startDate) <= p.end && new Date(g.endDate) >= p.start;
    const inPeriod = (r) => new Date(r.createdAt) <= p.end && (!r.dueDate || new Date(r.dueDate) >= p.start || r.stage !== "FINALIZED");
    const goalsBy = new Map(); const reviewsBy = new Map(); const caBy = new Map();
    db.goals.filter(overlaps).forEach((g) => { if (!g.assignedToId) return; const a = goalsBy.get(g.assignedToId) || []; a.push(g); goalsBy.set(g.assignedToId, a); });
    db.reviews.filter(inPeriod).forEach((r) => { const a = reviewsBy.get(r.revieweeId) || []; a.push(r); reviewsBy.set(r.revieweeId, a); });
    db.corrective.forEach((c) => { if (!c.ownerId) return; const a = caBy.get(c.ownerId) || []; a.push(c); caBy.set(c.ownerId, a); });
    const byId = db.managersById;
    const now = Date.now();
    return db.users.map((u) => {
      const gs = goalsBy.get(u.id) || [];
      const rs = (reviewsBy.get(u.id) || []).sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
      const score = gs.length ? avg(gs.map(progressOf)) : null;
      const fin = rs.find((r) => r.stage === "FINALIZED");
      const rated = rs.find((r) => ratingOf(r) != null);
      const band = bandOfRating(rated ? ratingOf(rated) : null) || bandOfScore(score);
      const review = !rs.length ? "Not started" : fin ? "Completed" : rs.some((r) => r.dueDate && +new Date(r.dueDate) < now) ? "Overdue" : "In progress";
      const ln = gs.filter(linked).length;
      const alignment = !gs.length ? null : ln === gs.length ? "Aligned" : ln ? "Partially aligned" : "Unaligned";
      const cas = caBy.get(u.id) || [];
      const support = cas.some((c) => /high|critical/i.test(c.severity)) ? "Formal improvement plan" : cas.length ? "Performance support plan" : rs.some((r) => r.stage !== "FINALIZED" && String(r.developmentPlan || "").trim()) ? "Coaching" : "No support plan";
      const mgr = u.reportingManagerId ? byId.get(u.reportingManagerId) : null;
      return { id: u.id, name: nameOf(u), initials: initialsOf(nameOf(u)), title: u.jobTitle || u.departmentRole || "", unit: u.userDepartment, level: levelOf(u), managerId: u.reportingManagerId || null, managerName: mgr ? nameOf(mgr) : null, score, band, review, alignment, support, goals: gs, reviews: rs, corrective: cas };
    });
  }

  static filter(people, unit, f) {
    return people.filter((x) =>
      (!unit || unit === "All Company" || x.unit === unit) &&
      (f.manager === EXEC_DEFAULTS.manager || x.managerId === f.manager || x.id === f.manager) &&
      (f.level === EXEC_DEFAULTS.level || x.level === f.level) &&
      (f.band === EXEC_DEFAULTS.band || x.band === f.band) &&
      (f.review === EXEC_DEFAULTS.review || x.review === f.review) &&
      (f.alignment === EXEC_DEFAULTS.alignment || x.alignment === f.alignment) &&
      (f.support === EXEC_DEFAULTS.support || x.support === f.support)
    );
  }

  /** The headline metrics of a cohort. */
  static metrics(cohort) {
    const goals = cohort.flatMap((x) => x.goals);
    const reviews = cohort.flatMap((x) => x.reviews);
    const scored = cohort.filter((x) => x.score != null);
    const banded = cohort.filter((x) => x.band);
    const count = (b) => banded.filter((x) => x.band === b).length;
    const now = Date.now();
    return {
      population: cohort.length,
      score: avg(scored.map((x) => x.score)),
      high: pctOf(count("Exceptional"), banded.length),
      goals: pctOf(goals.filter((g) => onTrack(g)).length, goals.length),
      goalCount: goals.length,
      alignment: pctOf(goals.filter(linked).length, goals.length),
      reviews: pctOf(reviews.filter((r) => r.stage === "FINALIZED").length, reviews.length),
      reviewCount: reviews.length,
      overdue: reviews.filter((r) => r.stage !== "FINALIZED" && r.dueDate && +new Date(r.dueDate) < now).length,
      dist: { exceptional: count("Exceptional"), core: count("Solid performance"), risk: count("Needs support"), rated: banded.length }
    };
  }

  static async overview(q: any, scope: { org: boolean; department?: string | null; selfId?: string | null }) {
    const p = periodRange(q.period || `${new Date().getUTCFullYear()}-FY`);
    const prior = periodRange(priorPeriodKey(p));
    const f = { ...EXEC_DEFAULTS };
    Object.keys(EXEC_DEFAULTS).forEach((k) => { if (q[k] && String(q[k]).trim()) f[k] = String(q[k]).trim(); });
    const db = await this.load();
    const lockedUnit = scope.org ? null : scope.department || "(no department)";
    const unit = lockedUnit || (q.unit && q.unit !== "All Company" ? String(q.unit) : "All Company");

    let people = this.people(db, p);
    let priorPeople = this.people(db, prior);
    if (scope.selfId) { people = people.filter((x) => x.id === scope.selfId); priorPeople = priorPeople.filter((x) => x.id === scope.selfId); }
    const cohort = this.filter(people, unit, f);
    const m = this.metrics(cohort);
    const pm = this.metrics(this.filter(priorPeople, unit, f));
    const delta = (a, b) => (a == null || b == null ? null : r1(a - b));

    // Units: every department holding people with goals or reviews in the period (filters applied).
    const unitNames = db.departments.filter((d) => people.some((x) => x.unit === d));
    const unitRows = (lockedUnit ? [lockedUnit] : unitNames).map((u) => { const c = this.filter(people, u, f); const mm = this.metrics(c); return { unit: u, people: c.length, score: mm.score, goals: mm.goals, reviews: mm.reviews, alignment: mm.alignment, goalCount: mm.goalCount, reviewCount: mm.reviewCount }; }).filter((u) => u.goalCount > 0 || u.reviewCount > 0);

    // Review governance pipeline (share of cohort reviews past each stage; Goals = share of people with goals set).
    const rv = cohort.flatMap((x) => x.reviews);
    const past = (fn) => pctOf(rv.filter(fn).length, rv.length);
    const pipeline = {
      goals: pctOf(cohort.filter((x) => x.goals.length).length, cohort.length),
      self: past((r) => !["SELF_REVIEW", "SELF_ASSESSMENT"].includes(r.stage) || r.selfRatingValue != null),
      manager: past((r) => ["FINAL_REVIEW", "FINALIZED"].includes(r.stage) || r.ratingValue != null),
      calibration: past((r) => r.stage === "FINALIZED" || r.calibratedRatingValue != null),
      signoff: past((r) => r.stage === "FINALIZED")
    };

    // Performance leaders: the three highest scorecards in the cohort.
    const leaderBase = cohort.filter((x) => x.score != null).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, 3);
    // the 1-6 scorecard score next to the goal-progress percentage (latest FINAL employee scorecard that overlaps the period)
    const finals: any[] = leaderBase.length ? await prisma.performanceScorecard.findMany({ where: { scorecardType: "EMPLOYEE", subjectUserId: { in: leaderBase.map((x) => x.id) }, periodStart: { lte: p.end }, periodEnd: { gte: p.start } }, orderBy: { periodEnd: "desc" }, select: { subjectUserId: true, finalScore: true, periodLabel: true, status: true, updatedAt: true } }) : [];
    finals.sort((a, b) => (a.status === "FINAL" ? 0 : 1) - (b.status === "FINAL" ? 0 : 1) || +new Date(b.updatedAt) - +new Date(a.updatedAt));
    const finalOf = new Map(); finals.forEach((s) => { if (!finalOf.has(s.subjectUserId) && s.finalScore != null) finalOf.set(s.subjectUserId, { score: Number(s.finalScore), period: s.periodLabel, status: s.status }); });
    const leaders = leaderBase
      .map((x) => ({ id: x.id, name: x.name, scorecard: finalOf.get(x.id) || null, initials: x.initials, score: x.score, title: x.title, unit: x.unit, review: x.review, goals: x.goals.slice(0, 4).map((g) => ({ id: g.id, title: g.title, progress: progressOf(g), target: g.targetValue })) }));

    // Priority objectives: company and department goals in the unit, the least on-track first.
    const overlaps = (g) => new Date(g.startDate) <= p.end && new Date(g.endDate) >= p.start;
    const userById = new Map(db.users.map((u) => [u.id, u]));
    const cohortIds = new Set(cohort.map((x) => x.id));
    const rank = { "Off track": 0, "At risk": 1, "On track": 2 };
    let objectives = db.goals.filter((g) => overlaps(g) && (g.type === "company" || g.type === "department") && (unit === "All Company" || g.departmentName === unit || (g.type === "company" && !g.departmentName)));
    if (f.manager !== EXEC_DEFAULTS.manager) objectives = objectives.filter((g) => g.assignedToId === f.manager || cohortIds.has(g.assignedToId));
    if (f.band === "Exceptional" || f.band === "Solid performance") objectives = objectives.filter((g) => goalStatus(g) === "On track");
    if (f.band === "Needs support") objectives = objectives.filter((g) => goalStatus(g) !== "On track");
    objectives = objectives.map((g) => { const o = userById.get(g.assignedToId) || db.managersById.get(g.assignedToId); return { id: g.id, name: g.title, code: [g.scorecardSection || (g.type === "company" ? "Company" : "Department"), g.scorecardPillar].filter(Boolean).join(" · "), unit: g.departmentName || "Company", owner: o ? nameOf(o) : "Unassigned", initials: o ? initialsOf(nameOf(o)) : "—", progress: Math.round(progressOf(g)), status: goalStatus(g) }; })
      .sort((a, b) => rank[a.status] - rank[b.status] || a.progress - b.progress).slice(0, 5);

    // Capability: review criteria scores when reviews carry them; otherwise the balanced-scorecard perspectives of the cohort's goals.
    const criteria = (rs) => { const acc = new Map(); rs.forEach((r) => { const s = r.scores; if (s && typeof s === "object" && !Array.isArray(s)) Object.entries(s).forEach(([k, v]) => { const n = Number(v && typeof v === "object" ? v.score : v); if (Number.isFinite(n)) { const a = acc.get(k) || []; a.push(n <= 5 ? n * 20 : n); acc.set(k, a); } }); }); return acc; };
    const crit = criteria(rv);
    let capability;
    if (crit.size) {
      const pc = criteria(this.filter(priorPeople, unit, f).flatMap((x) => x.reviews));
      capability = { source: "reviews", rows: [...crit.entries()].slice(0, 5).map(([k, a]) => ({ name: k, value: Math.round(avg(a)), prior: pc.get(k) ? Math.round(avg(pc.get(k))) : null })) };
    } else {
      const pillarRows = (gs) => { const acc = new Map(); gs.forEach((g) => { if (!g.scorecardPillar) return; const a = acc.get(g.scorecardPillar) || []; a.push(progressOf(g)); acc.set(g.scorecardPillar, a); }); return acc; };
      const cur = pillarRows(cohort.flatMap((x) => x.goals));
      const prv = pillarRows(this.filter(priorPeople, unit, f).flatMap((x) => x.goals));
      const pillars = await prisma.scorecardPillar.findMany({ where: { id: { startsWith: "bsc_" } }, orderBy: { id: "asc" } });
      capability = { source: "scorecard", rows: pillars.map((x) => ({ name: x.displayName || x.canonicalName, value: cur.get(x.canonicalName) ? Math.round(avg(cur.get(x.canonicalName))) : null, prior: prv.get(x.canonicalName) ? Math.round(avg(prv.get(x.canonicalName))) : null })) };
    }

    // Executive action queue.
    const overdueByUnit = new Map();
    cohort.forEach((x) => x.reviews.forEach((r) => { if (r.stage !== "FINALIZED" && r.dueDate && +new Date(r.dueDate) < Date.now()) overdueByUnit.set(x.unit, (overdueByUnit.get(x.unit) || 0) + 1); }));
    const topOverdue = [...overdueByUnit.entries()].sort((a, b) => b[1] - a[1])[0];
    const rated = rv.filter((r) => ratingOf(r) != null);
    const overallRating = rated.length ? rated.reduce((a, r) => a + ratingOf(r), 0) / rated.length : null;
    const byReviewer = new Map();
    rated.forEach((r) => { const a = byReviewer.get(r.reviewerId) || []; a.push(ratingOf(r)); byReviewer.set(r.reviewerId, a); });
    const variance = overallRating == null ? 0 : [...byReviewer.values()].filter((a) => a.length >= 2 && Math.abs(a.reduce((x, y) => x + y, 0) / a.length - overallRating) > 0.75).length;
    const uncalibrated = rv.filter((r) => r.stage === "FINAL_REVIEW").length;
    const cohortGoals = cohort.flatMap((x) => x.goals);
    const unlinked = cohortGoals.filter((g) => !linked(g)).length;
    const supportCases = cohort.flatMap((x) => x.corrective).length;
    const actions = [
      { type: "reviews", icon: "◷", title: "Close overdue performance reviews", meta: m.overdue ? `${m.overdue} review${m.overdue === 1 ? "" : "s"}${topOverdue ? ` · ${topOverdue[1]} in ${topOverdue[0]}` : ""} · executive escalation` : "No reviews are past their due date", status: m.overdue ? "High" : "Clear", tone: m.overdue ? "bad" : "good", page: "reviews", count: m.overdue },
      { type: "calibration", icon: "≈", title: "Calibrate manager ratings", meta: variance || uncalibrated ? `${variance} team${variance === 1 ? "" : "s"} show rating variance above the tolerance band · ${uncalibrated} awaiting calibration` : "No rating variance above the tolerance band", status: variance || uncalibrated ? "Due" : "Clear", tone: variance || uncalibrated ? "warn" : "good", page: "calibration", count: variance + uncalibrated },
      { type: "alignment", icon: "↗", title: "Resolve unaligned employee goals", meta: `${unlinked} active goal${unlinked === 1 ? " is" : "s are"} not yet linked to a department or strategic objective`, status: m.alignment == null ? "No goals" : `${Math.round(m.alignment)}% aligned`, tone: m.alignment != null && m.alignment >= TARGET ? "good" : "warn", page: "cascade", count: unlinked },
      { type: "support", icon: "✓", title: "Approve performance support actions", meta: `${supportCases} case${supportCases === 1 ? " is" : "s are"} ready for executive/HR governance review`, status: "Review", tone: "blue", page: "corrective", count: supportCases }
    ];

    // Goal cascade health.
    const pg = db.goals.filter((g) => overlaps(g) && (unit === "All Company" || g.departmentName === unit));
    const company = pg.filter((g) => g.type === "company"), dept = pg.filter((g) => g.type === "department"), indiv = cohortGoals;
    const evidenced = (g) => (db.evByGoal.get(g.id) || []).length || (g.lastCheckDate && Date.now() - +new Date(g.lastCheckDate) <= 35 * DAY);
    const cascade = {
      corporate: { done: company.filter((g) => g._count.subGoals > 0).length, total: company.length },
      department: { done: dept.filter(linked).length, total: dept.length },
      employee: { done: indiv.filter(linked).length, total: indiv.length },
      evidence: { done: indiv.filter(evidenced).length, total: indiv.length }
    };

    // Twelve-month trajectory ending at the period's last month (or this month, if earlier).
    const endMonth = new Date(Math.min(+p.end, Date.now()));
    const months = [];
    for (let i = 11; i >= 0; i--) { const d = new Date(Date.UTC(endMonth.getUTCFullYear(), endMonth.getUTCMonth() - i, 1)); months.push({ start: d, end: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 23, 59, 59, 999)), label: MONTHS[d.getUTCMonth()] }); }
    const cohortAllGoals = db.goals.filter((g) => g.assignedToId && cohortIds.has(g.assignedToId));
    const cohortAllReviews = db.reviews.filter((r) => cohortIds.has(r.revieweeId));
    const thisMonth = new Date(); const isCurrent = (mo) => mo.start.getUTCFullYear() === thisMonth.getUTCFullYear() && mo.start.getUTCMonth() === thisMonth.getUTCMonth();
    const asOf = (g, mo) => {
      const ev = (db.evByGoal.get(g.id) || []).filter((e) => +new Date(e.recordedAt) <= +mo.end);
      const t = Number(g.targetValue);
      if (ev.length && Number.isFinite(t) && t > 0 && !g.isReverseKpi) return cap((Number(ev[ev.length - 1].amount) / t) * 100);
      return isCurrent(mo) || +mo.end >= Date.now() ? progressOf(g) : null;
    };
    const trend = { labels: months.map((mo) => mo.label), score: [], goals: [], reviews: [], alignment: [] };
    months.forEach((mo) => {
      const act = cohortAllGoals.filter((g) => new Date(g.startDate) <= mo.end && new Date(g.endDate) >= mo.start && new Date(g.createdAt) <= mo.end);
      const vals = act.map((g) => ({ g, v: asOf(g, mo) })).filter((x) => x.v != null);
      trend.score.push(vals.length ? avg(vals.map((x) => x.v)) : null);
      trend.goals.push(vals.length ? pctOf(vals.filter((x) => onTrack({ ...x.g, status: x.v >= 100 ? "completed" : x.g.status, performanceRiskZone: null }, x.v)).length, vals.length) : null);
      const rs = cohortAllReviews.filter((r) => new Date(r.createdAt) <= mo.end && new Date(r.createdAt) >= months[0].start);
      trend.reviews.push(rs.length ? pctOf(rs.filter((r) => r.finalizedAt && new Date(r.finalizedAt) <= mo.end).length, rs.length) : null);
      trend.alignment.push(act.length ? pctOf(act.filter(linked).length, act.length) : null);
    });

    // Managers with direct reports in scope (the Manager filter's options).
    const mgrCount = new Map();
    people.filter((x) => unit === "All Company" || x.unit === unit).forEach((x) => { if (x.managerId) mgrCount.set(x.managerId, (mgrCount.get(x.managerId) || 0) + 1); });
    const managers = [...mgrCount.entries()].map(([id, n]) => { const u = db.managersById.get(id); return { id, name: u ? nameOf(u) : "Unnamed manager", unit: u ? u.userDepartment : null, reports: n }; }).sort((a, b) => a.name.localeCompare(b.name));

    const filtered = Object.keys(EXEC_DEFAULTS).some((k) => f[k] !== EXEC_DEFAULTS[k]);
    const below = unitRows.filter((u) => u.score != null && u.score < TARGET).length;
    const insight = filtered
      ? `${m.population} employees in the filtered cohort · ${m.score == null ? "no scored goals" : m.score.toFixed(1) + "% performance"} · ${m.goals == null ? "no goals" : Math.round(m.goals) + "% goals on track"} · ${m.reviews == null ? "no reviews" : Math.round(m.reviews) + "% reviews complete"} · ${m.alignment == null ? "no goals" : Math.round(m.alignment) + "% aligned to strategy"}.`
      : `${unit === "All Company" ? `${below} department${below === 1 ? " is" : "s are"} below performance target, ` : `${unit} is ${m.score == null ? "not yet scored" : m.score >= TARGET ? "at or above" : "below"} the performance target, `}${m.overdue} review${m.overdue === 1 ? " is" : "s are"} overdue and goal alignment is ${m.alignment == null ? "not measured" : Math.round(m.alignment) + "%"}.`;

    return {
      period: { key: `${p.year}-${p.key}`, label: p.label },
      prior: { key: `${prior.year}-${prior.key}`, label: prior.key === "FY" ? prior.label : prior.key },
      periods: [`${p.year}-FY`, `${p.year}-Q4`, `${p.year}-Q3`, `${p.year}-Q2`, `${p.year}-Q1`, `${p.year - 1}-FY`].map((k) => { const r = periodRange(k); return { value: k, label: r.label }; }),
      unit, locked: !!lockedUnit, units: lockedUnit ? [lockedUnit] : unitNames, managers, filters: f, target: TARGET,
      summary: { ...m, scoreDelta: delta(m.score, pm.score), goalsDelta: delta(m.goals, pm.goals), reviewsDelta: delta(m.reviews, pm.reviews) },
      unitRows, pipeline, leaders, objectives, capability, actions, cascade, trend, insight, refreshedAt: new Date().toISOString()
    };
  }
}
