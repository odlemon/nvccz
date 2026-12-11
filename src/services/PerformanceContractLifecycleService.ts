// @ts-nocheck
import { assertKpiAssignable } from "./PerformanceKpiConfigService";
import { saveGoalTemplateFields, loadGoalTemplateFields } from "./scorecardTemplateFields";
import { parsePeriodKey } from "./scorecardScore";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { contractWhere, type PerfActor } from "./PerformanceScope";
import { computeGoalProgress, resolveStoredGoalActual, resolveTargetOperator, dateToEpochDay, percentVarianceForStorage, normaliseVarianceUnit, normaliseVarianceSide } from "./performanceScorecardSupport";
import { normaliseTaskStage } from "./TaskCollaborationService";
import { PerformanceGoalService } from "./PerformanceGoalService";
import { parseContributionWeightPercentFromActivities } from "./performanceGoalRollupUtils";

class ContractError extends Error {
  statusCode: number;
  constructor(m: string, s = 400) {
    super(m);
    this.statusCode = s;
  }
}
export { ContractError };
const USER_SELECT = { id: true, firstName: true, lastName: true, email: true, userDepartment: true, jobTitle: true, role: { select: { name: true } } } as const;
const nameOf = (u) => (u ? [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email : null);

/** The people who must sign this contract, in the order they appear on the paper. */
function requiredSigners(c) {
  const reviewerApprover = c.reviewerUserId && c.reviewerUserId === c.approverUserId;
  return [
    c.subjectUserId ? { role: "employee", userId: c.subjectUserId } : null,
    reviewerApprover ? { role: "rev_approver", userId: c.reviewerUserId } : null,
    !reviewerApprover && c.reviewerUserId ? { role: "reviewer", userId: c.reviewerUserId } : null,
    !reviewerApprover && c.approverUserId ? { role: "approver", userId: c.approverUserId } : null
  ].filter(Boolean);
}
const weightPct = (goals) => {
  // Strategy objectives (company goals without a matrix section) are not matrix rows: their pillar weight is not contract weight.
  const sum = goals.filter((g) => !(g.type === "company" && !g.scorecardSection)).reduce((a, g) => a + Number(g.scorecardWeight || 0), 0);
  return Math.round((sum <= 1.0001 ? sum * 100 : sum) * 100) / 100;
};

/** UAT PM-03-002: Publish makes the current version ACTIVE (version, user and time are kept in metadata); signatures are recorded separately. */
const publishedVersion = (c) => !!(c && c.metadata && typeof c.metadata === "object" && c.metadata.publishedVersionNo === c.versionNo && c.status !== "CLOSED");
function readiness(c, goals, sigs) {
  if (c.status === "CLOSED") return "closed";
  const w = weightPct(goals);
  if (!goals.length || Math.abs(w - 100) > 0.01) return "draft";
  if (publishedVersion(c)) return "approved";
  const need = requiredSigners(c);
  const signed = need.filter((n) => sigs.some((s) => s.role === n.role && s.userId === n.userId && s.versionNo === c.versionNo));
  if (!need.length || signed.length < need.length) return "in_review";
  return "approved";
}

/** True when every required signatory has signed the contract's current version (a published scorecard). */
export async function currentVersionSigned(c) {
  if (publishedVersion(c)) return true;
  const need = requiredSigners(c);
  if (!need.length) return false;
  const sigs = await prisma.performanceContractSignature.findMany({ where: { contractId: c.id, versionNo: c.versionNo } });
  return need.every((n) => sigs.some((s) => s.role === n.role && s.userId === n.userId));
}
const totalText = (w) => `${(Math.round(w * 100) / 100).toFixed(2)}%`;
/** UAT PM-03-002..005: publication needs objectives weighted to exactly 100%; the message names the current total. */
function assertHundred(goals, verb) {
  const w = weightPct(goals);
  if (!goals.length) throw new ContractError(`Add weighted objectives before ${verb}.`);
  if (Math.abs(w - 100) > 0.01) throw new ContractError(`Objective weights must total exactly 100.00% before ${verb}. Current total: ${totalText(w)}${w > 100 ? " (over by " + totalText(w - 100) + ")" : " (short by " + totalText(100 - w) + ")"}.`);
}
const snapGoals = (goals) => goals.map((g) => ({ ...g, scorecardWeight: g.scorecardWeight == null ? null : Number(g.scorecardWeight), targetValue: g.targetValue == null ? null : Number(g.targetValue) }));
const SNAP_SELECT = { id: true, title: true, scorecardPillar: true, scorecardWeight: true, targetValue: true, targetUnit: true };

/**
 * UAT PM-08-001: an ACTIVE (fully signed) scorecard becomes TRACKING once tracking data arrives after signing - a recorded
 * actual / check-in on one of its objectives, or a completed linked task. Returns contractId -> first evidence.
 */
async function trackingEvidence(contracts) {
  const out = new Map();
  const active = contracts.filter((c) => c.status === "ACTIVE" && c.metadata && (c.metadata.publishedAt || c.metadata.fullySignedAt));
  if (!active.length) return out;
  const goals = await prisma.performanceGoal.findMany({ where: { performanceContractId: { in: active.map((c) => c.id) } }, select: { id: true, performanceContractId: true } });
  if (!goals.length) return out;
  const byGoal = new Map(goals.map((g) => [g.id, g.performanceContractId]));
  const [events, tasks] = await Promise.all([
    prisma.performanceGoalProgressEvent.findMany({ where: { goalId: { in: goals.map((g) => g.id) } }, select: { goalId: true, createdAt: true, source: true, createdById: true }, orderBy: { createdAt: "asc" } }),
    prisma.task.findMany({ where: { goalId: { in: goals.map((g) => g.id) }, isTrashed: false, stage: "completed" }, select: { id: true, goalId: true, updatedAt: true, taskMetadata: true } })
  ]);
  for (const c of active) {
    const since = new Date(c.metadata.publishedAt || c.metadata.fullySignedAt).getTime();
    const ev = events.find((e) => byGoal.get(e.goalId) === c.id && +new Date(e.createdAt) >= since);
    const tk = tasks.filter((t) => byGoal.get(t.goalId) === c.id).map((t) => ({ t, at: +new Date((t.taskMetadata && t.taskMetadata.completedAt) || t.updatedAt) })).filter((x) => x.at >= since).sort((a, b) => a.at - b.at)[0];
    if (!ev && !tk) continue;
    const first = ev && (!tk || +new Date(ev.createdAt) <= tk.at) ? { at: new Date(ev.createdAt).toISOString(), trigger: "actual recorded (" + ev.source + ")", actorId: ev.createdById } : { at: new Date(tk.at).toISOString(), trigger: "linked task completed", actorId: null };
    out.set(c.id, { ...first, hasActual: !!ev, hasTask: !!tk });
  }
  return out;
}
const lifecycleOf = (c, state, tracking) => (c.status === "CLOSED" ? "CLOSED" : c.status === "LOCKED" ? "LOCKED" : state === "approved" ? (tracking ? "TRACKING" : "ACTIVE") : c.status === "IN_REVIEW" ? "IN_REVIEW" : "DRAFT");

/** An amendment changes what is being approved, so it waits until the scorecard's approval is decided. */
async function assertNoScorecardAwaitingApproval(c: any) {
  const type = String(c.contractType || "").toUpperCase();
  const keys: string[] = [];
  if (c.subjectUserId) keys.push(`EMP:${c.subjectUserId}`);
  else if (c.departmentName) keys.push(`DEPT:${c.departmentName}`);
  if (type === "CEO") keys.push("CEO");
  if (type === "BOARD") keys.push("BOARD");
  if (!keys.length) return;
  const rows: any[] = await prisma.$queryRawUnsafe(`SELECT period_label FROM perf_scorecard_records WHERE status='SUBMITTED' AND scorecard_key IN (${keys.map(() => "?").join(",")})`, ...keys);
  const hit = rows.map((r) => parsePeriodKey(r.period_label)).find((p) => p && p.start <= new Date(c.periodEnd) && p.end >= new Date(c.periodStart));
  if (hit) throw new ContractError(`The ${hit.label} scorecard for this contract is waiting for approval. Amend the contract after it has been approved or returned.`, 409);
}

export class PerformanceContractLifecycleService {
  static async registry(actor?: PerfActor) {
    const contracts = await prisma.performanceContract.findMany({ where: actor ? await contractWhere(actor) : {}, orderBy: { createdAt: "desc" } });
    if (!contracts.length) return [];
    const ids = contracts.map((c) => c.id);
    const [goals, sigs] = await Promise.all([
      prisma.performanceGoal.findMany({ where: { performanceContractId: { in: ids } }, select: { id: true, performanceContractId: true, scorecardWeight: true, type: true, scorecardSection: true, lastCheckDate: true, status: true } }),
      prisma.performanceContractSignature.findMany({ where: { contractId: { in: ids } } })
    ]);
    const uids = [...new Set(contracts.flatMap((c) => [c.subjectUserId, c.reviewerUserId, c.approverUserId]).filter(Boolean))];
    const users = uids.length ? await prisma.user.findMany({ where: { id: { in: uids } }, select: USER_SELECT }) : [];
    const um = new Map(users.map((u) => [u.id, u]));
    const now = Date.now();
    const tracking = await trackingEvidence(contracts);
    return contracts.map((c) => {
      const mine = goals.filter((g) => g.performanceContractId === c.id);
      const cs = sigs.filter((s) => s.contractId === c.id);
      const need = requiredSigners(c);
      const withEvidence = mine.filter((g) => g.lastCheckDate).length;
      const state = readiness(c, mine, cs);
      return {
        ...c,
        subjectName: nameOf(um.get(c.subjectUserId)), reviewerName: nameOf(um.get(c.reviewerUserId)), approverName: nameOf(um.get(c.approverUserId)),
        departmentName: c.departmentName || (um.get(c.subjectUserId) || {}).userDepartment || null,
        goalCount: mine.length, weightTotal: weightPct(mine),
        evidenceCoverage: mine.length ? Math.round((withEvidence / mine.length) * 1000) / 10 : null,
        state, lifecycleStatus: lifecycleOf(c, state, tracking.get(c.id)), signaturesNeeded: need.length, signaturesGiven: need.filter((n) => cs.some((s) => s.role === n.role && s.userId === n.userId && s.versionNo === c.versionNo)).length,
        overdue: c.status !== "CLOSED" && +new Date(c.periodEnd) < now
      };
    });
  }

  static async detail(id: string) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    const [goals, sigs, events] = await Promise.all([
      prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: { id: true, title: true, description: true, type: true, strategyId: true, formulaType: true, activities: true, parentGoalId: true, scorecardPillar: true, scorecardWeight: true, scorecardSection: true, measureName: true, targetValue: true, preciseTargetValue: true, currentValue: true, preciseCurrentValue: true, isReverseKpi: true, targetOperator: true, targetUnit: true, allowableVariance: true, allowableVarianceUnit: true, allowableVarianceSide: true, isPendingApproval: true, progressPercentage: true, lastCheckDate: true, status: true, kpiId: true, kpi: { select: { name: true } } }, orderBy: { displayOrder: "asc" } }),
      prisma.performanceContractSignature.findMany({ where: { contractId: id }, orderBy: { signedAt: "asc" } }),
      prisma.performanceContractEvent.findMany({ where: { contractId: id }, orderBy: { createdAt: "desc" } })
    ]);
    const uids = [...new Set([c.subjectUserId, c.reviewerUserId, c.approverUserId, ...sigs.map((s) => s.userId), ...events.map((e) => e.actorId)].filter(Boolean))];
    const users = uids.length ? await prisma.user.findMany({ where: { id: { in: uids } }, select: USER_SELECT }) : [];
    const nm = new Map(users.map((u) => [u.id, nameOf(u)]));
    const tasks = goals.length ? await prisma.task.findMany({ where: { goalId: { in: goals.map((g) => g.id) }, isTrashed: false, stage: { not: "archived" } }, select: { goalId: true, stage: true, status: true } }) : [];
    const tplFields = await loadGoalTemplateFields(goals.map((g) => g.id));
    const tasksByGoal = new Map<string, any[]>();
    for (const task of tasks) {
      if (!task.goalId) continue;
      const list = tasksByGoal.get(task.goalId) || [];
      list.push(task);
      tasksByGoal.set(task.goalId, list);
    }
    const need = requiredSigners(c).map((n) => ({ ...n, name: nm.get(n.userId) || null, signed: sigs.find((s) => s.role === n.role && s.userId === n.userId && s.versionNo === c.versionNo) || null }));
    // UAT PM-08-001: the ACTIVE -> TRACKING transition is written to the history once, as a system action.
    const tracking = (await trackingEvidence([c])).get(c.id) || null;
    if (tracking && readiness(c, goals, sigs) === "approved" && !events.some((e) => e.event === "tracking_started")) {
      const ev = await prisma.performanceContractEvent.create({ data: { contractId: id, event: "tracking_started", note: "System: tracking began - " + tracking.trigger + " at " + tracking.at, actorId: tracking.actorId || null } });
      events.unshift(ev);
      await AuditService.log({ userId: tracking.actorId || null, action: "STATUS", entityType: "PerformanceContract", entityId: id, oldValues: { lifecycleStatus: "ACTIVE" }, newValues: { lifecycleStatus: "TRACKING", trigger: tracking.trigger, at: tracking.at, system: true } }).catch(() => undefined);
    }
    return {
      ...c,
      subjectName: nm.get(c.subjectUserId) || null,
      subjectUser: users.find((u) => u.id === c.subjectUserId) || null,
      reviewerName: nm.get(c.reviewerUserId) || null,
      approverName: nm.get(c.approverUserId) || null,
      state: readiness(c, goals, sigs), weightTotal: weightPct(goals),
      // Scorecard lifecycle for UAT PM-03: DRAFT until out for signature, ACTIVE once the current version is fully signed.
      lifecycleStatus: lifecycleOf(c, readiness(c, goals, sigs), tracking),
      tracking,
      versions: Array.isArray(c.metadata?.versions) ? c.metadata.versions : [],
      goals: goals.map((g) => {
        const goalTasks = tasksByGoal.get(g.id) || [];
        const taskBased = String(g.formulaType || "").toUpperCase() === "TASK_COMPLETION" || Boolean(g.activities && typeof g.activities === "object" && !Array.isArray(g.activities) && g.activities.taskBasedProgress === true);
        const targetValue = Number(g.preciseTargetValue ?? g.targetValue ?? 0);
        const actualValue = taskBased
          ? goalTasks.filter((task) => normaliseTaskStage(task.stage) === "completed").length
          : resolveStoredGoalActual(g).value;
        const effectiveTarget = taskBased ? goalTasks.length : targetValue;
        const progress = g.isPendingApproval || effectiveTarget <= 0
          ? null
          : computeGoalProgress({ actualValue, targetValue: effectiveTarget, isReverseKpi: g.isReverseKpi, stretchScoringEnabled: c.stretchScoringEnabled, asOf: g.endDate ?? c.periodEnd }).progressPct;
        return {
          ...g,
          scorecardWeight: g.scorecardWeight == null ? null : Number(g.scorecardWeight),
          targetValue: g.targetValue == null ? null : Number(g.targetValue),
          progressPercentage: progress == null ? null : Number(progress),
          taskBased,
          taskCount: goalTasks.length,
          completedTaskCount: goalTasks.filter((task) => normaliseTaskStage(task.stage) === "completed").length,
          kpiName: g.kpi ? g.kpi.name : null,
          ...(tplFields.get(g.id) || { subProgrammeOutput: null, ownerTag: null, strategicInitiatives: null, evidenceOfResults: null })
        };
      }),
      signers: need, signatures: sigs.map((s) => ({ ...s, name: nm.get(s.userId) || null, current: s.versionNo === c.versionNo })),
      events: events.map((e) => ({ ...e, actorName: e.actorId ? nm.get(e.actorId) || null : null }))
    };
  }

  private static async event(contractId, event, note, actorId) {
    await prisma.performanceContractEvent.create({ data: { contractId, event, note: note || null, actorId: actorId || null } });
  }

  /** Amend the terms. Every amendment is a new version and needs everyone's signature again. */
  static async amend(id: string, input: any, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    if (c.status === "CLOSED") throw new ContractError("A closed contract cannot be amended.");
    await assertNoScorecardAwaitingApproval(c);
    const reason = String(input.reason || "").trim();
    if (!reason) throw new ContractError("Say why the contract is being amended.");
    const data: any = {};
    if (input.title !== undefined) { const t = String(input.title).trim(); if (!t) throw new ContractError("Title cannot be empty."); data.title = t.slice(0, 255); }
    if (input.reviewerUserId !== undefined) data.reviewerUserId = input.reviewerUserId || null;
    if (input.approverUserId !== undefined) data.approverUserId = input.approverUserId || null;
    if (input.stretchScoringEnabled !== undefined) data.stretchScoringEnabled = !!input.stretchScoringEnabled;
    if (input.metadata !== undefined) {
      if (!input.metadata || typeof input.metadata !== "object" || Array.isArray(input.metadata)) throw new ContractError("Contract details must be an object.");
      data.metadata = { ...((c.metadata && typeof c.metadata === "object" && !Array.isArray(c.metadata)) ? c.metadata : {}), ...input.metadata };
    }
    for (const k of ["reviewerUserId", "approverUserId"]) if (data[k] && !(await prisma.user.findUnique({ where: { id: data[k] }, select: { id: true } }))) throw new ContractError("A chosen signatory does not exist.");
    if (input.periodEnd !== undefined) { const d = new Date(input.periodEnd); if (Number.isNaN(+d) || d <= new Date(c.periodStart)) throw new ContractError("The period end must be after the start."); data.periodEnd = d; }
    if (reason.length < 10) throw new ContractError("Give a reason for the amendment (at least 10 characters).");
    // UAT PM-03-009: an amendment opens a new version; the version it replaces is kept intact as a snapshot.
    const priorGoals = await prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: SNAP_SELECT, orderBy: { displayOrder: "asc" } });
    const baseMeta: any = data.metadata || ((c.metadata && typeof c.metadata === "object" && !Array.isArray(c.metadata)) ? c.metadata : {});
    const versions = Array.isArray(baseMeta.versions) ? baseMeta.versions.slice() : [];
    if (!versions.some((v) => v.versionNo === (c.versionNo || 1))) {
      versions.push({ versionNo: c.versionNo || 1, status: c.status, signedVersion: await currentVersionSigned(c), effectiveFrom: baseMeta.publishedAt || baseMeta.fullySignedAt || null, publishedById: baseMeta.publishedById || baseMeta.fullySignedById || null, weightTotal: weightPct(priorGoals), objectives: snapGoals(priorGoals) });
    }
    data.metadata = { ...baseMeta, versions, amendment: { fromVersion: c.versionNo || 1, toVersion: (c.versionNo || 1) + 1, reason, startedById: actor.id, startedAt: new Date().toISOString() } };
    const row = await prisma.performanceContract.update({ where: { id }, data: { ...data, status: c.status === "IN_REVIEW" ? "ACTIVE" : c.status, versionNo: (c.versionNo || 1) + 1 } });
    await PerformanceContractLifecycleService.event(id, "amended", `Amended to v1.${Math.max(0, (row.versionNo || 1) - 1)} (working draft Draft 1 of v1.${Math.max(0, (row.versionNo || 1) - 1)}): ${reason}`, actor.id);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceContract", entityId: id, oldValues: c, newValues: row });
    return PerformanceContractLifecycleService.detail(id);
  }

  /** Save contract objectives and their weights as one validated, atomic change. */
  static async saveObjectives(id: string, input: any, actor: any) {
    const contract = await prisma.performanceContract.findUnique({ where: { id } });
    if (!contract) throw new ContractError("Contract not found.", 404);
    if (contract.status === "CLOSED") throw new ContractError("A closed contract cannot be changed.");
    // UAT PM-03-009: a published (fully signed) or in-review scorecard is not edited in place.
    if (contract.status === "IN_REVIEW") throw new ContractError("This scorecard is out for signature. Start an amendment to change its objectives or weights.", 409);
    if (await currentVersionSigned(contract)) throw new ContractError("This scorecard is published. Start a controlled amendment (with a reason) to change its objectives or weights.", 409);
    const items = Array.isArray(input?.objectives) ? input.objectives : null;
    if (!items || items.length < 1 || items.length > 50) throw new ContractError("Add between 1 and 50 objectives.");
    // Rows created on the contract form keep the target as free text ("100"), with no unit and sometimes no number. Saving the
    // matrix again (a weight change, say) must not refuse them for something the form never asked for.
    const stored = await prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: { id: true, targetValue: true, targetUnit: true, kpiId: true } });
    const storedById = new Map(stored.map((g: any) => [g.id, g]));
    const normalized = items.map((item: any, index: number) => {
      const prior: any = item?.id ? storedById.get(String(item.id)) : null;
      const title = String(item?.title || "").trim();
      const rawWeight = item?.scorecardWeight;
      if (rawWeight === undefined || rawWeight === null || String(rawWeight).trim() === "") throw new ContractError(`Objective ${index + 1} needs a weight. A blank weight is not allowed.`);
      const weight = Number(rawWeight);
      if (Number.isFinite(weight) && weight < 0) throw new ContractError(`Objective ${index + 1} has a negative weight (${weight}%). Weights must be positive.`);
      if (Number.isFinite(weight) && weight === 0) throw new ContractError(`Objective ${index + 1} has a 0% weight. A zero-weight objective is not allowed on a scorecard: remove it or give it a positive weight.`);
      // Target rule: ">=" (at least), "<=" (at most) or "=" (exactly); a date target is "by this date" (at most). Zero is a real target
      // for "at most" and "exactly" rows (e.g. zero audit queries); "at least" needs more than zero.
      const isDate = String(item?.targetType || "").toLowerCase() === "date";
      const targetOperator = isDate ? "<=" : resolveTargetOperator({ targetOperator: item?.targetOperator, isReverseKpi: item?.isReverseKpi });
      let targetValue = Number(item?.targetValue);
      let targetUnit = String(item?.targetUnit || "").trim();
      let targetDate: string | null = null;
      if (!title) throw new ContractError(`Objective ${index + 1} needs a title.`);
      if (!Number.isFinite(weight) || weight <= 0 || weight > 100) throw new ContractError(`Objective ${index + 1} needs a weight between 0 and 100.`);
      if (isDate) {
        const day = dateToEpochDay(item?.targetDate);
        if (day === null || !/^\d{4}-\d{2}-\d{2}/.test(String(item?.targetDate))) throw new ContractError(`Objective ${index + 1} needs a target date (YYYY-MM-DD).`);
        targetDate = String(item.targetDate).slice(0, 10);
        targetValue = day;
        targetUnit = targetUnit || "date";
      } else if (prior && prior.targetValue == null && !Number(item?.targetValue)) {
        targetValue = null as any;
      } else if (!Number.isFinite(targetValue) || (targetOperator === ">=" ? targetValue <= 0 : targetValue < 0)) {
        throw new ContractError(targetOperator === ">=" ? `Objective ${index + 1} needs a target greater than zero.` : `Objective ${index + 1} needs a target of zero or more.`);
      }
      if (!targetUnit && !(prior && !prior.targetUnit)) throw new ContractError(`Objective ${index + 1} needs a target unit.`);
      // Allowable variance: a percent of the target (10 or 0.1 means 10%) or an absolute amount in the unit; optionally one side only.
      const varianceUnit = isDate ? "absolute" : normaliseVarianceUnit(item?.allowableVarianceUnit);
      const varianceSide = normaliseVarianceSide(item?.allowableVarianceSide);
      let allowableVariance: number | undefined;
      if (item?.allowableVariance !== undefined && item?.allowableVariance !== null && String(item.allowableVariance).trim() !== "") {
        const raw = Number(item.allowableVariance);
        if (!Number.isFinite(raw) || raw < 0) throw new ContractError(`Objective ${index + 1} has an invalid allowable variance.`);
        allowableVariance = varianceUnit === "absolute" ? raw : percentVarianceForStorage(raw);
        if (allowableVariance > 999) throw new ContractError(`Objective ${index + 1} has an allowable variance that is too large.`);
      }
      return { ...item, title: title.slice(0, 255), scorecardWeight: weight, targetValue, targetUnit, targetOperator, targetDate, targetType: isDate ? "date" : "number", allowableVariance, allowableVarianceUnit: varianceUnit, allowableVarianceSide: varianceSide, displayOrder: index };
    });
    const totalWeight = normalized.reduce((sum: number, item: any) => sum + item.scorecardWeight, 0);
    // UAT PM-03-004: an individual or department draft may be saved above 100% so the total can be shown and corrected
    // (publication still needs exactly 100%); CEO and Board matrices keep the hard cap.
    if (totalWeight > 100.01 && ["CEO", "BOARD"].includes(String(contract.contractType || "").toUpperCase())) throw new ContractError(`Objective weights total ${totalText(totalWeight)}, which exceeds 100%. Reduce the weights before saving.`);
    // Drafts may be saved below 100%; publication (request signatures / sign) requires exactly 100%.

    const type = String(contract.contractType || "").toUpperCase();
    const goalType = type === "EMPLOYEE" ? "individual" : type === "DEPARTMENT" ? "department" : "company";
    if (goalType === "company" && normalized.some((item: any) => !String(item.kpiId || "").trim())) {
      throw new ContractError("CEO and Board objectives must each link to a KPI.");
    }
    const pillarIds: Record<string, string> = {
      "Financial": "bsc_financial",
      "Customer & Market": "bsc_customer_market",
      "Stakeholder & Client": "bsc_customer_market",
      "Internal Operations": "bsc_internal_operations",
      "Internal Process": "bsc_internal_operations",
      "Learning, Growth & HR": "bsc_learning_growth_hr",
      "Learning & Growth": "bsc_learning_growth_hr"
    };
    for (const item of normalized) {
      const pillar = String(item.scorecardPillar || "");
      if (!pillarIds[pillar]) throw new ContractError(`Objective “${item.title}” needs a valid scorecard perspective.`);
      // a deactivated KPI cannot be newly assigned; a contract that already uses it keeps it
      if (item.kpiId && !stored.some((g: any) => g.kpiId === String(item.kpiId))) await assertKpiAssignable(String(item.kpiId), (m) => new ContractError(m));
      if (goalType === "company") {
        const kpi = await prisma.kPI.findUnique({ where: { id: String(item.kpiId) }, select: { id: true, isReverseKpi: true } });
        if (!kpi) throw new ContractError(`Objective “${item.title}” is linked to a KPI that no longer exists.`);
        item.isReverseKpi = Boolean(kpi.isReverseKpi);
      }
    }

    const parentIds = [...new Set(normalized.map((item: any) => String(item.parentGoalId || "").trim()).filter(Boolean))];
    const parents = parentIds.length ? await prisma.performanceGoal.findMany({
      where: { id: { in: parentIds } },
      select: { id: true, type: true, kpiId: true, isReverseKpi: true, performanceContract: { select: { contractType: true, periodStart: true, periodEnd: true } } }
    }) : [];
    const parentById = new Map(parents.map((goal: any) => [goal.id, goal]));
    for (const item of normalized) {
      const parentId = String(item.parentGoalId || "").trim();
      if (!parentId) continue;
      const parent: any = parentById.get(parentId);
      if (!parent) throw new ContractError(`Objective “${item.title}” is linked to a parent objective that no longer exists.`);
      const parentContractType = String(parent.performanceContract?.contractType || "").toUpperCase();
      const validParent = (type === "CEO" && parentContractType === "BOARD") ||
        (type === "DEPARTMENT" && parentContractType === "CEO") ||
        (type === "EMPLOYEE" && parentContractType === "DEPARTMENT");
      if (!validParent || +new Date(parent.performanceContract?.periodStart) !== +new Date(contract.periodStart) || +new Date(parent.performanceContract?.periodEnd) !== +new Date(contract.periodEnd)) {
        throw new ContractError(`Objective “${item.title}” must link to the next-level parent contract for the same year.`);
      }
      if (type === "CEO" && item.kpiId && parent.kpiId !== item.kpiId) throw new ContractError(`Objective “${item.title}” must use the same KPI as its Board parent.`);
      item.isReverseKpi = Boolean(item.isReverseKpi ?? parent.isReverseKpi);
    }

    const detailRows = await prisma.$transaction(async (tx: any) => {
      const existing = await tx.performanceGoal.findMany({ where: { performanceContractId: id }, select: { id: true, createdById: true, targetValue: true, targetUnit: true, targetOperator: true, activities: true, parentGoalId: true, type: true, scorecardSection: true } });
      const byId = new Map(existing.map((row: any) => [row.id, row]));
      const submittedIds = normalized.map((item: any) => String(item.id || "")).filter(Boolean);
      if (submittedIds.some((goalId: string) => !byId.has(goalId))) throw new ContractError("An objective does not belong to this contract.");
      // Strategy objectives (company goals with no matrix section) sit on the CEO contract for traceability; they are not
      // matrix rows, so saving the matrix leaves them alone instead of refusing to save.
      const omitted = existing.filter((row: any) => !submittedIds.includes(row.id) && !(row.type === "company" && !row.scorecardSection));
      for (const row of omitted) {
        const [events, tasks, children] = await Promise.all([
          tx.performanceGoalProgressEvent.count({ where: { goalId: row.id } }),
          tx.task.count({ where: { goalId: row.id } }),
          tx.performanceGoal.count({ where: { parentGoalId: row.id } })
        ]);
        if (events || tasks || children) throw new ContractError("An objective with progress, linked tasks, or child goals cannot be removed. Keep it on the contract and set its status through the goals workflow.");
      }
      if (omitted.length) await tx.performanceGoal.deleteMany({ where: { id: { in: omitted.map((row: any) => row.id) }, performanceContractId: id } });
      const saved = [];
      for (const item of normalized) {
        const goalId = String(item.id || "");
        const existingGoal = goalId ? byId.get(goalId) : null;
        const taskBased = goalType === "individual" && String(item.formulaType || "").toUpperCase() === "TASK_COMPLETION";
        const data: any = {
          title: item.title,
          description: String(item.description || "").trim() || null,
          type: goalType,
          performanceContractId: id,
          departmentName: goalType === "department" ? contract.departmentName : null,
          assignedToId: goalType === "individual" ? contract.subjectUserId : null,
          scorecardPillar: String(item.scorecardPillar),
          pillarId: pillarIds[String(item.scorecardPillar)],
          scorecardSection: item.scorecardSection ? String(item.scorecardSection) : null,
          measureName: String(item.measureName || "").trim() || null,
          targetValue: item.targetValue,
          preciseTargetValue: item.targetValue,
          targetUnit: item.targetUnit || null,
          scorecardWeight: item.scorecardWeight,
          priority: String(item.priority || "medium").toLowerCase(),
          startDate: contract.periodStart,
          endDate: contract.periodEnd,
          kpiId: goalType === "company" ? String(item.kpiId) : null,
          parentGoalId: item.parentGoalId ? String(item.parentGoalId) : null,
          isReverseKpi: item.isReverseKpi !== undefined && item.isReverseKpi !== null ? Boolean(item.isReverseKpi) : item.targetOperator === "<=",
          targetOperator: item.targetOperator,
          allowableVarianceUnit: item.allowableVarianceUnit,
          allowableVarianceSide: item.allowableVarianceSide,
          displayOrder: item.displayOrder
        };
        if (item.allowableVariance !== undefined) data.allowableVariance = item.allowableVariance;
        {
          const prior = existingGoal?.activities && typeof existingGoal.activities === "object" && !Array.isArray(existingGoal.activities) ? { ...existingGoal.activities } : {};
          if (item.targetType === "date") { prior.targetType = "date"; prior.targetDate = item.targetDate; }
          else if (prior.targetType === "date") { delete prior.targetType; delete prior.targetDate; delete prior.actualDate; }
          // the free-text target is what the screens show: drop it once the structured target has been changed
          if (existingGoal && prior.targetText && (Number(existingGoal.targetValue) !== Number(item.targetValue) || String(existingGoal.targetUnit || "") !== String(item.targetUnit || "") || String(existingGoal.targetOperator || ">=") !== String(item.targetOperator))) delete prior.targetText;
          if (item.targetType === "date" || existingGoal?.activities) data.activities = Object.keys(prior).length ? prior : null;
        }
        if (goalType === "individual") {
          // an integration formula (TURNOVER_RATE, IRR, AUM_TOTAL, ...) set on the row, or already on the goal, is kept; only the task-based flag is toggled here
          const requestedFormula = String(item.formulaType || "").trim().toUpperCase();
          const priorFormula = String(existingGoal?.formulaType || "").trim().toUpperCase();
          data.formulaType = taskBased ? "TASK_COMPLETION" : requestedFormula && requestedFormula !== "TASK_COMPLETION" ? requestedFormula : priorFormula && priorFormula !== "TASK_COMPLETION" ? priorFormula : null;
          const priorActivities = data.activities && typeof data.activities === "object" ? data.activities : (existingGoal?.activities && typeof existingGoal.activities === "object" && !Array.isArray(existingGoal.activities) ? existingGoal.activities : {});
          if (taskBased || Object.prototype.hasOwnProperty.call(priorActivities, "taskBasedProgress")) {
            data.activities = { ...priorActivities, taskBasedProgress: taskBased };
          }
        }
        if (goalType === "department" && String(item.formulaType || "").trim()) data.formulaType = String(item.formulaType).trim().toUpperCase();
        const row = goalId
          ? await tx.performanceGoal.update({ where: { id: goalId }, data })
          : await tx.performanceGoal.create({ data: { ...data, currentValue: 0, preciseCurrentValue: 0, status: "active", stage: "planning", createdById: actor.id } });
        saved.push(row);
      }
      return saved;
    });

    const refreshParents = [...new Set([...detailRows.map((g: any) => g.parentGoalId), ...parentIds].filter(Boolean))];
    for (const parentId of refreshParents) await PerformanceGoalService.updateParentGoalProgress(String(parentId));

    // 7.S3 template fields: owner tag, Strategic Initiatives / Actions, Evidence of results (the evidence requirement).
    await saveGoalTemplateFields(normalized.map((item: any, index: number) => ({
      id: detailRows[index]?.id,
      subProgrammeOutput: item.subProgrammeOutput,
      ownerTag: item.ownerTag,
      strategicInitiatives: item.strategicInitiatives,
      evidenceOfResults: item.evidenceOfResults !== undefined ? item.evidenceOfResults : item.evidenceRequirement
    })));
    const priorEvidence: any = (contract.metadata as any)?.objectiveEvidence || {};
    const evidenceByGoal = Object.fromEntries(normalized.map((item: any, index: number) => [detailRows[index]?.id, item.evidenceRequirement === undefined ? String(priorEvidence[detailRows[index]?.id] || "") : String(item.evidenceRequirement || "").trim()]));
    const metadata = { ...((contract.metadata && typeof contract.metadata === "object" && !Array.isArray(contract.metadata)) ? contract.metadata : {}), objectiveEvidence: evidenceByGoal };
    await prisma.performanceContract.update({ where: { id }, data: { metadata } });
    await PerformanceContractLifecycleService.event(id, "objectives_saved", `${detailRows.length} objectives saved at ${totalText(totalWeight)} combined weight${Math.abs(totalWeight - 100) > 0.01 ? " (draft: publication needs 100%)" : ""}`, actor.id);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceContract", entityId: id, newValues: { objectiveCount: detailRows.length, totalWeight } });
    return PerformanceContractLifecycleService.detail(id);
  }

  /**
   * 7.S3 template fields on one objective: sub-programme output, owner tag (CEO/Board matrix), Strategic Initiatives / Actions and Evidence of
   * results (Director template). Printed on the contract documents only; scoring is unaffected, so no new version is cut.
   */
  static async saveTemplateFields(id: string, goalId: string, body: any, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    if (c.status === "CLOSED") throw new ContractError("A closed contract cannot be changed.");
    const goal = await prisma.performanceGoal.findFirst({ where: { id: goalId, performanceContractId: id }, select: { id: true, title: true } });
    if (!goal) throw new ContractError("That objective does not belong to this contract.", 404);
    const pick = (k: string) => (Object.prototype.hasOwnProperty.call(body, k) ? body[k] : undefined);
    const ownerTag = pick("ownerTag");
    if (ownerTag != null && String(ownerTag).trim().length > 64) throw new ContractError("The owner tag is at most 64 characters.");
    const sub = pick("subProgrammeOutput");
    if (sub != null && String(sub).trim().length > 255) throw new ContractError("The sub-programme output is at most 255 characters.");
    for (const k of ["strategicInitiatives", "evidenceOfResults"]) {
      const v = pick(k);
      if (v != null && String(v).length > 4000) throw new ContractError("Strategic initiatives and evidence are at most 4000 characters each.");
    }
    const before = (await loadGoalTemplateFields([goalId])).get(goalId) || null;
    await saveGoalTemplateFields([{ id: goalId, subProgrammeOutput: sub, ownerTag, strategicInitiatives: pick("strategicInitiatives"), evidenceOfResults: pick("evidenceOfResults") }]);
    const after = (await loadGoalTemplateFields([goalId])).get(goalId) || null;
    await PerformanceContractLifecycleService.event(id, "template_fields_saved", `Template fields updated on “${goal.title}”`, actor.id);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceGoal", entityId: goalId, oldValues: before, newValues: after });
    return PerformanceContractLifecycleService.detail(id);
  }

  /**
   * Budget block of a contract (Director template "B. Budget"): the allocation and allowable variance are terms of the contract
   * (changed in place only while it is a draft; a published contract is amended), the actual spend is a tracking input and can
   * be recorded any time before the contract closes. Variance is an amount in the budget's currency; send `allowableVarianceUnit:
   * "percent"` to give it as a percent of the allocation instead. Feeds the scorecard's budget row (met within allocation, never above).
   */
  static async saveBudget(id: string, input: any, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    if (c.status === "CLOSED") throw new ContractError("A closed contract cannot be changed.");
    const num = (v: any, label: string) => {
      if (v === null || v === "") return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new ContractError(`${label} must be zero or more.`);
      return n;
    };
    const data: any = {};
    const meta: any = (c.metadata && typeof c.metadata === "object" && !Array.isArray(c.metadata)) ? { ...(c.metadata as any) } : {};
    const budget: any = { ...(meta.budget || {}) };
    const terms = input.allocatedBudget !== undefined || input.allowableVariance !== undefined;
    if (terms && (c.status === "IN_REVIEW" || (await currentVersionSigned(c)))) {
      throw new ContractError("The budget allocation and variance are terms of a published contract. Start a controlled amendment to change them; the actual spend can still be recorded.", 409);
    }
    if (input.allocatedBudget !== undefined) data.allocatedBudget = num(input.allocatedBudget, "The budget allocation");
    if (input.actualSpend !== undefined) data.actualSpend = num(input.actualSpend, "The actual spend");
    if (input.allowableVariance !== undefined) {
      let v = num(input.allowableVariance, "The allowable variance");
      const alloc = data.allocatedBudget !== undefined ? data.allocatedBudget : (c.allocatedBudget == null ? null : Number(c.allocatedBudget));
      if (v !== null && String(input.allowableVarianceUnit || "").toLowerCase() === "percent") {
        if (!alloc) throw new ContractError("Give the budget allocation before a percent variance.");
        v = Math.round(alloc * (v > 1 ? v / 100 : v) * 100) / 100;
      }
      budget.allowableVariance = v ?? 0;
    }
    if (input.currency !== undefined) budget.currency = String(input.currency || "").trim().slice(0, 8) || null;
    if (!Object.keys(data).length && input.allowableVariance === undefined && input.currency === undefined) throw new ContractError("Nothing to save: give allocatedBudget, actualSpend and/or allowableVariance.");
    data.metadata = { ...meta, budget };
    const before = { allocatedBudget: c.allocatedBudget, actualSpend: c.actualSpend, budget: meta.budget || null };
    await prisma.performanceContract.update({ where: { id }, data });
    await PerformanceContractLifecycleService.event(id, "budget_saved", "Budget block updated", actor.id);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceContract", entityId: id, oldValues: before, newValues: { ...data, metadata: undefined, budget } });
    return PerformanceContractLifecycleService.detail(id);
  }

  /**
   * Contract-level narrative of the appraisal (Part V): Overall Comments and Career Potential. Stored in the contract's
   * qualitativeTemplate beside the personal-attribute grid, so every scorecard of the contract prints them.
   */
  static async saveQualitativeSummary(id: string, input: any, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    if (c.status === "CLOSED") throw new ContractError("A closed contract cannot be changed.");
    const tpl: any = (c.qualitativeTemplate && typeof c.qualitativeTemplate === "object" && !Array.isArray(c.qualitativeTemplate)) ? { ...(c.qualitativeTemplate as any) } : {};
    const before = { overallComments: tpl.overallComments ?? null, careerPotential: tpl.careerPotential ?? null };
    const text = (v: any, label: string, max: number) => {
      if (v === null) return null;
      const t = String(v).trim();
      if (t.length > max) throw new ContractError(`${label} is at most ${max} characters.`);
      return t || null;
    };
    if (input.overallComments !== undefined) tpl.overallComments = text(input.overallComments, "Overall comments", 8000);
    if (input.careerPotential !== undefined) tpl.careerPotential = text(input.careerPotential, "Career potential", 2000);
    if (input.overallComments === undefined && input.careerPotential === undefined) throw new ContractError("Give overallComments and/or careerPotential.");
    await prisma.performanceContract.update({ where: { id }, data: { qualitativeTemplate: tpl } });
    await PerformanceContractLifecycleService.event(id, "qualitative_summary_saved", "Overall comments / career potential updated", actor.id);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceContract", entityId: id, oldValues: before, newValues: { overallComments: tpl.overallComments ?? null, careerPotential: tpl.careerPotential ?? null } });
    return PerformanceContractLifecycleService.detail(id);
  }

  /** Route a complete, weighted contract to its assigned signatories. */
  static async requestSignatures(id: string, actor: any) {
    const contract = await prisma.performanceContract.findUnique({ where: { id } });
    if (!contract) throw new ContractError("Contract not found.", 404);
    if (contract.status === "CLOSED") throw new ContractError("A closed contract cannot be submitted.");
    if (!contract.reviewerUserId || !contract.approverUserId) throw new ContractError("Assign the contract reviewer/approver before requesting signatures.");
    const goals = await prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: { scorecardWeight: true, type: true, scorecardSection: true } });
    assertHundred(goals, "publishing");
    // D6b: roll-up weights of sibling goals under one parent must total exactly 100 once the contract is published.
    const contractGoals = await prisma.performanceGoal.findMany({ where: { performanceContractId: id, parentGoalId: { not: null } }, select: { parentGoalId: true } });
    for (const parentId of Array.from(new Set(contractGoals.map((g) => g.parentGoalId as string)))) {
      const sibs = await prisma.performanceGoal.findMany({ where: { parentGoalId: parentId, status: { not: "cancelled" } }, select: { title: true, activities: true } });
      const ws = sibs.map((x) => parseContributionWeightPercentFromActivities(x.activities));
      if (!ws.some((w) => w != null)) continue; // no explicit weights: equal-weighted, nothing to gate
      const tot = ws.reduce((a: number, w) => a + (w ?? 0), 0);
      if (Math.abs(tot - 100) > 0.01) {
        const parent = await prisma.performanceGoal.findUnique({ where: { id: parentId }, select: { title: true } });
        throw new ContractError(`Roll-up weights under "${parent?.title || "the parent goal"}" total ${Math.round(tot * 100) / 100}%; they must total exactly 100% before publishing.`);
      }
    }
    // UAT PM-03-002: publishing makes this version ACTIVE; the version number, publisher and time are recorded and the
    // reviewer / employee signatures stay on the record as separate acknowledgements.
    const meta: any = (contract.metadata && typeof contract.metadata === "object" && !Array.isArray(contract.metadata)) ? contract.metadata : {};
    const nowIso = new Date().toISOString();
    const snap = await prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: SNAP_SELECT, orderBy: { displayOrder: "asc" } });
    const amendment = meta.amendment && meta.amendment.toVersion === contract.versionNo ? meta.amendment : null;
    const versions = (Array.isArray(meta.versions) ? meta.versions : []).filter((v) => v.versionNo !== contract.versionNo);
    versions.push({ versionNo: contract.versionNo, status: "ACTIVE", signedVersion: false, effectiveFrom: nowIso, publishedAt: nowIso, publishedById: actor.id, publishedByName: nameOf(actor) || null, amendmentReason: amendment ? amendment.reason : null, weightTotal: weightPct(goals), objectives: snapGoals(snap) });
    const next = await prisma.performanceContract.update({ where: { id }, data: { status: "ACTIVE", metadata: { ...meta, versions, publishedVersionNo: contract.versionNo, publishedAt: nowIso, publishedById: actor.id } } });
    await PerformanceContractLifecycleService.event(id, "published", `v${next.versionNo} published by ${nameOf(actor) || "authorised user"}; status ACTIVE, effective ${nowIso}`, actor.id);
    await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceContract", entityId: id, oldValues: { status: contract.status, versionNo: contract.versionNo }, newValues: { status: next.status, versionNo: next.versionNo, published: true } });
    return PerformanceContractLifecycleService.detail(id);
  }

  static async sign(id: string, note: any, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    if (c.status === "CLOSED") throw new ContractError("A closed contract cannot be signed.");
    const mine = requiredSigners(c).filter((n) => n.userId === actor.id);
    if (!mine.length) throw new ContractError("You are not a signatory of this contract.", 403);
    const goals = await prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: { scorecardWeight: true, type: true, scorecardSection: true } });
    assertHundred(goals, "anyone signs");
    for (const m of mine) {
      const dup = await prisma.performanceContractSignature.findFirst({ where: { contractId: id, role: m.role, userId: actor.id, versionNo: c.versionNo } });
      if (!dup) await prisma.performanceContractSignature.create({ data: { contractId: id, role: m.role, userId: actor.id, versionNo: c.versionNo, note: String(note || "").trim().slice(0, 500) || null } });
    }
    await PerformanceContractLifecycleService.event(id, "signed", `${mine.map((m) => m.role).join(", ")} signed v${c.versionNo}`, actor.id);
    await AuditService.log({ userId: actor.id, action: "SIGN", entityType: "PerformanceContract", entityId: id, newValues: { roles: mine.map((m) => m.role), version: c.versionNo } });
    // Once every required signatory has signed the current version the contract becomes ACTIVE
    // and the signed version is recorded on the contract.
    const sigsNow = await prisma.performanceContractSignature.findMany({ where: { contractId: id, versionNo: c.versionNo } });
    const need = requiredSigners(c);
    const allSigned = need.length > 0 && need.every((n) => sigsNow.some((s) => s.role === n.role && s.userId === n.userId));
    if (allSigned && !(c.metadata && c.metadata.signedVersionNo === c.versionNo)) {
      if (publishedVersion(c)) {
        // Published earlier (UAT PM-03-002): the signatures complete the acknowledgement record; effective date and publisher are kept.
        const pm: any = c.metadata;
        const pv = (Array.isArray(pm.versions) ? pm.versions : []).map((v) => (v.versionNo === c.versionNo ? { ...v, signedVersion: true, fullySignedAt: new Date().toISOString() } : v));
        await prisma.performanceContract.update({ where: { id }, data: { metadata: { ...pm, versions: pv, signedVersionNo: c.versionNo, fullySignedAt: new Date().toISOString(), fullySignedById: actor.id } } });
        await PerformanceContractLifecycleService.event(id, "fully_signed", `All ${need.length} signatories signed v${c.versionNo}`, actor.id);
        return PerformanceContractLifecycleService.detail(id);
      }
      const meta: any = (c.metadata && typeof c.metadata === "object" && !Array.isArray(c.metadata)) ? c.metadata : {};
      const nowIso = new Date().toISOString();
      const snap = await prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: SNAP_SELECT, orderBy: { displayOrder: "asc" } });
      const versions = (Array.isArray(meta.versions) ? meta.versions : []).filter((v) => v.versionNo !== c.versionNo);
      versions.push({ versionNo: c.versionNo, status: "ACTIVE", signedVersion: true, effectiveFrom: nowIso, publishedById: actor.id, amendmentReason: meta.amendment && meta.amendment.toVersion === c.versionNo ? meta.amendment.reason : null, weightTotal: weightPct(snap), objectives: snapGoals(snap) });
      await prisma.performanceContract.update({ where: { id }, data: { status: "ACTIVE", metadata: { ...meta, versions, signedVersionNo: c.versionNo, fullySignedAt: nowIso, fullySignedById: actor.id } } });
      await PerformanceContractLifecycleService.event(id, "fully_signed", `All ${need.length} signatories signed v${c.versionNo}; contract is active`, actor.id);
      await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceContract", entityId: id, oldValues: { status: c.status }, newValues: { status: "ACTIVE", signedVersionNo: c.versionNo } });
    }
    return PerformanceContractLifecycleService.detail(id);
  }

  /**
   * UAT PM-08-002: LOCKED is reached only from TRACKING, after the period has ended and the subject's review for the
   * period is finalised. Any other attempt is refused, leaves the record unchanged and is traced in history and audit.
   */
  static async lock(id: string, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    const d = await PerformanceContractLifecycleService.detail(id);
    const from = d.lifecycleStatus;
    const refuse = async (why) => {
      await PerformanceContractLifecycleService.event(id, "lock_refused", "Illegal transition " + from + " -> LOCKED refused: " + why, actor.id);
      await AuditService.log({ userId: actor.id, action: "ILLEGAL_TRANSITION", entityType: "PerformanceContract", entityId: id, oldValues: { lifecycleStatus: from }, newValues: { attempted: "LOCKED", refused: true, reason: why } }).catch(() => undefined);
      throw new ContractError("A " + from + " scorecard cannot be locked: " + why, 409);
    };
    if (from === "LOCKED") throw new ContractError("The scorecard is already locked.", 409);
    if (from !== "TRACKING") await refuse("only a scorecard in TRACKING can be locked.");
    if (+new Date(c.periodEnd) > Date.now()) await refuse("the period runs until " + new Date(c.periodEnd).toISOString().slice(0, 10) + ".");
    const review = c.subjectUserId ? await prisma.performanceReview.findFirst({ where: { revieweeId: c.subjectUserId, isLocked: true, reviewStartDate: { lte: c.periodEnd }, reviewEndDate: { gte: c.periodStart } }, select: { id: true } }) : null;
    if (!review) await refuse("the review for this period has not been finalised.");
    await prisma.performanceContract.update({ where: { id }, data: { status: "LOCKED" } });
    await PerformanceContractLifecycleService.event(id, "locked", "Locked after review " + review.id + " was finalised", actor.id);
    await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceContract", entityId: id, oldValues: { lifecycleStatus: from }, newValues: { status: "LOCKED", reviewId: review.id } });
    return PerformanceContractLifecycleService.detail(id);
  }

  static async close(id: string, note: any, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    if (c.status === "CLOSED") throw new ContractError("The contract is already closed.");
    const n = String(note || "").trim();
    if (!n) throw new ContractError("Say why the contract is being closed.");
    await prisma.performanceContract.update({ where: { id }, data: { status: "CLOSED" } });
    await PerformanceContractLifecycleService.event(id, "closed", n, actor.id);
    await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceContract", entityId: id, oldValues: { status: c.status }, newValues: { status: "CLOSED" } });
    return PerformanceContractLifecycleService.detail(id);
  }

  static async reopen(id: string, note: any, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    if (c.status !== "CLOSED") throw new ContractError("Only a closed contract can be reopened.");
    const n = String(note || "").trim();
    if (!n) throw new ContractError("Say why the contract is being reopened.");
    await prisma.performanceContract.update({ where: { id }, data: { status: "ACTIVE" } });
    await PerformanceContractLifecycleService.event(id, "reopened", n, actor.id);
    return PerformanceContractLifecycleService.detail(id);
  }
}
export default PerformanceContractLifecycleService;
