// @ts-nocheck
/**
 * Goals & KPIs: the KPI Management view (registry table + side cards), KPI Analytics v2 (cards with deltas, trend, target vs actual
 * by department, heatmap, top/bottom, details table, derived alerts), the code check, the wizard validation and the option lists.
 * Everything is scoped through PerformanceKpiScope; nothing is estimated where no record exists.
 */
import { prisma } from "../utils/database";
import { PerformanceKpiRegistryService, KpiError, APPROVAL_LABELS, UNITS } from "./PerformanceKpiRegistryService";
import { loadKpiCtx, allowedActions, kpiGovernable, metaOf, peopleByIds, headsOfDepartments, type KpiCtx } from "./PerformanceKpiScope";
import { departmentUserIds, perfCan } from "./PerformanceScope";
import { parsePeriod, previousPeriod, trailingPeriods, periodChoices, type KpiPeriod } from "./PerformanceKpiPeriod";
import { OPTIONS, wizardSteps, collectInputErrors, collectReferenceErrors } from "./PerformanceKpiMetadata";
import { PerformanceKpiCommentService } from "./PerformanceKpiCommentService";
import { describeAudit, namesFor } from "./PerformanceKpiConfigService";
import { computeAchievement } from "./performanceAchievementMath";
import { computeAchievementPercent } from "./performanceGoalRollupUtils";
import { achievementCapFor } from "./performanceScorecardSupport";

const NO_DEPT = "No department";
const lc = (s: any) => String(s ?? "").trim().toLowerCase();
const num = (v: any) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const MONTH_MS = 86400000;
const GOAL_PROGRESS_CAP = 110; // goal progress is held at 110% by the roll-up
const RATE_UNIT = /^(percent|percentage|%|ratio|rate|score)$/i;

/**
 * Variance = actual - target (signed), and as a percentage of the target. Direction decides whether it is good: for MAX
 * (higher is better) a negative variance is bad; for MIN (lower is better) a positive variance is bad.
 */
export function varianceOf(direction: "MAX" | "MIN", actual: number | null, target: number | null) {
  if (actual == null || target == null) return { variance: null, variancePct: null, favourable: null };
  const variance = actual - target;
  return { variance, variancePct: target ? r1((variance / Math.abs(target)) * 100) : null, favourable: direction === "MIN" ? variance <= 0 : variance >= 0 };
}
const pillarName = (p: any) => p.displayName || p.canonicalName;
const pillarByCanon = (ctx: KpiCtx, canon: any) => ctx.pillars.find((p) => p.canonicalName === canon) || null;
const sourceOf = (k: any) => k.sourceSystem || metaOf(k).sourceModule || metaOf(k).dataSource || null;
const calcOf = (k: any) => {
  const m = metaOf(k);
  if (m.calculationMethod) return String(m.calculationMethod);
  if (m.formula) return "Formula";
  return k.updateMethod === "integrated" ? "Integration feed" : k.updateMethod === "workflow" ? "Workflow" : k.updateMethod === "manual" ? "Direct entry" : null;
};
const exceptionsOf = (k: any) => {
  const ex: string[] = [];
  if (k.approvalStatus === "approved" || k.isActive) {
    if (!k.ownerId) ex.push("No owner");
    if (!k.frequency) ex.push("No frequency");
  }
  if (k.approvalStatus === "pending_approval") ex.push("Awaiting approval");
  if (PerformanceKpiRegistryService.zeroTargetProblem(k)) ex.push("Zero target");
  return ex;
};
const statusLabel = (s: string) => APPROVAL_LABELS[s] || s;

async function orgDepartments() {
  const rows = await prisma.department.findMany({ select: { id: true, name: true, isActive: true }, orderBy: { name: "asc" } });
  return rows;
}

export class PerformanceKpiManagementService {
  // ------------------------------------------------------------------------------------------------ single KPI
  static async getOne(user: any, id: string) {
    const k = await prisma.kPI.findUnique({ where: { id } });
    if (!k) throw new KpiError("KPI not found.", 404);
    const ctx = await loadKpiCtx(user, { kpiRows: [k] });
    if (!ctx.visibleIds.has(k.id)) throw new KpiError("This KPI is outside what your role can see.", 403);
    const list = await PerformanceKpiRegistryService.list({});
    const row = list.kpis.find((x) => x.id === id) || { ...k };
    const [people, used] = await Promise.all([
      peopleByIds([k.ownerId, k.approvedById, k.createdById]),
      prisma.performanceGoal.count({ where: { kpiId: id } })
    ]);
    const pillar = pillarByCanon(ctx, k.scorecardPillar);
    return {
      ...row,
      description: k.catalogDescription || null,
      category: pillar ? { id: pillar.id, name: pillarName(pillar) } : k.scorecardPillar ? { id: null, name: k.scorecardPillar } : null,
      owner: k.ownerId ? people.get(k.ownerId) || null : null,
      status: k.approvalStatus, statusLabel: statusLabel(k.approvalStatus),
      dataSource: sourceOf(k), calculation: calcOf(k),
      department: ctx.deptOf.get(k.id) || null,
      monthlyTargets: metaOf(k).monthlyTargets || null,
      codeLocked: used > 0, goalsUsingCode: used,
      approvedByName: k.approvedById ? people.get(k.approvedById)?.name || null : null,
      createdByName: k.createdById ? people.get(k.createdById)?.name || null : null,
      allowedActions: await allowedActions(ctx, k)
    };
  }

  /** Audit trail of the KPI and its actuals / commentary. */
  static async history(user: any, id: string, limit = 30) {
    const k = await prisma.kPI.findUnique({ where: { id } });
    if (!k) throw new KpiError("KPI not found.", 404);
    const ctx = await loadKpiCtx(user, { kpiRows: [k] });
    if (!ctx.visibleIds.has(k.id)) throw new KpiError("This KPI is outside what your role can see.", 403);
    const rows = await prisma.auditLog.findMany({ where: { OR: [{ entityType: "PerformanceKpi", entityId: id }, { entityType: "PerformanceKpiActual", entityId: { startsWith: `${id}:` } }] }, orderBy: { createdAt: "desc" }, take: Math.min(100, Math.max(1, limit)), include: { user: { select: { firstName: true, lastName: true, email: true } } } });
    const names = await namesFor(rows);
    return { rows: rows.map((r) => ({ at: r.createdAt.toISOString(), event: auditEvent(r), byName: r.user ? [r.user.firstName, r.user.lastName].filter(Boolean).join(" ") || r.user.email : "System", detail: r.entityType === "PerformanceKpi" && r.action !== "STATUS" ? describeAudit(r, names) : auditDetail(r) })) };
  }

