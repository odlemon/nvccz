// @ts-nocheck
import { assertKpiAssignable } from "./PerformanceKpiConfigService";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { goalUnitOfKpi } from "../utils/goalUnit";
import { PerformanceConfigService } from "./PerformanceConfigService";
import { PerformanceKpiRegistryService } from "./PerformanceKpiRegistryService";
import { PerformanceRiskService } from "./PerformanceRiskService";
import { perfCan, perfScopeOf } from "./PerformanceScope";
import { ORG_BSC_CANONICAL_TO_PILLAR_ID } from "./performanceScorecardSupport";
import { perspectiveOf as planPerspectiveOf, saveLinks } from "./PerformanceStrategyPlanService";

class StrategyError extends Error {
  statusCode: number;
  constructor(m: string, s = 400) {
    super(m);
    this.statusCode = s;
  }
}
export { StrategyError };
const USER_SELECT = { id: true, firstName: true, lastName: true, email: true } as const;
const nameOf = (u) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email : null);
const DAY = 86400000;
const txt = (v, max, label, required = false) => {
  if (v != null && typeof v === "object") throw new StrategyError(`${label} must be text.`);
  const s = v == null ? "" : String(v).trim();
  if (!s) {
    if (required) throw new StrategyError(`${label} is required.`);
    return null;
  }
  if (s.length > max) throw new StrategyError(`${label} must be ${max} characters or fewer.`);
  return s;
};
const day = (v, label, required = false) => {
  if (v === undefined || v === null || v === "") {
    if (required) throw new StrategyError(`${label} is required.`);
    return null;
  }
  const d = new Date(v);
  if (Number.isNaN(+d)) throw new StrategyError(`${label} is not a valid date.`);
  return d;
};
const conf = (g) => g.confidence || ({ GREEN: "high", AMBER: "medium", "AMBER ZONE": "medium", RED: "low", "RED ZONE": "low" })[String(g.performanceRiskZone || "").toUpperCase()] || null;

