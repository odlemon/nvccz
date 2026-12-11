// @ts-nocheck
/**
 * Configuration > KPI Management (the registry page, its detail view and the duplicate / deactivate / activate actions).
 * Reads and writes the same `kpis` table as Goals & KPIs; visibility and governance come from PerformanceKpiScope.
 */
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { PerformanceKpiRegistryService, KpiError, APPROVAL_LABELS } from "./PerformanceKpiRegistryService";
import { loadKpiCtx, allowedActions, peopleByIds, metaOf, perfCan } from "./PerformanceKpiScope";
import { directionOf, thresholdValues, isSwitchedOff, nextCopyCode } from "./performanceKpiConfigRules";

const num = (v: any) => (v == null ? null : Number(v));
const pillarName = (p: any) => p.displayName || p.canonicalName;

async function goalTitles(ids: string[]) {
  const list = [...new Set(ids.filter(Boolean))];
  const rows = list.length ? await prisma.performanceGoal.findMany({ where: { id: { in: list } }, select: { id: true, title: true } }) : [];
  return new Map(rows.map((g) => [g.id, g.title]));
}

function shape(k: any, ctx: any, people: Map<string, any>, goals: Map<string, string>) {
  const md = metaOf(k);
  const pillar = ctx.pillars.find((p) => p.canonicalName === k.scorecardPillar);
  const t = thresholdValues(k);
  const source = k.sourceSystem || md.sourceModule || md.dataSource || null;
  const off = isSwitchedOff(k);
  const goalTitle = md.linkedObjectiveId ? goals.get(md.linkedObjectiveId) || null : null;
  const readiness = [
    ["Definition recorded", !!String(k.catalogDescription || "").trim()],
    ["Company goal linked", !!goalTitle],
    ["Formula specified", !!String(md.formula || "").trim()],
    ["Source mapped", !!(source && String(md.sourceField || "").trim())],
    ["Owner assigned", !!k.ownerId],
    ["Evidence rule configured", !!String(k.evidenceRule || "").trim()]
  ].map(([label, done]) => ({ label, done }));
  const review: string[] = [];
  if (k.approvalStatus === "pending_approval") review.push("Awaiting approval");
  if (k.approvalStatus === "rejected") review.push("Returned for changes");
  if (k.approvalStatus === "approved" && !off && !k.ownerId) review.push("Active without an owner");
  if (k.approvalStatus === "approved" && !off && !k.frequency) review.push("Active without a frequency");
  if (PerformanceKpiRegistryService.zeroTargetProblem(k)) review.push("Zero target without a scoring method");
  return {
    id: k.id, code: k.code || null, name: k.name, description: k.catalogDescription || null,
    pillarId: pillar?.id || null, perspective: pillar ? pillarName(pillar) : k.scorecardPillar || null,
    companyGoalId: md.linkedObjectiveId || null, companyGoal: goalTitle,
    ownerId: k.ownerId || null, owner: k.ownerId ? people.get(k.ownerId)?.name || null : null,
    verifierId: md.approverId || null, verifier: md.approverId ? people.get(md.approverId)?.name || null : null,
    source, sourceField: md.sourceField || null, frequency: k.frequency || null, updateMethod: k.updateMethod || null,
    unit: k.unit || null, unitSymbol: k.unitSymbol || null, unitPosition: k.unitPosition || null,
    direction: directionOf(k), target: num(k.targetValue), warning: t.warning, critical: t.critical,
    calculation: md.calculationMethod || null, formula: md.formula || null, aggregation: md.aggregation || null,
    decimals: md.rounding == null ? null : Number(md.rounding), evidenceRule: k.evidenceRule || null, evidenceType: md.evidenceType || null,
    approvalStatus: k.approvalStatus, approvalLabel: APPROVAL_LABELS[k.approvalStatus] || k.approvalStatus,
    switchedOff: off, active: !off && k.approvalStatus === "approved",
    statusLabel: off && k.approvalStatus !== "retired" ? "Inactive" : APPROVAL_LABELS[k.approvalStatus] || k.approvalStatus,
    readiness, review, updatedAt: k.updatedAt
  };
}

