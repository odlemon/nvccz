// @ts-nocheck
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { computeAchievementPercent } from "./performanceGoalRollupUtils";
import { achievementCapFor } from "./performanceScorecardSupport";
import { computeAchievement } from "./performanceAchievementMath";
import { randomUUID } from "crypto";
import { POLICIES } from "./PerformancePolicyService";
import { collectInputErrors, collectReferenceErrors, normalizeMetadata, type FieldError } from "./PerformanceKpiMetadata";
import { configErrors, normaliseConfig } from "./performanceKpiConfigRules";
import { loadKpiCtx, kpiGovernable, approverRule, perfActor, perfCan, metaOf as scopeMetaOf } from "./PerformanceKpiScope";

export const UPDATE_METHODS = ["manual", "workflow", "integrated", "csv_upload", "calculated"];
export const FREQUENCIES = ["daily", "weekly", "monthly", "quarterly", "semiannual", "annually"];
export const APPROVAL_LABELS = { draft: "Draft", pending_approval: "Pending approval", approved: "Approved", rejected: "Returned", retired: "Retired" };
export const APPROVAL = { draft: "Draft", pending_approval: "Pending approval", approved: "Approved", rejected: "Rejected", retired: "Retired" };
export const UNITS: Record<string, { category: string; symbol: string; position: "prefix" | "suffix" }> = {
  percent: { category: "Percentage", symbol: "%", position: "suffix" },
  currency: { category: "Currency", symbol: "$", position: "prefix" },
  number: { category: "Count", symbol: "", position: "suffix" },
  days: { category: "Time", symbol: "days", position: "suffix" },
  hours: { category: "Time", symbol: "hours", position: "suffix" },
  score: { category: "Score", symbol: "pts", position: "suffix" }
};
/** Units that convert into each other (UAT PM-03-006): factor to multiply a value in `from` to get `to`. */
const CONVERSIONS: Record<string, Record<string, number>> = { days: { hours: 24 }, hours: { days: 1 / 24 } };
/** Measurement periods a KPI can be set for (UAT PM-03-007): a quarter, half, full year or month, optionally with the year. */
const PERIOD_RE = /^((\d{4})-?)?(Q[1-4]|H[12]|FY|M(0[1-9]|1[0-2]))$/i;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const targetTypeOf = (k) => (k.isReverseKpi ? "MIN" : "MAX");
const metaOf = (k) => (k && k.performanceMetadata && typeof k.performanceMetadata === "object" && !Array.isArray(k.performanceMetadata) ? k.performanceMetadata : {});
const round2 = (n) => Math.round(n * 100) / 100;
const TRANSITIONS: Record<string, string[]> = { draft: ["pending_approval"], pending_approval: ["approved", "rejected"], rejected: ["pending_approval"], approved: ["retired"], retired: ["approved"] };