// ---- test-data filter (the same rule for departments and strategy cycles): training, UAT, perf-test and reviewer test names
const TEST_RE = /^(TRAIN|UAT|PERF|REVIEW-TEST|BV|TEST|ZZ|FIX|QA-TEST)\b|^ZZ|\bUAT-?\d|\bPM-\d|REVIEW-TEST|ZZ-(TEST|FIX)|\(trainee/i;
export const isTestName = (n: any) => TEST_RE.test(String(n || "").trim());

// ---- one perspective list, taken from the scorecard pillars; every stored perspective spelling is normalised to it
const PERSP_DEF = [
  { id: "bsc_financial", key: "financial", label: "Financial", color: "#2764FF", syn: ["financial", "finance"] },
  { id: "bsc_customer_market", key: "customer", label: "Customer & Market", color: "#12A482", syn: ["customer", "customer market", "customer and market", "market"] },
  { id: "bsc_internal_operations", key: "internal", label: "Internal Process", color: "#E98A18", syn: ["internal process", "internal processes", "internal operations", "internal", "operations"] },
  { id: "bsc_learning_growth_hr", key: "learning", label: "Learning & Growth", color: "#6B4EFF", syn: ["learning growth", "learning and growth", "learning growth hr", "learning growth and hr", "learning", "people"] }
];
const pnorm = (s: any) => String(s == null ? "" : s).toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim().replace(/\band\b/g, " ").replace(/\s+/g, " ").trim();
export function perspectiveBook(pillarRows: any[]) {
  const byId = new Map((pillarRows || []).map((p) => [p.id, p]));
  const list = PERSP_DEF.map((d, i) => { const p: any = byId.get(d.id); return { id: d.id, key: d.key, name: (p && p.displayName) || d.label, label: d.label, shortName: (p && p.shortName) || d.label, color: d.color, order: i + 1, weight: p && p.weight != null ? Number(p.weight) : null }; });
  const map = new Map();
  PERSP_DEF.forEach((d, i) => {
    const p: any = byId.get(d.id);
    for (const s of [...d.syn, d.label, p && p.canonicalName, p && p.displayName, p && p.shortName, ...((p && p.aliases) || []).map((a) => a.alias)]) if (s) map.set(pnorm(s), list[i]);
  });
  return { list, of: (raw: any) => (raw ? map.get(pnorm(raw)) || null : null) };
}

// ---- governed change requests: a strategy_change decision may carry one structured change that is applied when it is approved
const CHANGE_FIELDS = {
  objective: { title: "text", targetValue: "number", targetUnit: "text", startDate: "date", endDate: "date", ownerId: "user" },
  theme: { name: "text", description: "text", perspective: "perspective", ownerId: "user" },
  initiative: { name: "text", status: "projectStatus", startDate: "date", endDate: "date", ownerId: "user" },
  assumption: { statement: "text", status: "status", reviewDate: "date" },
};
const FIELD_LABEL = { title: "Title", targetValue: "Target value", targetUnit: "Target unit", startDate: "Start date", endDate: "End date", ownerId: "Owner", name: "Name", description: "Description", perspective: "Perspective", status: "Status", statement: "Statement", reviewDate: "Review date" };
const PROJECT_STATUS = ["PLANNED", "ACTIVE", "ON_HOLD", "COMPLETED", "CANCELLED"];
const ASSUMPTION_STATUS = [["valid", "Valid"], ["at_risk", "At risk"], ["invalidated", "Invalidated"]];
const KIND_META = [["objective", "Objective / target change", "Objective"], ["theme", "Strategic theme change", "Theme"], ["initiative", "Initiative reprioritisation", "Initiative"], ["assumption", "Assumption change", "Assumption"]];
function changeSchema(perspectives: any[]) {
  return KIND_META.map(([kind, label, targetLabel]) => ({
    kind, label, targetLabel,
    fields: Object.entries(CHANGE_FIELDS[kind]).map(([field, type]) => {
      const f: any = { field, label: FIELD_LABEL[field] || field, type: type === "projectStatus" || type === "status" || type === "perspective" ? "enum" : type };
      if (type === "projectStatus") f.options = PROJECT_STATUS.map((v) => ({ value: v, label: v.charAt(0) + v.slice(1).toLowerCase().replace("_", " ") }));
      if (type === "status") f.options = ASSUMPTION_STATUS.map(([value, label]) => ({ value, label }));
      if (type === "perspective") f.options = perspectives.map((p) => ({ value: p.name, label: p.label }));
      return f;
    })
  }));
}

export const statusOf = (p: number) => (p >= 80 ? "On Track" : p >= 65 ? "Watch" : "At Risk");
/** ONE status for an objective, used by every tile, row and count: RED zone or low confidence = At Risk, AMBER zone = Watch, otherwise On Track. */
export function objectiveHealth(g: any): "On Track" | "Watch" | "At Risk" {
  const zone = String(g.performanceRiskZone || "").toUpperCase();
  if (/RED/.test(zone) || conf(g) === "low") return "At Risk";
  if (/AMBER/.test(zone)) return "Watch";
  return "On Track";
}
export function countHealth(rows: any[]) {
  const c = { total: rows.length, onTrack: 0, watch: 0, atRisk: 0, planned: 0, complete: 0 };
  for (const r of rows) { if (r.health === "At Risk") c.atRisk++; else if (r.health === "Watch") c.watch++; else if (r.health === "Planned") c.planned++; else if (r.health === "Complete") c.complete++; else c.onTrack++; }
  return c;
}
/** ONE status for an initiative from its dates, status and milestone progress. Not started yet => Planned (never At Risk). */
export function initiativeHealth(p: any, progress: number | null, now = Date.now()): "Planned" | "On Track" | "Watch" | "At Risk" | "Complete" {
  if (p.status === "COMPLETED") return "Complete";
  const start = p.startDate ? +new Date(p.startDate) : null, end = p.endDate ? +new Date(p.endDate) : null;
  if (start != null && start > now) return "Planned";
  if (end != null && end < now) return now - end > 14 * DAY ? "At Risk" : "Watch";
  if (p.status === "ON_HOLD") return "Watch";
  if (p.status === "PLANNED" && start == null) return "Planned";
  if (progress != null && start != null && end != null && end > start && ((now - start) / (end - start)) * 100 - progress > 25) return "Watch";
  return "On Track";
}
export const lifecycleOf = (s: any) => (s.archivedAt || s.status === "ARCHIVED" ? "Archived" : (s.metadata && s.metadata.lifecycleStatus) || "Active");
/** The cycle every page opens on: an Active (never Draft / In development) live cycle that covers today, else the latest Active one. */
export function pickCurrent(visible: any[], now = new Date()) {
  const live = visible.filter((s) => !s.archivedAt && s.status !== "ARCHIVED" && lifecycleOf(s) === "Active");
  const covers = (s) => s.periodStart && s.periodEnd && new Date(s.periodStart) <= now && new Date(s.periodEnd) >= now;
  return live.filter(covers).sort((a, b) => +new Date(b.periodStart) - +new Date(a.periodStart))[0] || [...live].sort((a, b) => +new Date(b.periodStart) - +new Date(a.periodStart))[0] || null;
}
/** Server-side default cycle for rows created without a strategyId (decisions, assumptions, reviews, risks). */
export async function currentStrategyId(): Promise<string | null> {
  const rows = await prisma.performanceStrategy.findMany({ where: { archivedAt: null, status: { not: "ARCHIVED" } } });
  const c = pickCurrent(rows.filter((r) => !isTestName(r.title)));
  return c ? c.id : null;
}
/** Scenario readiness, computed from this cycle's live objectives, initiatives, decisions and saved scenarios. */
function scenarioReadiness({ objectives, initiatives, decisions, scenarios }: any) {
  const n = objectives.length;
  const proj = (shock: number) => objectives.map((o) => ({ o, p: Math.max(0, Math.min(100, Number(o.progressPercentage || 0) + shock)) }));
  const base = scenarios.find((s) => s.kind === "base");
  const downs = [...scenarios].filter((s) => s.shockPct < 0).sort((a, b) => a.shockPct - b.shockPct)[0];
  const baseShock = base ? base.shockPct : 0;
  const downShock = downs ? downs.shockPct : -12;
  const baseRows = proj(baseShock);
  const downRows = proj(downShock);
  const dropped = downRows.filter((r) => r.p < 80);
  const covered = dropped.filter((r) => initiatives.some((i) => i.objectiveId === r.o.id && i.status !== "CANCELLED"));
  const withRationale = decisions.filter((d) => d.rationale && String(d.rationale).trim());
  const r0 = (v: number) => Math.round(v);
  return {
    saved: scenarios.length,
    baseCaseConfidence: n ? r0(baseRows.reduce((s, r) => s + r.p, 0) / n) : null,
    downsideResilience: n ? r0((downRows.filter((r) => r.p >= 65).length / n) * 100) : null,
    responsePlanReadiness: n ? (dropped.length ? r0((covered.length / dropped.length) * 100) : 100) : null,
    decisionEvidence: decisions.length ? r0((withRationale.length / decisions.length) * 100) : null,
    basis: { baseShockPct: baseShock, baseScenario: base ? base.name : null, downsideShockPct: downShock, downsideScenario: downs ? downs.name : null, downsideBasis: downs ? "saved" : "standard", objectives: n, droppedBelowOnTrack: dropped.length, decisions: decisions.length }
  };
}
const qr = (sql: string, ...p: any[]) => prisma.$queryRawUnsafe<any[]>(sql, ...p);
const xr = (sql: string, ...p: any[]) => prisma.$executeRawUnsafe(sql, ...p);
async function targetOf(kind: string, id: string) {
  if (kind === "objective") return prisma.performanceGoal.findUnique({ where: { id } });
  if (kind === "theme") return prisma.performanceTheme.findUnique({ where: { id } });
  if (kind === "initiative") return prisma.project.findUnique({ where: { id } });
  if (kind === "assumption") return prisma.performanceStrategyAssumption.findUnique({ where: { id } });
  return null;
}
const FIELD_COLUMN = { objective: { ownerId: "assignedToId" } };
const shown = (v: any) => (v instanceof Date ? v.toISOString().slice(0, 10) : v == null ? null : typeof v === "object" ? String(v) : v);
async function cleanChange(c: any) {
  const kind = String(c.kind || "");
  const fields = CHANGE_FIELDS[kind];
  if (!fields) throw new StrategyError("The change must target an objective, theme, initiative or assumption.");
  const field = String(c.field || "");
  if (!fields[field]) throw new StrategyError(`${field || "That field"} cannot be changed by a change request.`);
  const target: any = await targetOf(kind, String(c.targetId || ""));
  if (!target) throw new StrategyError("The item to change does not exist.");
  const type = fields[field];
  let value = c.value;
  if (type === "date") { const d = day(value, "New date", true); value = d.toISOString().slice(0, 10); }
  else if (type === "number") { const n = Number(value); if (value === "" || value == null || !Number.isFinite(n)) throw new StrategyError("The new value must be a number."); value = n; }
  else if (type === "status") { if (!["valid", "at_risk", "invalidated"].includes(value)) throw new StrategyError("The status must be valid, at_risk or invalidated."); }
  else if (type === "projectStatus") { value = String(value || "").toUpperCase(); if (!PROJECT_STATUS.includes(value)) throw new StrategyError(`The status must be one of ${PROJECT_STATUS.join(", ")}.`); }
  else if (type === "user") { if (!value || !(await prisma.user.findUnique({ where: { id: String(value) }, select: { id: true } }))) throw new StrategyError("The chosen owner does not exist."); value = String(value); }
  else if (type === "perspective") { const book = perspectiveBook(await prisma.scorecardPillar.findMany({ include: { aliases: true } }).catch(() => [])); const p = book.of(value); if (!p) throw new StrategyError("Choose one of the scorecard perspectives."); value = p.name; }
  else value = txt(value, field === "description" ? 2000 : 255, "New value", true);
  const from = shown(target[FIELD_COLUMN[kind] && FIELD_COLUMN[kind][field] || field]);
  return { kind, targetId: target.id, targetLabel: target.title || target.name || target.statement, field, fieldLabel: FIELD_LABEL[field] || field, from, value };
}
async function applyChange(c: any, actor: any) {
  const { kind, targetId, field, value } = c;
  const type = (CHANGE_FIELDS[kind] || {})[field];
  const val = type === "date" ? new Date(value) : value;
  const col = (FIELD_COLUMN[kind] && FIELD_COLUMN[kind][field]) || field;
  if (kind === "objective") await prisma.performanceGoal.update({ where: { id: targetId }, data: { [col]: val } });
  else if (kind === "theme") await PerformanceConfigService.updateTheme({ id: targetId, patch: { [field]: value }, actor });
  else if (kind === "initiative") await prisma.project.update({ where: { id: targetId }, data: { [col]: val, ...(field === "status" ? { isActive: !["COMPLETED", "CANCELLED"].includes(value) } : {}) } });
  else if (kind === "assumption") await prisma.performanceStrategyAssumption.update({ where: { id: targetId }, data: { [col]: val } });
  else throw new StrategyError("Unknown change target.");
}

export class PerformanceStrategyHubService {
  /** Strategies the pickers show: not archived and (unless asked) not test/training/UAT cycles. */
  static async overview(strategyId?: string, department?: string, opts: any = {}) {
    const includeTest = !!opts.includeTest;
    const nowD = new Date();
    const strategiesAll = await prisma.performanceStrategy.findMany({ orderBy: { periodStart: "desc" } });
    const isLive = (s) => !s.archivedAt && s.status !== "ARCHIVED";
    const visible = strategiesAll.filter((s) => isLive(s) && (includeTest || !isTestName(s.title)));
    const current = pickCurrent(visible, nowD);
    const ordered = [...visible].sort((a, b) => (b === current ? 1 : 0) - (a === current ? 1 : 0) || +new Date(b.periodStart) - +new Date(a.periodStart) || +new Date(b.createdAt) - +new Date(a.createdAt));
    const strategy = (strategyId ? strategiesAll.find((s) => s.id === strategyId) : null) || current || visible[0] || null;
    const primaryId = current ? current.id : null;
    const sid = strategy ? strategy.id : null;
    const isPrimary = !!strategy && strategy.id === primaryId;
    const ownsRow = (rowStrategyId) => (rowStrategyId ? rowStrategyId === sid : isPrimary);

    // a cycle owns the goals linked to it, plus unlinked goals that end inside its period; goals linked to another cycle are not its own
    const inCycle = (g) => !strategy || g.strategyId === strategy.id || (!g.strategyId && (!strategy.periodStart || !g.endDate || (new Date(g.endDate) >= new Date(strategy.periodStart) && (!strategy.periodEnd || new Date(g.endDate) <= new Date(strategy.periodEnd)))));
    const [themes, goalsAll, projects, risks, reviewsAll, decisionsAll, assumptionsAll, departmentRows, pillarRows] = await Promise.all([
      PerformanceConfigService.listThemes({}),
      prisma.performanceGoal.findMany({ select: { id: true, title: true, type: true, parentGoalId: true, departmentName: true, strategicThemeId: true, progressPercentage: true, confidence: true, performanceRiskZone: true, lastCheckDate: true, endDate: true, startDate: true, status: true, assignedToId: true, scorecardPillar: true, strategyId: true, targetValue: true, targetUnit: true, currentValue: true, trackingFrequency: true, nextCheckDate: true, scorecardWeight: true } }),
      prisma.project.findMany({ where: { goalId: { not: null } } }),
      PerformanceRiskService.list(),
      prisma.performanceStrategyReview.findMany({ orderBy: { scheduledFor: "desc" }, take: 200 }),
      prisma.performanceStrategyDecision.findMany({ orderBy: { createdAt: "desc" }, take: 300 }),
      prisma.performanceStrategyAssumption.findMany({ orderBy: { createdAt: "desc" } }),
      prisma.department.findMany({ where: { isActive: true }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
      prisma.scorecardPillar.findMany({ include: { aliases: true } }).catch(() => [])
    ]);
    const departments = includeTest ? departmentRows : departmentRows.filter((d) => !isTestName(d.name));
    const persp = perspectiveBook(pillarRows);
    const crRows = await qr("SELECT id, change_request AS c, applied_at AS appliedAt, strategy_id AS strategyId FROM performance_strategy_decisions");
    const crMap = new Map(crRows.filter((r) => r.c).map((r) => [r.id, { ...(typeof r.c === "string" ? JSON.parse(r.c) : r.c), appliedAt: r.appliedAt }]));
    const decStrategy = new Map(crRows.map((r) => [r.id, r.strategyId]));
    const asmStrategy = new Map((await qr("SELECT id, strategy_id AS strategyId FROM performance_strategy_assumptions")).map((r) => [r.id, r.strategyId]));
    const riskRows = await qr("SELECT id, strategic_theme_id AS themeId, strategy_id AS strategyId FROM performance_risks").catch(async () => (await qr("SELECT id, strategic_theme_id AS themeId, NULL AS strategyId FROM performance_risks")));
    const riskTheme = new Map(riskRows.map((r) => [r.id, r.themeId]));
    const riskStrategy = new Map(riskRows.map((r) => [r.id, r.strategyId]));
    const reviewStrategy = new Map(reviewsAll.map((r) => [r.id, r.strategyId]));
    const goalsCycle = goalsAll.filter(inCycle);

    // Themes are tenant-wide rows. A cycle shows only the themes created for it, or tenant-wide themes that carry goals in it.
    const themesLive = themes.filter((t) => t.status !== "ARCHIVED");
    const themesCycle = !strategy ? themesLive : themesLive.filter((t) => ((t as any).strategyId ? (t as any).strategyId === strategy.id : goalsCycle.some((g) => g.strategicThemeId === t.id)));
    const themeIds = new Set(themesCycle.map((t) => t.id));
    const themed = themesCycle.length > 0;
    const dead = (g) => ["cancelled", "archived"].includes(String(g.status || "").toLowerCase());
    // objectives: company goals (or top-level non-individual goals) of the cycle; a cycle that has its own themes holds only the themed ones
    let objAll = goalsCycle.filter((g) => !dead(g) && (g.type === "company" || (!g.parentGoalId && String(g.type || "").toLowerCase() !== "individual")));
    if (themed) objAll = objAll.filter((g) => g.strategicThemeId && themeIds.has(g.strategicThemeId));
    const childrenOf = new Map();
    for (const g of goalsAll) if (g.parentGoalId) { const a = childrenOf.get(g.parentGoalId) || []; a.push(g); childrenOf.set(g.parentGoalId, a); }
    const treeOf = (g) => { const out = [g]; for (const c of childrenOf.get(g.id) || []) { out.push(c); for (const c2 of childrenOf.get(c.id) || []) out.push(c2); } return out; };
    const inScope = (g) => !department || g.departmentName === department || treeOf(g).some((x) => x.departmentName === department);
    const objectivesRaw = objAll.filter(inScope);
    const objIds = new Set(objectivesRaw.map((o) => o.id));
    const rootOf = new Map();
    for (const o of objAll) for (const x of treeOf(o)) if (!rootOf.has(x.id)) rootOf.set(x.id, o.id);

    // initiatives = live projects linked to an objective or to a goal beneath one
    const initsRaw = projects.filter((p) => rootOf.has(p.goalId) && objIds.has(rootOf.get(p.goalId)) && p.status !== "CANCELLED");
    const initTasks = initsRaw.length ? await prisma.task.findMany({ where: { projectId: { in: initsRaw.map((p) => p.id) }, isTrashed: false }, select: { projectId: true, stage: true, title: true, date: true }, orderBy: { date: "asc" } }) : [];
    const treeIds = objectivesRaw.flatMap((o) => treeOf(o).map((x) => x.id));
    const evCounts = treeIds.length ? await prisma.performanceGoalProgressEvent.groupBy({ by: ["goalId"], where: { goalId: { in: treeIds } }, _count: { _all: true }, _max: { recordedAt: true } }) : [];
    const evBy = new Map(evCounts.map((c) => [c.goalId, c._count._all]));
    const evLast = new Map(evCounts.map((c) => [c.goalId, c._max.recordedAt]));

    const strategicRisksAll = risks.filter((r) => r.category === "Strategic" && r.status !== "closed");
    const strategicRisks = strategicRisksAll.filter((r) => { const tid = riskTheme.get(r.id); const rs = riskStrategy.get(r.id); return (rs ? rs === sid : tid ? themeIds.has(tid) : isPrimary) && (!department || r.departmentName === department); });
    const reviews = reviewsAll.filter((r) => ownsRow(r.strategyId));
    const decisions = decisionsAll.filter((d) => ownsRow(decStrategy.get(d.id) || (d.reviewId ? reviewStrategy.get(d.reviewId) : null)));
    const assumptions = assumptionsAll.filter((a) => ownsRow(asmStrategy.get(a.id)));

    const uids = [...new Set([...(strategy && strategy.metadata && strategy.metadata.ownerId ? [strategy.metadata.ownerId] : []), ...decisions.flatMap((d) => [d.proposedById, d.decidedById, d.ownerId]), ...assumptions.map((a) => a.ownerId), ...reviews.map((r) => r.createdById), ...objectivesRaw.map((o) => o.assignedToId), ...initsRaw.map((p) => p.ownerId), ...themesCycle.map((t) => t.ownerId)].filter(Boolean))];
    const users = uids.length ? await prisma.user.findMany({ where: { id: { in: uids } }, select: USER_SELECT }) : [];
    const nm = new Map(users.map((u) => [u.id, nameOf(u)]));

    // evidence is what was really recorded: a goal counts as evidenced when it has a check-in (progress event) in the last 35 days; goals with no check-in are never evidenced
    const freshD = (g) => { const l = evLast.get(g.id); return !!l && Date.now() - +new Date(l) <= 35 * DAY; };
    const themeById = new Map(themesCycle.map((t) => [t.id, t]));
    const objectives = objectivesRaw.map((g) => {
      const tree = treeOf(g);
      const pr = persp.of(g.scorecardPillar);
      const mine = initsRaw.filter((p) => rootOf.get(p.goalId) === g.id);
      const th = g.strategicThemeId ? themeById.get(g.strategicThemeId) : null;
      const evCount = tree.reduce((s, x) => s + (evBy.get(x.id) || 0), 0);
      const lastEv = tree.map((x) => evLast.get(x.id)).filter(Boolean).sort((a, b) => +new Date(b) - +new Date(a))[0] || null;
      const health = objectiveHealth(g);
      return {
        ...g,
        lastCheckDate: lastEv,
        health, statusLabel: health, atRisk: health === "At Risk", watch: health === "Watch", needsAttention: health !== "On Track",
        confidence: conf(g),
        ownerName: g.assignedToId ? nm.get(g.assignedToId) || null : null,
        themeId: g.strategicThemeId || null, themeName: th ? th.name : null,
        perspective: pr ? pr.name : (g.scorecardPillar || null), perspectiveId: pr ? pr.id : null, perspectiveLabel: pr ? pr.label : (g.scorecardPillar || null),
        initiativeCount: mine.length,
        evidenceCount: evCount, evidenceRecorded: evCount, hasEvidence: evCount > 0,
        evidencePct: evCount ? Math.round((tree.filter(freshD).length / tree.length) * 100) : 0,
        keyResultCount: (childrenOf.get(g.id) || []).length
      };
    });
    const objById = new Map(objectives.map((o) => [o.id, o]));
    const initiatives = initsRaw.map((p) => {
      const ts = initTasks.filter((t) => t.projectId === p.id); const done = ts.filter((t) => t.stage === "completed").length;
      const progress = ts.length ? Math.round((done / ts.length) * 100) : null;
      const o = objById.get(rootOf.get(p.goalId));
      const health = initiativeHealth(p, progress);
      const nextT = ts.filter((t) => t.stage !== "completed" && t.date).sort((a, b) => +new Date(a.date) - +new Date(b.date))[0] || null;
      const pr0 = o ? persp.of(o.perspective) : null;
      return { health, statusLabel: health, deliveryConfidence: health === "At Risk" ? "Low" : health === "Watch" ? "Medium" : health === "Planned" ? null : "High", nextMilestone: nextT ? { title: nextT.title, date: nextT.date } : null, nextMilestoneTitle: nextT ? nextT.title : null, nextMilestoneDate: nextT ? nextT.date : null, perspective: o ? o.perspective : null, perspectiveLabel: pr0 ? pr0.label : (o ? o.perspectiveLabel : null), id: p.id, code: p.code, name: p.name, status: p.status, owner: p.ownerId ? nm.get(p.ownerId) || null : null, goalId: p.goalId, goalTitle: (goalsAll.find((g) => g.id === p.goalId) || {}).title || null, objectiveId: o ? o.id : null, objectiveTitle: o ? o.title : null, themeId: o ? o.themeId : null, themeName: o ? o.themeName : null, ownerId: p.ownerId, ownerName: p.ownerId ? nm.get(p.ownerId) || null : null, departmentName: p.departmentName, startDate: p.startDate, endDate: p.endDate, description: p.description, tasks: ts.length, milestonesDone: done, progress };
    });

    const prog = (arr) => { const v = arr.map((o) => Number(o.progressPercentage)).filter((n) => Number.isFinite(n)); return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null; };
    const themesOut = themesCycle.map((t) => {
      const mine = objectives.filter((o) => o.themeId === t.id);
      const pr = persp.of(t.perspective);
      const ev = mine.length ? Math.round(mine.reduce((s, o) => s + o.evidencePct, 0) / mine.length) : null;
      const averageProgress = prog(mine);
      return {
        ...t,
        perspective: pr ? pr.name : (t.perspective || null), perspectiveId: pr ? pr.id : null, perspectiveLabel: pr ? pr.label : (t.perspective || null), rawPerspective: t.perspective || null,
        goalCount: mine.length, objectiveCount: mine.length,
        completedGoalCount: mine.filter((o) => ["completed", "complete", "done"].includes(String(o.status || "").toLowerCase())).length,
        atRiskGoalCount: mine.filter((o) => o.atRisk).length,
        statusCounts: countHealth(mine), onTrack: mine.filter((o) => o.health === "On Track").length, watch: mine.filter((o) => o.health === "Watch").length, atRisk: mine.filter((o) => o.health === "At Risk").length,
        initiativeStatusCounts: countHealth(initiatives.filter((i) => i.themeId === t.id)),
        atRiskInitiativeCount: initiatives.filter((i) => i.themeId === t.id && i.health === "At Risk").length,
        evidenceRecorded: mine.reduce((a, o) => a + o.evidenceCount, 0), checkInCount: mine.reduce((a, o) => a + o.evidenceCount, 0),
        averageProgress, score: averageProgress == null ? null : Math.round(averageProgress),
        initiativeCount: initiatives.filter((i) => i.themeId === t.id).length,
        riskCount: strategicRisks.filter((r) => riskTheme.get(r.id) === t.id).length,
        evidencePct: ev,
        ownerName: t.ownerName || (t.ownerId ? nm.get(t.ownerId) || null : null)
      };
    });

    // cross-functional dependencies: each department that carries goals aligned to an enterprise objective is a condition for delivering it
    const depMap = new Map();
    for (const g of goalsCycle.filter((x) => x.type === "department" && x.parentGoalId && objIds.has(x.parentGoalId) && x.departmentName)) {
      const e = depMap.get(g.departmentName) || { department: g.departmentName, goals: 0, objectives: new Set(), progress: [], atRisk: 0, lastCheck: null };
      e.goals++; e.objectives.add(g.parentGoalId); e.progress.push(Number(g.progressPercentage || 0));
      if (/RED|AMBER/.test(String(g.performanceRiskZone || "").toUpperCase())) e.atRisk++;
      if (g.lastCheckDate && (!e.lastCheck || new Date(g.lastCheckDate) > new Date(e.lastCheck))) e.lastCheck = g.lastCheckDate;
      depMap.set(g.departmentName, e);
    }
    const dependencies = [...depMap.values()].map((e) => ({ department: e.department, goals: e.goals, objectives: e.objectives.size, averageProgress: Math.round((e.progress.reduce((a, b) => a + b, 0) / e.progress.length) * 10) / 10, atRisk: e.atRisk, lastCheck: e.lastCheck })).sort((a, b) => b.atRisk - a.atRisk || a.averageProgress - b.averageProgress);
    const deptGoals = goalsCycle.filter((g) => g.type === "department" && g.parentGoalId && objIds.has(g.parentGoalId));
    const aligned = departments.filter((d) => deptGoals.some((g) => g.departmentName === d.name));
    const individualAll = goalsCycle.filter((g) => String(g.type || "").toLowerCase() === "individual" && !dead(g));
    const individualLinked = individualAll.filter((g) => rootOf.has(g.id) && objIds.has(rootOf.get(g.id)));
    const pc = (a, b) => (b ? Math.round((a / b) * 100) : null);

    const confs = objectives.map((o) => o.confidence).filter(Boolean);
    const confScore = confs.length ? Math.round((confs.reduce((a, c) => a + (c === "high" ? 100 : c === "medium" ? 60 : 20), 0) / confs.length)) : null;
    const evidence = objectives.length ? Math.round(objectives.reduce((s, o) => s + o.evidencePct, 0) / objectives.length * 10) / 10 : null;
    const openDecisions = decisions.filter((d) => ["proposed", "under_review"].includes(d.status));
    const ready = openDecisions.filter((d) => d.rationale && d.ownerId && d.reviewId);
    const analytics = await PerformanceKpiRegistryService.analytics(undefined, department, undefined).catch(() => null);
    const attention = [
      ...objectives.filter((g) => g.confidence === "low" && !["completed", "cancelled"].includes(String(g.status).toLowerCase())).map((g) => ({ kind: "Objective", refKind: "objective", refId: g.id, themeId: g.themeId, title: g.title, why: "Low confidence", weight: 90 })),
      ...strategicRisks.filter((r) => r.appetitePosition === "above").map((r) => ({ kind: "Risk", refKind: "risk", refId: r.id, themeId: riskTheme.get(r.id) || null, title: `${r.reference} ${r.title}`, why: "Above appetite", weight: 95 })),
      ...initiatives.filter((p) => p.endDate && +new Date(p.endDate) < Date.now() && !["COMPLETED", "CANCELLED"].includes(p.status)).map((p) => ({ kind: "Initiative", refKind: "initiative", refId: p.id, themeId: p.themeId, title: p.name, why: "Past its end date", weight: 80 })),
      ...openDecisions.filter((d) => Date.now() - +new Date(d.createdAt) > 14 * DAY).map((d) => ({ kind: "Decision", refKind: "decision", refId: d.id, themeId: null, title: d.title, why: "Waiting more than 14 days", weight: 70 })),
      ...assumptions.filter((a) => a.status === "at_risk" || a.status === "invalidated").map((a) => ({ kind: "Assumption", refKind: "assumption", refId: a.id, themeId: null, title: a.statement, why: a.status === "invalidated" ? "Invalidated" : "At risk", weight: 75 }))
    ].sort((a, b) => b.weight - a.weight).slice(0, 8);

    // ---- strategies list, strategy block, next review, access
    const fyOf = (s) => { const a = new Date(s.periodStart).getUTCFullYear(), b = new Date(s.periodEnd).getUTCFullYear(); return a === b ? `FY${a}` : `FY${a}–FY${b}`; };
    const ranks = new Map(); { const byYear = new Map(); for (const s of [...strategiesAll].sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt))) { const y = new Date(s.periodStart).getUTCFullYear(); const n = (byYear.get(y) || 0) + 1; byYear.set(y, n); ranks.set(s.id, `STR-${y}-${String(n).padStart(3, "0")}`); } }
    const ymd = (d) => new Date(d).toISOString().slice(0, 10);
    const labelOf = (s, list) => { const base = /FY\s?\d{4}/i.test(s.title) ? s.title : `${fyOf(s)} · ${s.title}`; const dup = list.filter((x) => x.title === s.title).length > 1; return dup ? `${base} (${ymd(s.periodStart)} to ${ymd(s.periodEnd)})` : base; };
    const labelPool = strategy && !visible.includes(strategy) ? [...visible, strategy] : visible;
    const lifecycle = lifecycleOf;
    const strategyList = (strategy && !ordered.includes(strategy) ? [strategy, ...ordered] : ordered).map((s) => ({ id: s.id, title: s.title, status: s.status, lifecycleStatus: lifecycle(s), statusLabel: lifecycle(s), periodStart: s.periodStart, periodEnd: s.periodEnd, fyLabel: fyOf(s), label: labelOf(s, labelPool), documentId: ranks.get(s.id), isCurrent: !!current && s.id === current.id, version: (s.metadata && s.metadata.version) || 1, isTest: isTestName(s.title) }));
    const meta = (strategy && strategy.metadata) || {};
    const todayStart = new Date(); todayStart.setUTCHours(0, 0, 0, 0);
    const upcoming = reviews.filter((r) => r.status === "planned" && +new Date(r.scheduledFor) >= +todayStart).sort((a, b) => +new Date(a.scheduledFor) - +new Date(b.scheduledFor))[0] || null;
    const nextReview = upcoming ? { id: upcoming.id, title: upcoming.title, scheduledFor: upcoming.scheduledFor, scope: upcoming.scope, source: "review" } : (meta.nextReviewDate && new Date(meta.nextReviewDate) >= todayStart ? { id: null, title: "Strategy review", scheduledFor: meta.nextReviewDate, scope: null, source: "strategy" } : null);
    const ownerName = strategy ? ((meta.ownerId ? nm.get(meta.ownerId) : null) || meta.ownerLabel || null) : null;
    const u = opts.user;
    const canWrite = !!u && perfCan(u, "config", "manage") && perfScopeOf(u) === "organization";
    const access = { canView: true, canWrite, scope: u ? perfScopeOf(u) : null, readOnly: !canWrite };

    // ---- scenarios + readiness
    const scenarioRows = strategy ? await qr("SELECT id, name, kind, shock_pct AS shockPct, created_at AS createdAt FROM performance_strategy_scenarios WHERE strategy_id = ? ORDER BY created_at DESC", strategy.id).catch(() => []) : [];
    const scenarios = scenarioRows.map((r) => ({ id: r.id, name: r.name, kind: r.kind, shockPct: Number(r.shockPct), createdAt: r.createdAt }));
    const readiness = scenarioReadiness({ objectives, initiatives, decisions, scenarios });
    // KPIs the Create objective form may pick: real, named, active catalogue entries (no test / junk rows)
    const kpiRows = await prisma.kPI.findMany({ where: { isActive: true }, select: { id: true, name: true, unit: true, unitSymbol: true, code: true, scorecardPillar: true } }).catch(() => []);
    const kpiOptions = kpiRows.filter((k) => k.name && String(k.name).trim().length > 1 && !isTestName(k.name) && !/^(HB\b|HB Test|test\b|junk|tmp|zz)/i.test(String(k.name).trim())).map((k) => ({ id: k.id, name: String(k.name).trim(), unit: k.unitSymbol || k.unit || null, code: k.code, perspective: (persp.of(k.scorecardPillar) || {}).name || null })).sort((a, b) => a.name.localeCompare(b.name));

    return {
      strategies: strategyList,
      strategy: strategy ? {
        ...strategy,
        ownerId: meta.ownerId || null, ownerName, owner: ownerName ? { id: meta.ownerId || null, name: ownerName } : null, ownerLabel: meta.ownerLabel || null,
        sponsor: meta.sponsor || null, approvalAuthority: meta.approvalAuthority || null, reviewCadence: meta.reviewCadence || null, riskAppetite: meta.riskAppetite || null, scorecardFramework: meta.scorecardFramework || null, strategicIntent: meta.strategicIntent || null, mission: meta.mission || null,
        lifecycleStatus: lifecycle(strategy), statusLabel: lifecycle(strategy),
        version: meta.version || 1, nextReviewDate: meta.nextReviewDate || null,
        fyLabel: fyOf(strategy), label: labelOf(strategy, labelPool), documentId: ranks.get(strategy.id), isCurrent: !!current && strategy.id === current.id
      } : null,
      nextReview,
      access,
      perspectives: persp.list,
      changeSchema: changeSchema(persp.list),
      departments: departments.map((d) => d.name),
      departmentOptions: departments.map((d) => ({ id: d.id, name: d.name })),
      alignment: { aligned: aligned.length, total: departments.length, pct: pc(aligned.length, departments.length) },
      alignmentAssurance: {
        departments: { linked: aligned.length, total: departments.length, pct: pc(aligned.length, departments.length) },
        individualGoals: { linked: individualLinked.length, total: individualAll.length, pct: pc(individualLinked.length, individualAll.length) },
        initiatives: { linked: initiatives.filter((i) => i.objectiveId).length, total: initiatives.length, pct: pc(initiatives.filter((i) => i.objectiveId).length, initiatives.length) }
      },
      confidence: confScore,
      statusCounts: countHealth(objectives), onTrack: objectives.filter((o) => o.health === "On Track").length, watch: objectives.filter((o) => o.health === "Watch").length, atRisk: objectives.filter((o) => o.health === "At Risk").length,
      initiativeStatusCounts: countHealth(initiatives),
      kpiOptions,
      counts: { themes: themesOut.length, objectives: objectives.length, initiatives: initiatives.length, risks: strategicRisks.length },
      evidence,
      decisionReadiness: openDecisions.length ? Math.round((ready.length / openDecisions.length) * 100) : null,
      trend: analytics ? analytics.trend : [],
      attention,
      themes: themesOut,
      objectives,
      initiatives,
      risks: strategicRisks.map((r) => { const tid = riskTheme.get(r.id) || null; const tr = r.trend || "stable"; return { ...r, themeId: tid, themeName: tid && themeById.get(tid) ? themeById.get(tid).name : null, mitigation: r.controls || null, trend: tr, trendLabel: tr === "worsening" ? "Rising" : tr === "improving" ? "Improving" : "Stable" }; }),
      assumptions: assumptions.map((a) => ({ ...a, strategyId: asmStrategy.get(a.id) || null, ownerName: a.ownerId ? nm.get(a.ownerId) || null : null })),
      reviews: reviews.map((r) => ({ ...r, createdByName: r.createdById ? nm.get(r.createdById) || null : null, decisionCount: decisions.filter((d) => d.reviewId === r.id).length })),
      dependencies,
      scenarios,
      scenarioReadiness: readiness,
      decisions: decisions.map((d) => ({ ...d, strategyId: decStrategy.get(d.id) || null, changeRequest: crMap.get(d.id) || null, appliedAt: crMap.get(d.id) ? crMap.get(d.id).appliedAt : null, proposedAt: d.createdAt, proposedByName: d.proposedById ? nm.get(d.proposedById) || null : null, decidedByName: d.decidedById ? nm.get(d.decidedById) || null : null, ownerName: d.ownerId ? nm.get(d.ownerId) || null : null }))
    };
  }

  static async setMeta(strategyId: string, input: any, actor: any) {
    const s = await prisma.performanceStrategy.findUnique({ where: { id: strategyId } });
    if (!s) throw new StrategyError("Strategy not found.", 404);
    const meta = { ...(s.metadata || {}) };
    if (input.bumpVersion) meta.version = (Number(meta.version) || 1) + 1;
    if (input.ownerId !== undefined) { if (input.ownerId && !(await prisma.user.findUnique({ where: { id: input.ownerId }, select: { id: true } }))) throw new StrategyError("The chosen owner does not exist."); meta.ownerId = input.ownerId || null; }
    if (input.nextReviewDate !== undefined) { const d = day(input.nextReviewDate, "Next review date"); meta.nextReviewDate = d ? d.toISOString().slice(0, 10) : null; }
    // narrative and governance choices captured when the strategy is created or revised
    for (const k of ["strategicIntent", "mission", "sponsor", "approvalAuthority", "scorecardFramework", "reviewCadence", "riskAppetite", "lifecycleStatus", "ownerLabel"]) {
      if (input[k] !== undefined) meta[k] = txt(input[k], 2000, k) || null;
    }
    await prisma.performanceStrategy.update({ where: { id: strategyId }, data: { metadata: meta } });
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceStrategy", entityId: strategyId, oldValues: s.metadata || {}, newValues: meta });
    const themes = input.initialThemes ? await PerformanceStrategyHubService.createThemes(s, input.initialThemes, actor, meta.ownerId) : [];
    return { ok: true, themes };
  }

  /** Initial themes for a strategy cycle: a semicolon/newline separated string, or an array of names / {name, description, perspective, ownerId}. Idempotent per cycle. */
  static async createThemes(strategy: any, input: any, actor: any, defaultOwnerId?: string) {
    const raw = Array.isArray(input) ? input : String(input || "").split(/[;\n]/);
    const seen = new Set();
    const items = raw.map((t) => (typeof t === "string" ? { name: t } : { ...(t || {}) })).map((t) => ({ ...t, name: String(t.name || "").trim() })).filter((t) => t.name && !seen.has(t.name.toLowerCase()) && seen.add(t.name.toLowerCase()));
    if (items.length > 12) throw new StrategyError("A cycle can start with at most 12 themes.");
    const book = perspectiveBook(await prisma.scorecardPillar.findMany({ include: { aliases: true } }).catch(() => []));
    const fy = new Date(strategy.periodStart).getUTCFullYear();
    const existing = await prisma.performanceTheme.findMany({ where: { strategyId: strategy.id } });
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const mine = existing.find((e) => e.name.toLowerCase() === it.name.toLowerCase());
      if (mine) { out.push(mine); continue; }
      // theme names are unique across the tenant: a name already used by another cycle becomes "<name> (FY2028)"
      let name = it.name.slice(0, 120);
      for (let n = 0; await prisma.performanceTheme.findUnique({ where: { name } }); n++) name = `${it.name.slice(0, 100)} (FY${fy}${n ? " " + (n + 1) : ""})`;
      const guess = /people|talent|capabilit|learning|culture|skills|staff/i.test(it.name) ? 3 : /customer|client|investor|partner|market|stakeholder|brand|reputation/i.test(it.name) ? 1 : /operat|process|govern|efficien|system|compliance|risk|technology|digital/i.test(it.name) ? 2 : /capital|growth|financ|return|revenue|profit|cost|asset|value/i.test(it.name) ? 0 : i % book.list.length;
      const pr = book.of(it.perspective) || book.list[guess];
      out.push(await PerformanceConfigService.createTheme({ name, description: it.description, perspective: pr.name, ownerId: it.ownerId || it.sponsorId || defaultOwnerId || undefined, strategyId: strategy.id, actor }));
    }
    return out;
  }

  /** One call creates the cycle with every governance field and its initial themes; if anything fails nothing is left behind. */
  static async createStrategy(input: any, actor: any) {
    const title = txt(input.title, 200, "Strategy title", true);
    const periodStart = day(input.periodStart, "Start date", true);
    const periodEnd = day(input.periodEnd, "End date", true);
    if (periodEnd <= periodStart) throw new StrategyError("The end date must be after the start date.");
    const clash = (await prisma.performanceStrategy.findMany({ where: { archivedAt: null, status: { not: "ARCHIVED" }, periodStart: { lte: periodEnd }, periodEnd: { gte: periodStart } } })).find((x) => lifecycleOf(x) === "Active" && !isTestName(x.title));
    if (clash) throw new StrategyError(`These dates overlap the active strategy "${clash.title}" (${new Date(clash.periodStart).toISOString().slice(0, 10)} to ${new Date(clash.periodEnd).toISOString().slice(0, 10)}). Choose dates after it, or archive it first.`);
    const ownerId = input.ownerId ? String(input.ownerId) : null;
    if (ownerId && !(await prisma.user.findUnique({ where: { id: ownerId }, select: { id: true } }))) throw new StrategyError("The chosen owner does not exist.");
    let pillarWeights = input.pillarWeights;
    if (!pillarWeights) { const cur = await prisma.performanceStrategy.findFirst({ where: { archivedAt: null, status: "ACTIVE" }, orderBy: { periodStart: "desc" } }); pillarWeights = (cur && cur.pillarWeights) || { Financial: 25, "Customer & Market": 25, "Internal Operations": 25, "Learning, Growth & HR": 25 }; }
    const meta: any = { version: 1 };
    for (const k of ["strategicIntent", "mission", "sponsor", "approvalAuthority", "scorecardFramework", "reviewCadence", "riskAppetite", "ownerLabel"]) if (input[k] !== undefined && input[k] !== null && String(input[k]).trim()) meta[k] = txt(input[k], 2000, k);
    meta.lifecycleStatus = txt(input.lifecycleStatus || input.status, 40, "Status") || "Draft";
    if (ownerId) meta.ownerId = ownerId;
    if (input.nextReviewDate) { const d = day(input.nextReviewDate, "Next review date"); meta.nextReviewDate = d.toISOString().slice(0, 10); }
    const row = await PerformanceConfigService.upsertStrategy({ title, periodStart, periodEnd, visionStatement: input.visionStatement || input.vision || null, pillarWeights, metadata: meta, actor });
    try {
      const themes = await PerformanceStrategyHubService.createThemes(row, input.initialThemes || input.themes, actor, ownerId);
      return { ...row, themes };
    } catch (e) {
      await prisma.performanceTheme.deleteMany({ where: { strategyId: row.id } }).catch(() => null);
      await prisma.performanceStrategy.delete({ where: { id: row.id } }).catch(() => null);
      throw e;
    }
  }

  // ---- reviews
  static async createReview(input: any, actor: any) {
    const title = txt(input.title, 200, "Review title", true);
    const scheduledFor = day(input.scheduledFor, "Review date", true);
    const scope = txt(input.scope, 500, "Scope");
    const strategyId = input.strategyId ? String(input.strategyId) : await currentStrategyId();
    if (strategyId && !(await prisma.performanceStrategy.findUnique({ where: { id: strategyId }, select: { id: true } }))) throw new StrategyError("The chosen strategy does not exist.");
    const row = await prisma.performanceStrategyReview.create({ data: { title, scheduledFor, scope, strategyId, status: "planned", createdById: actor.id } });
    await AuditService.log({ userId: actor.id, action: "CREATE", entityType: "PerformanceStrategyReview", entityId: row.id, newValues: row });
    return row;
  }
  static async reviewStatus(id: string, status: string, note: any, actor: any) {
    const r = await prisma.performanceStrategyReview.findUnique({ where: { id } });
    if (!r) throw new StrategyError("Review not found.", 404);
    const allowed = { planned: ["held", "cancelled"], held: ["closed"], closed: [], cancelled: [] }[r.status] || [];
    if (!allowed.includes(status)) throw new StrategyError(`A review that is ${r.status} cannot move to ${status}.`);
    const n = txt(note, 2000, "Note");
    if (status === "held" && !n) throw new StrategyError("Record what the review covered and concluded.");
    if (status === "cancelled" && !n) throw new StrategyError("Say why the review is cancelled.");
    if (status === "closed") {
      const open = await prisma.performanceStrategyDecision.count({ where: { reviewId: id, status: { in: ["proposed", "under_review"] } } });
      if (open) throw new StrategyError(`${open} decision${open === 1 ? " is" : "s are"} still open. Decide ${open === 1 ? "it" : "them"} before closing the review.`);
    }
    const row = await prisma.performanceStrategyReview.update({ where: { id }, data: { status, outcome: status === "held" || status === "cancelled" ? n : r.outcome, heldAt: status === "held" ? new Date() : r.heldAt } });
    await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceStrategyReview", entityId: id, oldValues: { status: r.status }, newValues: { status, note: n } });
    return row;
  }

  // ---- decisions
  static async createDecision(input: any, actor: any) {
    const title = txt(input.title, 255, "Decision", true);
    const type = ["strategy_change", "investment", "scope", "risk_acceptance", "other"].includes(input.type) ? input.type : "other";
    const reviewId = input.reviewId ? String(input.reviewId) : null;
    if (reviewId) { const r = await prisma.performanceStrategyReview.findUnique({ where: { id: reviewId } }); if (!r) throw new StrategyError("The chosen review does not exist."); if (["closed", "cancelled"].includes(r.status)) throw new StrategyError("A closed or cancelled review takes no new decisions."); }
    const ownerId = input.ownerId ? String(input.ownerId) : actor.id;
    if (!(await prisma.user.findUnique({ where: { id: ownerId }, select: { id: true } }))) throw new StrategyError("The chosen owner does not exist.");
    const change = type === "strategy_change" && input.change ? await cleanChange(input.change) : null;
    const row = await prisma.performanceStrategyDecision.create({ data: { title, type, description: txt(input.description, 4000, "Description"), rationale: txt(input.rationale, 4000, "Rationale"), reviewId, ownerId, proposedById: actor.id, status: "proposed" } });
    if (change) { await xr("UPDATE performance_strategy_decisions SET change_request = ? WHERE id = ?", JSON.stringify(change), row.id); row.changeRequest = change; }
    const sid = input.strategyId ? String(input.strategyId) : ((reviewId ? (await prisma.performanceStrategyReview.findUnique({ where: { id: reviewId }, select: { strategyId: true } }))?.strategyId : null) || (await currentStrategyId()));
    if (sid) await xr("UPDATE performance_strategy_decisions SET strategy_id = ? WHERE id = ?", sid, row.id);
    await AuditService.log({ userId: actor.id, action: "CREATE", entityType: "PerformanceStrategyDecision", entityId: row.id, newValues: row });
    return row;
  }
  /** approve / reject / defer. The proposer never approves their own proposal. */
  static async decide(id: string, outcome: string, note: any, actor: any, isAdmin: boolean) {
    const d = await prisma.performanceStrategyDecision.findUnique({ where: { id } });
    if (!d) throw new StrategyError("Decision not found.", 404);
    if (!["proposed", "under_review"].includes(d.status)) throw new StrategyError(`This decision is already ${d.status}.`);
    const map = { approve: "approved", reject: "rejected", defer: "deferred" };
    const status = map[outcome];
    if (!status) throw new StrategyError("Outcome must be approve, reject or defer.");
    const n = txt(note, 2000, "Note");
    if (status !== "approved" && !n) throw new StrategyError(`Say why the decision is ${status}.`);
    if (status === "approved" && d.proposedById === actor.id && !isAdmin) throw new StrategyError("You proposed this decision, so someone else has to approve it.");
    if (status === "approved" && !d.rationale) throw new StrategyError("A decision with no rationale cannot be approved.");
    let applied = null;
    if (status === "approved") {
      const cr = (await qr("SELECT change_request AS c FROM performance_strategy_decisions WHERE id = ?", id))[0]?.c;
      if (cr) {
        applied = typeof cr === "string" ? JSON.parse(cr) : cr;
        try { await applyChange(applied, actor); } catch (e) { throw new StrategyError(`The change could not be applied, so the decision stays open: ${e.message}`); }
      }
    }
    const row = await prisma.performanceStrategyDecision.update({ where: { id }, data: { status, decidedById: actor.id, decidedAt: new Date(), decisionNote: n } });
    if (applied) { await xr("UPDATE performance_strategy_decisions SET applied_at = NOW(3) WHERE id = ?", id); await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceStrategyChangeApplied", entityId: applied.targetId, newValues: applied }); row.appliedChange = applied; }
    await AuditService.log({ userId: actor.id, action: "DECIDE", entityType: "PerformanceStrategyDecision", entityId: id, newValues: { status, note: n } });
    return row;
  }

  // ---- assumptions
  static async saveAssumption(input: any, actor: any) {
    const statement = txt(input.statement, 1000, "Assumption", true);
    const status = ["valid", "at_risk", "invalidated"].includes(input.status) ? input.status : "valid";
    const data = { statement, status, ownerId: input.ownerId ? String(input.ownerId) : actor.id, reviewDate: day(input.reviewDate, "Review date"), evidence: txt(input.evidence, 1000, "Evidence") };
    if (status !== "valid" && !data.evidence) throw new StrategyError("Say what shows this assumption is at risk or invalid.");
    if (input.id && !(await prisma.performanceStrategyAssumption.findUnique({ where: { id: String(input.id) }, select: { id: true } }))) throw new StrategyError("Assumption not found.", 404);
    if (!(await prisma.user.findUnique({ where: { id: data.ownerId }, select: { id: true } }))) throw new StrategyError("The chosen owner does not exist.");
    const row = input.id ? await prisma.performanceStrategyAssumption.update({ where: { id: input.id }, data }) : await prisma.performanceStrategyAssumption.create({ data: { ...data, createdById: actor.id } });
    const asid = input.strategyId ? String(input.strategyId) : await currentStrategyId();
    if (!input.id && asid) await xr("UPDATE performance_strategy_assumptions SET strategy_id = ? WHERE id = ?", asid, row.id);
    await AuditService.log({ userId: actor.id, action: input.id ? "UPDATE" : "CREATE", entityType: "PerformanceStrategyAssumption", entityId: row.id, newValues: row });
    return row;
  }
  static async removeAssumption(id: string, actor: any) {
    const a = await prisma.performanceStrategyAssumption.findUnique({ where: { id } });
    if (!a) throw new StrategyError("Assumption not found.", 404);
    await prisma.performanceStrategyAssumption.delete({ where: { id } });
    await AuditService.log({ userId: actor.id, action: "DELETE", entityType: "PerformanceStrategyAssumption", entityId: id, oldValues: a });
    return { id };
  }

  // ---- strategic risk (register entry linked to a theme) and initiative (project linked to an objective)
  static async createRisk(input: any, actor: any) {
    const themeId = input.themeId || input.strategicThemeId ? String(input.themeId || input.strategicThemeId) : null;
    if (themeId && !(await prisma.performanceTheme.findUnique({ where: { id: themeId }, select: { id: true } }))) throw new StrategyError("The chosen theme does not exist.");
    const mitigation = txt(input.mitigation || input.controls, 4000, "Mitigation");
    const themeRow = themeId ? await prisma.performanceTheme.findUnique({ where: { id: themeId }, select: { strategyId: true } }) : null;
    const strategyId = input.strategyId ? String(input.strategyId) : (themeRow && themeRow.strategyId) || (await currentStrategyId());
    if (input.strategyId && !(await prisma.performanceStrategy.findUnique({ where: { id: strategyId }, select: { id: true } }))) throw new StrategyError("The chosen strategy does not exist.");
    const { themeId: _t, strategicThemeId: _s, strategyId: _y, mitigation: _m, ...rest } = input;
    const risk = await PerformanceRiskService.create({ ...rest, category: "Strategic", controls: mitigation }, actor);
    if (themeId) await xr("UPDATE performance_risks SET strategic_theme_id = ? WHERE id = ?", themeId, risk.id);
    if (strategyId) await xr("UPDATE performance_risks SET strategy_id = ? WHERE id = ?", strategyId, risk.id);
    return { ...risk, themeId, strategyId, mitigation };
  }
  /** A strategic objective: a company goal in the strategy cycle, linked to a theme, created ACTIVE so milestone tasks can link to it. */
  static async createObjective(input: any, actor: any) {
    const title = txt(input.title, 255, "Objective title", true);
    const themeId = String(input.themeId || input.strategicThemeId || "");
    const theme = themeId ? await prisma.performanceTheme.findUnique({ where: { id: themeId } }) : null;
    if (!theme) throw new StrategyError("Choose the strategic theme this objective sits under.");
    const strategyId = String(input.strategyId || theme.strategyId || (await currentStrategyId()) || "");
    const strat = strategyId ? await prisma.performanceStrategy.findUnique({ where: { id: strategyId } }) : null;
    if (!strat) throw new StrategyError("The strategy cycle was not found.");
    if (strat.archivedAt || strat.status === "ARCHIVED") throw new StrategyError("Cannot add an objective to an archived strategy.");
    const ownerId = String(input.ownerId || "").trim() || actor.id;
    if (!(await prisma.user.findUnique({ where: { id: ownerId }, select: { id: true } }))) throw new StrategyError("The chosen owner does not exist.");
    const dup = await prisma.performanceGoal.findFirst({ where: { strategyId, type: "company", title, status: { notIn: ["cancelled", "archived"] } }, select: { id: true } });
    if (dup) throw new StrategyError("This strategy already has an objective with that title.", 409);
    const book = perspectiveBook(await prisma.scorecardPillar.findMany({ include: { aliases: true } }).catch(() => []));
    const pr = book.of(input.perspective) || book.of(theme.perspective) || book.list[0];
    const pillar = planPerspectiveOf(pr.label) || planPerspectiveOf(pr.name) || pr.name;
    const num = (v: any, label: string) => { if (v === undefined || v === null || v === "") return null; const n = Number(v); if (!Number.isFinite(n)) throw new StrategyError(`${label} must be a number.`); return n; };
    const target = num(input.targetValue, "Target");
    if (target != null && target <= 0) throw new StrategyError("The target must be greater than zero.");
    const weight = num(input.weight ?? input.scorecardWeight, "Weight");
    if (weight != null && (weight < 0 || weight > 100)) throw new StrategyError("The weight must be between 0 and 100.");
    const startDate = day(input.startDate, "Start date") || strat.periodStart;
    const endDate = day(input.endDate || input.dueDate, "Due date") || strat.periodEnd;
    if (endDate <= startDate) throw new StrategyError("The due date must be after the start date.");
    const nextCheck = day(input.nextReviewDate || input.nextCheckDate, "Next review date");
    let kpiId = input.kpiId ? String(input.kpiId) : null;
    if (kpiId && !(await prisma.kPI.findUnique({ where: { id: kpiId }, select: { id: true } }))) throw new StrategyError("The chosen KPI does not exist.");
    await assertKpiAssignable(kpiId, (m) => new StrategyError(m));
    // the direction belongs to the KPI (the measure); the goal inherits it
    const lowerBetter = kpiId ? !!(await prisma.kPI.findUnique({ where: { id: kpiId }, select: { isReverseKpi: true } }))?.isReverseKpi : false;
    const goal = await prisma.performanceGoal.create({ data: {
      title, description: txt(input.description, 4000, "Description") || title, type: "company", strategyId, strategicThemeId: theme.id, status: "active", stage: "planning", priority: "high",
      scorecardPillar: pillar, pillarId: ORG_BSC_CANONICAL_TO_PILLAR_ID[pillar] || null, assignedToId: ownerId, createdById: actor.id, startDate, endDate,
      targetValue: target, preciseTargetValue: target, targetUnit: (await goalUnitOfKpi(kpiId)) || (input.targetUnit ? String(input.targetUnit).slice(0, 32) : null), currentValue: 0, preciseCurrentValue: 0,
      scorecardWeight: weight, trackingFrequency: input.trackingFrequency || "monthly", nextCheckDate: nextCheck || null, kpiId,
      targetOperator: lowerBetter ? "<=" : ">=", isReverseKpi: lowerBetter
    } });
    // extra KPIs, departments and people this goal is assigned to (performance_goal_links)
    const asIds = (v: any) => (Array.isArray(v) ? v : []).map((r: any) => String(r || "").trim()).filter(Boolean);
    const extraKpis = asIds(input.kpiIds); const departments = asIds(input.departments); const userIds = asIds(input.userIds);
    if (extraKpis.length || departments.length || userIds.length) {
      try { await saveLinks(goal.id, { kpiIds: Array.from(new Set([...(kpiId ? [kpiId] : []), ...extraKpis])), departments, userIds }); }
      catch (e) { await prisma.performanceGoal.delete({ where: { id: goal.id } }).catch(() => undefined); throw new StrategyError((e as any)?.message || "The goal links could not be saved."); }
    }
    await AuditService.log({ userId: actor.id, action: "CREATE", entityType: "StrategicObjective", entityId: goal.id, newValues: { strategyId, themeId: theme.id, title, ownerId, target, weight, kpiId, extraKpis, departments, userIds } });
    return { ...goal, themeId: theme.id, themeName: theme.name, perspective: pr.name, perspectiveLabel: pr.label };
  }
  /** Atomic: a failure after the project exists removes the project and its milestone tasks, so a retry never duplicates the initiative. */
  static async createInitiative(input: any, actor: any) {
    const goalId = String(input.objectiveId || input.goalId || "");
    const goal = goalId ? await prisma.performanceGoal.findUnique({ where: { id: goalId }, select: { id: true, title: true, departmentName: true } }) : null;
    if (!goal) throw new StrategyError("Choose the objective this initiative delivers.");
    const ms = (Array.isArray(input.milestones) ? input.milestones : String(input.milestones || "").split(/[;\n]/)).map((m) => (typeof m === "string" ? { title: m } : m || {})).map((m) => ({ title: String(m.title || m.name || "").trim(), date: m.date || m.dueDate || input.endDate })).filter((m) => m.title).slice(0, 30);
    const dated = ms.map((m) => ({ title: m.title.slice(0, 250), d: day(m.date, "Milestone date", true) }));
    const { PerformanceProjectService } = require("./PerformanceProjectService");
    let project, created = false;
    const taskIds = [];
    try {
      if (input.projectId) {
        project = await prisma.project.findUnique({ where: { id: String(input.projectId) } });
        if (!project) throw new StrategyError("The chosen project does not exist.");
        project = await prisma.project.update({ where: { id: project.id }, data: { goalId } });
      } else {
        project = await PerformanceProjectService.create({ name: input.name, description: input.description, ownerId: input.ownerId, goalId, departmentName: input.departmentName || goal.departmentName, startDate: input.startDate, endDate: input.endDate }, actor);
        created = true;
      }
      for (const m of dated) taskIds.push((await prisma.task.create({ data: { title: m.title, date: m.d, stage: "todo", priority: "medium", projectId: project.id, createdBy: actor.id, team: input.ownerId ? [String(input.ownerId)] : [] } })).id);
    } catch (e) {
      if (taskIds.length) await prisma.task.deleteMany({ where: { id: { in: taskIds } } }).catch(() => null);
      if (created && project) { await prisma.task.deleteMany({ where: { projectId: project.id } }).catch(() => null); await prisma.project.delete({ where: { id: project.id } }).catch(() => null); }
      throw e;
    }
    await AuditService.log({ userId: actor.id, action: "CREATE", entityType: "PerformanceStrategyInitiative", entityId: project.id, newValues: { projectId: project.id, goalId, milestones: taskIds.length } });
    return { ...project, milestones: taskIds.length };
  }
}
