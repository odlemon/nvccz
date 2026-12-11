// @ts-nocheck
import { assertKpiAssignable } from "./PerformanceKpiConfigService";
import { PrismaClient } from "@prisma/client";
import { goalUnitOfKpi } from "../utils/goalUnit";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import { KpiAccountingIntegrationService } from "./KpiAccountingIntegrationService";
import { KPIService } from "./KPIService";
import { payrollExpenseFeedHasData } from "./performanceGoalSyncUtils";
import { BSC_WEIGHTED_AGGREGATION_DECIMALS, round } from "./performanceScorecardSupport";
import {
  computeAchievementPercent,
  computeParentRollupFromChildren,
  parseContributionWeightPercentFromActivities,
  deriveGoalProgressState,
  deriveParentStageFromRollup,
  mergeContributionWeightIntoActivities
} from "./performanceGoalRollupUtils";
import {
  normalizeOrgBscScorecardPillar,
  ORG_BSC_CANONICAL_TO_PILLAR_ID,
  resolveGoalEscalationStatus,
  normaliseVariance,
  percentVarianceForStorage,
  normaliseVarianceUnit,
  normaliseVarianceSide
} from "./performanceScorecardSupport";
import { ScorecardPillarService } from "./ScorecardPillarService";
import {
  resolveDefaultCompanyGoalAssigneeId,
  resolveDefaultDepartmentGoalAssigneeId
} from "./performanceGoalDefaultAssignee";
import { ensureDepartmentPerformanceContractForGoal } from "./DepartmentPerformanceContractService";
import { resolveCeoContractIdForCompanyGoal } from "./CeoPerformanceContractLinkService";
import { HARDCODED_KPIS } from "../config/hardcodedKPIs";
import { FirebaseStorageService } from "./FirebaseStorageService";
import { getPostedPeriodRevenueExpenseNetProfit } from "./AccountingGlPeriodTotalsService";
import { PerformanceGoalProgressBridge } from "./PerformanceGoalProgressBridge";
import { enrichPerformanceGoalForApi, enrichPerformanceGoalsForApi } from "./performanceGoalApiEnrichment";
import { requireCompanyGoalKpiId } from "./companyGoalKpiResolution";

/** Prisma DateTime requires full ISO; breakdown JSON often sends "YYYY-MM-DD" only. */
function isDateOnlyString(s: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(s);
}

/** True when [aStart,aEnd] intersects [bStart,bEnd] (inclusive). */
function dateRangesOverlap(aStart: Date, aEnd: Date, bStart: Date, bEnd: Date): boolean {
  return aStart.getTime() <= bEnd.getTime() && aEnd.getTime() >= bStart.getTime();
}

