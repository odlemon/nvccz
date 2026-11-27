// @ts-nocheck
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { contractWhere, type PerfActor } from "./PerformanceScope";
import { computeGoalProgress, resolveStoredGoalActual } from "./performanceScorecardSupport";
import { normaliseTaskStage } from "./TaskCollaborationService";
import { PerformanceGoalService } from "./PerformanceGoalService";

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
    reviewerApprover ? { role: "reviewer_approver", userId: c.reviewerUserId } : null,
    !reviewerApprover && c.reviewerUserId ? { role: "reviewer", userId: c.reviewerUserId } : null,
    !reviewerApprover && c.approverUserId ? { role: "approver", userId: c.approverUserId } : null
  ].filter(Boolean);
}
const weightPct = (goals) => {
  const sum = goals.reduce((a, g) => a + Number(g.scorecardWeight || 0), 0);
  return Math.round((sum <= 1.0001 ? sum * 100 : sum) * 100) / 100;
};

function readiness(c, goals, sigs) {
  if (c.status === "CLOSED") return "closed";
  const w = weightPct(goals);
  if (!goals.length || Math.abs(w - 100) > 0.01) return "draft";
  const need = requiredSigners(c);
  const signed = need.filter((n) => sigs.some((s) => s.role === n.role && s.userId === n.userId && s.versionNo === c.versionNo));
  if (!need.length || signed.length < need.length) return "in_review";
  return "approved";
}