class KpiError extends Error {
  statusCode: number;
  errors?: FieldError[];
  constructor(m: string, s = 400, errors?: FieldError[]) {
    super(m);
    this.statusCode = s;
    if (errors && errors.length) this.errors = errors;
  }
}
export { KpiError };
const USER_SELECT = { id: true, firstName: true, lastName: true, email: true } as const;
const nameOf = (u) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email : null);
const txt = (v, max, label, required = false) => {
  if (v != null && typeof v !== "string") throw new KpiError(`${label} must be text.`);
  const s = v == null ? "" : String(v).trim();
  if (!s) {
    if (required) throw new KpiError(`${label} is required.`);
    return null;
  }
  if (s.length > max) throw new KpiError(`${label} must be ${max} characters or fewer.`);
  return s;
};
const dec = (v, label, req = false) => {
  if (v === undefined || v === null || v === "") {
    if (req) throw new KpiError(`${label} is required.`);
    return null;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new KpiError(`${label} must be a number.`);
  return n;
};

export class PerformanceKpiRegistryService {
  static async list(filter: { pillarId?: string } = {}) {
    const [kpis, goals, pillars, glAccounts] = await Promise.all([
      prisma.kPI.findMany({ orderBy: { name: "asc" } }),
      prisma.performanceGoal.findMany({ where: { kpiId: { not: null } }, select: { id: true, kpiId: true, title: true, status: true, progressPercentage: true, performanceRiskZone: true } }),
      prisma.scorecardPillar.findMany({ select: { id: true, canonicalName: true, displayName: true } }),
      prisma.chartOfAccounts.findMany({ where: { isActive: true }, select: { accountNo: true, accountName: true, accountType: true }, orderBy: { accountNo: "asc" } })
    ]);
    const glName = new Map(glAccounts.map((a) => [a.accountNo, a.accountName]));
    // Feedback item 1: goals linked to a KPI through the strategy goal links count as linked goals too.
    const linkRows = await prisma.$queryRawUnsafe<any[]>("SELECT goal_id, ref_id FROM performance_goal_links WHERE kind = 'kpi'");
    const linkedGoalRows = linkRows.length ? await prisma.performanceGoal.findMany({ where: { id: { in: [...new Set(linkRows.map((r) => r.goal_id))] }, status: { not: "cancelled" } }, select: { id: true, kpiId: true, title: true, status: true, progressPercentage: true, performanceRiskZone: true } }) : [];
    const linkedById = new Map(linkedGoalRows.map((g) => [g.id, g]));
    const ownerIds = [...new Set(kpis.map((k) => k.ownerId).filter(Boolean))];
    const owners = ownerIds.length ? await prisma.user.findMany({ where: { id: { in: ownerIds } }, select: USER_SELECT }) : [];
    const nm = new Map(owners.map((u) => [u.id, nameOf(u)]));
    // Perspective filter (UAT PM-03-001): only the KPIs of the chosen pillar.
    const pillarCanon = filter.pillarId ? (pillars.find((p) => p.id === filter.pillarId) || {}).canonicalName || "__none__" : null;
    return {
      pillars: pillars.map((p) => ({ id: p.id, name: p.displayName || p.canonicalName, canonicalName: p.canonicalName })),
      glAccounts,
      pillarId: filter.pillarId || null,
      kpis: kpis.filter((k) => !pillarCanon || k.scorecardPillar === pillarCanon).map((k) => {
        const mine = [...goals.filter((g) => g.kpiId === k.id), ...linkRows.filter((r) => r.ref_id === k.id).map((r) => linkedById.get(r.goal_id)).filter((g) => g && g.kpiId !== k.id)];
        const progress = mine.map((g) => Number(g.progressPercentage)).filter(Number.isFinite);
        const exceptions = [];
        if (k.approvalStatus === "approved" || k.isActive) {
          if (!k.ownerId) exceptions.push("No owner");
          if (!k.frequency) exceptions.push("No frequency");
        }
        if (k.approvalStatus === "pending_approval") exceptions.push("Awaiting approval");
        const zero = PerformanceKpiRegistryService.zeroTargetProblem(k);
        if (zero) exceptions.push("Zero target");
        return {
          ...k,
          targetValue: k.targetValue == null ? null : Number(k.targetValue),
          amberThreshold: k.amberThreshold == null ? null : Number(k.amberThreshold),
          redThreshold: k.redThreshold == null ? null : Number(k.redThreshold),
          ownerName: k.ownerId ? nm.get(k.ownerId) || null : null,
          targetType: targetTypeOf(k),
          targetTypeLabel: k.isReverseKpi ? "MIN: lower is better (Target / Actual)" : "MAX: higher is better (Actual / Target)",
          measurementPeriod: metaOf(k).measurementPeriod || null,
          zeroTargetMethod: metaOf(k).zeroTargetMethod || null,
          validation: zero ? [zero] : [],
          accountName: k.accountNumber ? glName.get(k.accountNumber) || null : null,
          linkedGoals: mine.length,
          activeGoals: mine.filter((g) => !["completed", "cancelled"].includes(String(g.status).toLowerCase())).length,
          averageProgress: progress.length ? Math.round((progress.reduce((a, b) => a + b, 0) / progress.length) * 10) / 10 : null,
          redGoals: mine.filter((g) => /RED/.test(String(g.performanceRiskZone || "").toUpperCase())).length,
          exceptions
        };
      })
    };
  }

  /**
   * KPI analytics for one reporting month: completion, band counts, six-month trend against the target trajectory,
   * department x perspective heatmap and the strongest / weakest KPIs. Everything comes from goals linked to KPIs
   * and their recorded progress events; nothing is estimated where there is no record.
   */
  static async analytics(period: string | undefined, department: string | undefined, pillar: string | undefined, scope: { kpiIds?: Set<string>; goalFilter?: (g: any) => boolean } = {}) {
    const now = new Date();
    const [y, m] = /^\d{4}-\d{2}$/.test(period || "") ? period!.split("-").map(Number) : [now.getFullYear(), now.getMonth() + 1];
    const monthEnd = (yy: number, mm: number) => new Date(Date.UTC(yy, mm, 0, 23, 59, 59, 999));
    const where: any = { kpiId: { not: null }, status: { notIn: ["cancelled"] } };
    if (department) where.departmentName = department;
    if (pillar) where.scorecardPillar = pillar;
    const [allGoals, kpis] = await Promise.all([
      prisma.performanceGoal.findMany({ where, select: { id: true, kpiId: true, title: true, departmentName: true, scorecardPillar: true, progressPercentage: true, currentValue: true, targetValue: true, targetOperator: true, monetaryValue: true, percentValue: true, startDate: true, endDate: true, lastCheckDate: true, isReverseKpi: true, status: true } }),
      prisma.kPI.findMany({ select: { id: true, code: true, name: true, scorecardPillar: true, amberThreshold: true, redThreshold: true, isActive: true } })
    ]);
    const kpiById = new Map(kpis.map((k) => [k.id, k]));
    // A goal whose KPI row no longer exists cannot be named or scored as a KPI: it is left out (and counted in `unlinkedGoals`),
    // so no ranking row is ever blank. The caller's scope (kpiIds / goalFilter) narrows the rest.
    const goals = allGoals.filter((g) => kpiById.has(g.kpiId) && (!scope.kpiIds || scope.kpiIds.has(g.kpiId)) && (!scope.goalFilter || scope.goalFilter(g)));
    const unlinkedGoals = allGoals.filter((g) => !kpiById.has(g.kpiId) && (!scope.goalFilter || scope.goalFilter(g))).length;
    const events = goals.length ? await prisma.performanceGoalProgressEvent.findMany({ where: { goalId: { in: goals.map((g) => g.id) } }, select: { goalId: true, amount: true, recordedAt: true } }) : [];
    const band = (att: number, k: any) => {
      const amber = k?.amberThreshold != null ? Number(k.amberThreshold) : 90;
      const red = k?.redThreshold != null ? Number(k.redThreshold) : 70;
      return att >= amber ? "on_track" : att >= red ? "at_risk" : "off_track";
    };
    const targetOf = (g) => Number(g.targetValue ?? g.monetaryValue ?? g.percentValue ?? 0) || 0;
    const attainmentAt = (g, at: Date) => {
      const t = targetOf(g);
      if (!t) return null;
      const rows = events.filter((e) => e.goalId === g.id && +new Date(e.recordedAt) <= +at);
      const isCurrentMonth = at.getUTCFullYear() === now.getUTCFullYear() && at.getUTCMonth() === now.getUTCMonth();
      if (!rows.length && !isCurrentMonth) return null;
      const sum = rows.length ? rows.reduce((a, e) => a + Number(e.amount), 0) : Number(g.currentValue || 0);
      return Math.round(computeAchievementPercent({ currentValue: sum, targetValue: t, targetOperator: g.targetOperator, isReverseKpi: g.isReverseKpi }) * 10) / 10;
    };
    const trajectoryAt = (g, at: Date) => {
      const a = +new Date(g.startDate), b = +new Date(g.endDate);
      if (!(b > a)) return null;
      return Math.max(0, Math.min(100, ((+at - a) / (b - a)) * 100));
    };
    const current = goals.map((g) => ({ g, att: Number(g.progressPercentage ?? 0), k: kpiById.get(g.kpiId) }));
    const byKpi = new Map();
    for (const c of current) { const a = byKpi.get(c.g.kpiId) || []; a.push(c.att); byKpi.set(c.g.kpiId, a); }
    const kpiRows = [...byKpi.entries()].map(([kid, arr]) => { const k = kpiById.get(kid); const att = arr.reduce((a, b) => a + b, 0) / arr.length; return { id: kid, kpiId: kid, code: k?.code || null, name: k?.name || "KPI", pillar: k?.scorecardPillar || null, attainment: Math.round(att * 10) / 10, goals: arr.length, band: band(att, k) }; });
    const counts = { on_track: 0, at_risk: 0, off_track: 0 };
    kpiRows.forEach((r) => { counts[r.band]++; });
    const overall = current.length ? Math.round((current.reduce((a, c) => a + c.att, 0) / current.length) * 10) / 10 : null;
    const months = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(Date.UTC(y, m - 1 - i, 1)); const end = monthEnd(d.getUTCFullYear(), d.getUTCMonth() + 1);
      const atts = goals.map((g) => attainmentAt(g, end)).filter((x) => x != null);
      const trs = goals.map((g) => trajectoryAt(g, end)).filter((x) => x != null);
      months.push({ month: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`, completion: atts.length ? Math.round((atts.reduce((a, b) => a + b, 0) / atts.length) * 10) / 10 : null, target: trs.length ? Math.round((trs.reduce((a, b) => a + b, 0) / trs.length) * 10) / 10 : null, goals: atts.length });
    }
    const prev = months[months.length - 2];
    const depts = [...new Set(goals.map((g) => g.departmentName).filter(Boolean))].sort();
    const pillars = [...new Set(goals.map((g) => g.scorecardPillar).filter(Boolean))].sort();
    const heat = depts.map((d) => ({ department: d, cells: pillars.map((p) => { const arr = current.filter((c) => c.g.departmentName === d && c.g.scorecardPillar === p).map((c) => c.att); return { pillar: p, value: arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null, goals: arr.length }; }) }));
    const fresh = goals.filter((g) => g.lastCheckDate && Date.now() - +new Date(g.lastCheckDate) <= 35 * 86400000).length;
    const sorted = kpiRows.slice().sort((a, b) => b.attainment - a.attainment);
    return {
      period: `${y}-${String(m).padStart(2, "0")}`,
      kpisInCatalogue: scope.kpiIds ? kpis.filter((k) => scope.kpiIds.has(k.id)).length : kpis.length, kpisWithResults: kpiRows.length, goals: goals.length, unlinkedGoals,
      overallCompletion: overall, previousCompletion: prev?.completion ?? null,
      counts, evidenceCurrent: goals.length ? Math.round((fresh / goals.length) * 1000) / 10 : null, evidenceGoals: fresh,
      trend: months, heatmap: { departments: depts, pillars, rows: heat },
      top: sorted.slice(0, 5), bottom: sorted.slice(-5).reverse(), departments: depts, pillarsAvailable: pillars
    };
  }

  private static clean(input, creating, cur?: any) {
    const d: any = {};
    if (creating || input.name !== undefined) d.name = txt(input.name, 191, "Name", true);
    if (creating || input.code !== undefined) {
      d.code = String(txt(input.code, 80, "Code", true)).toUpperCase().replace(/[^A-Z0-9_-]+/g, "_");
    }
    if (input.description !== undefined || creating) d.catalogDescription = txt(input.description, 4000, "Definition", false);
    if (input.frequency !== undefined) {
      const f = txt(input.frequency, 16, "Frequency");
      if (f && !FREQUENCIES.includes(f)) throw new KpiError("Choose a frequency from the list.");
      d.frequency = f;
    }
    if (input.updateMethod !== undefined) {
      const m = txt(input.updateMethod, 16, "Update method");
      if (m && !UPDATE_METHODS.includes(m)) throw new KpiError("Choose an update method from the list.");
      d.updateMethod = m;
    }
    if (input.sourceSystem !== undefined) d.sourceSystem = txt(input.sourceSystem, 64, "Source");
    if (input.evidenceRule !== undefined) d.evidenceRule = txt(input.evidenceRule, 255, "Evidence rule");
    if (input.catalogDepartmentName !== undefined) d.catalogDepartmentName = txt(input.catalogDepartmentName, 120, "Department");
    if (input.performanceMetadata !== undefined) {
      if (input.performanceMetadata != null && (typeof input.performanceMetadata !== "object" || Array.isArray(input.performanceMetadata))) throw new KpiError("KPI definition metadata must be an object.");
      const serialized = JSON.stringify(input.performanceMetadata ?? null);
      if (serialized.length > 24000) throw new KpiError("KPI definition metadata is too large.");
      // known sub-schema (type, scope, aggregation, rounding, source, thresholds, ownership, tags, draft): the extra keys go through
      // normalizeMetadata below; the three keys the registry always owned are checked right after this block.
      const errs: FieldError[] = [];
      const carried: any = {};
      for (const k of ["measurementPeriod", "zeroTargetMethod", "monthlyTargets"]) if (input.performanceMetadata && input.performanceMetadata[k] !== undefined && input.performanceMetadata[k] !== "") carried[k] = input.performanceMetadata[k];
      const norm = input.performanceMetadata == null ? null : normalizeMetadata(input.performanceMetadata, cur?.performanceMetadata, errs);
      if (errs.length) throw new KpiError(errs[0].message, 400, errs);
      // settings owned by KPI Management survive a save from a screen that does not send them
      const kept: any = {};
      if (norm != null) for (const k of ["deactivated", "direction", "warningValue", "criticalValue", "evidenceType", "duplicatedFrom"]) if (!(k in input.performanceMetadata) && cur?.performanceMetadata?.[k] !== undefined) kept[k] = cur.performanceMetadata[k];
      d.performanceMetadata = norm == null ? null : { ...kept, ...norm, ...carried };
    }
    if (input.targetValue !== undefined) d.targetValue = dec(input.targetValue, "Target");
    if (input.amberThreshold !== undefined) d.amberThreshold = dec(input.amberThreshold, "Amber threshold");
    if (input.redThreshold !== undefined) d.redThreshold = dec(input.redThreshold, "Red threshold");
    const amber = d.amberThreshold !== undefined ? d.amberThreshold : undefined;
    const red = d.redThreshold !== undefined ? d.redThreshold : undefined;
    if (amber !== undefined && amber !== null && red !== undefined && red !== null && red > amber) throw new KpiError("The critical threshold must not exceed the warning threshold.");
    if (input.ownerId !== undefined) d.ownerId = input.ownerId ? String(input.ownerId) : null;
    if (input.isReverseKpi !== undefined) d.isReverseKpi = !!input.isReverseKpi;
    if (input.targetType !== undefined && input.targetType !== null && input.targetType !== "") {
      const t = String(input.targetType).toUpperCase();
      if (!["MAX", "MIN"].includes(t)) throw new KpiError("Choose the direction: higher is better (MAX) or lower is better (MIN).");
      d.isReverseKpi = t === "MIN";
    }
    if (d.performanceMetadata && typeof d.performanceMetadata === "object") {
      const md = d.performanceMetadata;
      if (md.measurementPeriod != null && md.measurementPeriod !== "") {
        const mp = String(md.measurementPeriod).trim().toUpperCase();
        if (!PERIOD_RE.test(mp)) throw new KpiError("Measurement period must be a quarter (Q1-Q4), a half (H1/H2), FY or a month (M01-M12), optionally with the year (2027-Q1).");
        md.measurementPeriod = mp;
      }
      if (md.zeroTargetMethod != null && md.zeroTargetMethod !== "" && POLICIES.zeroTargetMethod.check(String(md.zeroTargetMethod))) throw new KpiError("Choose a zero-target method from the list: manual review, absolute threshold or binary (met / not met).", 400, [{ field: "zeroTargetMethod", message: "Choose a zero-target method from the list." }]);
      if (md.monthlyTargets != null) {
        if (typeof md.monthlyTargets !== "object" || Array.isArray(md.monthlyTargets)) throw new KpiError("Monthly targets must be a map of month (YYYY-MM) to target.");
        for (const [m, v] of Object.entries(md.monthlyTargets)) {
          if (!MONTH_RE.test(m)) throw new KpiError(`Monthly target month "${m}" must be written YYYY-MM.`);
          if (!Number.isFinite(Number(v)) || Number(v) < 0) throw new KpiError(`The ${m} target must be a number of zero or more.`);
          md.monthlyTargets[m] = Number(v);
        }
      }
    }
    // where the KPI's progress posts in Accounting: a GL account and its side, or nothing (checked in assertRefs)
    if (input.accountNumber !== undefined) {
      d.accountNumber = txt(input.accountNumber, 64, "General ledger account");
      d.isFinancial = !!d.accountNumber;
      if (!d.accountNumber) Object.assign(d, { journalEntryType: null, accountType: null });
    }
    if (input.journalEntryType !== undefined && (input.accountNumber === undefined || d.accountNumber)) {
      const s = txt(input.journalEntryType, 16, "Side");
      if (s && !["Debit", "Credit"].includes(s)) throw new KpiError("The side must be Debit or Credit.");
      d.journalEntryType = s;
    }
    if (input.unitKind !== undefined) {
      const u = UNITS[input.unitKind];
      if (input.unitKind && !u) throw new KpiError("Choose a unit from the list.");
      if (u) Object.assign(d, { hasUnit: true, unitCategory: u.category, unit: input.unitKind, unitSymbol: u.symbol || input.unitKind, unitPosition: u.position });
    }
    return d;
  }

  /** A zero target cannot be scored as Actual/Target (MAX) or Target/Actual (MIN) unless a zero-target method is chosen (UAT PM-03-010). */
  static zeroTargetProblem(k) {
    if (k.targetValue == null || Number(k.targetValue) !== 0) return null;
    if (metaOf(k).zeroTargetMethod) return null;
    return `A target of 0 is not valid for standard ${targetTypeOf(k)} achievement (${k.isReverseKpi ? "Target / Actual" : "Actual / Target"} divides by zero or always scores 0). Set a positive target or choose a zero-target method (manual review, absolute threshold or binary met / not met).`;
  }

  /** Monthly milestone targets must add up to the quarterly target they break down (UAT PM-03-008). */
  private static assertMilestones(merged) {
    const md = metaOf(merged);
    const months = md.monthlyTargets && typeof md.monthlyTargets === "object" ? Object.entries(md.monthlyTargets) : [];
    if (!months.length || merged.targetValue == null) return;
    const sum = round2(months.reduce((a, [, v]) => a + Number(v), 0));
    if (String(merged.frequency || "") === "quarterly" && Math.abs(sum - Number(merged.targetValue)) > 0.005) {
      throw new KpiError(`The monthly targets add up to ${sum}, but the quarterly target is ${Number(merged.targetValue)}. Make them agree.`);
    }
  }

  private static async assertRefs(d, cur?: any) {
    const warning = d.amberThreshold !== undefined ? d.amberThreshold : cur?.amberThreshold == null ? null : Number(cur.amberThreshold);
    const critical = d.redThreshold !== undefined ? d.redThreshold : cur?.redThreshold == null ? null : Number(cur.redThreshold);
    if (warning != null && critical != null && critical > warning) throw new KpiError("The critical threshold must not exceed the warning threshold.");
    const acctNo = d.accountNumber !== undefined ? d.accountNumber : cur?.accountNumber;
    if (d.accountNumber) {
      const a = await prisma.chartOfAccounts.findFirst({ where: { accountNo: d.accountNumber }, select: { accountNo: true, accountType: true, isActive: true } });
      if (!a) throw new KpiError(`General ledger account ${d.accountNumber} is not in the chart of accounts.`);
      if (a.isActive === false) throw new KpiError(`General ledger account ${d.accountNumber} is not active.`);
      d.accountType = a.accountType;
    }
    const side = d.journalEntryType !== undefined ? d.journalEntryType : cur?.journalEntryType;
    if (acctNo && !side) throw new KpiError("Choose which side of the general ledger account the progress posts to.");
    if (d.ownerId && !(await prisma.user.findUnique({ where: { id: d.ownerId }, select: { id: true } }))) throw new KpiError("The chosen owner does not exist.");
    if (d.scorecardPillar && !(await prisma.scorecardPillar.findFirst({ where: { canonicalName: d.scorecardPillar } }))) throw new KpiError("The chosen perspective does not exist.");
    const metadata = d.performanceMetadata !== undefined ? d.performanceMetadata : cur?.performanceMetadata;
    if (metadata && typeof metadata === "object") {
      const userIds = [metadata.dataStewardId, metadata.approverId, ...(Array.isArray(metadata.contributorIds) ? metadata.contributorIds : [])].filter((id) => typeof id === "string" && id.trim());
      for (const userId of userIds) if (!(await prisma.user.findUnique({ where: { id: userId }, select: { id: true } }))) throw new KpiError("A KPI steward, approver, or contributor does not exist.");
      if (metadata.linkedObjectiveId && !(await prisma.performanceGoal.findUnique({ where: { id: String(metadata.linkedObjectiveId) }, select: { id: true } }))) throw new KpiError("The linked objective does not exist.");
    }
  }

  /** Every field problem at once (plain English), before any single-error check runs. */
  private static async assertInput(input: any, creating: boolean, cur?: any) {
    // KPI Management dialog (config: true): its required fields and threshold order are reported together with the rest
    const extra: FieldError[] = [];
    if (input?.config) {
      extra.push(...configErrors(input));
      const code = String(input.code || "").trim().toUpperCase();
      if (code && code !== String(cur?.code || "").toUpperCase() && (await prisma.kPI.findUnique({ where: { code } }))) extra.push({ field: "code", message: "A KPI with this code already exists." });
      normaliseConfig(input, cur);
    }
    const found = [...extra, ...collectInputErrors(input, { creating, cur }), ...(await collectReferenceErrors(input, cur))];
    // with the dialog the derived columns are not typed by anyone, so their messages would only repeat the threshold ones
    const errs = found.filter((e, i) => found.findIndex((x) => x.field === e.field) === i && !(input?.config && /^(amber|red)Threshold$/.test(e.field)));
    if (input?.config && errs.length) throw new KpiError(errs.map((e) => e.message).join(" "), 400, errs);
    if (errs.length) throw new KpiError(errs[0].message, 400, errs);
  }

  static async create(input: any, actor: any) {
    await PerformanceKpiRegistryService.assertInput(input, true);
    const d = PerformanceKpiRegistryService.clean(input, true);
    if (d.performanceMetadata && d.performanceMetadata.draft === undefined && input.performanceMetadata?.draft === undefined) { /* not a wizard save */ }
    if (input.pillarId) {
      const p = await prisma.scorecardPillar.findUnique({ where: { id: String(input.pillarId) } });
      if (!p) throw new KpiError("The chosen perspective does not exist.");
      d.scorecardPillar = p.canonicalName;
    } else throw new KpiError("Perspective is required.");
    if (await prisma.kPI.findUnique({ where: { code: d.code } })) throw new KpiError("A KPI with this code already exists.", 409, [{ field: "code", message: "A KPI with this code already exists." }]);
    await PerformanceKpiRegistryService.assertRefs(d);
    PerformanceKpiRegistryService.assertMilestones(d);
    let row;
    try {
      row = await prisma.kPI.create({ data: { ...d, isActive: false, approvalStatus: "draft", createdById: actor.id, isFinancial: !!d.accountNumber, hasUnit: d.hasUnit ?? false } });
    } catch (e: any) {
      if (e?.code === "P2002") throw new KpiError("A KPI with this code already exists.", 409, [{ field: "code", message: "A KPI with this code already exists." }]);
      throw e;
    }
    await AuditService.log({ userId: actor.id, action: "CREATE", entityType: "PerformanceKpi", entityId: row.id, newValues: row });
    const zero = PerformanceKpiRegistryService.zeroTargetProblem(row);
    return { ...row, targetType: targetTypeOf(row), validation: zero ? [zero] : [] };
  }

  static async update(id: string, input: any, actor: any) {
    const cur = await prisma.kPI.findUnique({ where: { id } });
    if (!cur) throw new KpiError("KPI not found.", 404);
    if (cur.approvalStatus === "pending_approval") throw new KpiError("A KPI awaiting approval cannot be edited. Ask the approver to return it first.");
    if (cur.approvalStatus === "retired") throw new KpiError("A retired KPI cannot be edited. Reinstate it first.");
    await PerformanceKpiRegistryService.assertGovern(actor, cur, "You can edit only KPIs you own or govern.");
    await PerformanceKpiRegistryService.assertInput(input, false, cur);
    const d = PerformanceKpiRegistryService.clean(input, false, cur);
    if (d.code && d.code !== cur.code) {
      const used = await prisma.performanceGoal.count({ where: { kpiId: id } });
      if (used) throw new KpiError("The code of a KPI that goals already use cannot be changed.", 409, [{ field: "code", message: `The code is locked because ${used} goal${used === 1 ? " uses" : "s use"} this KPI.` }]);
      if (await prisma.kPI.findUnique({ where: { code: d.code } })) throw new KpiError("A KPI with this code already exists.", 409, [{ field: "code", message: "A KPI with this code already exists." }]);
    }
    if (input.pillarId) {
      const p = await prisma.scorecardPillar.findUnique({ where: { id: String(input.pillarId) } });
      if (!p) throw new KpiError("The chosen perspective does not exist.");
      d.scorecardPillar = p.canonicalName;
    }
    if (!Object.keys(d).length) throw new KpiError("Nothing to update.");
    // UAT PM-03-006: a unit change never silently reinterprets the target. Either a target in the new unit comes with
    // it, or the caller confirms keeping the number; convertible units get the converted value suggested.
    if (d.unit !== undefined && cur.unit && d.unit !== cur.unit && cur.targetValue != null) {
      const sameNumber = d.targetValue === undefined || Number(d.targetValue) === Number(cur.targetValue);
      if (sameNumber && input.confirmUnitChange !== true) {
        const f = (CONVERSIONS[cur.unit] || {})[d.unit];
        const e: any = new KpiError(f
          ? `Changing the unit from ${cur.unit} to ${d.unit} would read the target ${Number(cur.targetValue)} as ${Number(cur.targetValue)} ${d.unit}. ${Number(cur.targetValue)} ${cur.unit} = ${round2(Number(cur.targetValue) * f)} ${d.unit}: confirm the converted target or enter a new one.`
          : `${cur.unit} and ${d.unit} do not convert. Enter the target again in ${d.unit}, or confirm keeping ${Number(cur.targetValue)}.`, 409);
        e.suggestedTarget = f ? round2(Number(cur.targetValue) * f) : null;
        throw e;
      }
    }
    await PerformanceKpiRegistryService.assertRefs(d, cur);
    PerformanceKpiRegistryService.assertMilestones({ ...cur, ...d });
    // an approved definition that changes its measurement (or where it posts in Accounting) goes back through approval
    const material = PerformanceKpiRegistryService.isMaterialChange(cur, d);
    if (cur.approvalStatus === "approved" && material) Object.assign(d, { approvalStatus: "draft", isActive: false, approvedById: null, approvedAt: null });
    else if (cur.approvalStatus === "approved" && input.active !== undefined) d.isActive = !!input.active;
    const row = await prisma.kPI.update({ where: { id }, data: d });
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceKpi", entityId: id, oldValues: cur, newValues: row });
    return row;
  }

  /** Compares values, not representations (a stored Decimal 95 equals a typed 95; key order of the settings does not matter). */
  static isMaterialChange(cur: any, d: any): boolean {
    const decimals = ["targetValue", "amberThreshold", "redThreshold"];
    const blank = (v: any) => v === undefined || v === null || v === "";
    const same = (a: any, b: any) => (blank(a) || blank(b) ? blank(a) && blank(b) : a === b);
    if (decimals.some((k) => d[k] !== undefined && !same(cur[k] == null ? null : Number(cur[k]), d[k] == null ? null : Number(d[k])))) return true;
    if (["frequency", "updateMethod", "sourceSystem", "isReverseKpi", "unit", "accountNumber", "journalEntryType", "catalogDepartmentName"].some((k) => d[k] !== undefined && !same(cur[k], d[k]))) return true;
    if (d.performanceMetadata === undefined) return false;
    // bookkeeping and descriptive settings do not change how the KPI is measured
    const skip = ["draft", "deactivated", "direction", "warningValue", "criticalValue", "evidenceType", "duplicatedFrom"];
    const stable = (m: any) => JSON.stringify(Object.keys(m || {}).filter((k) => !skip.includes(k) && !blank(m[k])).sort().map((k) => [k, m[k]]));
    return stable(cur.performanceMetadata) !== stable(d.performanceMetadata);
  }

  /** 403 unless the caller owns or governs the KPI (owner, steward, backup owner, an administrator, or a manager of its department). */
  static async assertGovern(actor: any, k: any, message: string) {
    const ctx = await loadKpiCtx(actor, { kpiRows: [k] });
    if (!(await kpiGovernable(ctx, k))) throw new KpiError(message, 403);
  }

  /**
   * Record the actual for one month (UAT PM-03-008). The unit in force is stored with the value, so a later unit change
   * never reinterprets history (PM-03-006). A closed (locked) month cannot be changed.
   */
  static async recordActual(id: string, input: any, actor: any) {
    const k = await prisma.kPI.findUnique({ where: { id } });
    if (!k) throw new KpiError("KPI not found.", 404);
    await PerformanceKpiRegistryService.assertGovern(actor, k, "You can record actuals only on KPIs you own or govern.");
    if (k.approvalStatus === "retired") throw new KpiError("A retired KPI cannot take new actuals. Reinstate it first.", 409);
    const period = String(input?.period || "").trim();
    if (!MONTH_RE.test(period)) throw new KpiError("Choose the month (YYYY-MM) the actual belongs to.");
    { const nowM = new Date().toISOString().slice(0, 7); if (period > nowM) throw new KpiError(`${period} has not started yet. An actual can only be recorded for the current month or an earlier one.`); }
    const value = dec(input?.value, "Actual", true);
    const note = txt(input?.note, 500, "Note");
    const existing = await prisma.$queryRawUnsafe<any[]>("SELECT * FROM performance_kpi_actuals WHERE kpi_id = ? AND period = ?", id, period);
    if (existing[0] && Number(existing[0].locked)) throw new KpiError(`${period} is closed. Its recorded actual (${Number(existing[0].value)} ${existing[0].unit || ""}) cannot be changed.`.replace(" )", ")"), 409);
    if (existing[0]) {
      await prisma.$executeRawUnsafe("UPDATE performance_kpi_actuals SET value = ?, unit = ?, note = ?, recorded_by_id = ?, updated_at = UTC_TIMESTAMP(3) WHERE id = ?", value, k.unit || null, note, actor.id, existing[0].id);
    } else {
      await prisma.$executeRawUnsafe("INSERT INTO performance_kpi_actuals (id, kpi_id, period, value, unit, note, locked, recorded_by_id, recorded_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))", randomUUID(), id, period, value, k.unit || null, note, actor.id);
    }
    await AuditService.log({ userId: actor.id, action: existing[0] ? "UPDATE" : "CREATE", entityType: "PerformanceKpiActual", entityId: `${id}:${period}`, oldValues: existing[0] ? { value: Number(existing[0].value), unit: existing[0].unit } : null, newValues: { period, value, unit: k.unit || null } });
    return PerformanceKpiRegistryService.series(id, { quarter: `${period.slice(0, 4)}-Q${Math.floor((Number(period.slice(5)) - 1) / 3) + 1}` });
  }

  /** Close a month: its actual becomes read-only history. */
  static async closePeriod(id: string, input: any, actor: any) {
    const k = await prisma.kPI.findUnique({ where: { id } });
    if (!k) throw new KpiError("KPI not found.", 404);
    await PerformanceKpiRegistryService.assertGovern(actor, k, "You can close a month only on KPIs you own or govern.");
    const period = String(input?.period || "").trim();
    if (!MONTH_RE.test(period)) throw new KpiError("Choose the month (YYYY-MM) to close.");
    const n = await prisma.$executeRawUnsafe("UPDATE performance_kpi_actuals SET locked = 1, updated_at = UTC_TIMESTAMP(3) WHERE kpi_id = ? AND period = ? AND locked = 0", id, period);
    if (!n) throw new KpiError(`There is no open actual for ${period} to close. Record the actual first, or the month is already closed.`);
    await AuditService.log({ userId: actor.id, action: "LOCK", entityType: "PerformanceKpiActual", entityId: `${id}:${period}`, newValues: { locked: true } });
    return PerformanceKpiRegistryService.series(id, { quarter: `${period.slice(0, 4)}-Q${Math.floor((Number(period.slice(5)) - 1) / 3) + 1}` });
  }

  /**
   * Monthly target vs actual for a quarter (UAT PM-03-008). Each month shows its own milestone target; the quarter total
   * is the sum of the monthly actuals and is compared once with the quarterly target (no double counting).
   */
  static async series(id: string, opts: { quarter?: string } = {}) {
    const k = await prisma.kPI.findUnique({ where: { id } });
    if (!k) throw new KpiError("KPI not found.", 404);
    const md = metaOf(k);
    let q = String(opts.quarter || "").toUpperCase();
    if (!/^\d{4}-Q[1-4]$/.test(q)) {
      const mp = String(md.measurementPeriod || "");
      const m = /^(\d{4})-?(Q[1-4])$/.exec(mp);
      q = m ? `${m[1]}-${m[2]}` : `${new Date().getUTCFullYear()}-Q${Math.floor(new Date().getUTCMonth() / 3) + 1}`;
    }
    const year = Number(q.slice(0, 4)), qn = Number(q.slice(-1));
    const months = [0, 1, 2].map((i) => `${year}-${String((qn - 1) * 3 + i + 1).padStart(2, "0")}`);
    const rows = await prisma.$queryRawUnsafe<any[]>(`SELECT * FROM performance_kpi_actuals WHERE kpi_id = ? AND period IN (?, ?, ?) ORDER BY period`, id, ...months);
    const targets = md.monthlyTargets || {};
    // Same achievement as the scorecards and KPI evaluation: MAX Actual/Target, MIN Target/Actual, capped by the
    // achievementCapPct policy in force for the quarter (it used to stop at 100%, so 110% showed as 100%).
    const qEnd = `${year}-${String(qn * 3).padStart(2, "0")}-28`;
    const capNow = achievementCapFor(qEnd);
    const score = (actual, target) => {
      if (target == null || actual == null) return null;
      const c = computeAchievement({ direction: k.isReverseKpi ? "MIN" : "MAX", target, actual, capPct: capNow });
      return c.achievement == null ? null : round2(Number(c.achievement.toFixed(10)));
    };
    const list = months.map((m) => {
      const r = rows.find((x) => x.period === m);
      // No monthly targets set: each month is measured against the KPI target, the same one the quarter row uses.
      const target = targets[m] != null ? Number(targets[m]) : (!Object.keys(targets).length && k.targetValue != null ? Number(k.targetValue) : null);
      const actual = r ? Number(r.value) : null;
      // UAT PM-03-006: a month keeps the value and unit it was recorded in. Only for the quarter total is it expressed in the
      // KPI's current unit, and only when the units convert (days <-> hours); otherwise it is left out and flagged.
      const ru = r ? r.unit : k.unit || null;
      const f = actual != null && ru && k.unit && ru !== k.unit ? (CONVERSIONS[ru] || {})[k.unit] : 1;
      const inKpiUnit = actual == null ? null : f == null ? null : round2(actual * f);
      return { period: m, target, actual, unit: ru, locked: r ? !!Number(r.locked) : false, actualInKpiUnit: inKpiUnit, notComparable: actual != null && inKpiUnit == null, achievement: score(inKpiUnit, target) };
    });
    const recorded = list.filter((x) => x.actualInKpiUnit != null).map((x) => ({ ...x, actual: x.actualInKpiUnit }));
    const quarterTarget = k.targetValue == null ? null : Number(k.targetValue);
    // Absolute KPIs (counts, currency, hours...) add up over the quarter; a percentage is a rate, so it is the
    // average of the recorded months (summing 80%, 90% and 100% to 270% is meaningless).
    const isRate = /^(percent|percentage|%|ratio|rate|score)$/i.test(String(k.unit || ""));
    const quarterActual = recorded.length ? round2(recorded.reduce((a, x) => a + x.actual, 0) / (isRate ? recorded.length : 1)) : null;
    return { kpiId: id, code: k.code, name: k.name, unit: k.unit || null, targetType: targetTypeOf(k), quarter: q, months: list, quarterTarget, quarterActual, quarterAchievement: score(quarterActual, quarterTarget) };
  }

  /** The person who created or owns a KPI takes it back from the approver's queue to Draft (so it can be edited or deleted). */
  static async withdraw(id: string, note: any, actor: any, isAdmin: boolean) {
    const cur = await prisma.kPI.findUnique({ where: { id } });
    if (!cur) throw new KpiError("KPI not found.", 404);
    if (cur.approvalStatus !== "pending_approval") throw new KpiError("Only a KPI that is waiting for approval can be withdrawn.", 409);
    if (!isAdmin && cur.createdById !== actor.id && cur.ownerId !== actor.id) throw new KpiError("Only the person who created or owns this KPI can withdraw it.", 403);
    const n = txt(note, 1000, "Note");
    const row = await prisma.kPI.update({ where: { id }, data: { approvalStatus: "draft", reviewNote: n } });
    await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceKpi", entityId: id, oldValues: { status: "pending_approval" }, newValues: { status: "draft", note: n, event: "withdrawn" } });
    return row;
  }

  static async transition(id: string, to: string, note: any, actor: any, isAdmin: boolean) {
    const cur = await prisma.kPI.findUnique({ where: { id } });
    if (!cur) throw new KpiError("KPI not found.", 404);
    const label = (st: string) => (APPROVAL_LABELS[st] || String(st).replace(/_/g, " ")).toLowerCase();
    if (!(TRANSITIONS[cur.approvalStatus] || []).includes(to)) {
      const st = cur.approvalStatus;
      const msg = st === to || (to === "approved" && st === "approved") ? `This KPI is already ${label(to === "rejected" ? "rejected" : to)}.`
        : st === "draft" ? "This KPI is still a draft. Submit it first."
        : st === "pending_approval" && to === "retired" ? "This KPI is waiting for approval. Approve or return it first."
        : st === "pending_approval" ? "This KPI is already waiting for approval."
        : st === "approved" && to === "rejected" ? "This KPI is already approved and cannot be returned."
        : st === "approved" && to === "pending_approval" ? "This KPI is already approved."
        : st === "rejected" && (to === "approved" || to === "retired") ? "This KPI was returned. Submit it again before approving it."
        : st === "retired" ? "This KPI is retired. Reinstate it first."
        : `This KPI is ${label(st)}, so that step is not available.`;
      throw new KpiError(msg, 409);
    }
    const a = await perfActor(actor);
    if (to === "approved" && cur.approvalStatus === "pending_approval" || to === "rejected") {
      if (!perfCan(actor, "kpi", "manage") && metaOf(cur).approverId !== actor.id) throw new KpiError("Only the approver named on this KPI, or a KPI manager, can approve or return it.", 403);
      const rule = approverRule(a, cur);
      if (!rule.ok) throw new KpiError(rule.reason, 403);
    } else {
      await PerformanceKpiRegistryService.assertGovern(actor, cur, to === "pending_approval" ? "You can submit only KPIs you own or govern." : to === "retired" ? "You can retire only KPIs you own or govern." : "You can reinstate only KPIs you own or govern.");
    }
    const n = txt(note, 1000, "Note");
    const data: any = { approvalStatus: to, reviewNote: n };
    if (to === "pending_approval") {
      // UAT PM-03-007: owner, measurement period and unit are required before a KPI can be published.
      const missing = [!cur.ownerId && "an owner", !cur.unit && "a unit of measure", !cur.frequency && "a frequency", !cur.updateMethod && "an update method", !cur.catalogDescription && "a definition"].filter(Boolean);
      if (missing.length) throw new KpiError(`Give the KPI ${missing.length > 1 ? missing.slice(0, -1).join(", ") + " and " + missing[missing.length - 1] : missing[0]} before submitting it.`);
      const zero = PerformanceKpiRegistryService.zeroTargetProblem(cur);
      if (zero) throw new KpiError(zero);
    }
    if (to === "approved") {
      Object.assign(data, { isActive: !metaOf(cur).deactivated, approvedById: actor.id, approvedAt: new Date() });
    }
    if (to === "rejected" && !n) throw new KpiError("Say what needs to change.");
    if (to === "retired") {
      if (!n) throw new KpiError("Say why the KPI is being retired.");
      const open = await prisma.performanceGoal.count({ where: { kpiId: id, status: { notIn: ["completed", "cancelled"] } } });
      if (open) throw new KpiError(`${open} active goal${open === 1 ? " uses" : "s use"} this KPI. Complete or re-point ${open === 1 ? "it" : "them"} first.`);
      Object.assign(data, { isActive: false });
    }
    const row = await prisma.kPI.update({ where: { id }, data });
    await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceKpi", entityId: id, oldValues: { status: cur.approvalStatus }, newValues: { status: to, note: n, event: cur.approvalStatus === "retired" && to === "approved" ? "reinstated" : to } });
    return row;
  }
}