function coerceGoalDateTime(
  value: unknown,
  fallback: Date | null | undefined,
  endOfDay: boolean
): Date {
  const tryParse = (v: unknown): Date | null => {
    if (v == null || v === "") return null;
    if (v instanceof Date) {
      return Number.isNaN(v.getTime()) ? null : v;
    }
    const s = String(v).trim();
    if (!s) return null;
    if (isDateOnlyString(s)) {
      return new Date(endOfDay ? `${s}T23:59:59.999Z` : `${s}T00:00:00.000Z`);
    }
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const parsed = tryParse(value) ?? tryParse(fallback);
  if (parsed) return parsed;
  throw new Error(
    endOfDay
      ? "Goal endDate is missing or invalid. Use ISO-8601 (e.g. 2026-12-31 or 2026-12-31T23:59:59.000Z)."
      : "Goal startDate is missing or invalid. Use ISO-8601 (e.g. 2026-01-01 or 2026-01-01T00:00:00.000Z)."
  );
}

function decodeGoalAttachmentBase64(contentBase64: string, maxBytes = 5 * 1024 * 1024): Buffer {
  if (!contentBase64 || typeof contentBase64 !== "string") {
    throw new Error("contentBase64 is required");
  }
  const normalized = contentBase64.includes(",")
    ? contentBase64.slice(contentBase64.indexOf(",") + 1)
    : contentBase64;
  const buffer = Buffer.from(normalized, "base64");
  if (!buffer || buffer.length === 0) {
    throw new Error("Attachment payload is empty");
  }
  if (buffer.length > maxBytes) {
    throw new Error("Attachment exceeds 5MB limit");
  }
  return buffer;
}

function extractGoalAttachmentsFromActivities(activities: any): any[] {
  if (!activities || typeof activities !== "object" || Array.isArray(activities)) {
    return [];
  }
  const atts = (activities as any).attachments;
  return Array.isArray(atts) ? atts : [];
}

function withGoalAttachmentFields(goal: any) {
  if (!goal) return goal;
  const attachments = extractGoalAttachmentsFromActivities(goal.activities);
  return {
    ...goal,
    attachments,
    attachmentUrls: attachments
      .map((a: any) => a?.fileUrl)
      .filter((u: any) => typeof u === "string" && u.length > 0)
  };
}

/** targetUnit drives whether legacy percent* vs monetary* columns stay in sync with progress. */
function isPercentageStyleGoal(goal: { targetUnit?: string | null }): boolean {
  const u = String(goal.targetUnit || "")
    .toLowerCase()
    .trim();
  return u === "percentage" || u === "%" || u === "percent" || u.endsWith(" percent");
}

/** Best-effort baseline before applying an increment (currentValue, else legacy achieved). */
export function parseProgressBaseline(goal: {
  currentValue?: unknown;
  targetUnit?: string | null;
  monetaryValueAchieved?: unknown;
  percentValueAchieved?: unknown;
}): number {
  if (goal.currentValue != null && goal.currentValue !== "") {
    const v = parseFloat(String(goal.currentValue));
    if (!Number.isNaN(v)) return v;
  }
  if (isPercentageStyleGoal(goal)) {
    const p = goal.percentValueAchieved;
    if (p != null && p !== "") {
      const v = parseFloat(String(p));
      if (!Number.isNaN(v)) return v;
    }
  } else {
    const m = goal.monetaryValueAchieved;
    if (m != null && m !== "") {
      const v = parseFloat(String(m));
      if (!Number.isNaN(v)) return v;
    }
  }
  return 0;
}

/** Legacy dashboards read monetary* / percent*; keep them aligned with currentValue / targetValue. */
export function legacyProgressFieldsForGoal(
  goal: {
    targetUnit?: string | null;
    monetaryValue?: unknown;
    percentValue?: unknown;
    targetValue?: unknown;
  },
  currentValue: number
): Record<string, unknown> {
  const targetNum =
    goal.targetValue != null && goal.targetValue !== ""
      ? parseFloat(String(goal.targetValue))
      : 0;
  const legacyData: Record<string, unknown> = {};
  if (isPercentageStyleGoal(goal)) {
    // Legacy mirror column is DECIMAL(5,2): clamp so an out-of-range value (e.g. a GL amount fed to a
    // percentage goal) cannot fail the whole write. currentValue keeps the real number.
    legacyData.percentValueAchieved = Math.max(-999.99, Math.min(999.99, currentValue));
    const cap =
      goal.percentValue != null && goal.percentValue !== ""
        ? parseFloat(String(goal.percentValue))
        : targetNum > 0 && targetNum <= 100
          ? targetNum
          : 100;
    legacyData.percentValue = cap;
  } else {
    legacyData.monetaryValueAchieved = currentValue;
    const monetaryTarget =
      goal.monetaryValue != null && goal.monetaryValue !== ""
        ? parseFloat(String(goal.monetaryValue))
        : targetNum;
    if (monetaryTarget > 0) {
      legacyData.monetaryValue = monetaryTarget;
    } else if (targetNum > 0) {
      legacyData.monetaryValue = targetNum;
    }
  }
  return legacyData;
}

const REVERSE_KPI_NAME_HINTS = [
  "cost",
  "expense",
  "liabil",
  "outstanding",
  "arrears",
  "overdue",
  "variance",
  "utilisation",
  "utilization",
  "loss",
  "spend",
  "cogs",
  "cost of goods"
];

export function inferReverseKpiFromNameOrAccountType(
  kpiName?: string | null,
  goalTitle?: string | null,
  catalogAccountType?: string | null
): boolean {
  if (catalogAccountType === "Expense" || catalogAccountType === "Liability") {
    return true;
  }
  const sources = [kpiName, goalTitle];
  for (const src of sources) {
    const n = String(src || "").toLowerCase().trim();
    if (!n) continue;
    const hardcoded = HARDCODED_KPIS.find(
      (k) => String(k.name || "").toLowerCase().trim() === n
    );
    if (hardcoded?.accountType === "Expense" || hardcoded?.accountType === "Liability") {
      return true;
    }
    if (REVERSE_KPI_NAME_HINTS.some((hint) => n.includes(hint))) {
      return true;
    }
  }
  return false;
}

export interface CreatePerformanceGoalRequest {
  title: string;
  description?: string;
  type: string; // "company", "department", "individual"
  parentGoalId?: string;
  departmentName?: string; // Use hardcoded department names
  // Absolute value targets (replacing percentage-based)
  targetValue: number; // Absolute target value
  targetUnit: string; // "USD", "clients", "invoices", "percentage", "hours", etc.
  currentValue?: number; // Current progress value
  kpiId?: string;
  kpiName?: string; // KPI name instead of ID
  formulaType?: string;
  measureName?: string;
  scorecardSection?: string;
  priority?: string;
  startDate: Date;
  endDate: Date;
  assignedToId?: string;
  cascadeMode?: string; // "automatic", "manual", "both"
  // NEW: Enhanced Goal Definition Form Fields
  targetOperator?: string; // ">=", "<=", "=" comparison operators
  /** Allowed variance: a share of the target (10 or 0.1 = 10%) when unit is "percent", an amount in the unit when "absolute". */
  allowableVariance?: number;
  allowableVarianceUnit?: "percent" | "absolute";
  /** Which side of the target the variance applies to: "both" (default), "above" or "below". */
  allowableVarianceSide?: "both" | "above" | "below";
  dataSourceModule?: string; // "Accounting", "Procurement", "PortfolioManagement", "TaskManagement", "Events", "Manual"
  dataSourceField?: string; // Specific field path in source module
  trackingFrequency?: string; // "Daily", "Weekly", "Monthly"
  /** Stored in activities JSON: share of parent roll-up (0–100), e.g. 80 for 80%. */
  contributionWeightPercent?: number;
  /** When set, overrides auto-derivation from targetOperator. */
  isReverseKpi?: boolean;
  /** Required when `type` is `company` (organisational BSC pillar). */
  scorecardPillar?: string;
  /**
   * Optional. When set, the goal is tied to this strategy; must not be archived.
   * Sibling `scorecardWeight` groups use the same `strategyId` and `departmentName` (org line: both null).
   */
  strategyId?: string | null;
  /**
   * BSC line weight within the pillar (0–100). With existing siblings, new + existing weights must total **exactly 100%**.
   * Omit to leave unset and set weights later via `PUT .../company-goal-weights` or the config goal route.
   */
  scorecardWeight?: number;
  /**
   * Links the goal to a performance contract. Use for CEO/Board indicators (required for those scorecards)
   * and optional for `company` org lines; for `department`, if omitted the system ensures a department PC.
   */
  performanceContractId?: string;
}

export interface UpdatePerformanceGoalRequest {
  title?: string;
  /** Integration formula (TURNOVER_RATE, IRR, AUM_TOTAL, TOTAL_REVENUE, ...): selects the in-process source for the goal. */
  formulaType?: string | null;
  description?: string;
  type?: string;
  parentGoalId?: string | null;
  departmentName?: string | null;
  // Absolute value targets (replacing percentage-based)
  targetValue?: number; // Updated target value
  targetUnit?: string; // Updated target unit
  currentValue?: number; // Current progress value
  kpiId?: string;
  kpiName?: string | null;
  monetaryValue?: number;
  percentValue?: number;
  monetaryValueAchieved?: number;
  percentValueAchieved?: number;
  priority?: string;
  status?: string;
  stage?: string;
  startDate?: Date;
  endDate?: Date;
  assignedToId?: string;
  // NEW: Enhanced Goal Definition Form Fields
  targetOperator?: string; // ">=", "<=", "=" comparison operators
  /** Allowed variance: a share of the target (10 or 0.1 = 10%) when unit is "percent", an amount in the unit when "absolute". */
  allowableVariance?: number;
  allowableVarianceUnit?: "percent" | "absolute";
  /** Which side of the target the variance applies to: "both" (default), "above" or "below". */
  allowableVarianceSide?: "both" | "above" | "below";
  dataSourceModule?: string; // "Accounting", "Procurement", "PortfolioManagement", "TaskManagement", "Events", "Manual"
  dataSourceField?: string; // Specific field path in source module
  trackingFrequency?: string; // "Daily", "Weekly", "Monthly"
  contributionWeightPercent?: number;
  /** Stored in `activities.stretchTargetValue` for BSC stretch line (target remains `targetValue`). */
  stretchTargetValue?: number;
  isReverseKpi?: boolean;
  scorecardPillar?: string | null;
  /** "date" makes the goal a deadline target: targetDate (YYYY-MM-DD) is the deadline and actualDate the day it was done. */
  targetType?: "date" | "number" | string;
  targetDate?: string | null;
  actualDate?: string | null;
}

/** Active department names from the department register, plus the original nine so legacy goals stay valid. */
async function activeDepartmentNames(): Promise<string[]> {
  const legacy = ["Finance", "Sales", "Operations", "Procurement", "Human Resources", "Marketing", "Legal", "IT", "Investments"];
  const rows = await prisma.department.findMany({ where: { isActive: true }, select: { name: true } }).catch(() => [] as any[]);
  return [...new Set([...legacy, ...rows.map((r: any) => r.name)])];
}

/** Allowable variance columns from a create/update request (only the fields that were sent). */
function varianceFields(request: { allowableVariance?: unknown; allowableVarianceUnit?: unknown; allowableVarianceSide?: unknown }) {
  const out: Record<string, unknown> = {};
  const unit = request.allowableVarianceUnit !== undefined ? normaliseVarianceUnit(request.allowableVarianceUnit) : undefined;
  if (unit !== undefined) out.allowableVarianceUnit = unit;
  if (request.allowableVarianceSide !== undefined) out.allowableVarianceSide = normaliseVarianceSide(request.allowableVarianceSide);
  if (request.allowableVariance !== undefined && request.allowableVariance !== null && String(request.allowableVariance).trim() !== "") {
    const raw = Number(request.allowableVariance);
    if (!Number.isFinite(raw) || raw < 0) throw new Error("allowableVariance must be zero or more.");
    out.allowableVariance = unit === "absolute" ? raw : percentVarianceForStorage(raw);
  }
  return out;
}

export class PerformanceGoalService {
  // Calculate progress percentage based on absolute values
  static calculateProgressPercentage(currentValue: number, targetValue: number): number {
    if (targetValue === 0) return 0;
    return Math.min((currentValue / targetValue) * 100, 100);
  }

  // Calculate next check date based on tracking frequency
  static calculateNextCheckDate(frequency: string): Date {
    const now = new Date();
    
    switch (frequency.toLowerCase()) {
      case 'daily':
        return new Date(now.getTime() + 24 * 60 * 60 * 1000);
      case 'weekly':
        return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      case 'monthly':
        return new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
      default:
        console.log(`⚠️ Unknown frequency: ${frequency}, defaulting to weekly`);
        return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    }
  }

  /**
   * Add `increment` to the goal's achieved amount (same unit as target: USD, % points, clients, etc.).
   * Progress % is derived from achieved vs `targetValue`. Legacy monetary* / percent* mirror `currentValue`.
   * Parent roll-up runs asynchronously so the HTTP response returns after the child row update.
   */
  static async updateGoalProgress(goalId: string, increment: number, updatedById: string) {
    try {
      const goal = await prisma.performanceGoal.findUnique({
        where: { id: goalId },
        select: {
          id: true,
          title: true,
          targetValue: true,
          targetUnit: true,
          targetOperator: true,
          isReverseKpi: true,
          progressPercentage: true,
          stage: true,
          status: true,
          currentValue: true,
          monetaryValue: true,
          monetaryValueAchieved: true,
          percentValue: true,
          percentValueAchieved: true,
          parentGoalId: true,
          kpiId: true,
          endDate: true,
          preciseTargetValue: true,
          allowableVariance: true,
          kpi: { select: { name: true, accountType: true } }
        }
      });

      if (!goal) {
        throw new Error("Goal not found");
      }

      const delta = Number(increment);
      if (Number.isNaN(delta)) {
        throw new Error("value must be a number");
      }

      const inferredReverseFromKpi = inferReverseKpiFromNameOrAccountType(
        goal.kpi?.name,
        goal.title,
        goal.kpi?.accountType
      );
      const effectiveIsReverseKpi =
        Boolean(goal.isReverseKpi) ||
        String(goal.targetOperator || "").trim() === "<=" ||
        inferredReverseFromKpi;
      const effectiveTargetOperator =
        goal.targetOperator !== undefined && goal.targetOperator !== null
          ? goal.targetOperator
          : effectiveIsReverseKpi
            ? "<="
            : ">=";

      await PerformanceGoalProgressBridge.applyDelta({
        goalId,
        delta,
        source: "manual",
        sourceRef: `manual:${Date.now()}`,
        actorId: updatedById
      });

      const updatedGoal = await prisma.performanceGoal.findUnique({
        where: { id: goalId }
      });

      if (goal.parentGoalId) {
        const parentId = goal.parentGoalId;
        void this.updateParentGoalProgress(parentId).catch((parentErr: Error) => {
          console.error(
            `Failed to update parent goal progress after manual progress on ${goalId}:`,
            parentErr
          );
        });
      }

      return updatedGoal;
    } catch (error) {
      throw new Error(`Failed to update goal progress: ${error.message}`);
    }
  }

  /** Recompute C.05 / scorecard risk zone from persisted goal fields (requires DB columns). */
  static async refreshPerformanceRiskZoneOnGoal(goalId: string) {
    const g = await prisma.performanceGoal.findUnique({ where: { id: goalId } });
    if (!g) return;
    const performanceRiskZone = resolveGoalEscalationStatus({
      preciseCurrentValue: g.preciseCurrentValue,
      currentValue: g.currentValue,
      preciseTargetValue: g.preciseTargetValue,
      targetValue: g.targetValue,
      allowableVariance: g.allowableVariance,
      isReverseKpi: g.isReverseKpi,
      endDate: g.endDate
    });
    await prisma.performanceGoal.update({
      where: { id: goalId },
      data: {
        performanceRiskZone,
        performanceRiskZoneAt: new Date()
      }
    });
  }

  static async triggerAccountingIntegration(goalId: string, achievedValue: number, updatedById: string) {
    await KpiAccountingIntegrationService.triggerKpiAchievementJournal(
      goalId,
      achievedValue,
      updatedById
    );
  }

  // Create a new performance goal
  static async createPerformanceGoal(request: CreatePerformanceGoalRequest, createdById: string) {
    try {
      let kpiId = null;
      let kpiName: string | null = null;
      let kpiCatalog: {
        id: string;
        name: string;
        isReverseKpi: boolean;
        accountType: string | null;
        scorecardPillar: string | null;
      } | null = null;

      if (request.kpiId) {
        const kpi = await prisma.kPI.findUnique({
          where: { id: String(request.kpiId).trim() },
          select: { id: true, name: true, isReverseKpi: true, accountType: true, scorecardPillar: true, approvalStatus: true }
        });
        if (!kpi) {
          throw new Error(`KPI id '${request.kpiId}' not found`);
        }
        if (kpi.approvalStatus && kpi.approvalStatus !== "approved") {
          throw new Error(`KPI '${kpi.name}' is ${String(kpi.approvalStatus).replace("_", " ")}. Only approved KPIs can be used by goals.`);
        }
        await assertKpiAssignable(kpi.id, (m) => new Error(m));
        kpiId = kpi.id;
        kpiName = kpi.name;
        kpiCatalog = kpi;
      }

      // Validate KPI if provided by name
      if (request.kpiName) {
        const kpi = await prisma.kPI.findFirst({
          where: { name: request.kpiName },
          select: { id: true, name: true, isReverseKpi: true, accountType: true, scorecardPillar: true },
        });

        if (!kpi) {
          throw new Error(`KPI '${request.kpiName}' not found`);
        }

        await assertKpiAssignable(kpi.id, (m) => new Error(m));
        kpiId = kpi.id;
        kpiName = kpi.name;
        kpiCatalog = kpi;
      }

      // Validate department if provided
      if (request.departmentName) {
        // Departments come from the organisation's department register (Admin > Departments), not a fixed list.
        const validDepartments = await activeDepartmentNames();
        if (!validDepartments.includes(request.departmentName)) {
          throw new Error(`Invalid department name: ${request.departmentName}. Valid departments: ${validDepartments.join(", ")}`);
        }
      }

      // Validate parent goal if provided
      if (request.parentGoalId) {
        const parentGoal = await prisma.performanceGoal.findUnique({
          where: { id: request.parentGoalId }
        });

        if (!parentGoal) {
          throw new Error("Parent goal not found");
        }
        // UAT PM-02-003: an organisation goal waits "inactive" until BSC weights are set, but it is a valid parent to cascade under.
        const parentStatus = String(parentGoal.status).toLowerCase();
        const pendingCompanyParent = String(parentGoal.type).toLowerCase() === "company" && parentStatus === "inactive";
        if (parentStatus !== "active" && !pendingCompanyParent) {
          throw new Error(
            "Parent goal must be active before you can add sub-goals, split work, or link downstream goals."
          );
        }
      }

      // UAT PM-02-007: one active assignment per person, KPI, parent goal and period. Repeating the same cascade
      // (a double click, a retried request) is refused with the existing goal's id instead of creating a second copy.
      if (request.assignedToId && (kpiId || request.parentGoalId)) {
        const sameStart = request.startDate ? new Date(request.startDate as any) : null;
        const sameEnd = request.endDate ? new Date(request.endDate as any) : null;
        const dup = await prisma.performanceGoal.findFirst({
          where: {
            type: request.type, assignedToId: request.assignedToId, kpiId: kpiId || null, parentGoalId: request.parentGoalId || null,
            status: { notIn: ["cancelled", "CANCELLED", "archived", "ARCHIVED", "completed"] },
            ...(sameStart && sameEnd ? { startDate: { lte: sameEnd }, endDate: { gte: sameStart } } : {}),
            // without a KPI the goal is identified by its title: two different goals for one person under one parent are allowed
            ...(!kpiId && request.title ? { title: String(request.title).trim() } : {})
          },
          select: { id: true, title: true }
        });
        if (dup) {
          const e: any = new Error(`This ${kpiId ? "KPI" : "goal"} is already assigned to this person under the same parent goal for this period ("${dup.title}"). The duplicate was not created.`);
          e.statusCode = 409; e.existingGoalId = dup.id;
          throw e;
        }
      }

      const inferredReverseFromKpi = inferReverseKpiFromNameOrAccountType(
        kpiName,
        request.title,
        kpiCatalog?.accountType
      );
      const resolvedIsReverseKpi =
        typeof request.isReverseKpi === "boolean"
          ? request.isReverseKpi
          : kpiCatalog?.isReverseKpi === true
            ? true
            : request.targetOperator !== undefined
              ? String(request.targetOperator).trim() === "<="
              : inferredReverseFromKpi;
      const resolvedTargetOperator =
        request.targetOperator !== undefined
          ? request.targetOperator
          : resolvedIsReverseKpi
            ? "<="
            : ">=";

      const companyPillarMsg =
        'Organisational (company) goals require scorecardPillar: Financial, Customer & Market, Internal Operations, or Learning, Growth & HR (or FINANCIAL, CUSTOMER, INTERNAL_OPS, LEARNING_GROWTH).';
      const pillarRequiredMsg =
        "scorecardPillar is required for performance goals (or provide a KPI that has scorecardPillar set).";
      let scorecardPillarDb: string | undefined;
      let pillarIdDb: string | null | undefined;
      if (request.type === "company") {
        const fromReq = normalizeOrgBscScorecardPillar(request.scorecardPillar);
        const fromKpi = kpiCatalog?.scorecardPillar
          ? normalizeOrgBscScorecardPillar(kpiCatalog.scorecardPillar)
          : null;
        const p = fromReq || fromKpi;
        if (!p) {
          throw new Error(companyPillarMsg);
        }
        await ScorecardPillarService.assertCanonicalExists(p);
        scorecardPillarDb = p;
        pillarIdDb = ORG_BSC_CANONICAL_TO_PILLAR_ID[p] ?? null;

        kpiId = await requireCompanyGoalKpiId({
          kpiId,
          kpiName: request.kpiName,
          title: request.title,
          formulaType: request.formulaType,
          measureName: request.measureName,
          scorecardPillar: scorecardPillarDb,
          scorecardSection: request.scorecardSection
        });
        if (!kpiCatalog) {
          kpiCatalog = await prisma.kPI.findUnique({
            where: { id: kpiId },
            select: { id: true, name: true, isReverseKpi: true, accountType: true, scorecardPillar: true }
          });
          kpiName = kpiCatalog?.name ?? kpiName;
        }
      } else {
        const fromReq = request.scorecardPillar
          ? normalizeOrgBscScorecardPillar(request.scorecardPillar)
          : null;
        const fromKpi = kpiCatalog?.scorecardPillar
          ? normalizeOrgBscScorecardPillar(kpiCatalog.scorecardPillar)
          : null;
        const p = fromReq || fromKpi;
        if (!p) {
          throw new Error(pillarRequiredMsg);
        }
        await ScorecardPillarService.assertCanonicalExists(p);
        scorecardPillarDb = p;
        pillarIdDb = ORG_BSC_CANONICAL_TO_PILLAR_ID[p] ?? null;
      }

      let performanceContractId: string | undefined =
        request.performanceContractId != null && String(request.performanceContractId).trim() !== ""
          ? String(request.performanceContractId).trim()
          : undefined;

      if (performanceContractId) {
        const pc = await prisma.performanceContract.findFirst({
          where: {
            id: performanceContractId,
            status: { notIn: ["ARCHIVED", "CANCELLED"] }
          },
          select: { id: true, contractType: true, departmentName: true }
        });
        if (!pc) {
          throw new Error("performanceContractId not found or is not an active contract");
        }
        if (request.type === "department" && request.departmentName) {
          if (String(pc.contractType || "").toUpperCase() !== "DEPARTMENT") {
            throw new Error("performanceContractId must reference a DEPARTMENT contract for department goals");
          }
          if (
            pc.departmentName != null &&
            String(pc.departmentName).trim() !== "" &&
            String(pc.departmentName).trim() !== String(request.departmentName).trim()
          ) {
            throw new Error("performanceContractId department does not match goal departmentName");
          }
        }
        if (request.type === "company") {
          const ct = String(pc.contractType || "").toUpperCase();
          if (ct !== "CEO") {
            throw new Error(
              "performanceContractId for company goals must reference an active CEO performance contract"
            );
          }
        }
      }

      if (request.type === "department" && request.departmentName && !performanceContractId) {
        performanceContractId = await ensureDepartmentPerformanceContractForGoal({
          departmentName: request.departmentName,
          goalStart: request.startDate,
          createdById
        });
      }

      if (request.type === "company" && !performanceContractId) {
        performanceContractId = await resolveCeoContractIdForCompanyGoal(
          request.startDate,
          request.endDate
        );
      }

      let companyStrategyId: string | null = null;
      if (request.type === "company") {
        if (request.strategyId != null && String(request.strategyId).trim() !== "") {
          const sid = String(request.strategyId).trim();
          const st = await prisma.performanceStrategy.findUnique({ where: { id: sid } });
          if (!st) {
            throw new Error("strategyId not found");
          }
          if (st.archivedAt != null || st.status === "ARCHIVED") {
            throw new Error("Cannot link a new goal to an archived strategy.");
          }
          companyStrategyId = sid;
        } else {
          // No cycle chosen: link the goal to the single active strategy cycle that covers its dates,
          // so a company goal made on the Goals page still appears under Company Strategy.
          const covering = await prisma.performanceStrategy.findMany({
            where: {
              archivedAt: null,
              status: { not: "ARCHIVED" },
              periodStart: { lte: new Date(request.endDate as any) },
              periodEnd: { gte: new Date(request.startDate as any) }
            },
            select: { id: true },
            take: 2
          });
          if (covering.length === 1) companyStrategyId = covering[0].id;
        }
      } else if (request.scorecardWeight !== undefined && request.scorecardWeight !== null) {
        throw new Error(
          "Do not set scorecardWeight on goal create. New goals are created inactive for scorecard weighting; " +
            "set weights using PUT /api/performance/scorecard-pillars/{pillarId}/company-goal-weights (batch) " +
            "or PUT /api/performance/config/goals/{goalId} (single)."
        );
      } else if (request.strategyId != null && String(request.strategyId).trim() !== "") {
        throw new Error("strategyId on create is only supported for organisational (company) goals.");
      }

      if (request.scorecardWeight !== undefined && request.scorecardWeight !== null) {
        throw new Error(
          "Do not set scorecardWeight on goal create. New goals are created inactive for scorecard weighting; " +
            "set weights using PUT /api/performance/scorecard-pillars/{pillarId}/company-goal-weights (batch) " +
            "or PUT /api/performance/config/goals/{goalId} (single)."
        );
      }

      await this.assertSiblingRollupWeights(request.parentGoalId, request.contributionWeightPercent);

      let assignedToId: string | null =
        request.assignedToId != null && String(request.assignedToId).trim() !== ""
          ? String(request.assignedToId).trim()
          : null;
      if (!assignedToId && request.type === "company") {
        assignedToId = await resolveDefaultCompanyGoalAssigneeId();
      }
      if (!assignedToId && request.type === "department" && request.departmentName) {
        assignedToId = await resolveDefaultDepartmentGoalAssigneeId(request.departmentName);
      }

      const createCurrentValue =
        request.currentValue !== undefined && request.currentValue !== null
          ? Number(request.currentValue)
          : 0;
      const kpiUnit = await goalUnitOfKpi((request as any).kpiId);
      if (kpiUnit) request.targetUnit = kpiUnit;
      const createTargetValue = request.targetValue;
      const progressOnCreate = deriveGoalProgressState({
        currentValue: createCurrentValue,
        targetValue: createTargetValue,
        targetOperator: resolvedTargetOperator,
        isReverseKpi: resolvedIsReverseKpi,
        previousStage: "planning",
        progressPercentage: 0
      });
      // No measurement yet: a "lower is better" goal at 0 is not met, it is unmeasured. Without this a new
      // reverse-KPI goal was born "completed" and refused every check-in and task link.
      if (request.currentValue === undefined || request.currentValue === null) {
        progressOnCreate.status = "active";
        progressOnCreate.stage = "planning";
      }
      const legacyOnCreate = legacyProgressFieldsForGoal(
        {
          targetUnit: request.targetUnit,
          monetaryValue: request.monetaryValue,
          percentValue: request.percentValue,
          targetValue: createTargetValue
        },
        createCurrentValue
      );

      // Create the performance goal with absolute value targets
      const goal = await prisma.performanceGoal.create({
        data: {
          title: request.title,
          description: request.description,
          type: request.type,
          parentGoalId: request.parentGoalId,
          departmentName: request.departmentName,
          ...(performanceContractId ? { performanceContractId } : {}),
          ...(request.type === "company"
            ? { strategyId: companyStrategyId, scorecardWeight: null }
            : {}),
          // Store absolute value targets
          targetValue: request.targetValue,
          targetUnit: request.targetUnit,
          currentValue: createCurrentValue,
          preciseCurrentValue: String(createCurrentValue),
          ...(createTargetValue != null && createTargetValue !== ""
            ? { preciseTargetValue: String(createTargetValue) }
            : {}),
          progressPercentage: progressOnCreate.progressPercentage,
          kpiId: kpiId,
          priority: request.priority || "medium",
          startDate: request.startDate,
          endDate: request.endDate,
          assignedToId,
          createdById: createdById,
          // Company goals participate in BSC scoring only after weights are set.
          status:
            request.type === "company" ? "inactive" : progressOnCreate.status,
          stage: progressOnCreate.stage,
          ...legacyOnCreate,
          // NEW: Enhanced Goal Definition Form Fields
          targetOperator: resolvedTargetOperator,
          isReverseKpi: resolvedIsReverseKpi,
          ...varianceFields(request),
          dataSourceModule: request.dataSourceModule,
          dataSourceField: request.dataSourceField,
          trackingFrequency: request.trackingFrequency,
          nextCheckDate: request.trackingFrequency ? this.calculateNextCheckDate(request.trackingFrequency) : null,
          ...(() => {
            const act = mergeContributionWeightIntoActivities(null, request.contributionWeightPercent);
            return act ? { activities: act as object } : {};
          })(),
          ...(scorecardPillarDb
            ? { scorecardPillar: scorecardPillarDb, pillarId: pillarIdDb ?? null }
            : {}),
          // Governance indicator section (A1/A2/B/C/D) for Board/CEO contracts. The controller
          // already accepted this field but the create() call never persisted it, so every
          // Board/CEO indicator was silently written with scorecardSection=null and never
          // showed up in the board/CEO scorecard's section grouping.
          ...(request.scorecardSection != null && String(request.scorecardSection).trim() !== ""
            ? { scorecardSection: String(request.scorecardSection).trim() }
            : {})
        },
        include: {
          kpi: {
            select: {
              id: true,
              name: true,
              unitCategory: true,
              unit: true,
              unitSymbol: true,
              unitPosition: true,
              scorecardPillar: true
            }
          },
          assignedTo: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          createdBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          parentGoal: {
            select: {
              id: true,
              title: true,
              type: true
            }
          },
          subGoals: {
            select: {
              id: true,
              title: true,
              type: true,
              status: true,
              stage: true
            }
          },
          _count: {
            select: {
              subGoals: true,
              tasks: true
            }
          }
        }
      });

      if (kpiId) {
        await KPIService.syncKpiActiveFromLinkedGoals(kpiId);
      }

      // If an individual goal is created directly under a department goal, auto-create the linked task.
      // (Breakdown endpoints already do this; this covers direct POST /api/performance/goals creates.)
      if (goal.type === "individual" && goal.parentGoal?.type === "department") {
        try {
          const { IndividualGoalToTaskService } = await import("./IndividualGoalToTaskService");
          await IndividualGoalToTaskService.convertIndividualGoalsToTasks(goal.id, createdById);
        } catch (taskError: any) {
          // A goal the caller was told failed must not stay behind half-created.
          await prisma.performanceGoal.delete({ where: { id: goal.id } }).catch(() => undefined);
          if (kpiId) await KPIService.syncKpiActiveFromLinkedGoals(kpiId).catch(() => undefined);
          throw new Error(
            `Failed to create task for individual goal: ${taskError?.message ?? String(taskError)}`
          );
        }
      }

      // Note: Cascading is now manual - use createBreakdownGoals() method separately

      return goal;
    } catch (error) {
      throw error;
    }
  }

  // Create manual breakdown goals for selected departments
  static async createBreakdownGoals(parentGoalId: string, selectedDepartments: string[], breakdownData: any[]) {
    try {
      const parentGoal = await prisma.performanceGoal.findUnique({
        where: { id: parentGoalId }
      });

      if (!parentGoal) {
        throw new Error("Parent goal not found");
      }

      if (parentGoal.type !== "company") {
        throw new Error("Only company goals can be broken down to departments");
      }

      if (String(parentGoal.status).toLowerCase() !== "active") {
        throw new Error("Company goal must be active before breakdown into department goals.");
      }

      const createdGoals = [];

      for (let i = 0; i < selectedDepartments.length; i++) {
        const departmentName = selectedDepartments[i];
        const departmentData = breakdownData[i];

        const hasDeptOperator =
          departmentData.targetOperator !== undefined &&
          departmentData.targetOperator !== null &&
          String(departmentData.targetOperator).trim() !== "";
        const targetOperatorDept = hasDeptOperator
          ? departmentData.targetOperator
          : parentGoal.targetOperator;
        const isReverseKpiDept =
          typeof departmentData.isReverseKpi === "boolean"
            ? departmentData.isReverseKpi
            : hasDeptOperator
              ? String(departmentData.targetOperator).trim() === "<="
              : Boolean(parentGoal.isReverseKpi);

        const deptGoalStart = coerceGoalDateTime(
          departmentData.startDate,
          parentGoal.startDate,
          false
        );
        const performanceContractId = await ensureDepartmentPerformanceContractForGoal({
          departmentName,
          goalStart: deptGoalStart,
          createdById: parentGoal.createdById
        });

        const departmentAssigneeId = await resolveDefaultDepartmentGoalAssigneeId(departmentName);

        // Create department goal with specified target and fields
        const departmentGoal = await prisma.performanceGoal.create({
          data: {
            title: departmentData.title || `${departmentName} Goal: ${parentGoal.title}`,
            description: departmentData.description || `Department goal for ${departmentName} based on: ${parentGoal.title}`,
            type: "department",
            scorecardPillar: parentGoal.scorecardPillar,
            pillarId: parentGoal.pillarId,
            parentGoalId: parentGoalId,
            departmentName: departmentName, // Use hardcoded department name
            performanceContractId,
            targetValue: departmentData.targetValue,
            targetUnit: departmentData.targetUnit || parentGoal.targetUnit,
            currentValue: 0,
            kpiId: parentGoal.kpiId, // Copy KPI from parent goal
            priority: departmentData.priority || parentGoal.priority,
            startDate: deptGoalStart,
            endDate: coerceGoalDateTime(departmentData.endDate, parentGoal.endDate, true),
            assignedToId: departmentAssigneeId,
            createdById: parentGoal.createdById,
            status: "active",
            stage: "planning",
            // Enhanced Goal Definition Form Fields (operator / reverse align with parent unless overridden in breakdown row)
            targetOperator: targetOperatorDept,
            isReverseKpi: isReverseKpiDept,
            dataSourceModule: departmentData.dataSourceModule,
            dataSourceField: departmentData.dataSourceField,
            trackingFrequency: departmentData.trackingFrequency,
            ...(() => {
              const act = mergeContributionWeightIntoActivities(null, departmentData.contributionWeightPercent);
              return act ? { activities: act as object } : {};
            })()
          },
          select: {
            id: true,
            title: true,
            description: true,
            type: true,
            scorecardPillar: true,
            pillarId: true,
            parentGoalId: true,
            departmentName: true,
            targetValue: true,
            targetUnit: true,
            currentValue: true,
            progressPercentage: true,
            targetOperator: true,
            dataSourceModule: true,
            dataSourceField: true,
            trackingFrequency: true,
            lastCheckDate: true,
            nextCheckDate: true,
            kpiId: true,
            isReverseKpi: true,
            status: true,
            priority: true,
            stage: true,
            startDate: true,
            endDate: true,
            completedAt: true,
            assignedToId: true,
            createdById: true,
            activities: true,
            createdAt: true,
            updatedAt: true
            // Exclude monetaryValue, percentValue, monetaryValueAchieved, percentValueAchieved
          }
        });

        createdGoals.push(departmentGoal);
        console.log(`✅ Created department goal for ${departmentName}: ${departmentGoal.id}`);
        if (parentGoal.kpiId) {
          await KPIService.syncKpiActiveFromLinkedGoals(parentGoal.kpiId);
        }
      }

      return createdGoals;
    } catch (error) {
      throw error;
    }
  }

  // Create individual goals for selected users in a department
  static async createIndividualGoals(
    departmentGoalId: string,
    selectedUsers: string[],
    individualData: any[],
    options?: { actingUserId?: string | null }
  ) {
    const breakdownLogTag = "[performance-breakdown:individuals]";
    try {
      console.log(
        breakdownLogTag,
        "createIndividualGoals:start",
        JSON.stringify({
          departmentGoalId,
          userCount: selectedUsers.length,
          rowCount: individualData.length,
          actingUserId: options?.actingUserId ?? null
        })
      );

      const departmentGoal = await prisma.performanceGoal.findUnique({
        where: { id: departmentGoalId }
      });

      if (!departmentGoal) {
        console.warn(breakdownLogTag, "abort: department goal not found", departmentGoalId);
        throw new Error("Department goal not found");
      }

      if (departmentGoal.type !== "department") {
        console.warn(
          breakdownLogTag,
          "abort: parent goal type is not department",
          JSON.stringify({ id: departmentGoal.id, type: departmentGoal.type })
        );
        throw new Error("Only department goals can be broken down to individuals");
      }

      if (String(departmentGoal.status).toLowerCase() !== "active") {
        console.warn(
          breakdownLogTag,
          "abort: department goal not active",
          JSON.stringify({ id: departmentGoal.id, status: departmentGoal.status })
        );
        throw new Error("Department goal must be active before creating individual goals.");
      }

      console.log(
        breakdownLogTag,
        "department goal OK",
        JSON.stringify({
          id: departmentGoal.id,
          title: departmentGoal.title,
          departmentName: departmentGoal.departmentName,
          createdById: departmentGoal.createdById,
          kpiId: departmentGoal.kpiId ?? null
        })
      );

      const createdGoals = [];

      for (let i = 0; i < selectedUsers.length; i++) {
        const userId = selectedUsers[i];
        const userData = individualData[i];
        console.log(
          breakdownLogTag,
          `loop i=${i}`,
          JSON.stringify({
            assignedUserId: userId,
            rowTitle: userData?.title ?? null,
            targetValue: userData?.targetValue ?? null,
            targetUnit: userData?.targetUnit ?? null
          })
        );

        const hasUserOperator =
          userData.targetOperator !== undefined &&
          userData.targetOperator !== null &&
          String(userData.targetOperator).trim() !== "";
        const targetOperatorUser = hasUserOperator
          ? userData.targetOperator
          : departmentGoal.targetOperator;
        const isReverseKpiUser =
          typeof userData.isReverseKpi === "boolean"
            ? userData.isReverseKpi
            : hasUserOperator
              ? String(userData.targetOperator).trim() === "<="
              : Boolean(departmentGoal.isReverseKpi);

        // Create individual goal with specified target and fields
        const individualGoal = await prisma.performanceGoal.create({
          data: {
            title: userData.title || `Individual Goal: ${departmentGoal.title}`,
            description: userData.description || `Individual goal based on: ${departmentGoal.title}`,
            type: "individual",
            scorecardPillar: departmentGoal.scorecardPillar,
            pillarId: departmentGoal.pillarId,
            parentGoalId: departmentGoalId,
            departmentName: departmentGoal.departmentName, // Use same department name
            targetValue: userData.targetValue,
            targetUnit: userData.targetUnit || departmentGoal.targetUnit,
            currentValue: 0,
            kpiId: departmentGoal.kpiId, // Copy KPI from department goal
            priority: userData.priority || departmentGoal.priority,
            startDate: coerceGoalDateTime(userData.startDate, departmentGoal.startDate, false),
            endDate: coerceGoalDateTime(userData.endDate, departmentGoal.endDate, true),
            assignedToId: userId,
            createdById: departmentGoal.createdById,
            status: "active",
            stage: "planning",
            // Enhanced Goal Definition Form Fields (operator / reverse align with department parent unless overridden)
            targetOperator: targetOperatorUser,
            isReverseKpi: isReverseKpiUser,
            dataSourceModule: userData.dataSourceModule,
            dataSourceField: userData.dataSourceField,
            trackingFrequency: userData.trackingFrequency,
            ...(() => {
              const act = mergeContributionWeightIntoActivities(null, userData.contributionWeightPercent);
              return act ? { activities: act as object } : {};
            })()
          }
        });

        console.log(`✅ Created individual goal for user ${userId}: ${individualGoal.id}`);
        console.log(
          breakdownLogTag,
          "individual goal persisted; starting task conversion",
          JSON.stringify({ individualGoalId: individualGoal.id, assignedToId: individualGoal.assignedToId })
        );

        if (departmentGoal.kpiId) {
          await KPIService.syncKpiActiveFromLinkedGoals(departmentGoal.kpiId);
        }

        // Automatically create task for the individual goal (manager/caller as task creator when provided)
        try {
          const { IndividualGoalToTaskService } = await import('./IndividualGoalToTaskService');
          await IndividualGoalToTaskService.convertIndividualGoalsToTasks(
            individualGoal.id,
            options?.actingUserId
          );
          console.log(`✅ Automatically created task for individual goal: ${individualGoal.id}`);
          createdGoals.push(individualGoal);
        } catch (taskError: any) {
          console.error(
            breakdownLogTag,
            "task conversion failed for individual goal",
            individualGoal.id,
            taskError?.message ?? taskError
          );
          console.error(`❌ Failed to create task for individual goal ${individualGoal.id}:`, taskError);
          try {
            await prisma.performanceGoal.delete({ where: { id: individualGoal.id } });
          } catch (cleanupErr) {
            console.error(
              `❌ Failed to cleanup individual goal ${individualGoal.id} after task creation failure:`,
              cleanupErr
            );
          }
          throw new Error(
            `Individual goal was created but linked task failed: ${taskError?.message ?? String(taskError)}`
          );
        }
      }

      return createdGoals;
    } catch (error) {
      throw error;
    }
  }

  // Get all performance goals with filtering
  /** Columns a goal list or picker reads (Performance boot loader, Tasks goal picker, objectives). */
  static LIST_VIEW_SELECT = {
    id: true, title: true, description: true, type: true, status: true, stage: true, priority: true,
    parentGoalId: true, performanceContractId: true, strategyId: true, strategicThemeId: true, kpiId: true,
    assignedToId: true, createdById: true, departmentName: true, scorecardPillar: true, pillarId: true, scorecardWeight: true,
    startDate: true, endDate: true, completedAt: true, createdAt: true, updatedAt: true,
    currentValue: true, targetValue: true, targetUnit: true, targetOperator: true, preciseTargetValue: true, preciseCurrentValue: true,
    measureName: true, progressPercentage: true, confidence: true, lastCheckDate: true, nextCheckDate: true, trackingFrequency: true,
    isReverseKpi: true, isPendingApproval: true, activities: true,
    kpi: { select: { id: true, name: true, unitCategory: true, unit: true, unitSymbol: true, unitPosition: true } },
    assignedTo: { select: { id: true, firstName: true, lastName: true, email: true } },
    _count: { select: { subGoals: true, tasks: true } }
  };

  static async getAllPerformanceGoals(filters: any = {}) {
    try {
      const where: any = {};

      if (filters.type) {
        where.type = filters.type;
      }

      if (filters.status) {
        where.status = filters.status;
      }

      if (filters.departmentName) {
        where.departmentName = filters.departmentName;
      }

      if (filters.assignedToId) {
        where.assignedToId = filters.assignedToId;
      }

      if (filters.parentGoalId) {
        where.parentGoalId = filters.parentGoalId;
      }

      if (filters.kpiId) {
        where.kpiId = filters.kpiId;
      }

      if (filters.strategicThemeId) {
        where.strategicThemeId = filters.strategicThemeId;
      }

      if (Array.isArray(filters.goalIds) && filters.goalIds.length) {
        where.id = { in: filters.goalIds };
      }

      if (filters.scorecardPillar) {
        where.scorecardPillar = filters.scorecardPillar;
      }

      if (filters.pillarId) {
        where.pillarId = filters.pillarId;
      }

      if (filters.search) {
        // MySQL doesn't support mode: 'insensitive', so we use case-insensitive search via SQL
        const searchLower = filters.search.toLowerCase();
        where.OR = [
          { title: { contains: filters.search } },
          { description: { contains: filters.search } }
        ];
      }

      // a period: goals whose own dates overlap it (done in the database, not in the browser)
      if (filters.periodEnd) where.startDate = { lte: new Date(String(filters.periodEnd) + "T23:59:59.999Z") };
      if (filters.periodStart) where.endDate = { gte: new Date(String(filters.periodStart) + "T00:00:00.000Z") };

      if (filters.view === "list") {
        const rows = await prisma.performanceGoal.findMany({ where, select: PerformanceGoalService.LIST_VIEW_SELECT as any, orderBy: { createdAt: 'desc' } });
        return (await enrichPerformanceGoalsForApi(rows.map((goal) => withGoalAttachmentFields(goal)))).map((g: any) => {
          // attachments come back as their own fields; the raw activity JSON is not a list field
          // Null fields are left out of list rows (readers treat a missing field as null); this halves the payload.
          const { activities, attachmentUrls, ...rest } = g;
          const row: any = {};
          for (const [k, v] of Object.entries(rest)) if (v !== null && !(Array.isArray(v) && v.length === 0 && k === "attachments")) row[k] = v;
          if (g.attachments?.length) row.activities = { attachments: activities?.attachments ?? [] };
          return row;
        });
      }

      const goals = await prisma.performanceGoal.findMany({
        where,
        include: {
          kpi: {
            select: {
              id: true,
              name: true,
              unitCategory: true,
              unit: true,
              unitSymbol: true,
              unitPosition: true
            }
          },
          assignedTo: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          createdBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          parentGoal: {
            select: {
              id: true,
              title: true,
              type: true
            }
          },
          strategicTheme: {
            select: {
              id: true,
              name: true,
              description: true,
              color: true,
              status: true
            }
          },
          subGoals: {
            select: {
              id: true,
              title: true,
              type: true,
              status: true,
              stage: true
            }
          },
          _count: {
            select: {
              subGoals: true,
              tasks: true
            }
          }
        },
        orderBy: {
          createdAt: 'desc'
        }
      });

      const withAttachments = goals.map((goal) => withGoalAttachmentFields(goal));
      return enrichPerformanceGoalsForApi(withAttachments);
    } catch (error) {
      throw error;
    }
  }

  /** Fetch goals linked to a specific KPI id (same shape as GET /performance/goals). */
  static async getGoalsByKpiId(kpiId: string) {
    const id = String(kpiId || "").trim();
    if (!id) throw new Error("kpiId is required");
    return this.getAllPerformanceGoals({ kpiId: id });
  }

  /**
   * Same response shape as **GET /api/performance/goals?strategicThemeId=…** (KPI, parent, `strategicTheme` with
   * name/color, `scorecardPillar`, `departmentName`, `type`, subGoals counts, etc.) for org + dept + individual.
   */
  static async getGoalsByStrategicTheme(themeId: string) {
    const theme = await prisma.performanceTheme.findUnique({ where: { id: themeId } });
    if (!theme) {
      throw new Error("Theme not found.");
    }
    return this.getAllPerformanceGoals({ strategicThemeId: themeId });
  }

  /**
   * Full list rows for a set of goal ids (e.g. after tag response) — same include as `getAllPerformanceGoals`.
   */
  static async getPerformanceGoalsByIds(goalIds: string[]) {
    if (!goalIds || goalIds.length === 0) {
      return [];
    }
    return this.getAllPerformanceGoals({ goalIds });
  }

  // Get performance goal by ID
  static async getPerformanceGoalById(id: string) {
    try {
      const goal = await prisma.performanceGoal.findUnique({
        where: { id },
        include: {
          kpi: {
            select: {
              id: true,
              name: true,
              unitCategory: true,
              unit: true,
              unitSymbol: true,
              unitPosition: true
            }
          },
          assignedTo: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          createdBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          parentGoal: {
            select: {
              id: true,
              title: true,
              type: true
            }
          },
          strategicTheme: {
            select: {
              id: true,
              name: true,
              description: true,
              color: true,
              status: true
            }
          },
          subGoals: {
            include: {
              assignedTo: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          },
          tasks: {
            include: {
              creator: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          }
        }
      });

      if (!goal) {
        throw new Error("Performance goal not found");
      }

      return enrichPerformanceGoalForApi(withGoalAttachmentFields(goal));
    } catch (error) {
      throw error;
    }
  }

  // Update performance goal
  static async updatePerformanceGoal(id: string, request: UpdatePerformanceGoalRequest & { actorId?: string }) {
    // A typed-in current value is a correction, not an overwrite: currentValue is the sum of the goal's progress events,
    // so writing it directly was undone by the next check-in and never reached Accounting. It becomes an event of
    // (new value − events so far), which posts or reverses in the GL like any other progress.
    // Clearing the actual (null) returns the row to "no actual recorded": progress events are reversed (so the GL nets to zero) and the
    // recorded markers are cleared, so the scorecard treats it as pending, not as a recorded zero. An explicit 0 stays a recorded zero.
    if (request.currentValue === null) {
      const g1 = await prisma.performanceGoal.findUnique({ where: { id }, select: { id: true, createdById: true } });
      if (!g1) throw new Error("Performance goal not found");
      const agg1 = await prisma.performanceGoalProgressEvent.aggregate({ where: { goalId: id }, _sum: { amount: true } });
      const delta1 = Math.round((0 - Number(agg1._sum.amount || 0)) * 1000) / 1000;
      if (Math.abs(delta1) >= 0.0005) {
        const { PerformanceGoalProgressBridge } = await import("./PerformanceGoalProgressBridge");
        await PerformanceGoalProgressBridge.applyDelta({ goalId: id, delta: delta1, source: "manual", sourceRef: `goal_clear:${Date.now()}`, actorId: request.actorId || g1.createdById } as any);
      }
      await prisma.performanceGoal.update({ where: { id }, data: { currentValue: 0, preciseCurrentValue: null, progressPercentage: 0, lastCheckDate: null, lastSyncedAt: null, manualOverrideAt: null } as any });
      request = { ...request, currentValue: undefined };
    }
    if (request.currentValue !== undefined && request.currentValue !== null && request.currentValue !== "") {
      const nv = Number(request.currentValue);
      if (!Number.isFinite(nv)) throw new Error("Current value must be a number.");
      const g0 = await prisma.performanceGoal.findUnique({ where: { id }, select: { id: true, createdById: true } });
      if (!g0) throw new Error("Performance goal not found");
      const agg = await prisma.performanceGoalProgressEvent.aggregate({ where: { goalId: id }, _sum: { amount: true } });
      const delta = Math.round((nv - Number(agg._sum.amount || 0)) * 1000) / 1000;
      const { PerformanceGoalProgressBridge } = await import("./PerformanceGoalProgressBridge");
      if (Math.abs(delta) >= 0.0005) await PerformanceGoalProgressBridge.applyDelta({ goalId: id, delta, source: "manual", sourceRef: `goal_edit:${Date.now()}`, actorId: request.actorId || g0.createdById });
      // D23: typing the value a goal already holds (e.g. 0 for an 'at most 0' row) is still a recorded actual, not 'no actual yet'.
      else await prisma.performanceGoal.updateMany({ where: { id, lastCheckDate: null, lastSyncedAt: null }, data: { lastCheckDate: new Date(), lastSyncedAt: new Date() } as any });
      request = { ...request, currentValue: undefined };
    }
    try {
      const existingGoal = await prisma.performanceGoal.findUnique({
        where: { id }
      });

      if (!existingGoal) {
        throw new Error("Performance goal not found");
      }

      const nextType = String(request.type ?? existingGoal.type ?? "").toLowerCase();

      let resolvedKpiId: string | null | undefined = request.kpiId;
      if (request.kpiName !== undefined) {
        const name = request.kpiName == null ? "" : String(request.kpiName).trim();
        if (!name) {
          if (nextType === "company") {
            throw new Error("Organisational (company) goals must remain linked to a KPI; kpiName cannot be cleared.");
          }
          resolvedKpiId = null;
        } else {
          const kpi = await prisma.kPI.findFirst({
            where: { name },
            select: { id: true }
          });
          if (!kpi) {
            throw new Error(`KPI '${request.kpiName}' not found`);
          }
          resolvedKpiId = kpi.id;
        }
      }

      if (resolvedKpiId) {
        const kpi = await prisma.kPI.findUnique({
          where: { id: resolvedKpiId }
        });
        if (!kpi) {
          throw new Error("KPI not found");
        }
        if (resolvedKpiId !== existingGoal.kpiId) await assertKpiAssignable(resolvedKpiId, (m) => new Error(m));
      }

      if (nextType === "company") {
        const pendingKpiId =
          resolvedKpiId !== undefined ? resolvedKpiId : existingGoal.kpiId;
        if (!pendingKpiId) {
          resolvedKpiId = await requireCompanyGoalKpiId({
            title: request.title ?? existingGoal.title,
            formulaType: request.formulaType ?? existingGoal.formulaType,
            measureName: request.measureName ?? existingGoal.measureName,
            scorecardPillar: request.scorecardPillar ?? existingGoal.scorecardPillar,
            scorecardSection: request.scorecardSection ?? existingGoal.scorecardSection,
            kpiName: request.kpiName ?? undefined
          });
        }
      }

      if (request.parentGoalId !== undefined && request.parentGoalId !== null) {
        if (request.parentGoalId === id) {
          throw new Error("A goal cannot be its own parent");
        }
        const parentGoal = await prisma.performanceGoal.findUnique({
          where: { id: request.parentGoalId },
          select: { id: true, type: true, status: true }
        });
        if (!parentGoal) {
          throw new Error("Parent goal not found");
        }
        // UAT PM-02-003: walk the proposed parent's ancestors; reaching this goal would close a loop.
        {
          let cursor: string | null = request.parentGoalId;
          const seen = new Set<string>();
          while (cursor && !seen.has(cursor)) {
            if (cursor === id) {
              const msg = "This link would make the goal its own ancestor (a circular goal link). Choose a parent that is not below this goal.";
              // Record the refused change so the incompatible relationship is traceable (UAT PM-02-003 step 4).
              try {
                const { default: AuditService } = await import("./AuditService");
                await AuditService.log({ userId: request.actorId || null, action: "UPDATE_REJECTED", entityType: "PerformanceGoal", entityId: id, oldValues: { parentGoalId: (existingGoal as any)?.parentGoalId ?? null }, newValues: { proposedParentGoalId: request.parentGoalId, reason: "Incompatible relationship: circular parent link. The proposed parent is below this goal, so the change would make the goal its own ancestor." } } as any);
              } catch { /* audit must not mask the validation error */ }
              throw new Error(msg);
            }
            seen.add(cursor);
            const hop = await prisma.performanceGoal.findUnique({ where: { id: cursor }, select: { parentGoalId: true } });
            cursor = hop?.parentGoalId ?? null;
          }
        }
        if (String(parentGoal.status).toLowerCase() !== "active") {
          throw new Error("Parent goal must be active");
        }
        if (nextType === "department" && String(parentGoal.type).toLowerCase() !== "company") {
          throw new Error("Department goals must roll up to a company (organisational) parent goal");
        }
      }

      if (request.departmentName !== undefined && request.departmentName !== null) {
        const validDepartments = await activeDepartmentNames();
        const dept = String(request.departmentName).trim();
        if (dept && !validDepartments.includes(dept)) {
          throw new Error(
            `Invalid department name: ${dept}. Valid departments: ${validDepartments.join(", ")}`
          );
        }
      }

      if (nextType === "department") {
        const dept =
          request.departmentName !== undefined
            ? request.departmentName
            : existingGoal.departmentName;
        if (!dept) {
          throw new Error("departmentName is required for department goals");
        }
      }

      if (nextType === "company" && request.parentGoalId) {
        throw new Error("Company goals cannot have a parent goal");
      }

      const companyPillarMsg =
        'Organisational (company) goals require scorecardPillar: Financial, Customer & Market, Internal Operations, or Learning, Growth & HR (or FINANCIAL, CUSTOMER, INTERNAL_OPS, LEARNING_GROWTH).';
      const pillarData: { scorecardPillar?: string | null; pillarId?: string | null } = {};
      if (nextType === "company") {
        const raw =
          request.scorecardPillar !== undefined
            ? request.scorecardPillar
            : existingGoal.scorecardPillar;
        const normalized = normalizeOrgBscScorecardPillar(raw);
        if (!normalized) {
          throw new Error(companyPillarMsg);
        }
        await ScorecardPillarService.assertCanonicalExists(normalized);
        pillarData.scorecardPillar = normalized;
        pillarData.pillarId = ORG_BSC_CANONICAL_TO_PILLAR_ID[normalized] ?? null;
      } else if (String(existingGoal.type) === "company" && nextType !== "company") {
        pillarData.scorecardPillar = null;
        pillarData.pillarId = null;
      } else if (request.scorecardPillar !== undefined) {
        const normalized = normalizeOrgBscScorecardPillar(request.scorecardPillar);
        if (normalized) {
          await ScorecardPillarService.assertCanonicalExists(normalized);
        }
        pillarData.scorecardPillar = normalized;
        pillarData.pillarId = normalized ? ORG_BSC_CANONICAL_TO_PILLAR_ID[normalized] ?? null : null;
      }

      await this.assertSiblingRollupWeights(
        request.parentGoalId !== undefined ? request.parentGoalId : existingGoal.parentGoalId,
        request.contributionWeightPercent,
        id
      );
      const activitiesPatch = mergeContributionWeightIntoActivities(
        existingGoal.activities,
        request.contributionWeightPercent
      );

      let activitiesForUpdate: Record<string, unknown> | null = activitiesPatch;
      if (request.stretchTargetValue != null) {
        const st = Number(request.stretchTargetValue);
        if (Number.isFinite(st) && st > 0) {
          const base =
            activitiesPatch ||
            (existingGoal.activities != null &&
            typeof existingGoal.activities === "object" &&
            !Array.isArray(existingGoal.activities)
              ? { ...(existingGoal.activities as Record<string, unknown>) }
              : Array.isArray(existingGoal.activities)
                ? { entries: existingGoal.activities as unknown[] }
                : {});
          activitiesForUpdate = { ...base, stretchTargetValue: st };
        }
      }

      if (request.targetType !== undefined || request.targetDate !== undefined || request.actualDate !== undefined) {
        const base: Record<string, any> =
          activitiesForUpdate ||
          (existingGoal.activities != null && typeof existingGoal.activities === "object" && !Array.isArray(existingGoal.activities)
            ? { ...(existingGoal.activities as Record<string, unknown>) }
            : {});
        const dayOnly = (v: unknown, label: string) => {
          const t = String(v ?? "").trim();
          if (!/^\d{4}-\d{2}-\d{2}/.test(t) || Number.isNaN(new Date(t.slice(0, 10)).getTime())) throw new Error(`${label} must be a date (YYYY-MM-DD).`);
          return t.slice(0, 10);
        };
        const nextTargetType = request.targetType !== undefined ? String(request.targetType || "").toLowerCase() : String(base.targetType || "").toLowerCase();
        if (nextTargetType === "date") {
          base.targetType = "date";
          if (request.targetDate !== undefined) base.targetDate = dayOnly(request.targetDate, "targetDate");
          if (!base.targetDate) throw new Error("A date target needs targetDate (YYYY-MM-DD).");
          if (request.actualDate !== undefined) {
            if (request.actualDate === null || String(request.actualDate).trim() === "") delete base.actualDate;
            else base.actualDate = dayOnly(request.actualDate, "actualDate");
          }
        } else if (request.targetType !== undefined) {
          delete base.targetType;
          delete base.targetDate;
          delete base.actualDate;
        }
        activitiesForUpdate = Object.keys(base).length ? base : null;
      }

      let kpiNameForInference: string | null = null;
      let linkedKpiIsReverse: boolean | undefined;
      let linkedKpiAccountType: string | null = null;
      const effectiveKpiId =
        resolvedKpiId !== undefined ? resolvedKpiId : existingGoal.kpiId;
      if (effectiveKpiId) {
        const k = await prisma.kPI.findUnique({
          where: { id: effectiveKpiId },
          select: { name: true, isReverseKpi: true, accountType: true },
        });
        kpiNameForInference = k?.name || null;
        linkedKpiAccountType = k?.accountType ?? null;
        if (k) linkedKpiIsReverse = k.isReverseKpi;
      }

      const inferredReverseFromKpi = inferReverseKpiFromNameOrAccountType(
        kpiNameForInference,
        request.title ?? existingGoal.title,
        linkedKpiAccountType
      );
      // A partial update (binding a source field, a formula type, a title) states no direction: keep the stored one.
      // Re-inferring it from the KPI/name flipped "<=" goals to ">=" whenever the name did not look like a cost.
      const storedOperator = existingGoal.targetOperator ? String(existingGoal.targetOperator).trim() : null;
      const resolvedIsReverseKpi =
        request.isReverseKpi !== undefined
          ? request.isReverseKpi
          : linkedKpiIsReverse === true
            ? true
            : request.targetOperator !== undefined
              ? String(request.targetOperator).trim() === "<="
              : storedOperator
                ? storedOperator === "<="
                : inferredReverseFromKpi;
      const reversePatch = { isReverseKpi: resolvedIsReverseKpi };
      const targetOperatorPatch =
        request.targetOperator !== undefined
          ? { targetOperator: request.targetOperator }
          : resolvedIsReverseKpi
            ? { targetOperator: "<=" }
            : { targetOperator: ">=" };

      const nextTargetValue =
        request.targetValue !== undefined ? request.targetValue : existingGoal.targetValue;
      const nextCurrentValue =
        request.currentValue !== undefined ? request.currentValue : existingGoal.currentValue;
      const effectiveTargetOperator =
        request.targetOperator !== undefined
          ? request.targetOperator
          : existingGoal.targetOperator ??
            (resolvedIsReverseKpi ? "<=" : ">=");

      let progressPatch: Record<string, unknown> = {};
      if (request.targetValue !== undefined || request.currentValue !== undefined) {
        const progressState = deriveGoalProgressState({
          currentValue: nextCurrentValue,
          targetValue: nextTargetValue,
          targetOperator: effectiveTargetOperator,
          isReverseKpi: resolvedIsReverseKpi,
          previousStage: existingGoal.stage,
          progressPercentage: existingGoal.progressPercentage
        });
        const tv = nextTargetValue != null ? parseFloat(String(nextTargetValue)) : 0;
        const cv = nextCurrentValue != null ? parseFloat(String(nextCurrentValue)) : 0;
        progressPatch = {
          progressPercentage: progressState.progressPercentage,
          stage: progressState.stage,
          preciseTargetValue: nextTargetValue != null ? String(nextTargetValue) : null,
          preciseCurrentValue: String(cv),
          ...(request.monetaryValue === undefined && tv > 0 ? { monetaryValue: tv } : {}),
          ...(request.monetaryValueAchieved === undefined ? { monetaryValueAchieved: cv } : {})
        };
      }

      const parentGoalPatch: { parentGoalId?: string | null } = {};
      if (request.parentGoalId !== undefined) {
        parentGoalPatch.parentGoalId = request.parentGoalId;
      } else if (nextType === "company") {
        parentGoalPatch.parentGoalId = null;
      }

      const departmentPatch: { departmentName?: string | null } = {};
      if (request.departmentName !== undefined) {
        departmentPatch.departmentName = request.departmentName;
      } else if (nextType === "company") {
        departmentPatch.departmentName = null;
      }

      // the unit follows the KPI, whatever the caller sends
      if (request.targetUnit !== undefined || resolvedKpiId !== undefined) {
        const current = resolvedKpiId !== undefined ? resolvedKpiId : (await prisma.performanceGoal.findUnique({ where: { id }, select: { kpiId: true } }))?.kpiId;
        const fromKpi = await goalUnitOfKpi(current);
        if (fromKpi) request.targetUnit = fromKpi;
      }

      // Update the goal
      const updatedGoal = await prisma.performanceGoal.update({
        where: { id },
        data: {
          ...pillarData,
          ...parentGoalPatch,
          ...departmentPatch,
          ...(request.title !== undefined && request.title !== "" && { title: request.title }),
          ...(request.description !== undefined && { description: request.description }),
          ...(request.type !== undefined && { type: request.type }),
          // the integration formula (TURNOVER_RATE, IRR, AUM_TOTAL, TOTAL_REVENUE, ...) decides which in-process source feeds the goal
          ...(request.formulaType !== undefined && { formulaType: request.formulaType ? String(request.formulaType).trim().toUpperCase() : null }),
          ...(request.monetaryValue !== undefined && { monetaryValue: request.monetaryValue }),
          ...(request.percentValue !== undefined && { percentValue: request.percentValue }),
          ...(request.monetaryValueAchieved !== undefined && { monetaryValueAchieved: request.monetaryValueAchieved }),
          ...(request.percentValueAchieved !== undefined && { percentValueAchieved: request.percentValueAchieved }),
          ...(resolvedKpiId !== undefined && { kpiId: resolvedKpiId }),
          ...(request.priority !== undefined && { priority: request.priority }),
          ...(request.status !== undefined && { status: request.status }),
          ...(request.stage !== undefined && { stage: request.stage }),
          ...(request.startDate !== undefined && { startDate: request.startDate }),
          ...(request.endDate !== undefined && { endDate: request.endDate }),
          ...(request.assignedToId !== undefined && { assignedToId: request.assignedToId }),
          ...targetOperatorPatch,
          ...varianceFields(request),
          ...(request.targetValue !== undefined && { targetValue: request.targetValue }),
          ...(request.targetUnit !== undefined && { targetUnit: request.targetUnit }),
          ...(request.currentValue !== undefined && {
            currentValue: request.currentValue,
            preciseCurrentValue: String(request.currentValue)
          }),
          ...progressPatch,
          ...(request.dataSourceModule !== undefined && { dataSourceModule: request.dataSourceModule }),
          ...(request.dataSourceField !== undefined && { dataSourceField: request.dataSourceField }),
          ...(request.trackingFrequency !== undefined && { trackingFrequency: request.trackingFrequency }),
          ...reversePatch,
          ...(activitiesForUpdate && { activities: activitiesForUpdate as object }),
          // recording the day a deadline row was done is recording its actual (a date actual has no numeric column to carry the marker)
          ...(request.actualDate !== undefined && request.actualDate !== null && String(request.actualDate).trim() !== "" && { lastCheckDate: new Date() })
        },
        include: {
          kpi: {
            select: {
              id: true,
              name: true,
              unitCategory: true,
              unit: true,
              unitSymbol: true,
              unitPosition: true
            }
          },
          assignedTo: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          createdBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          parentGoal: {
            select: {
              id: true,
              title: true,
              type: true
            }
          },
          subGoals: {
            select: {
              id: true,
              title: true,
              type: true,
              status: true,
              stage: true
            }
          },
          _count: {
            select: {
              subGoals: true,
              tasks: true
            }
          }
        }
      });

      if (existingGoal.kpiId !== updatedGoal.kpiId) {
        if (existingGoal.kpiId) await KPIService.syncKpiActiveFromLinkedGoals(existingGoal.kpiId);
        if (updatedGoal.kpiId) await KPIService.syncKpiActiveFromLinkedGoals(updatedGoal.kpiId);
      }

      await this.refreshPerformanceRiskZoneOnGoal(id);
      if (updatedGoal.parentGoalId) {
        await this.updateParentGoalProgress(updatedGoal.parentGoalId);
      }

      return (
        (await prisma.performanceGoal.findUnique({
          where: { id },
          include: {
            kpi: {
              select: {
                id: true,
                name: true,
                unitCategory: true,
                unitSymbol: true,
                unitPosition: true
              }
            },
            assignedTo: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            },
            createdBy: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            },
            parentGoal: {
              select: {
                id: true,
                title: true,
                type: true
              }
            },
            subGoals: {
              select: {
                id: true,
                title: true,
                type: true,
                status: true,
                stage: true
              }
            },
            _count: {
              select: {
                subGoals: true,
                tasks: true
              }
            }
          }
        })) || updatedGoal
      );
    } catch (error) {
      throw error;
    }
  }

  // Delete performance goal
  static async deletePerformanceGoal(id: string, actorId?: string) {
    try {
      const existingGoal = await prisma.performanceGoal.findUnique({
        where: { id },
        include: {
          _count: {
            select: {
              subGoals: true,
              tasks: true
            }
          }
        }
      });

      if (!existingGoal) {
        throw new Error("Performance goal not found");
      }

      // Check if goal has sub-goals or tasks
      if (existingGoal._count.subGoals > 0) {
        throw new Error("Cannot delete goal with sub-goals");
      }

      // tasks already in the trash do not block the delete; they are detached from the goal along with it
      const liveTasks = existingGoal._count.tasks > 0 ? await prisma.task.count({ where: { goalId: id, isTrashed: false } }) : 0;
      if (liveTasks > 0) {
        throw new Error(`Cannot delete goal with associated tasks (${liveTasks}). Delete or unlink them first.`);
      }
      if (existingGoal._count.tasks > 0) {
        await prisma.task.updateMany({ where: { goalId: id, isTrashed: true }, data: { goalId: null } });
      }

      // whatever this goal holds in the GL is reversed first (its progress events go with it, so the journals would be orphaned)
      const { PerformanceGlPostingService } = await import("./PerformanceGlPostingService");
      await PerformanceGlPostingService.reverseAllForGoal(id, actorId || existingGoal.createdById, "goal_deleted");

      await prisma.performanceGoal.delete({
        where: { id }
      });

      if (existingGoal.kpiId) {
        await KPIService.syncKpiActiveFromLinkedGoals(existingGoal.kpiId);
      }

      if (existingGoal.parentGoalId) {
        await this.updateParentGoalProgress(existingGoal.parentGoalId);
      }

      return { message: "Performance goal deleted successfully" };
    } catch (error) {
      throw error;
    }
  }

  static async uploadGoalAttachmentBase64(
    goalId: string,
    payload: { fileName: string; contentBase64: string; mimeType?: string },
    actorId: string
  ) {
    const goal = await prisma.performanceGoal.findUnique({
      where: { id: goalId },
      select: {
        id: true,
        activities: true
      }
    });

    if (!goal) {
      throw new Error("Performance goal not found");
    }

    const safeFileName = String(payload.fileName || "").trim();
    if (!safeFileName) {
      throw new Error("fileName is required");
    }

    const fileBuffer = decodeGoalAttachmentBase64(payload.contentBase64);
    const uploaded = await FirebaseStorageService.uploadApplicationDocument(
      fileBuffer,
      safeFileName,
      goal.id,
      "PERFORMANCE_GOAL_ATTACHMENT"
    );

    const attachment = {
      fileName: safeFileName,
      fileUrl: uploaded.downloadURL,
      filePath: uploaded.filePath,
      fileSize: fileBuffer.length,
      mimeType: payload.mimeType || null,
      uploadedAt: new Date().toISOString(),
      uploadedBy: actorId
    };

    const baseActivities =
      goal.activities != null && typeof goal.activities === "object" && !Array.isArray(goal.activities)
        ? { ...(goal.activities as Record<string, unknown>) }
        : Array.isArray(goal.activities)
          ? { entries: goal.activities as unknown[] }
          : {};
    const currentAttachments = Array.isArray((baseActivities as any).attachments)
      ? ((baseActivities as any).attachments as unknown[])
      : [];
    const mergedAttachments = [...currentAttachments, attachment];
    const nextActivities = {
      ...baseActivities,
      attachments: mergedAttachments
    };

    await prisma.performanceGoal.update({
      where: { id: goal.id },
      data: {
        activities: nextActivities as object,
        updatedAt: new Date()
      }
    });

    return {
      goalId: goal.id,
      attachment,
      attachments: mergedAttachments
    };
  }

  static async uploadGoalAttachments(
    goalId: string,
    files: any[],
    actorId: string
  ) {
    const goal = await prisma.performanceGoal.findUnique({
      where: { id: goalId },
      select: { id: true, activities: true }
    });
    if (!goal) {
      throw new Error("Performance goal not found");
    }
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error("At least one attachment is required");
    }

    const uploads = await Promise.all(
      files.map(async (file: any) => {
        if ((file?.size || 0) > 5 * 1024 * 1024) {
          throw new Error("Attachment exceeds 5MB limit");
        }
        const uploaded = await FirebaseStorageService.uploadApplicationDocument(
          file.buffer,
          file.originalname,
          goal.id,
          "PERFORMANCE_GOAL_ATTACHMENT"
        );
        return {
          fileName: file.originalname,
          fileUrl: uploaded.downloadURL,
          filePath: uploaded.filePath,
          fileSize: file.size || null,
          mimeType: file.mimetype || null,
          uploadedAt: new Date().toISOString(),
          uploadedBy: actorId
        };
      })
    );

    const baseActivities =
      goal.activities != null && typeof goal.activities === "object" && !Array.isArray(goal.activities)
        ? { ...(goal.activities as Record<string, unknown>) }
        : Array.isArray(goal.activities)
          ? { entries: goal.activities as unknown[] }
          : {};
    const currentAttachments = Array.isArray((baseActivities as any).attachments)
      ? ((baseActivities as any).attachments as unknown[])
      : [];
    const mergedAttachments = [...currentAttachments, ...uploads];
    const nextActivities = { ...baseActivities, attachments: mergedAttachments };

    await prisma.performanceGoal.update({
      where: { id: goal.id },
      data: {
        activities: nextActivities as object,
        updatedAt: new Date()
      }
    });

    return {
      goalId: goal.id,
      attachments: mergedAttachments,
      attachmentUrls: mergedAttachments
        .map((a: any) => a?.fileUrl)
        .filter((u: any) => typeof u === "string" && u.length > 0)
    };
  }

  // Get performance goal statistics
  static async getPerformanceGoalStatistics() {
    try {
      const [
        totalGoals,
        companyGoals,
        departmentGoals,
        individualGoals,
        activeGoals,
        completedGoals
      ] = await Promise.all([
        prisma.performanceGoal.count(),
        prisma.performanceGoal.count({ where: { type: "company" } }),
        prisma.performanceGoal.count({ where: { type: "department" } }),
        prisma.performanceGoal.count({ where: { type: "individual" } }),
        prisma.performanceGoal.count({ where: { status: "active" } }),
        prisma.performanceGoal.count({ where: { status: "completed" } })
      ]);

      // Get goals by scorecard pillar (BSC)
      const goalsByScorecardPillar = await prisma.performanceGoal.groupBy({
        by: ["scorecardPillar"],
        _count: {
          id: true
        }
      });

      // Get goals by department
      const goalsByDepartment = await prisma.performanceGoal.groupBy({
        by: ['departmentName'],
        _count: {
          id: true
        },
        where: {
          departmentName: { not: null }
        }
      });

      return {
        totalGoals,
        companyGoals,
        departmentGoals,
        individualGoals,
        activeGoals,
        completedGoals,
        goalsByScorecardPillar,
        goalsByDepartment
      };
    } catch (error) {
      throw error;
    }
  }

  /**
   * Resolve the KPI used for payroll→goal sync. Prefer catalog `PAYROLL_EXPENSE`, then exact / fuzzy name match
   * (seeded DBs sometimes rename the display label slightly).
   */
  static async resolvePayrollExpenseKpiForSync() {
    const byCode = await prisma.kPI.findFirst({ where: { code: "PAYROLL_EXPENSE" } });
    if (byCode) return byCode;
    const byLegacyName = await prisma.kPI.findFirst({ where: { name: "Payroll Expense" } });
    if (byLegacyName) return byLegacyName;
    const pool = await prisma.kPI.findMany({
      where: {
        OR: [
          { name: { contains: "Payroll" } },
          { catalogDescription: { contains: "payroll" } }
        ]
      },
      take: 40
    });
    const norm = (s: string) => String(s || "").toLowerCase();
    return (
      pool.find((k) => norm(k.name).includes("payroll") && norm(k.name).includes("expense")) ||
      pool.find((k) => norm(k.name).includes("payroll") && norm(k.name).includes("gross")) ||
      null
    );
  }

  /**
   * Re-sum all completed payroll runs per goal window and apply reverse-KPI progress.
   * Use for backfill when stored progress used straight-KPI math.
   */
  static async refreshAllPayrollExpenseGoals(createdById: string): Promise<void> {
    const payrollKPI = await PerformanceGoalService.resolvePayrollExpenseKpiForSync();
    if (!payrollKPI) {
      console.log(
        "⚠️ Payroll Expense KPI not found (expected `code` PAYROLL_EXPENSE). Skipping refresh."
      );
      return;
    }

    const goals = await prisma.performanceGoal.findMany({
      where: {
        OR: [{ kpiId: payrollKPI.id }, { formulaType: "PAYROLL_EXPENSE" }],
        status: { in: ["active", "completed", "in_progress"] }
      },
      select: {
        id: true,
        title: true,
        targetValue: true,
        currentValue: true,
        startDate: true,
        endDate: true,
        monetaryValue: true,
        kpiId: true,
        completedAt: true,
        parentGoalId: true,
        isReverseKpi: true,
        targetOperator: true,
        preciseTargetValue: true,
        allowableVariance: true,
        progressPercentage: true,
        stage: true
      }
    });

    console.log(`🔄 Refreshing ${goals.length} payroll-linked goal(s) (reverse-KPI aware)...`);

    for (const goal of goals) {
      const goalStartDate = new Date(goal.startDate);
      const goalEndDate = new Date(goal.endDate);

      const relevantPayrollRuns = await prisma.payrollRun.findMany({
        where: {
          status: "COMPLETED",
          startDate: { lte: goalEndDate },
          endDate: { gte: goalStartDate }
        },
        select: { totalGrossPay: true }
      });

      // No completed payroll run in the goal window = no data: do not write a 0 or stamp the goal as synced (it stays pending on the scorecard).
      if (!payrollExpenseFeedHasData(relevantPayrollRuns.length)) {
        console.log(`⏭️ Payroll expense goal ${goal.id} skipped: no completed payroll run overlaps its window`);
        continue;
      }

      let totalPayrollExpense = new Decimal(0);
      for (const run of relevantPayrollRuns) {
        if (run.totalGrossPay) {
          totalPayrollExpense = totalPayrollExpense.add(run.totalGrossPay);
        }
      }

      await PerformanceGoalService.applyPayrollExpenseTotalToGoal(
        goal,
        payrollKPI,
        parseFloat(totalPayrollExpense.toString()),
        createdById
      );
    }

    console.log("✅ Payroll expense goal refresh completed");
  }

  /**
   * Push posted GL totals onto company-level financial KPI goals for a period, then roll up parents.
   */
  static async refreshFinancialGoalsFromGl(input: {
    periodStart: Date;
    periodEnd: Date;
    kpiCodes?: string[];
    createdById: string;
  }): Promise<void> {
    const { AccountingGoalSyncService } = await import("./AccountingGoalSyncService");
    const kpiCodes = input.kpiCodes?.length
      ? input.kpiCodes.map((c) => String(c).toUpperCase())
      : undefined;
    console.log(
      `🔄 Syncing financial goals from GL ${input.periodStart.toISOString().slice(0, 10)} .. ${input.periodEnd.toISOString().slice(0, 10)}` +
        (kpiCodes ? ` (KPIs: ${kpiCodes.join(", ")})` : " (all financial KPIs with goals)")
    );
    await AccountingGoalSyncService.runFullSync({
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      actorId: input.createdById,
      kpiCodes
    });
    console.log("✅ Financial GL goal refresh completed");
  }

  private static async applyFinancialGlValueToGoal(
    goal: {
      id: string;
      title: string;
      targetValue: unknown;
      currentValue: unknown;
      startDate: Date;
      endDate: Date;
      monetaryValue: unknown;
      kpiId: string | null;
      completedAt: Date | null;
      parentGoalId: string | null;
      isReverseKpi: boolean | null;
      targetOperator: string | null;
      preciseTargetValue: unknown;
      allowableVariance: unknown;
      progressPercentage: unknown;
      stage: string | null;
    },
    kpi: { name: string; accountType: string | null; isReverseKpi: boolean | null; code: string | null },
    glValue: number,
    createdById: string,
    periodStart: Date,
    periodEnd: Date,
    kpiCode: string
  ): Promise<void> {
    const inferredReverseFromKpi = inferReverseKpiFromNameOrAccountType(
      kpi.name,
      goal.title,
      kpi.accountType
    );
    const effectiveIsReverseKpi =
      goal.isReverseKpi === true || goal.isReverseKpi === false
        ? goal.isReverseKpi
        : kpi.isReverseKpi === true
          ? true
          : kpi.isReverseKpi === false
            ? false
            : inferredReverseFromKpi;
    const effectiveTargetOperator =
      goal.targetOperator !== undefined && goal.targetOperator !== null && goal.targetOperator !== ""
        ? goal.targetOperator
        : effectiveIsReverseKpi
          ? "<="
          : ">=";

    const progressState = deriveGoalProgressState({
      currentValue: glValue,
      targetValue: goal.targetValue,
      targetOperator: effectiveTargetOperator,
      isReverseKpi: effectiveIsReverseKpi,
      previousStage: goal.stage,
      progressPercentage: goal.progressPercentage
    });
    const isCompleted = progressState.isTargetMet;
    const targetValue = goal.targetValue ? parseFloat(goal.targetValue.toString()) : 0;
    const monetaryValue = goal.monetaryValue ? parseFloat(goal.monetaryValue.toString()) : targetValue;

    const performanceRiskZone = resolveGoalEscalationStatus({
      preciseCurrentValue: String(glValue),
      currentValue: glValue,
      preciseTargetValue: goal.preciseTargetValue,
      targetValue: goal.targetValue,
      allowableVariance: goal.allowableVariance,
      isReverseKpi: effectiveIsReverseKpi,
      endDate: goal.endDate as Date
    });

    const updatedGoal = await prisma.performanceGoal.update({
      where: { id: goal.id },
      data: {
        ...(goal.isReverseKpi == null && effectiveIsReverseKpi ? { isReverseKpi: true } : {}),
        ...(goal.targetOperator == null && effectiveIsReverseKpi ? { targetOperator: "<=" } : {}),
        currentValue: glValue,
        preciseCurrentValue: String(glValue),
        monetaryValue,
        monetaryValueAchieved: glValue,
        progressPercentage: progressState.progressPercentage,
        performanceRiskZone,
        performanceRiskZoneAt: new Date(),
        status: progressState.status,
        stage: progressState.stage,
        completedAt: isCompleted ? goal.completedAt ?? new Date() : null,
        syncConfig: {
          source: "posted_journal_lines",
          glKpiCode: kpiCode,
          glPeriodStart: periodStart.toISOString(),
          glPeriodEnd: periodEnd.toISOString(),
          glSyncedAt: new Date().toISOString()
        },
        updatedAt: new Date()
      }
    });

    if (isCompleted && goal.kpiId) {
      await PerformanceGoalService.triggerAccountingIntegration(goal.id, glValue, createdById);
    }

    if (goal.kpiId) {
      await PerformanceGoalService.recalculateKPIProgress(goal.kpiId).catch((e) =>
        console.error(`[GL sync] KPI recalc failed for ${goal.kpiId}:`, e)
      );
    }

    if (goal.parentGoalId) {
      await PerformanceGoalService.updateParentGoalProgress(goal.parentGoalId).catch((err) =>
        console.warn(`[GL sync] parent rollup failed for ${goal.id}:`, err?.message)
      );
    }

    console.log(
      `✅ GL sync goal ${updatedGoal.title}: ${glValue} → ${progressState.progressPercentage}% (${progressState.stage})`
    );
  }

  private static async applyPayrollExpenseTotalToGoal(
    goal: {
      id: string;
      title: string;
      targetValue: unknown;
      currentValue: unknown;
      startDate: Date;
      endDate: Date;
      monetaryValue: unknown;
      kpiId: string | null;
      completedAt: Date | null;
      parentGoalId: string | null;
      isReverseKpi: boolean | null;
      targetOperator: string | null;
      preciseTargetValue: unknown;
      allowableVariance: unknown;
      progressPercentage: unknown;
      stage: string | null;
    },
    payrollKPI: { name: string; accountType: string | null; isReverseKpi: boolean | null },
    totalPayrollValue: number,
    createdById: string
  ): Promise<void> {
    const targetValue = goal.targetValue ? parseFloat(goal.targetValue.toString()) : 0;

    const inferredReverseFromKpi = inferReverseKpiFromNameOrAccountType(
      payrollKPI.name,
      goal.title,
      payrollKPI.accountType
    );
    const effectiveIsReverseKpi =
      goal.isReverseKpi === true || goal.isReverseKpi === false
        ? goal.isReverseKpi
        : payrollKPI.isReverseKpi === true
          ? true
          : payrollKPI.isReverseKpi === false
            ? false
            : inferredReverseFromKpi;
    const effectiveTargetOperator =
      goal.targetOperator !== undefined && goal.targetOperator !== null && goal.targetOperator !== ""
        ? goal.targetOperator
        : effectiveIsReverseKpi
          ? "<="
          : ">=";

    const progressState = deriveGoalProgressState({
      currentValue: totalPayrollValue,
      targetValue: goal.targetValue,
      targetOperator: effectiveTargetOperator,
      isReverseKpi: effectiveIsReverseKpi,
      previousStage: goal.stage,
      progressPercentage: goal.progressPercentage
    });
    const isCompleted = progressState.isTargetMet;

    const monetaryValue = goal.monetaryValue ? parseFloat(goal.monetaryValue.toString()) : targetValue;

    const performanceRiskZone = resolveGoalEscalationStatus({
      preciseCurrentValue: String(totalPayrollValue),
      currentValue: totalPayrollValue,
      preciseTargetValue: goal.preciseTargetValue,
      targetValue: goal.targetValue,
      allowableVariance: goal.allowableVariance,
      isReverseKpi: effectiveIsReverseKpi,
      endDate: goal.endDate as Date
    });

    const updatedGoal = await prisma.performanceGoal.update({
      where: { id: goal.id },
      data: {
        ...(goal.isReverseKpi == null && effectiveIsReverseKpi ? { isReverseKpi: true } : {}),
        ...(goal.targetOperator == null && effectiveIsReverseKpi ? { targetOperator: "<=" } : {}),
        currentValue: totalPayrollValue,
        preciseCurrentValue: String(totalPayrollValue),
        monetaryValue,
        monetaryValueAchieved: totalPayrollValue,
        progressPercentage: progressState.progressPercentage,
        performanceRiskZone,
        status: progressState.status,
        stage: progressState.stage,
        completedAt: isCompleted ? goal.completedAt ?? new Date() : null,
        // freshness stamp for the Integrations page and goal cards (payroll was the one feed that never set it)
        lastSyncedAt: new Date(),
        lastSyncedValue: totalPayrollValue,
        // listed on the Integrations page as a Payroll feed (kept current in-process, never fetched)
        dataSourceModule: "payroll",
        syncEndpointPath: "in-process://payroll-runs",
        updatedAt: new Date()
      },
      include: {
        parentGoal: { select: { id: true } }
      }
    });

    // audit trail: every other feed leaves a progress event with its source and time; the payroll feed left none
    try {
      // the event ledger drives the goal actual, so the delta is taken against the ledger sum (not the stored value)
      const agg = await prisma.performanceGoalProgressEvent.aggregate({ where: { goalId: goal.id }, _sum: { amount: true } });
      const prev = Number(agg._sum.amount ?? 0);
      const delta = Math.round((totalPayrollValue - (Number.isFinite(prev) ? prev : 0)) * 100) / 100;
      if (delta !== 0) {
        const { PerformanceGoalProgressEventService } = await import("./PerformanceGoalProgressEventService");
        await PerformanceGoalProgressEventService.recordEvent({ goalId: goal.id, amount: delta, recordedAt: new Date(), source: "integration", sourceRef: `payroll_runs:${Date.now()}`, createdById });
      }
    } catch (e: any) {
      console.warn(`[payroll expense] progress event failed for ${goal.id}:`, e?.message);
    }

    await PerformanceGoalService.refreshPerformanceRiskZoneOnGoal(goal.id).catch(() => undefined);

    console.log(
      `   ✅ Updated goal "${goal.title}": $${totalPayrollValue.toFixed(2)}/$${targetValue.toFixed(2)} (${Number(progressState.progressPercentage).toFixed(1)}%, reverse=${effectiveIsReverseKpi}, completed=${isCompleted})`
    );

    // Do not roll up payroll expense totals to parents here — each linked goal receives the
    // same gross-pay aggregate; parent rollup would overwrite the company goal with weighted child %.

    if (goal.kpiId) {
      try {
        await PerformanceGoalService.recalculateKPIProgress(goal.kpiId);
      } catch (kpiError) {
        console.error(`   ⚠️ Failed to recalculate KPI progress for ${goal.kpiId}:`, kpiError);
      }
    }
  }

  /**
   * Sync payroll data to performance goals linked to Payroll Expense KPI
   * Called after payroll run is processed to update goal progress
   */
  static async syncPayrollToGoals(payrollRunId: string, totalGrossPay: Decimal, createdById: string): Promise<void> {
    try {
      console.log('🔄 Syncing payroll data to performance goals...');
      console.log(`   Payroll Run ID: ${payrollRunId}`);
      console.log(`   Total Gross Pay: ${totalGrossPay.toString()}`);

      const payrollKPI = await PerformanceGoalService.resolvePayrollExpenseKpiForSync();

      if (!payrollKPI) {
        console.log(
          '⚠️ Payroll Expense KPI not found (expected `code` PAYROLL_EXPENSE or name containing "Payroll" + "Expense"). Skipping goal sync.'
        );
        return;
      }

      console.log(`   Found Payroll Expense KPI: ${payrollKPI.id} (${payrollKPI.name}${payrollKPI.code ? `, code=${payrollKPI.code}` : ""})`);

      // Get payroll run to check date range
      const payrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId },
        select: {
          endDate: true,
          startDate: true
        }
      });

      if (!payrollRun) {
        console.log('⚠️ Payroll run not found. Skipping goal sync.');
        return;
      }

      const payrollStartDate = new Date(payrollRun.startDate);
      const payrollEndDate = new Date(payrollRun.endDate);

      // Company payroll total applies to root goals only; sub-goals track contributions/tasks.
      const goals = await prisma.performanceGoal.findMany({
        where: {
          OR: [{ kpiId: payrollKPI.id }, { formulaType: "PAYROLL_EXPENSE" }],
          parentGoalId: null,
          status: {
            in: ['active', 'completed', 'in_progress']
          }
        },
        select: {
          id: true,
          title: true,
          targetValue: true,
          currentValue: true,
          startDate: true,
          endDate: true,
          monetaryValue: true,
          kpiId: true,
          completedAt: true,
          parentGoalId: true,
          isReverseKpi: true,
          targetOperator: true,
          preciseTargetValue: true,
          allowableVariance: true,
          progressPercentage: true,
          stage: true
        }
      });

      console.log(`   Found ${goals.length} goal(s) linked to Payroll Expense KPI`);

      // Update each goal
      for (const goal of goals) {
        const goalStartDate = new Date(goal.startDate);
        const goalEndDate = new Date(goal.endDate);

        // Require **interval overlap** between payroll run and goal (not only payroll end inside goal)
        if (!dateRangesOverlap(payrollStartDate, payrollEndDate, goalStartDate, goalEndDate)) {
          console.log(
            `   ⏭️ Skipping goal "${goal.title}" — payroll run [${payrollStartDate.toISOString()} .. ${payrollEndDate.toISOString()}] does not overlap goal [${goalStartDate.toISOString()} .. ${goalEndDate.toISOString()}]`
          );
          continue;
        }

        // Sum all COMPLETED payroll runs whose pay period **overlaps** the goal window
        const relevantPayrollRuns = await prisma.payrollRun.findMany({
          where: {
            status: 'COMPLETED',
            startDate: { lte: goalEndDate },
            endDate: { gte: goalStartDate }
          },
          select: {
            totalGrossPay: true
          }
        });

        let totalPayrollExpense = new Decimal(0);
        for (const run of relevantPayrollRuns) {
          if (run.totalGrossPay) {
            totalPayrollExpense = totalPayrollExpense.add(run.totalGrossPay);
          }
        }

        await PerformanceGoalService.applyPayrollExpenseTotalToGoal(
          goal,
          payrollKPI,
          parseFloat(totalPayrollExpense.toString()),
          createdById
        );
        // Payroll GL is posted by PayrollService; goal sync only updates progress.
      }

      console.log('✅ Payroll-to-goals sync completed');
    } catch (error) {
      console.error('❌ Error syncing payroll to goals:', error);
      // Don't throw - we don't want to fail payroll processing if goal sync fails
    }
  }

  /**
   * Update parent goal progress based on child goals
   */
  static async rollupParentChainFromLeaf(leafGoalId: string): Promise<{
    companyGoalId: string | null;
    companyGoal: { id: string; kpi: unknown; parentGoalId: string | null; title: string; targetUnit: string | null; createdById: string; formulaType: string | null } | null;
  }> {
    const leaf = await prisma.performanceGoal.findUnique({
      where: { id: leafGoalId },
      select: { parentGoalId: true }
    });
    if (!leaf?.parentGoalId) {
      return { companyGoalId: null, companyGoal: null };
    }

    const ancestorIds: string[] = [];
    let cursor: string | null = leaf.parentGoalId;
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      ancestorIds.push(cursor);
      const hop = await prisma.performanceGoal.findUnique({
        where: { id: cursor },
        select: { parentGoalId: true }
      });
      cursor = hop?.parentGoalId ?? null;
    }

    if (!ancestorIds.length) {
      return { companyGoalId: null, companyGoal: null };
    }

    const parentRollupInclude = {
      kpi: {
        select: {
          accountType: true,
          name: true,
          code: true,
          catalogDescription: true,
          catalogDepartmentName: true,
          accountNumber: true,
          journalEntryType: true,
          isFinancial: true
        }
      },
      subGoals: {
        select: {
          id: true,
          activities: true,
          currentValue: true,
          targetValue: true,
          targetOperator: true,
          isReverseKpi: true,
          scorecardWeight: true,
          progressPercentage: true,
          targetUnit: true,
          stage: true,
          status: true
        }
      }
    } as const;

    let companyGoalId: string | null = null;
    let companyGoal: Awaited<ReturnType<typeof prisma.performanceGoal.findUnique>> | null = null;

    // Process leaf-adjacent parent first; re-fetch each level so subGoals reflect
    // updates from the level below (batch findMany left company rollup stale).
    for (const parentId of ancestorIds) {
      const parentGoal = await prisma.performanceGoal.findUnique({
        where: { id: parentId },
        include: parentRollupInclude
      });
      if (!parentGoal) continue;
      if (String(parentGoal.type || "").toLowerCase() === "company") {
        companyGoalId = parentGoal.id;
        companyGoal = parentGoal;
      }
      await this.applyParentRollupFromLoadedGoal(parentGoal);
    }

    return {
      companyGoalId,
      companyGoal: companyGoal
        ? {
            id: companyGoal.id,
            kpi: companyGoal.kpi,
            parentGoalId: companyGoal.parentGoalId,
            title: companyGoal.title,
            targetUnit: companyGoal.targetUnit,
            createdById: companyGoal.createdById,
            formulaType: companyGoal.formulaType
          }
        : null
    };
  }

  static async applyParentRollupFromLoadedGoal(parentGoal: {
    id: string;
    targetValue: unknown;
    targetOperator: string | null;
    isReverseKpi: boolean | null;
    preciseTargetValue: string | null;
    allowableVariance: unknown;
    endDate: Date | null;
    stage: string | null;
    parentGoalId: string | null;
    type?: string | null;
    targetUnit?: string | null;
    kpi?: { accountType: string | null } | null;
    subGoals: Parameters<typeof computeParentRollupFromChildren>[0];
  }): Promise<void> {
    if (!parentGoal.subGoals || parentGoal.subGoals.length === 0) {
      const parentRiskZone = resolveGoalEscalationStatus({
        currentValue: 0,
        preciseCurrentValue: "0",
        targetValue: parentGoal.targetValue,
        preciseTargetValue: parentGoal.preciseTargetValue,
        allowableVariance: parentGoal.allowableVariance,
        isReverseKpi: parentGoal.isReverseKpi,
        endDate: parentGoal.endDate
      });

      await prisma.performanceGoal.update({
        where: { id: parentGoal.id },
        data: {
          currentValue: 0,
          preciseCurrentValue: "0",
          progressPercentage: 0,
          stage: "planning",
          status: "active",
          performanceRiskZone: parentRiskZone,
          performanceRiskZoneAt: new Date(),
          updatedAt: new Date()
        }
      });
      return;
    }

    const rollup = computeParentRollupFromChildren(
      parentGoal.subGoals as Parameters<typeof computeParentRollupFromChildren>[0],
      parentGoal.targetValue,
      {
        targetOperator: parentGoal.targetOperator,
        isReverseKpi: parentGoal.isReverseKpi,
        accountType: parentGoal.kpi?.accountType ?? null,
        targetUnit: parentGoal.targetUnit
      }
    );
    // SRD (calculateGoalRollup step 3.2/3.4): a parent that is also measured directly takes the HIGHER of its
    // direct progress and the weighted roll-up of its children. Direct = the recorded progress ledger of this goal.
    const directAgg = await prisma.performanceGoalProgressEvent.aggregate({
      where: { goalId: parentGoal.id },
      _sum: { amount: true },
      _count: { _all: true }
    });
    if (directAgg._count._all > 0) {
      const directValue = Number(directAgg._sum.amount ?? 0);
      const directPct = round(
        computeAchievementPercent({
          currentValue: directValue,
          targetValue: parentGoal.targetValue,
          targetOperator: parentGoal.targetOperator,
          isReverseKpi: parentGoal.isReverseKpi
        }),
        BSC_WEIGHTED_AGGREGATION_DECIMALS
      );
      if (directPct > rollup.progressPercentage) {
        rollup.progressPercentage = directPct;
        rollup.suggestedCurrentValue = directValue;
      }
    }
    const { stage: newStage, status: newStatus } = deriveParentStageFromRollup({
      allCompleted: rollup.allCompleted,
      anyInProgress: rollup.anyInProgress,
      weightedProgress: rollup.progressPercentage,
      suggestedCurrentValue: rollup.suggestedCurrentValue,
      subGoalCount: parentGoal.subGoals.length,
      previousStage: parentGoal.stage || "planning"
    });

    const parentRiskZone = resolveGoalEscalationStatus({
      currentValue: rollup.suggestedCurrentValue,
      preciseCurrentValue: String(rollup.suggestedCurrentValue),
      targetValue: parentGoal.targetValue,
      preciseTargetValue: parentGoal.preciseTargetValue,
      allowableVariance: parentGoal.allowableVariance,
      isReverseKpi: parentGoal.isReverseKpi,
      endDate: parentGoal.endDate
    });

    await prisma.performanceGoal.update({
      where: { id: parentGoal.id },
      data: {
        currentValue: rollup.suggestedCurrentValue,
        preciseCurrentValue: String(rollup.suggestedCurrentValue),
        progressPercentage: rollup.progressPercentage,
        stage: newStage,
        status: newStatus,
        performanceRiskZone: parentRiskZone,
        performanceRiskZoneAt: new Date(),
        updatedAt: new Date()
      }
    });
  }

  /** Roll-up weights of goals under one parent may not total more than 100% (a silent rescale would hide a bad plan). */
  static async assertSiblingRollupWeights(parentGoalId: string | null | undefined, weight: unknown, excludeGoalId?: string) {
    if (!parentGoalId || weight === undefined || weight === null || weight === "") return;
    const w = Number(weight);
    if (!Number.isFinite(w) || w < 0 || w > 100) throw new Error("Roll-up weight must be between 0 and 100.");
    const siblings = await prisma.performanceGoal.findMany({
      where: { parentGoalId, ...(excludeGoalId ? { id: { not: excludeGoalId } } : {}), status: { not: "cancelled" } },
      select: { id: true, activities: true, scorecardWeight: true }
    });
    let total = w;
    for (const sib of siblings) {
      const x = parseContributionWeightPercentFromActivities(sib.activities);
      if (x != null) total += x;
    }
    if (total > 100.0001) {
      throw new Error(`Roll-up weights under this parent would total ${Math.round(total * 100) / 100}%; they must not exceed 100%.`);
    }
  }

  static async updateParentGoalProgress(parentGoalId: string): Promise<void> {
    try {
      const parentGoal = await prisma.performanceGoal.findUnique({
        where: { id: parentGoalId },
        include: {
          kpi: { select: { accountType: true } },
          subGoals: {
            select: {
              id: true,
              activities: true,
              currentValue: true,
              targetValue: true,
              targetOperator: true,
              isReverseKpi: true,
              scorecardWeight: true,
              progressPercentage: true,
              stage: true,
              status: true
            }
          }
        }
      });

      if (!parentGoal) {
        return;
      }

      await this.applyParentRollupFromLoadedGoal(parentGoal);

      if (parentGoal.parentGoalId) {
        await this.updateParentGoalProgress(parentGoal.parentGoalId);
      }
    } catch (error) {
      console.error(`❌ Error updating parent goal progress for ${parentGoalId}:`, error);
      throw error;
    }
  }

  /**
   * Recalculate KPI progress based on all linked goals
   */
  static async recalculateKPIProgress(kpiId: string): Promise<void> {
    try {
      const kpi = await prisma.kPI.findUnique({
        where: { id: kpiId },
        include: {
          performanceGoals: {
            select: {
              id: true,
              monetaryValue: true,
              monetaryValueAchieved: true,
              percentValue: true,
              percentValueAchieved: true,
              currentValue: true,
              targetValue: true,
              status: true
            }
          }
        }
      });

      if (!kpi) {
        return;
      }

      const {
        totalMonetaryTarget,
        totalMonetaryAchieved,
        totalPercentTarget,
        totalPercentAchieved
      } = KPIService.aggregateGoalsForKpiProgress(kpi.performanceGoals);

      const monetaryPct =
        totalMonetaryTarget > 0
          ? Math.min((totalMonetaryAchieved / totalMonetaryTarget) * 100, 100)
          : 0;
      const percentPct =
        totalPercentTarget > 0
          ? Math.min((totalPercentAchieved / totalPercentTarget) * 100, 100)
          : 0;

      // KPI row has no stored progress %; KPIService reads the same aggregates on demand.
      console.log(
        `   ✅ KPI ${kpiId} aggregates (aligned with task/goal updates): value ${totalMonetaryAchieved}/${totalMonetaryTarget} (${monetaryPct.toFixed(1)}%), percent ${totalPercentAchieved}/${totalPercentTarget} (${percentPct.toFixed(1)}%)`
      );
    } catch (error) {
      console.error(`❌ Error recalculating KPI progress for ${kpiId}:`, error);
      throw error;
    }
  }
}

