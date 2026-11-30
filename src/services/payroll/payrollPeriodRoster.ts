export type PayrollPeriodBounds = {
  startDate: Date;
  endDate: Date;
};

export type PayrollEmployeeLifecycleEvent = {
  employeeId: string;
  action: string;
  occurredAt: Date | string;
};

type PayrollEmployeeForPeriod = {
  id: string;
  contractEffectiveDate?: Date | string | null;
  createdAt?: Date | string | null;
  terminated?: boolean | null;
  terminatedAt?: Date | string | null;
  isActive?: boolean | null;
  lifecycleStatus?: string | null;
  salaryStructures?: Array<{
    effectiveDate: Date | string;
    endDate?: Date | string | null;
    isActive?: boolean | null;
  }>;
};

export type PayrollRosterExclusion = {
  employeeId: string;
  reason: string;
};

function dayKey(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function lifecycleStateForAction(action: string): "ACTIVE" | "SUSPENDED" | "TERMINATED" | null {
  const normalized = String(action || "").toUpperCase();
  if (normalized.endsWith("EMPLOYEE_SUSPENDED") || normalized === "EMPLOYEE_SUSPENDED") return "SUSPENDED";
  if (normalized.endsWith("EMPLOYEE_REINSTATED") || normalized === "EMPLOYEE_REINSTATED") return "ACTIVE";
  if (normalized.endsWith("EMPLOYEE_REHIRED") || normalized === "EMPLOYEE_REHIRED") return "ACTIVE";
  if (normalized.endsWith("EMPLOYEE_TERMINATED") || normalized === "EMPLOYEE_TERMINATED") return "TERMINATED";
  return null;
}

/**
 * Monthly payroll with joiner/leaver proration (UAT PAY-EMP-006/007, RUN-009/010).
 * An employee is eligible when any day of employment falls in the period; the
 * calculation pays only the employed days (see employmentWindowForPeriod). A
 * termination inside the period is the final-pay month; after it, the employee
 * is excluded from normal payroll.
 */
export function isEmployeeEligibleForPayrollPeriod(
  employee: PayrollEmployeeForPeriod,
  period: PayrollPeriodBounds,
  lifecycleEvents: PayrollEmployeeLifecycleEvent[] = [],
  asOfDate: Date = new Date(),
): { eligible: boolean; reason?: string } {
  const periodStart = dayKey(period.startDate);
  const periodEnd = dayKey(period.endDate);
  const contractStart = dayKey(employee.contractEffectiveDate);
  const currentDay = dayKey(asOfDate);
  if (!periodStart || !periodEnd || !currentDay) return { eligible: false, reason: "Invalid payroll period date." };
  if (!contractStart) return { eligible: false, reason: "Employment effective date is missing." };
  if (contractStart > periodEnd) {
    return { eligible: false, reason: `Employment starts on ${contractStart}, after this period.` };
  }

  const terminationDay = dayKey(employee.terminatedAt);
  if (employee.terminated && !terminationDay) {
    return { eligible: false, reason: "Termination date is missing, so historical employment cannot be established." };
  }
  if (terminationDay && terminationDay < periodStart) {
    return { eligible: false, reason: `Employment ended on ${terminationDay}, before this period. Pay after exit only through an approved adjustment.` };
  }
  const finalPayPeriod = Boolean(terminationDay && terminationDay <= periodEnd);

  const events = lifecycleEvents
    .map((event) => ({ state: lifecycleStateForAction(event.action), day: dayKey(event.occurredAt) }))
    .filter((event) => event.state && event.day)
    .sort((left, right) => left.day!.localeCompare(right.day!));

  const isHistorical = periodEnd < currentDay;
  if (!isHistorical) {
    const currentState = String(employee.lifecycleStatus || (employee.terminated ? "TERMINATED" : employee.isActive ? "ACTIVE" : "SUSPENDED")).toUpperCase();
    if (!finalPayPeriod && (!employee.isActive || employee.terminated || currentState !== "ACTIVE")) {
      return { eligible: false, reason: `Current employment status is ${currentState}.` };
    }
  } else {
    // Reconstruct status at period start from dated lifecycle events. Current
    // isActive/lifecycleStatus is deliberately not used as the historical state.
    let state: "ACTIVE" | "SUSPENDED" | "TERMINATED" = "ACTIVE";
    for (const event of events) {
      if (event.day! >= periodStart) break;
      state = event.state!;
    }
    if (state !== "ACTIVE") {
      return { eligible: false, reason: `Lifecycle history says ${state} before the period.` };
    }
    const transitionDuringPeriod = events.find((event) => event.day! >= periodStart && event.day! <= periodEnd && event.state !== "TERMINATED");
    if (transitionDuringPeriod) {
      return { eligible: false, reason: "Employment status changed during the period; proration is not supported." };
    }

    const currentState = String(employee.lifecycleStatus || (employee.terminated ? "TERMINATED" : employee.isActive ? "ACTIVE" : "SUSPENDED")).toUpperCase();
    if (currentState !== "ACTIVE") {
      const laterTransition = events.some((event) => event.day! > periodEnd && event.state === currentState);
      const explicitLaterTermination = currentState === "TERMINATED" && Boolean(terminationDay && terminationDay >= periodStart);
      if (!laterTransition && !explicitLaterTermination) {
        return { eligible: false, reason: "Current non-active status has no dated audit event proving it began after this historical period." };
      }
    }
  }

  return { eligible: true };
}

/** Salary structures must cover the full monthly run; historical eligibility
 * follows their effective/end dates, not their current active flag. */
export function isSalaryStructureEffectiveForPayrollPeriod(
  structure: { effectiveDate: Date | string; endDate?: Date | string | null; isActive?: boolean | null },
  period: PayrollPeriodBounds,
  asOfDate: Date = new Date(),
): boolean {
  const periodStart = dayKey(period.startDate);
  const periodEnd = dayKey(period.endDate);
  const effective = dayKey(structure.effectiveDate);
  const ends = dayKey(structure.endDate);
  const currentDay = dayKey(asOfDate);
  if (!periodStart || !periodEnd || !effective || !currentDay) return false;
  if (effective > periodStart || (ends && ends < periodEnd)) return false;
  const isHistorical = periodEnd < currentDay;
  return isHistorical || structure.isActive !== false;
}

export function effectiveSalaryStructuresForPayrollPeriod<T extends { effectiveDate: Date | string; endDate?: Date | string | null; isActive?: boolean | null }>(
  structures: T[],
  period: PayrollPeriodBounds,
  asOfDate: Date = new Date(),
): T[] {
  return structures.filter((structure) => isSalaryStructureEffectiveForPayrollPeriod(structure, period, asOfDate));
}

function dayCount(fromDay: string, toDay: string): number {
  return Math.round((Date.parse(`${toDay}T00:00:00Z`) - Date.parse(`${fromDay}T00:00:00Z`)) / 86400000) + 1;
}

export type EmploymentWindow = {
  periodStart: string;
  periodEnd: string;
  start: string;
  end: string;
  employedDays: number;
  /** Calendar days in the period: the proration divisor (synthetic policy: monthly salary / days in month). */
  divisor: number;
  joiner: boolean;
  leaver: boolean;
};

/** The part of the period the employee was employed: contract start to termination, clipped to the period. */
export function employmentWindowForPeriod(
  employee: { contractEffectiveDate?: Date | string | null; terminatedAt?: Date | string | null; terminated?: boolean | null },
  period: PayrollPeriodBounds,
): EmploymentWindow {
  const periodStart = dayKey(period.startDate)!;
  const periodEnd = dayKey(period.endDate)!;
  const contractStart = dayKey(employee.contractEffectiveDate);
  const terminationDay = dayKey(employee.terminatedAt);
  const start = contractStart && contractStart > periodStart ? contractStart : periodStart;
  const end = terminationDay && terminationDay < periodEnd ? terminationDay : periodEnd;
  return {
    periodStart,
    periodEnd,
    start,
    end,
    employedDays: end < start ? 0 : dayCount(start, end),
    divisor: dayCount(periodStart, periodEnd),
    joiner: start > periodStart,
    leaver: Boolean(terminationDay && terminationDay <= periodEnd),
  };
}

export { dayKey as payrollDayKey, dayCount as payrollDayCount };