export class PerformanceContractLifecycleService {
  static async registry(actor?: PerfActor) {
    const contracts = await prisma.performanceContract.findMany({ where: actor ? await contractWhere(actor) : {}, orderBy: { createdAt: "desc" } });
    if (!contracts.length) return [];
    const ids = contracts.map((c) => c.id);
    const [goals, sigs] = await Promise.all([
      prisma.performanceGoal.findMany({ where: { performanceContractId: { in: ids } }, select: { id: true, performanceContractId: true, scorecardWeight: true, lastCheckDate: true, status: true } }),
      prisma.performanceContractSignature.findMany({ where: { contractId: { in: ids } } })
    ]);
    const uids = [...new Set(contracts.flatMap((c) => [c.subjectUserId, c.reviewerUserId, c.approverUserId]).filter(Boolean))];
    const users = uids.length ? await prisma.user.findMany({ where: { id: { in: uids } }, select: USER_SELECT }) : [];
    const um = new Map(users.map((u) => [u.id, u]));
    const now = Date.now();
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
        state, signaturesNeeded: need.length, signaturesGiven: need.filter((n) => cs.some((s) => s.role === n.role && s.userId === n.userId && s.versionNo === c.versionNo)).length,
        overdue: c.status !== "CLOSED" && +new Date(c.periodEnd) < now
      };
    });
  }

  static async detail(id: string) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    const [goals, sigs, events] = await Promise.all([
      prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: { id: true, title: true, description: true, type: true, formulaType: true, activities: true, parentGoalId: true, scorecardPillar: true, scorecardWeight: true, scorecardSection: true, measureName: true, targetValue: true, preciseTargetValue: true, currentValue: true, preciseCurrentValue: true, isReverseKpi: true, isPendingApproval: true, progressPercentage: true, lastCheckDate: true, status: true, kpiId: true, kpi: { select: { name: true } } }, orderBy: { displayOrder: "asc" } }),
      prisma.performanceContractSignature.findMany({ where: { contractId: id }, orderBy: { signedAt: "asc" } }),
      prisma.performanceContractEvent.findMany({ where: { contractId: id }, orderBy: { createdAt: "desc" } })
    ]);
    const uids = [...new Set([c.subjectUserId, c.reviewerUserId, c.approverUserId, ...sigs.map((s) => s.userId), ...events.map((e) => e.actorId)].filter(Boolean))];
    const users = uids.length ? await prisma.user.findMany({ where: { id: { in: uids } }, select: USER_SELECT }) : [];
    const nm = new Map(users.map((u) => [u.id, nameOf(u)]));
    const tasks = goals.length ? await prisma.task.findMany({ where: { goalId: { in: goals.map((g) => g.id) }, isTrashed: false }, select: { goalId: true, stage: true, status: true } }) : [];
    const tasksByGoal = new Map<string, any[]>();
    for (const task of tasks) {
      if (!task.goalId) continue;
      const list = tasksByGoal.get(task.goalId) || [];
      list.push(task);
      tasksByGoal.set(task.goalId, list);
    }
    const need = requiredSigners(c).map((n) => ({ ...n, name: nm.get(n.userId) || null, signed: sigs.find((s) => s.role === n.role && s.userId === n.userId && s.versionNo === c.versionNo) || null }));
    return {
      ...c,
      subjectName: nm.get(c.subjectUserId) || null,
      subjectUser: users.find((u) => u.id === c.subjectUserId) || null,
      reviewerName: nm.get(c.reviewerUserId) || null,
      approverName: nm.get(c.approverUserId) || null,
      state: readiness(c, goals, sigs), weightTotal: weightPct(goals),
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
          : computeGoalProgress({ actualValue, targetValue: effectiveTarget, isReverseKpi: g.isReverseKpi, stretchScoringEnabled: c.stretchScoringEnabled }).progressPct;
        return {
          ...g,
          scorecardWeight: g.scorecardWeight == null ? null : Number(g.scorecardWeight),
          targetValue: g.targetValue == null ? null : Number(g.targetValue),
          progressPercentage: progress == null ? null : Number(progress),
          taskBased,
          taskCount: goalTasks.length,
          completedTaskCount: goalTasks.filter((task) => normaliseTaskStage(task.stage) === "completed").length,
          kpiName: g.kpi ? g.kpi.name : null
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
    if (!Object.keys(data).length) throw new ContractError("Nothing to amend.");
    const row = await prisma.performanceContract.update({ where: { id }, data: { ...data, versionNo: (c.versionNo || 1) + 1 } });
    await PerformanceContractLifecycleService.event(id, "amended", `v${row.versionNo}: ${reason}`, actor.id);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceContract", entityId: id, oldValues: c, newValues: row });
    return PerformanceContractLifecycleService.detail(id);
  }

  /** Save contract objectives and their weights as one validated, atomic change. */
  static async saveObjectives(id: string, input: any, actor: any) {
    const contract = await prisma.performanceContract.findUnique({ where: { id } });
    if (!contract) throw new ContractError("Contract not found.", 404);
    if (contract.status === "CLOSED") throw new ContractError("A closed contract cannot be changed.");
    const items = Array.isArray(input?.objectives) ? input.objectives : null;
    if (!items || items.length < 1 || items.length > 50) throw new ContractError("Add between 1 and 50 objectives.");
    const normalized = items.map((item: any, index: number) => {
      const title = String(item?.title || "").trim();
      const weight = Number(item?.scorecardWeight);
      const targetValue = Number(item?.targetValue);
      const targetUnit = String(item?.targetUnit || "").trim();
      if (!title) throw new ContractError(`Objective ${index + 1} needs a title.`);
      if (!Number.isFinite(weight) || weight <= 0 || weight > 100) throw new ContractError(`Objective ${index + 1} needs a weight between 0 and 100.`);
      if (!Number.isFinite(targetValue) || targetValue <= 0) throw new ContractError(`Objective ${index + 1} needs a target greater than zero.`);
      if (!targetUnit) throw new ContractError(`Objective ${index + 1} needs a target unit.`);
      return { ...item, title: title.slice(0, 255), scorecardWeight: weight, targetValue, targetUnit, displayOrder: index };
    });
    const totalWeight = normalized.reduce((sum: number, item: any) => sum + item.scorecardWeight, 0);
    if (Math.abs(totalWeight - 100) > 0.01) throw new ContractError(`Objective weights must total 100%. Current total: ${Math.round(totalWeight * 100) / 100}%.`);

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
      const existing = await tx.performanceGoal.findMany({ where: { performanceContractId: id }, select: { id: true, createdById: true, activities: true, parentGoalId: true } });
      const byId = new Map(existing.map((row: any) => [row.id, row]));
      const submittedIds = normalized.map((item: any) => String(item.id || "")).filter(Boolean);
      if (submittedIds.some((goalId: string) => !byId.has(goalId))) throw new ContractError("An objective does not belong to this contract.");
      const omitted = existing.filter((row: any) => !submittedIds.includes(row.id));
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
          targetUnit: item.targetUnit,
          scorecardWeight: item.scorecardWeight,
          priority: String(item.priority || "medium").toLowerCase(),
          startDate: contract.periodStart,
          endDate: contract.periodEnd,
          kpiId: goalType === "company" ? String(item.kpiId) : null,
          parentGoalId: item.parentGoalId ? String(item.parentGoalId) : null,
          isReverseKpi: Boolean(item.isReverseKpi),
          displayOrder: item.displayOrder
        };
        if (goalType === "individual") {
          data.formulaType = taskBased ? "TASK_COMPLETION" : null;
          const priorActivities = existingGoal?.activities && typeof existingGoal.activities === "object" && !Array.isArray(existingGoal.activities) ? existingGoal.activities : {};
          if (taskBased || Object.prototype.hasOwnProperty.call(priorActivities, "taskBasedProgress")) {
            data.activities = { ...priorActivities, taskBasedProgress: taskBased };
          }
        }
        const row = goalId
          ? await tx.performanceGoal.update({ where: { id: goalId }, data })
          : await tx.performanceGoal.create({ data: { ...data, currentValue: 0, preciseCurrentValue: 0, status: "active", stage: "planning", createdById: actor.id } });
        saved.push(row);
      }
      return saved;
    });

    const refreshParents = [...new Set([...detailRows.map((g: any) => g.parentGoalId), ...parentIds].filter(Boolean))];
    for (const parentId of refreshParents) await PerformanceGoalService.updateParentGoalProgress(String(parentId));

    const evidenceByGoal = Object.fromEntries(normalized.map((item: any, index: number) => [detailRows[index]?.id, String(item.evidenceRequirement || "").trim()]));
    const metadata = { ...((contract.metadata && typeof contract.metadata === "object" && !Array.isArray(contract.metadata)) ? contract.metadata : {}), objectiveEvidence: evidenceByGoal };
    await prisma.performanceContract.update({ where: { id }, data: { metadata } });
    await PerformanceContractLifecycleService.event(id, "objectives_saved", `${detailRows.length} objectives saved at 100% combined weight`, actor.id);
    await AuditService.log({ userId: actor.id, action: "UPDATE", entityType: "PerformanceContract", entityId: id, newValues: { objectiveCount: detailRows.length, totalWeight } });
    return PerformanceContractLifecycleService.detail(id);
  }

  /** Route a complete, weighted contract to its assigned signatories. */
  static async requestSignatures(id: string, actor: any) {
    const contract = await prisma.performanceContract.findUnique({ where: { id } });
    if (!contract) throw new ContractError("Contract not found.", 404);
    if (contract.status === "CLOSED") throw new ContractError("A closed contract cannot be submitted.");
    if (!contract.reviewerUserId || !contract.approverUserId) throw new ContractError("Assign the contract reviewer/approver before requesting signatures.");
    const goals = await prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: { scorecardWeight: true } });
    if (!goals.length || Math.abs(weightPct(goals) - 100) > 0.01) throw new ContractError("The objectives must be linked and weighted to 100% before requesting signatures.");
    const next = await prisma.performanceContract.update({ where: { id }, data: { status: "IN_REVIEW" } });
    await PerformanceContractLifecycleService.event(id, "submitted_for_signatures", `v${next.versionNo} submitted by ${nameOf(actor) || "authorised user"}`, actor.id);
    await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceContract", entityId: id, oldValues: { status: contract.status }, newValues: { status: next.status } });
    return PerformanceContractLifecycleService.detail(id);
  }

  static async sign(id: string, note: any, actor: any) {
    const c = await prisma.performanceContract.findUnique({ where: { id } });
    if (!c) throw new ContractError("Contract not found.", 404);
    if (c.status === "CLOSED") throw new ContractError("A closed contract cannot be signed.");
    const mine = requiredSigners(c).filter((n) => n.userId === actor.id);
    if (!mine.length) throw new ContractError("You are not a signatory of this contract.", 403);
    const goals = await prisma.performanceGoal.findMany({ where: { performanceContractId: id }, select: { scorecardWeight: true } });
    if (!goals.length || Math.abs(weightPct(goals) - 100) > 0.01) throw new ContractError("The objectives must be linked and weighted to 100% before anyone signs.");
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
    if (allSigned && c.status !== "ACTIVE") {
      const meta: any = (c.metadata && typeof c.metadata === "object" && !Array.isArray(c.metadata)) ? c.metadata : {};
      await prisma.performanceContract.update({ where: { id }, data: { status: "ACTIVE", metadata: { ...meta, signedVersionNo: c.versionNo, fullySignedAt: new Date().toISOString(), fullySignedById: actor.id } } });
      await PerformanceContractLifecycleService.event(id, "fully_signed", `All ${need.length} signatories signed v${c.versionNo}; contract is active`, actor.id);
      await AuditService.log({ userId: actor.id, action: "STATUS", entityType: "PerformanceContract", entityId: id, oldValues: { status: c.status }, newValues: { status: "ACTIVE", signedVersionNo: c.versionNo } });
    }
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