  // ------------------------------------------------------------------------------------------------ management view
  static async management(user: any, q: any = {}) {
    const ctx = await loadKpiCtx(user);
    const visible = ctx.kpis.filter((k) => ctx.visibleIds.has(k.id));
    const page = Math.max(1, Number(q.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(q.pageSize) || 25));
    const deptFilter = String(q.department || "").trim();
    const search = lc(q.q);
    const statusFilter = String(q.status || "").trim();
    const sourceFilter = String(q.source || "").trim();
    const catFilter = String(q.category || "").trim();
    const ownerFilter = String(q.owner || "").trim();

    const catOf = (k: any) => pillarByCanon(ctx, k.scorecardPillar);
    const exOf = new Map(visible.map((k) => [k.id, exceptionsOf(k)]));
    let rows = visible.filter((k) => {
      if (catFilter) { const p = catOf(k); if (catFilter === "__none__" ? !!p : !p || p.id !== catFilter) return false; }
      if (ownerFilter && (ownerFilter === "__none__" ? !!k.ownerId : k.ownerId !== ownerFilter)) return false;
      if (statusFilter) {
        const ex = exOf.get(k.id) || [];
        if (statusFilter === "awaiting_approval") { if (k.approvalStatus !== "pending_approval") return false; }
        else if (statusFilter === "missing_owner") { if (!ex.includes("No owner")) return false; }
        else if (statusFilter === "missing_target") { if (!ex.includes("No target")) return false; }
        else if (statusFilter === "exceptions") { if (!ex.length) return false; }
        else if (k.approvalStatus !== statusFilter) return false;
      }
      if (sourceFilter && (sourceFilter === "__none__" ? !!sourceOf(k) : lc(sourceOf(k)) !== lc(sourceFilter))) return false;
      if (deptFilter && lc(ctx.deptOf.get(k.id) || NO_DEPT) !== lc(deptFilter)) return false;
      if (search) {
        const hay = [k.name, k.code, k.ownerId ? ctx.ownerById.get(k.ownerId)?.name : ""].map(lc).join(" | ");
        if (!hay.includes(search)) return false;
      }
      return true;
    });
    const dir = lc(q.dir) === "desc" ? -1 : 1;
    const sortKey = ["code", "name", "category", "owner", "status", "updated"].includes(lc(q.sort)) ? lc(q.sort) : "code";
    const keyOf = (k: any): any => sortKey === "code" ? (k.code || "") : sortKey === "name" ? lc(k.name) : sortKey === "category" ? lc(catOf(k) ? pillarName(catOf(k)) : "") : sortKey === "owner" ? lc(k.ownerId ? ctx.ownerById.get(k.ownerId)?.name : "") : sortKey === "status" ? k.approvalStatus : +new Date(k.updatedAt);
    rows = rows.slice().sort((a, b) => {
      const x = keyOf(a), y = keyOf(b);
      const blank = (v: any) => v === "" || v == null;
      if (blank(x) !== blank(y)) return blank(x) ? 1 : -1; // blanks last in either direction
      return (x < y ? -1 : x > y ? 1 : 0) * dir || String(a.id).localeCompare(String(b.id));
    });
    const total = rows.length;
    const pageRows = rows.slice((page - 1) * pageSize, page * pageSize);
    const outRows = [];
    for (const k of pageRows) {
      const p = catOf(k);
      outRows.push({
        id: k.id, code: k.code || null, name: k.name,
        category: p ? { id: p.id, name: pillarName(p) } : k.scorecardPillar ? { id: null, name: k.scorecardPillar } : null,
        owner: k.ownerId ? ctx.ownerById.get(k.ownerId) || null : null,
        dataSource: sourceOf(k), calculation: calcOf(k), frequency: k.frequency || null,
        status: k.approvalStatus, statusLabel: metaOf(k).deactivated && k.approvalStatus !== "retired" ? "Inactive" : statusLabel(k.approvalStatus), isActive: !!k.isActive,
        updatedAt: new Date(k.updatedAt).toISOString(), department: ctx.deptOf.get(k.id) || null,
        exceptions: exOf.get(k.id) || [], allowedActions: await allowedActions(ctx, k)
      });
    }

    // ---- facets and side cards: always over the whole visible registry so counts equal what the table shows with no filter
    const count = <T,>(items: T[], key: (t: T) => any) => { const m = new Map<any, number>(); items.forEach((i) => { const v = key(i); m.set(v, (m.get(v) || 0) + 1); }); return m; };
    const catCounts = count(visible, (k) => catOf(k)?.id || (k.scorecardPillar ? `legacy:${k.scorecardPillar}` : null));
    const categorySummary = [
      ...ctx.pillars.map((p) => ({ pillarId: p.id, filterValue: p.id, name: pillarName(p), count: catCounts.get(p.id) || 0 })),
      ...[...catCounts.entries()].filter(([id]) => typeof id === "string" && id.startsWith("legacy:")).map(([id, c]) => ({ pillarId: null, filterValue: "__none__", name: String(id).slice(7), count: c })),
      ...(catCounts.get(null) ? [{ pillarId: null, filterValue: "__none__", name: "Unassigned", count: catCounts.get(null) }] : [])
    ];
    // the card lists the organisation's departments only: a KPI filed under a retired or test/UAT department is left out of this card
    const liveDepts = new Set((await orgDepartments()).filter((d) => d.isActive).map((d) => String(d.name).toLowerCase()));
    const deptCounts = count(visible, (k) => ctx.deptOf.get(k.id) || NO_DEPT);
    const departmentMapping = [...deptCounts.entries()].filter(([department]) => department === NO_DEPT || liveDepts.has(String(department).toLowerCase())).map(([department, c]) => ({ department, count: c, pct: visible.length ? r1((c / visible.length) * 100) : 0 })).sort((a, b) => b.count - a.count || a.department.localeCompare(b.department));
    const ownerCounts = count(visible.filter((k) => k.ownerId), (k) => k.ownerId);
    const sourceCounts = count(visible, (k) => sourceOf(k) || null);
    const integrated = new Map<string, number>();
    visible.forEach((k) => { if (k.updateMethod === "integrated") integrated.set(sourceOf(k) || "", (integrated.get(sourceOf(k) || "") || 0) + 1); });
    const integrationMapping = [...sourceCounts.entries()].map(([system, kpiCount]) => ({ system: system || "No source recorded", value: system || "__none__", status: system && integrated.get(system) ? "connected" : "manual", kpiCount, connectedKpis: system ? integrated.get(system) || 0 : 0 })).sort((a, b) => b.kpiCount - a.kpiCount || a.system.localeCompare(b.system));
    const awaiting = visible.filter((k) => k.approvalStatus === "pending_approval").length;
    const missingOwner = visible.filter((k) => (exOf.get(k.id) || []).includes("No owner")).length;
    const missingTarget = visible.filter((k) => (exOf.get(k.id) || []).includes("No target")).length;
    const zeroTarget = visible.filter((k) => (exOf.get(k.id) || []).includes("Zero target")).length;
    const kpiPerPillar = count(visible, (k) => pillarByCanon(ctx, k.scorecardPillar)?.id || null);
    const ownerNames = await peopleByIds(ctx.pillars.map((p) => p.ownerId));
    return {
      total, page, pageSize, rows: outRows,
      filters: {
        categories: categorySummary.map((c) => ({ id: c.filterValue, name: c.name, count: c.count })),
        owners: [...ownerCounts.entries()].map(([id, c]) => ({ id, name: ctx.ownerById.get(id)?.name || "Unknown user", count: c })).sort((a, b) => a.name.localeCompare(b.name)),
        statuses: Object.keys(APPROVAL_LABELS).map((value) => ({ value, label: APPROVAL_LABELS[value], count: visible.filter((k) => k.approvalStatus === value).length })),
        sources: integrationMapping.map((i) => ({ value: i.value, label: i.system, count: i.kpiCount })),
        departments: departmentMapping.map((d) => ({ name: d.department, count: d.count }))
      },
      cards: {
        categorySummary, departmentMapping,
        recentUpdates: await PerformanceKpiManagementService.recentUpdates(ctx, 10),
        integrationMapping,
        workflowRules: {
          flows: [{ name: "KPI approval", level: 2, active: true, awaitingApproval: awaiting, missingOwnerOrTarget: visible.filter((k) => { const e = exOf.get(k.id) || []; return e.includes("No owner") || e.includes("No target"); }).length, steps: ["Draft", "Pending approval", "Approved"] }],
          exceptions: { awaitingApproval: awaiting, missingOwner, missingTarget, zeroTarget }
        },
        pillarWeights: ctx.pillars.map((p) => ({ pillarId: p.id, name: pillarName(p), weight: num(p.weight), kpiCount: kpiPerPillar.get(p.id) || 0, ownerName: p.ownerId ? ownerNames.get(p.ownerId)?.name || null : null }))
      }
    };
  }