/** Where a KPI is used: goals (direct and linked), the contracts those goals sit on, and the people / departments scored on them. */
async function usageOf(id: string) {
  const links = await prisma.$queryRawUnsafe<any[]>("SELECT goal_id FROM performance_goal_links WHERE kind = 'kpi' AND ref_id = ?", id);
  const goals = await prisma.performanceGoal.findMany({
    where: { OR: [{ kpiId: id }, { id: { in: links.map((l) => l.goal_id) } }], status: { notIn: ["cancelled"] } },
    select: { id: true, type: true, assignedToId: true, departmentName: true, performanceContractId: true }
  });
  const contracts = new Set(goals.map((g) => g.performanceContractId).filter(Boolean));
  const scorecards = new Set(goals.map((g) => (g.type === "individual" && g.assignedToId ? `u:${g.assignedToId}` : g.type === "department" && g.departmentName ? `d:${g.departmentName}` : null)).filter(Boolean));
  return { goals: goals.length, contracts: contracts.size, scorecards: scorecards.size };
}

const inFlight = new Map<string, Promise<any>>();

export class PerformanceKpiConfigService {
  static async list(user: any) {
    const ctx = await loadKpiCtx(user);
    const visible = ctx.kpis.filter((k) => ctx.visibleIds.has(k.id));
    const [people, goals] = await Promise.all([
      peopleByIds(visible.flatMap((k) => [k.ownerId, metaOf(k).approverId])),
      goalTitles(visible.map((k) => metaOf(k).linkedObjectiveId))
    ]);
    const rows = visible.map((k) => shape(k, ctx, people, goals)).sort((a, b) => Number(!a.code) - Number(!b.code) || String(a.code || a.name).localeCompare(String(b.code || b.name)));
    return {
      rows,
      canManage: perfCan(user, "kpi", "manage"),
      perspectives: ctx.pillars.map((p) => ({ id: p.id, name: pillarName(p) })),
      summary: {
        registered: rows.length,
        active: rows.filter((r) => r.active).length,
        manual: rows.filter((r) => ["manual", "workflow", "csv_upload"].includes(r.updateMethod)).length,
        integrated: rows.filter((r) => r.updateMethod === "integrated").length,
        exceptions: rows.filter((r) => r.review.length).length
      }
    };
  }

  static async options(user: any) {
    const [goals, sources] = await Promise.all([
      prisma.performanceGoal.findMany({ where: { type: "company", status: { notIn: ["cancelled", "archived"] } }, select: { id: true, title: true, endDate: true }, orderBy: [{ title: "asc" }, { endDate: "desc" }] }),
      prisma.kPI.findMany({ where: { sourceSystem: { not: null } }, select: { sourceSystem: true }, distinct: ["sourceSystem"] })
    ]);
    const platform = ["Performance Management", "Accounting", "Payroll", "Procurement", "Portfolio Management", "Manual upload"];
    return {
      companyGoals: goals.map((g) => ({ id: g.id, title: g.title, year: g.endDate ? new Date(g.endDate).getUTCFullYear() : null })),
      sources: [...new Set([...platform, ...sources.map((s) => s.sourceSystem)])].filter(Boolean).sort()
    };
  }

  static async get(user: any, id: string) {
    const k = await prisma.kPI.findUnique({ where: { id } });
    if (!k) throw new KpiError("KPI not found.", 404);
    const ctx = await loadKpiCtx(user, { kpiRows: [k] });
    if (!ctx.visibleIds.has(id)) throw new KpiError("This KPI is outside what your role can see.", 403);
    const [people, goals, usage, audit] = await Promise.all([
      peopleByIds([k.ownerId, metaOf(k).approverId]),
      goalTitles([metaOf(k).linkedObjectiveId]),
      usageOf(id),
      prisma.auditLog.findMany({ where: { entityType: "PerformanceKpi", entityId: id }, orderBy: { createdAt: "desc" }, take: 40, include: { user: { select: { firstName: true, lastName: true, email: true } } } })
    ]);
    const names = await namesFor(audit);
    const history = audit.map((r) => ({ at: r.createdAt.toISOString(), text: describeAudit(r, names), by: r.user ? [r.user.firstName, r.user.lastName].filter(Boolean).join(" ") || r.user.email : "System" }));
    return { kpi: shape(k, ctx, people, goals), history, usage, allowedActions: await allowedActions(ctx, k), canManage: perfCan(user, "kpi", "manage") };
  }