  /** Last KPI audit events the caller may see (KPI changes, actuals, month closes, commentary). */
  static async recentUpdates(ctx: KpiCtx, limit = 10) {
    const rows = await prisma.auditLog.findMany({ where: { entityType: { in: ["PerformanceKpi", "PerformanceKpiActual", "PerformanceKpiComment"] } }, orderBy: { createdAt: "desc" }, take: 400, include: { user: { select: { firstName: true, lastName: true, email: true } } } });
    const out = [];
    for (const r of rows) {
      const kpiId = r.entityType === "PerformanceKpiComment" ? (r.newValues as any)?.kpiId : String(r.entityId).split(":")[0];
      const k = ctx.byId.get(kpiId);
      if (!k || !ctx.visibleIds.has(kpiId)) continue;
      out.push({ kpiId, code: k.code || null, name: k.name, event: auditEvent(r), byName: r.user ? [r.user.firstName, r.user.lastName].filter(Boolean).join(" ") || r.user.email : "System", at: r.createdAt.toISOString() });
      if (out.length >= limit) break;
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------------ code check / options / validate
  static async codeCheck(user: any, q: any) {
    const raw = String(q.code ?? "").trim();
    const normalized = raw.toUpperCase().replace(/[^A-Z0-9_-]+/g, "_");
    if (!raw) return { ok: false, normalized: "", reason: "Code is required." };
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) return { ok: false, normalized, reason: "Use upper-case letters, digits and underscores only, for example REVENUE_GROWTH." };
    if (raw.length < 2) return { ok: false, normalized, reason: "Code must be at least 2 characters." };
    if (raw.length > 80) return { ok: false, normalized, reason: "Code must be 80 characters or fewer." };
    const hit = await prisma.kPI.findUnique({ where: { code: normalized }, select: { id: true } });
    const excludeId = String(q.excludeId || "");
    if (hit && hit.id !== excludeId) return { ok: false, normalized, reason: "A KPI with this code already exists." };
    let lockedByGoals = 0;
    if (excludeId) {
      const cur = await prisma.kPI.findUnique({ where: { id: excludeId }, select: { id: true, code: true } });
      if (cur) {
        lockedByGoals = await prisma.performanceGoal.count({ where: { kpiId: excludeId } });
        if (lockedByGoals && cur.code !== normalized) return { ok: false, normalized, lockedByGoals, reason: `The code is locked because ${lockedByGoals} goal${lockedByGoals === 1 ? " uses" : "s use"} this KPI.` };
      }
    }
    return { ok: true, normalized, lockedByGoals };
  }

  static async options(user: any) {
    const [pillars, mods] = await Promise.all([
      prisma.scorecardPillar.findMany({ select: { id: true, canonicalName: true, displayName: true } }),
      prisma.kPI.findMany({ where: { sourceSystem: { not: null } }, select: { sourceSystem: true }, distinct: ["sourceSystem"] })
    ]);
    const sources = [...new Set([...mods.map((m) => m.sourceSystem), "Manual"].filter(Boolean))].sort();
    return {
      ...OPTIONS,
      units: OPTIONS.units.map((u) => ({ ...u, symbol: UNITS[u.value]?.symbol ?? "" })),
      categories: pillars.map((p) => ({ id: p.id, name: pillarName(p) })),
      sourceModules: sources.map((s) => ({ value: s, label: s }))
    };
  }

  static async validate(user: any, body: any) {
    const kpi = body?.kpi || {};
    const step = body?.step ? Number(body.step) : null;
    const excludeId = String(body?.excludeId || kpi.id || "");
    let codeTaken = false;
    if (kpi.code) {
      const normalized = String(kpi.code).toUpperCase().replace(/[^A-Z0-9_]+/g, "_");
      const hit = await prisma.kPI.findUnique({ where: { code: normalized }, select: { id: true } });
      codeTaken = !!hit && hit.id !== excludeId;
    }
    const cur = excludeId ? await prisma.kPI.findUnique({ where: { id: excludeId } }) : null;
    const fieldErrors = [...collectInputErrors(kpi, { creating: false, cur }), ...(await collectReferenceErrors(kpi, cur))];
    const result = wizardSteps(kpi, { codeTaken });
    // field-format problems (not just missing fields) belong to the step that owns the field
    const stepOfField: Record<string, number> = { name: 1, code: 1, description: 1, pillarId: 1, kpiType: 1, frequency: 1, targetType: 1, scope: 1, tags: 1, linkedObjectiveId: 1, calculationMethod: 2, aggregation: 2, formula: 2, rounding: 2, nullHandling: 2, sourceModule: 3, sourceField: 3, refresh: 3, approvalRequired: 3, transformation: 3, updateMethod: 3, sourceSystem: 3, targetValue: 4, unitKind: 4, amberThreshold: 4, redThreshold: 4, greenThreshold: 4, stretchTarget: 4, benchmark: 4, measurementPeriod: 4, zeroTargetMethod: 4, monthlyTargets: 4, ownerId: 5, dataStewardId: 5, approverId: 5, backupOwnerId: 5 };
    for (const fe of fieldErrors) {
      const s = result.steps[(stepOfField[fe.field] || 1) - 1];
      if (s && !s.errors.some((x) => x.field === fe.field && x.message === fe.message)) { s.errors.push(fe); s.status = "error"; }
    }
    if (codeTaken) result.steps[0].status = "error";
    const out = { ...result, steps: step ? result.steps.filter((s) => s.step === step) : result.steps };
    out.readyToSubmit = result.readyToSubmit && fieldErrors.length === 0;
    return out;
  }

  // ------------------------------------------------------------------------------------------------ analytics v2
  static async analytics(user: any, q: any = {}) {
    const engine = await PerformanceKpiManagementService.engine(user, q);
    const { ctx, period, prev, filters } = engine;
    const cur = engine.resultsFor(period);
    const pre = engine.resultsFor(prev);
    const cap = achievementCapFor(period.end);
    const sum = (rs: any[]) => ({
      withResults: rs.filter((r) => r.attainment != null).length,
      completion: (() => { const a = rs.filter((r) => r.attainment != null).map((r) => Math.min(100, r.attainment)); return a.length ? r1(mean(a)!) : null; })(),
      on: rs.filter((r) => r.status === "on_track").length, at: rs.filter((r) => r.status === "at_risk").length, off: rs.filter((r) => r.status === "off_track").length
    });
    const sc = sum(cur), sp = sum(pre);
    const delta = (a: number | null, b: number | null) => (a == null || b == null ? null : r1(a - b));
    const universe = engine.universe.length;
    const cards = {
      completionRate: { value: sc.completion, previous: sp.completion, deltaPts: delta(sc.completion, sp.completion), previousLabel: prev.label, formula: "Average attainment of the KPIs with a result in the period, each capped at 100%." },
      totalKpis: { value: universe, previous: universe, delta: 0, formula: "Approved KPIs in your scope." },
      onTrack: { value: sc.on, previous: sp.on, delta: sc.on - sp.on },
      atRisk: { value: sc.at, previous: sp.at, delta: sc.at - sp.at },
      offTrack: { value: sc.off, previous: sp.off, delta: sc.off - sp.off },
      withResults: sc.withResults, noData: universe - sc.withResults
    };
    // legacy keys: unchanged contract
    const legacyMonth = period.kind === "month" ? period.key : parsePeriod(period.end.getTime() > Date.now() ? undefined : period.months[period.months.length - 1])!.key;
    const legacy = await PerformanceKpiRegistryService.analytics(legacyMonth, filters.departmentName || undefined, filters.pillarCanon || undefined, { kpiIds: engine.scopeKpiIds, goalFilter: engine.goalFilter });
    // trend over 6 periods: mean attainment and the target trajectory (time elapsed) of the goals
    const periods = trailingPeriods(period, period.kind === "year" ? 4 : 6);
    const trendActual = periods.map((p) => { const a = engine.resultsFor(p).filter((r) => r.attainment != null).map((r) => Math.min(100, r.attainment)); return a.length ? r1(mean(a)!) : null; });
    const trendTarget = periods.map((p) => engine.trajectoryAt(p));
    const trendV2 = { labels: periods.map((p) => p.label), keys: periods.map((p) => p.key), series: [{ key: "actual", label: "Completion", points: trendActual }, { key: "target", label: "Target trajectory", points: trendTarget }] };

    const dept = engine.byDepartment(cur);
    const heat = engine.heatmap(cur);
    const ranked = cur.filter((r) => r.attainment != null && !r.hidden).sort((a, b) => b.attainment - a.attainment || a.name.localeCompare(b.name));
    const toRank = (r) => ({ kpiId: r.kpiId, id: r.kpiId, code: r.code, name: r.name, department: r.department, attainment: r1(r.attainment), goals: r.goals, band: r.status, capped: r.attainment >= Math.min(cap, GOAL_PROGRESS_CAP) - 1e-9 });
    const top = ranked.slice(0, 5).map(toRank);
    const bottom = ranked.slice(-5).reverse().map(toRank);
    const capHit = [...top, ...bottom].some((r) => r.capped);
    const details = engine.details(cur, q);
    const alerts = await PerformanceKpiManagementService.alertsFor(engine, Number(q.alertLimit) || 8);
    const comments = await PerformanceKpiCommentService.list(user, { ctx, limit: 5 });
    const orgDeptsAll = engine.orgDepts;
    const heads = await headsOfDepartments(orgDeptsAll.filter((d) => d.isActive).map((d) => d.id));
    const orgTotals = ctx.actor.org ? null : engine.orgTotals(period);
    return {
      ...legacy,
      period: legacy.period === legacyMonth && period.kind === "month" ? period.key : legacy.period,
      periodInfo: { key: period.key, kind: period.kind, label: period.label, start: period.startDay, end: period.endDay, previousKey: prev.key, previousLabel: prev.label },
      scopeInfo: { scope: ctx.actor.scope, department: ctx.actor.org ? null : ctx.actor.departmentName, orgTotalsOnly: !ctx.actor.org },
      cards, trendV2,
      byDepartment: dept, heatmapV2: heat,
      top: top.length ? top : legacy.top.map((r) => ({ ...r, kpiId: r.id })), bottom: bottom.length ? bottom : legacy.bottom.map((r) => ({ ...r, kpiId: r.id })),
      capNote: capHit ? `Attainment is capped at ${Math.min(cap, GOAL_PROGRESS_CAP)}%: a KPI that beats its target shows the cap, not the real overshoot.` : null,
      details, alerts: alerts.rows, alertsTotal: alerts.total,
      commentary: comments.rows,
      orgTotals,
      filters: {
        periods: periodChoices(), departments: orgDeptsAll.filter((d) => d.isActive || lc(d.name) === lc(ctx.actor.departmentName)).map((d) => ({ id: d.id, name: d.name, active: !!d.isActive, head: heads.get(d.id) || null })),
        categories: ctx.pillars.map((p) => ({ id: p.id, name: pillarName(p) })), statuses: [{ value: "on_track", label: "On track" }, { value: "at_risk", label: "At risk" }, { value: "off_track", label: "Off track" }]
      }
    };
  }

  static async details(user: any, q: any = {}) {
    const engine = await PerformanceKpiManagementService.engine(user, q);
    return engine.details(engine.resultsFor(engine.period), q);
  }

  static async alerts(user: any, q: any = {}) {
    const engine = await PerformanceKpiManagementService.engine(user, q);
    return PerformanceKpiManagementService.alertsFor(engine, Math.min(200, Math.max(1, Number(q.limit) || 50)));
  }

  /** Derived alerts: KPI breaches, missed check-ins, overdue actuals, red-zone goals, plus open alert rows about KPIs/goals. */
  static async alertsFor(engine: any, limit: number) {
    const { ctx, period } = engine;
    const now = new Date();
    const out: any[] = [];
    const cur = engine.resultsFor(period);
    for (const r of cur) {
      if (r.status === "off_track" || r.status === "at_risk") out.push({ id: `kpi:${r.kpiId}:${r.status}:${period.key}`, kind: r.status === "off_track" ? "kpi_off_track" : "kpi_at_risk", severity: r.status === "off_track" ? "critical" : "warning", title: `${r.name} is ${r.status === "off_track" ? "off track" : "at risk"}`, detail: `Attainment ${r1(r.attainment)}% for ${period.label}${r.target != null && r.actual != null ? ` (actual ${r2(r.actual)} against target ${r2(r.target)})` : ""}.`, entity: { type: "kpi", id: r.kpiId }, at: (r.updatedAt || period.end).toISOString?.() || String(r.updatedAt) });
    }
    // missed check-ins: active goals on in-scope KPIs with no check-in for 35 days
    const cutoff = now.getTime() - 35 * MONTH_MS;
    for (const g of engine.goalsInScope) {
      if (["completed", "cancelled", "inactive"].includes(lc(g.status))) continue;
      if (+new Date(g.startDate) > Math.min(+period.end, now.getTime()) || +new Date(g.endDate) < +period.start) continue;
      const last = g.lastCheckDate ? +new Date(g.lastCheckDate) : null;
      if (last != null ? last < cutoff : +new Date(g.startDate) < cutoff) {
        const days = Math.floor((now.getTime() - (last ?? +new Date(g.startDate))) / MONTH_MS);
        out.push({ id: `goal:${g.id}:checkin`, kind: "missed_check_in", severity: "warning", title: `Check-in overdue: ${g.title}`, detail: last != null ? `Last check-in ${days} days ago.` : `No check-in recorded since the goal started ${days} days ago.`, entity: { type: "goal", id: g.id }, at: new Date(last ?? +new Date(g.startDate)).toISOString() });
      }
      if (/RED/.test(String(g.performanceRiskZone || "").toUpperCase())) out.push({ id: `goal:${g.id}:red`, kind: "goal_red_zone", severity: "critical", title: `Goal in the red zone: ${g.title}`, detail: `Progress ${r1(Number(g.progressPercentage ?? 0))}%.`, entity: { type: "goal", id: g.id }, at: new Date(g.lastCheckDate || g.startDate).toISOString() });
    }
    // overdue actuals: manual KPIs with no actual for the last closed month
    const refEnd = Math.min(+period.end, now.getTime());
    const rd = new Date(refEnd);
    const lastClosed = new Date(Date.UTC(rd.getUTCFullYear(), rd.getUTCMonth() - 1, 1));
    const lastClosedKey = `${lastClosed.getUTCFullYear()}-${String(lastClosed.getUTCMonth() + 1).padStart(2, "0")}`;
    for (const k of engine.universe) {
      if (k.updateMethod !== "manual" || !k.ownerId) continue;
      if (!engine.hasActual(k.id, lastClosedKey)) out.push({ id: `kpi:${k.id}:actual:${lastClosedKey}`, kind: "overdue_actual", severity: "warning", title: `Actual overdue: ${k.name}`, detail: `No actual has been recorded for ${lastClosedKey}.`, entity: { type: "kpi", id: k.id }, at: new Date(lastClosed.getUTCFullYear(), lastClosed.getUTCMonth() + 1, 1).toISOString() });
    }
    // open alert rows that talk about KPIs / goals (the "Goal in the red zone" rows are covered by the derived rows above)
    const a = ctx.actor;
    const where: any = { status: { in: ["open", "acknowledged", "escalated"] }, NOT: { source: { contains: "red zone" } }, OR: [{ source: { contains: "KPI" } }, { source: { contains: "goal" } }, { source: { contains: "threshold" } }] };
    if (!a.org) where.AND = [{ OR: [{ ownerId: a.id }, { createdById: a.id }, ...(a.scope === "department" && a.departmentId ? [{ departmentId: a.departmentId }] : [])] }];
    const rows = await prisma.performanceAlert.findMany({ where, orderBy: { raisedAt: "desc" }, take: 30 });
    for (const r of rows) out.push({ id: `alert:${r.id}`, kind: "alert_row", severity: r.severity, title: r.title, detail: r.description || r.source, entity: { type: "alert", id: r.id }, at: r.raisedAt.toISOString() });
    const rank = { critical: 0, warning: 1, info: 2 };
    out.sort((x, y) => (rank[x.severity] ?? 3) - (rank[y.severity] ?? 3) || +new Date(y.at) - +new Date(x.at) || x.id.localeCompare(y.id));
    const seen = new Set<string>();
    const dedup = out.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true)));
    return { total: dedup.length, rows: dedup.slice(0, limit) };
  }

  // ------------------------------------------------------------------------------------------------ the engine
  /** Scoped data for one analytics request, with per-period KPI results computed on demand and cached. */
  static async engine(user: any, q: any) {
    const period = parsePeriod(q.period, true) || (() => { throw new KpiError("Choose a period as YYYY-MM, YYYY-Q1 to Q4 or YYYY."); })();
    const prev = previousPeriod(period);
    const ctx = await loadKpiCtx(user);
    const a = ctx.actor;
    const orgDepts = await orgDepartments();
    const deptName = String(q.department || "").trim();
    const known = deptName && orgDepts.find((d) => lc(d.name) === lc(deptName));
    if (deptName && !known) throw new KpiError("That department is not in the organisation structure.");
    if (deptName && !a.org && lc(deptName) !== lc(a.departmentName)) throw new KpiError("Your role can see results for your own department only.", 403);
    const pillarRaw = String(q.pillar || "").trim();
    const pillarRow = pillarRaw ? ctx.pillars.find((p) => p.id === pillarRaw || p.canonicalName === pillarRaw || pillarName(p) === pillarRaw) : null;
    if (pillarRaw && !pillarRow) throw new KpiError("That category does not exist.");
    const deptUsers = a.scope === "department" ? new Set(await departmentUserIds(a)) : new Set<string>();
    const sameDept = (n: any) => !!a.departmentName && lc(n) === lc(a.departmentName);
    // goals the caller's analytics may count: organisation scope all; department scope its department's; self its own
    const goalInScope = (g: any) => a.org || g.assignedToId === a.id || g.createdById === a.id || (a.scope === "department" && (sameDept(g.departmentName) || (g.assignedToId && deptUsers.has(g.assignedToId))));
    const filterDept = deptName || null;
    const goalFilter = (g: any) => goalInScope(g) && (!filterDept || lc(g.departmentName) === lc(filterDept));
    const dominantDept = new Map<string, string>();
    for (const [kid, goals] of ctx.goalsByKpi) {
      const c = new Map<string, number>();
      goals.forEach((g) => g.departmentName && c.set(g.departmentName, (c.get(g.departmentName) || 0) + 1));
      const best = [...c.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
      if (best) dominantDept.set(kid, best[0]);
    }
    const analyticsDept = (k: any) => ctx.deptOf.get(k.id) || dominantDept.get(k.id) || null;
    const inPillar = (k: any) => !pillarRow || k.scorecardPillar === pillarRow.canonicalName;
    const inDept = (k: any) => !filterDept || lc(analyticsDept(k)) === lc(filterDept) || (ctx.goalsByKpi.get(k.id) || []).some((g) => lc(g.departmentName) === lc(filterDept));
    // analytics are for the caller's own work: an organisation-wide KPI with no department of its own reaches a department scope in the
    // registry, but only counts in its analytics when the department owns it or has goals on it (organisation totals are shown apart)
    const mine = (k: any) => a.org || k.ownerId === a.id || (ctx.goalsByKpi.get(k.id) || []).some(goalInScope) || (a.scope === "department" && (sameDept(analyticsDept(k)) || (k.ownerId && deptUsers.has(k.ownerId))));
    const universe = ctx.kpis.filter((k) => k.approvalStatus === "approved" && ctx.visibleIds.has(k.id) && mine(k) && inPillar(k) && inDept(k));
    const orgUniverse = ctx.kpis.filter((k) => k.approvalStatus === "approved");
    const scopeKpiIds = new Set(universe.map((k) => k.id));
    const goalsInScope = [...ctx.goalsByKpi.entries()].flatMap(([kid, gs]) => (scopeKpiIds.has(kid) ? gs.filter(goalFilter) : []));
    // events + actuals once
    const allGoalIds = [...ctx.goalsByKpi.values()].flat().map((g) => g.id);
    const [eventRows, actualRows] = await Promise.all([
      allGoalIds.length ? prisma.performanceGoalProgressEvent.findMany({ where: { goalId: { in: allGoalIds } }, select: { goalId: true, amount: true, recordedAt: true } }) : [],
      prisma.$queryRawUnsafe<any[]>("SELECT kpi_id, period, value, unit, recorded_at, updated_at FROM performance_kpi_actuals")
    ]);
    const events = new Map<string, { t: number; amount: number }[]>();
    eventRows.forEach((e) => events.set(e.goalId, [...(events.get(e.goalId) || []), { t: +new Date(e.recordedAt), amount: Number(e.amount) }]));
    const actuals = new Map<string, any[]>();
    actualRows.forEach((r) => actuals.set(r.kpi_id, [...(actuals.get(r.kpi_id) || []), r]));
    const now = new Date();
    const cache = new Map<string, any[]>();
    const orgCache = new Map<string, any[]>();
    const targetOf = (g: any) => Number(g.targetValue ?? g.monetaryValue ?? g.percentValue ?? 0) || 0;
    const sumEvents = (g: any, at: number) => (events.get(g.id) || []).filter((e) => e.t <= at).reduce((s, e) => s + e.amount, 0);
    const isCurrent = (p: KpiPeriod) => +p.start <= now.getTime() && +p.end >= now.getTime();
    const goalAtt = (g: any, p: KpiPeriod) => {
      const t = targetOf(g);
      if (!t || +new Date(g.startDate) > +p.end || +new Date(g.endDate) < +p.start) return null;
      if (isCurrent(p)) return Number(g.progressPercentage ?? 0);
      if (+p.start > now.getTime()) return null;
      const evs = (events.get(g.id) || []).filter((e) => e.t <= +p.end);
      if (!evs.length) return null;
      return computeAchievementPercent({ currentValue: evs.reduce((s, e) => s + e.amount, 0), targetValue: t, targetOperator: g.targetOperator, isReverseKpi: g.isReverseKpi });
    };
    const cap = achievementCapFor(period.end);
    const band = (att: number, k: any) => { const amber = k?.amberThreshold != null ? Number(k.amberThreshold) : 90; const red = k?.redThreshold != null ? Number(k.redThreshold) : 70; return att >= amber ? "on_track" : att >= red ? "at_risk" : "off_track"; };
    const compute = (list: any[], p: KpiPeriod, gf: (g: any) => boolean) => list.map((k) => {
      const dir = k.isReverseKpi ? "MIN" : "MAX";
      const rate = RATE_UNIT.test(String(k.unit || ""));
      const md = metaOf(k);
      const rows = (actuals.get(k.id) || []).filter((r) => p.months.includes(r.period));
      const goals = (ctx.goalsByKpi.get(k.id) || []).filter(gf);
      let attainment: number | null = null, actual: number | null = null, target: number | null = null, source: "actuals" | "goals" = "goals";
      if (rows.length) {
        const vals = rows.map((r) => Number(r.value));
        const act = rate ? mean(vals)! : vals.reduce((x, y) => x + y, 0);
        const mt = md.monthlyTargets && typeof md.monthlyTargets === "object" ? md.monthlyTargets : null;
        let tg: number | null = null;
        if (mt && p.months.every((m) => mt[m] != null)) { const ts = p.months.map((m) => Number(mt[m])); tg = rate ? mean(ts)! : ts.reduce((x, y) => x + y, 0); }
        else if (k.targetValue != null) {
          const f = String(k.frequency || "");
          const scale = (f === "monthly" && p.kind === "month") || (f === "quarterly" && p.kind === "quarter") || (f === "annually" && p.kind === "year");
          if (rate || scale) tg = Number(k.targetValue);
        }
        if (tg != null && tg !== 0) { const c = computeAchievement({ direction: dir, target: tg, actual: act, capPct: cap }); if (c.achievement != null) { attainment = Number(c.achievement.toString()); actual = act; target = tg; source = "actuals"; } }
      }
      let updatedAt: Date | null = rows.length ? new Date(Math.max(...rows.map((r) => +new Date(r.updated_at || r.recorded_at)))) : null;
      if (attainment == null) {
        const atts = goals.map((g) => goalAtt(g, p)).filter((x) => x != null) as number[];
        if (atts.length) {
          attainment = mean(atts)!;
          const cur = isCurrent(p);
          const withT = goals.filter((g) => targetOf(g) > 0 && goalAtt(g, p) != null);
          const acts = withT.map((g) => (cur ? Number(g.currentValue ?? sumEvents(g, +p.end)) : sumEvents(g, +p.end)));
          const tgs = withT.map(targetOf);
          actual = rate ? mean(acts) : acts.reduce((x, y) => x + y, 0);
          target = rate ? mean(tgs) : tgs.reduce((x, y) => x + y, 0);
          const last = goals.map((g) => (g.lastCheckDate ? +new Date(g.lastCheckDate) : 0)).filter(Boolean);
          if (last.length) updatedAt = new Date(Math.max(...last));
        }
      }
      const vr = varianceOf(dir, actual, target);
      const variance = vr.variance;
      return {
        kpiId: k.id, code: k.code || null, name: k.name || k.code || "Unnamed KPI", owner: k.ownerId ? ctx.ownerById.get(k.ownerId) || null : null,
        department: analyticsDept(k), pillar: k.scorecardPillar || null, unit: k.unit || null, unitSymbol: k.unitSymbol || null, direction: dir,
        attainment, actual, target, variance,
        variancePct: vr.variancePct,
        varianceFavourable: vr.favourable,
        status: attainment == null ? "no_data" : band(attainment, k), goals: goals.length, actualSource: attainment == null ? null : source,
        updatedAt: updatedAt || new Date(k.updatedAt), hidden: false
      };
    });
    const resultsFor = (p: KpiPeriod) => { const key = `${p.key}`; if (!cache.has(key)) cache.set(key, compute(universe, p, goalFilter)); return cache.get(key)!; };
    const orgResults = (p: KpiPeriod) => { if (!orgCache.has(p.key)) orgCache.set(p.key, compute(orgUniverse, p, () => true)); return orgCache.get(p.key)!; };
    const trajectoryAt = (p: KpiPeriod) => {
      const vals = goalsInScope.map((g) => { const s = +new Date(g.startDate), e = +new Date(g.endDate); if (!(e > s) || s > +p.end || e < +p.start) return null; return Math.max(0, Math.min(100, ((Math.min(+p.end, now.getTime()) - s) / (e - s)) * 100)); }).filter((x) => x != null) as number[];
      return vals.length ? r1(mean(vals)!) : null;
    };
    const activeDepts = orgDepts.filter((d) => d.isActive || lc(d.name) === lc(a.departmentName));
    const engine: any = {
      ctx, period, prev, orgDepts, universe, scopeKpiIds, goalFilter, goalsInScope, resultsFor, trajectoryAt,
      filters: { departmentName: filterDept, pillarCanon: pillarRow?.canonicalName || null },
      hasActual: (kpiId: string, month: string) => (actuals.get(kpiId) || []).some((r) => r.period === month),
      orgTotals: (p: KpiPeriod) => { const rs = orgResults(p); const withR = rs.filter((r) => r.attainment != null); return { label: "Organisation totals", kpis: orgUniverse.length, withResults: withR.length, onTrack: rs.filter((r) => r.status === "on_track").length, atRisk: rs.filter((r) => r.status === "at_risk").length, offTrack: rs.filter((r) => r.status === "off_track").length, completionRate: withR.length ? r1(mean(withR.map((r) => Math.min(100, r.attainment)))!) : null }; },
      byDepartment: (rs: any[]) => {
        const rows: any[] = [], masked: any[] = [];
        for (const d of activeDepts) {
          if (!a.org && lc(d.name) !== lc(a.departmentName)) { masked.push({ department: d.name, departmentId: d.id, reason: "Your role cannot see this department's results." }); continue; }
          const mine = rs.filter((r) => lc(r.department) === lc(d.name) && r.attainment != null);
          rows.push({ department: d.name, departmentId: d.id, targetPct: 100, actualPct: mine.length ? r1(mean(mine.map((r) => Math.min(100, r.attainment)))!) : null, kpiCount: mine.length, masked: false });
        }
        rows.sort((x, y) => (y.actualPct ?? -1) - (x.actualPct ?? -1) || x.department.localeCompare(y.department));
        return { rows: rows.filter((r) => r.kpiCount > 0 || lc(r.department) === lc(a.departmentName)), masked, notice: masked.length ? "Results for other departments are hidden for your role. Organisation totals are shown separately." : null, hiddenInactiveDepartments: orgDepts.filter((d) => !d.isActive).length };
      },
      heatmap: (rs: any[]) => {
        const departments = (a.org ? activeDepts : activeDepts.filter((d) => lc(d.name) === lc(a.departmentName))).filter((d) => rs.some((r) => lc(r.department) === lc(d.name))).map((d) => d.name);
        const cells = [];
        for (const dn of departments) for (const p of ctx.pillars) {
          const mine = rs.filter((r) => lc(r.department) === lc(dn) && r.pillar === p.canonicalName && r.attainment != null);
          const value = mine.length ? r1(mean(mine.map((r) => Math.min(100, r.attainment)))!) : null;
          cells.push({ department: dn, category: pillarName(p), categoryId: p.id, value, kpiCount: mine.length, band: value == null ? "no_data" : value >= 90 ? "on_track" : value >= 70 ? "at_risk" : "off_track" });
        }
        return { axis: "department x category", departments, categories: ctx.pillars.map((p) => ({ id: p.id, name: pillarName(p) })), cells, legend: [{ band: "on_track", label: "On track", min: 90, max: null }, { band: "at_risk", label: "At risk", min: 70, max: 90 }, { band: "off_track", label: "Off track", min: null, max: 70 }, { band: "no_data", label: "No data", min: null, max: null }], noDataCells: cells.filter((c) => c.band === "no_data").length, note: "Bands use the standard 90% / 70% thresholds; a KPI's own amber and red thresholds decide its status elsewhere." };
      },
      details: (rs: any[], qq: any) => {
        const page = Math.max(1, Number(qq.page) || 1);
        const pageSize = Math.min(500, Math.max(1, Number(qq.pageSize) || 10));
        const st = String(qq.status || "").trim();
        if (st && !["on_track", "at_risk", "off_track"].includes(st)) throw new KpiError("Choose a status from the list: on track, at risk or off track.");
        let list = rs.filter((r) => r.attainment != null && (!st || r.status === st));
        const sortKey = ["name", "code", "owner", "department", "target", "actual", "variance", "status", "updated"].includes(lc(qq.sort)) ? lc(qq.sort) : "variance";
        const dir = lc(qq.dir) === "desc" ? -1 : 1;
        const rank = { off_track: 0, at_risk: 1, on_track: 2 };
        const keyOf = (r: any) => sortKey === "name" ? lc(r.name) : sortKey === "code" ? r.code || "" : sortKey === "owner" ? lc(r.owner?.name) : sortKey === "department" ? lc(r.department) : sortKey === "target" ? r.target : sortKey === "actual" ? r.actual : sortKey === "variance" ? r.variancePct : sortKey === "status" ? rank[r.status] : +new Date(r.updatedAt);
        list = list.slice().sort((x, y) => { const p = keyOf(x), q2 = keyOf(y); if ((p == null) !== (q2 == null)) return p == null ? 1 : -1; return ((p < q2 ? -1 : p > q2 ? 1 : 0) * dir) || x.name.localeCompare(y.name) || String(x.kpiId).localeCompare(String(y.kpiId)); });
        return {
          total: list.length, page, pageSize, sort: sortKey, dir: dir === 1 ? "asc" : "desc",
          rows: list.slice((page - 1) * pageSize, page * pageSize).map((r) => ({ kpiId: r.kpiId, code: r.code, name: r.name, owner: r.owner ? { id: r.owner.id, name: r.owner.name, photoUrl: r.owner.photoUrl } : null, department: r.department, target: r.target == null ? null : r2(r.target), actual: r.actual == null ? null : r2(r.actual), unit: r.unit, unitSymbol: r.unitSymbol, direction: r.direction, variance: r.variance == null ? null : r2(r.variance), variancePct: r.variancePct, varianceFavourable: r.varianceFavourable, status: r.status, statusLabel: { on_track: "On track", at_risk: "At risk", off_track: "Off track" }[r.status], attainment: r1(r.attainment), actualSource: r.actualSource, updatedAt: new Date(r.updatedAt).toISOString() }))
        };
      }
    };
    engine.filters.departments = orgDepts;
    return engine;
  }
}

function auditEvent(r: any): string {
  const nv: any = r.newValues || {};
  if (r.entityType === "PerformanceKpiActual") return r.action === "LOCK" ? "period_closed" : "actual_recorded";
  if (r.entityType === "PerformanceKpiComment") return "commentary";
  if (r.action === "CREATE") return "created";
  if (r.action === "STATUS" && (nv.event === "deactivated" || nv.event === "activated")) return nv.event;
  if (r.action === "STATUS") return nv.event === "reinstated" ? "reinstated" : nv.event === "withdrawn" ? "withdrawn" : nv.status === "pending_approval" ? "submitted" : nv.status === "approved" ? "approved" : nv.status === "rejected" ? "returned" : nv.status === "retired" ? "retired" : "updated";
  return "updated";
}
function auditDetail(r: any): string {
  const nv: any = r.newValues || {};
  if (r.entityType === "PerformanceKpiActual") return r.action === "LOCK" ? `Closed ${String(r.entityId).split(":")[1]}` : `Actual ${nv.value ?? ""} for ${nv.period || String(r.entityId).split(":")[1]}`.trim();
  if (r.action === "STATUS") return nv.note ? String(nv.note) : "";
  return "";
}