  /** A draft copy with a free code. Two quick clicks by the same person return the same copy. */
  static async duplicate(user: any, id: string) {
    const key = `${user.id}:${id}`;
    if (!inFlight.has(key)) inFlight.set(key, PerformanceKpiConfigService.duplicateOnce(user, id).finally(() => inFlight.delete(key)));
    return inFlight.get(key);
  }

  private static async duplicateOnce(user: any, id: string) {
    const src = await prisma.kPI.findUnique({ where: { id } });
    if (!src) throw new KpiError("KPI not found.", 404);
    const ctx = await loadKpiCtx(user, { kpiRows: [src] });
    if (!ctx.visibleIds.has(id)) throw new KpiError("This KPI is outside what your role can see.", 403);
    const name = `${src.name} — Copy`.slice(0, 191);
    const recent = await prisma.kPI.findFirst({ where: { name, createdById: user.id, approvalStatus: "draft", createdAt: { gte: new Date(Date.now() - 10000) } } });
    if (recent && metaOf(recent).duplicatedFrom === id) return { id: recent.id, code: recent.code };
    const base = src.code || src.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 40);
    const taken = new Set((await prisma.kPI.findMany({ where: { code: { startsWith: base.slice(0, 60) } }, select: { code: true } })).map((r) => String(r.code).toUpperCase()));
    const code = nextCopyCode(base, taken);
    const { id: _i, createdAt: _c, updatedAt: _u, approvedById: _a, approvedAt: _t, reviewNote: _n, createdById: _b, ...data } = src;
    const md = { ...metaOf(src), duplicatedFrom: id, deactivated: false };
    delete md.draft;
    const row = await prisma.kPI.create({ data: { ...data, code, name, approvalStatus: "draft", isActive: false, createdById: user.id, performanceMetadata: md } });
    await AuditService.log({ userId: user.id, action: "CREATE", entityType: "PerformanceKpi", entityId: row.id, newValues: { code, name, duplicatedFrom: src.code || src.name } });
    return { id: row.id, code };
  }

  /** Deactivate stops new assignments only: goals, contracts, scorecards and history keep their links. */
  static async setActive(user: any, id: string, active: boolean) {
    const cur = await prisma.kPI.findUnique({ where: { id } });
    if (!cur) throw new KpiError("KPI not found.", 404);
    await PerformanceKpiRegistryService.assertGovern(user, cur, "You can activate or deactivate only KPIs you own or govern.");
    if (cur.approvalStatus === "retired") throw new KpiError("This KPI is retired. Reinstate it from Goals & KPIs first.", 409);
    if (isSwitchedOff(cur) !== active) throw new KpiError(`This KPI is already ${active ? "active" : "inactive"}.`, 409);
    const md = { ...metaOf(cur), deactivated: !active };
    await prisma.kPI.update({ where: { id }, data: { performanceMetadata: md, isActive: active && cur.approvalStatus === "approved" } });
    await AuditService.log({ userId: user.id, action: "STATUS", entityType: "PerformanceKpi", entityId: id, oldValues: { active: !active }, newValues: { active, event: active ? "activated" : "deactivated" } });
    return { id, active };
  }
}

/** Throws when a KPI is switched off and so cannot be given to a new goal, objective or scorecard. */
export async function assertKpiAssignable(kpiId: string | null | undefined, fail: (message: string) => Error = (m) => new KpiError(m, 409)) {
  if (!kpiId) return;
  const k = await prisma.kPI.findUnique({ where: { id: String(kpiId) }, select: { name: true, performanceMetadata: true, approvalStatus: true, isActive: true } });
  if (k && (k.performanceMetadata as any)?.deactivated) throw fail(`KPI '${k.name}' is deactivated and cannot be newly assigned. Activate it in KPI Management first.`);
}

export async function namesFor(rows: any[]) {
  const people: string[] = [];
  const goals: string[] = [];
  for (const r of rows) for (const v of [r.oldValues, r.newValues]) {
    if (!v) continue;
    people.push(v.ownerId, v.performanceMetadata?.approverId);
    goals.push(v.performanceMetadata?.linkedObjectiveId);
  }
  return { people: await peopleByIds(people), goals: await goalTitles(goals) };
}

const FIELDS: [string, string, (v: any) => any][] = [
  ["Code", "code", (v) => v.code], ["Name", "name", (v) => v.name], ["Definition", "catalogDescription", (v) => v.catalogDescription],
  ["Perspective", "scorecardPillar", (v) => v.scorecardPillar], ["Target", "targetValue", (v) => (v.targetValue == null ? null : Number(v.targetValue))],
  ["Warning threshold", "warning", (v) => thresholdValues(v).warning], ["Critical threshold", "critical", (v) => thresholdValues(v).critical],
  ["Unit", "unit", (v) => v.unit], ["Direction", "direction", (v) => ({ higher: "Higher is better", lower: "Lower is better", band: "Target band" })[directionOf(v)]],
  ["Frequency", "frequency", (v) => v.frequency], ["Source", "sourceSystem", (v) => v.sourceSystem], ["Update method", "updateMethod", (v) => v.updateMethod],
  ["Source field", "sourceField", (v) => v.performanceMetadata?.sourceField], ["Formula", "formula", (v) => v.performanceMetadata?.formula],
  ["Calculation method", "calculationMethod", (v) => v.performanceMetadata?.calculationMethod], ["Aggregation", "aggregation", (v) => v.performanceMetadata?.aggregation],
  ["Decimal places", "rounding", (v) => v.performanceMetadata?.rounding], ["Evidence rule", "evidenceRule", (v) => v.evidenceRule],
  ["Evidence type", "evidenceType", (v) => v.performanceMetadata?.evidenceType]
];

/** One readable line per audit row, with old and new values for configuration changes. */
export function describeAudit(r: any, names: { people: Map<string, any>; goals: Map<string, string> }): string {
  const nv: any = r.newValues || {};
  const ov: any = r.oldValues || {};
  if (r.action === "CREATE") return nv.duplicatedFrom ? `KPI duplicated from ${nv.duplicatedFrom}.` : "KPI created.";
  if (r.action === "STATUS") {
    const label = nv.event === "deactivated" ? "KPI deactivated" : nv.event === "activated" ? "KPI activated" : nv.event === "withdrawn" ? "Withdrawn to draft" : nv.event === "reinstated" ? "KPI reinstated"
      : ({ pending_approval: "Submitted for approval", approved: "KPI approved", rejected: "Returned for changes", retired: "KPI retired" })[nv.status] || "Status changed";
    return nv.note ? `${label}: ${nv.note}` : `${label}.`;
  }
  const show = (v: any) => (v === null || v === undefined || v === "" ? "—" : String(v).length > 60 ? `${String(v).slice(0, 57)}…` : String(v));
  const changes = FIELDS.map(([label, , get]) => [label, get(ov), get(nv)]).filter(([, a, b]) => show(a) !== show(b)).map(([l, a, b]) => `${l} ${show(a)} → ${show(b)}`);
  const person = (id: any) => (id ? names.people.get(id)?.name || "Unknown user" : "—");
  if (ov.ownerId !== nv.ownerId) changes.push(`Owner ${person(ov.ownerId)} → ${person(nv.ownerId)}`);
  const va = ov.performanceMetadata?.approverId, vb = nv.performanceMetadata?.approverId;
  if (va !== vb) changes.push(`Verifier ${person(va)} → ${person(vb)}`);
  const ga = ov.performanceMetadata?.linkedObjectiveId, gb = nv.performanceMetadata?.linkedObjectiveId;
  if (ga !== gb) changes.push(`Company goal ${show(ga && names.goals.get(ga))} → ${show(gb && names.goals.get(gb))}`);
  if (ov.approvalStatus === "approved" && nv.approvalStatus === "draft") changes.push("sent back to Draft for re-approval");
  return changes.length ? changes.join("; ") : "Configuration saved with no field changes.";
}
