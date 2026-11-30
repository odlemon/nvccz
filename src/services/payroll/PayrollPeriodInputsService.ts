// @ts-nocheck
/**
 * Period inputs for one employee in one payroll run, computed before the statutory engine runs:
 * employment window and proration (joiners/leavers), effective-dated basic salary segments,
 * approved unpaid leave, approved time-and-attendance hours, loan/advance recoveries, non-cash
 * benefits and blocking exceptions (missing or failed attendance).
 *
 * Synthetic policies agreed for UAT (labelled on every explanation so they are recomputable):
 *  - Proration divisor = calendar days in the period. Basic earned = sum(salary_i x days_i / divisor).
 *  - Unpaid leave day = salary on that day / divisor, for each requested workday inside the period.
 *  - Hourly employees (employees.hourly_rate set) are paid from APPROVED time entries only:
 *    NORMAL x rate as basic, OVERTIME x entry rate, UNPAID_LEAVE hours deducted at entry rate.
 *  - Loans/advances recover min(instalment, outstanding) each period from the first period; in the
 *    final-pay month the whole outstanding balance is recovered, capped at net pay after statutory
 *    deductions. Anything not recovered stays open on the loan (never written off silently).
 *  - Non-cash benefits (allowance_types.is_non_cash) are added to the taxable base only: they raise
 *    PAYE but are not cash, so gross cash, net pay and the bank file exclude them.
 *
 * All tables are raw-SQL (scripts/sql/payroll_lifecycle_and_inputs.sql).
 */
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../utils/database";
import { runCached } from "./payrollRunCache";
import { employmentWindowForPeriod, payrollDayKey, payrollDayCount, type EmploymentWindow } from "./payrollPeriodRoster";

const money = (d: Decimal) => d.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const dec = (v: any) => new Decimal(v == null ? "0" : v.toString());

export type PeriodInputs = {
  window: EmploymentWindow;
  period: string; // YYYY-MM
  hourly: boolean;
  basicSegments: Array<{ from: string; to: string; days: number; monthlySalary: string; amount: string }>;
  basicEarned: Decimal;
  allowanceFactor: Decimal;
  unpaidLeave: { days: number; dates: string[]; amount: Decimal; requestIds: string[] };
  time: {
    normalHours: Decimal; normalRate: Decimal; normalAmount: Decimal;
    overtime: Array<{ hours: string; rate: string; amount: string; approvedBy: string | null; approvedAt: string | null; sourceRecordId: string; batchRef: string | null }>;
    overtimeAmount: Decimal;
    unpaidHours: Decimal; unpaidAmount: Decimal;
    pendingExcluded: Array<{ hourType: string; hours: string; sourceRecordId: string }>;
    sources: Array<{ hourType: string; hours: string; rate: string; source: string; batchRef: string | null; sourceRecordId: string }>;
  };
  loans: Array<{ loanId: string; reference: string | null; loanType: string; opening: Decimal; instalment: Decimal; requested: Decimal; finalSettlement: boolean }>;
  nonCash: Array<{ allowanceTypeId: string; name: string; amount: Decimal }>;
  corrections: Array<{ id: string; originalPeriod: string; item: string; payDelta: Decimal; taxDelta: Decimal; oldPaye: string; newPaye: string }>;
  exceptions: string[];
  notes: string[];
};

async function rows(sql: string, ...args: any[]): Promise<any[]> {
  return prisma.$queryRawUnsafe(sql, ...args) as any;
}

export function periodKeyFor(date: Date | string): string {
  return payrollDayKey(date as any)!.slice(0, 7);
}

function weekday(day: string): boolean {
  const d = new Date(`${day}T00:00:00Z`).getUTCDay();
  return d !== 0 && d !== 6;
}

function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** Monthly basic in force on each day: salary history if any, else the employee's current basic. */
async function salaryTimeline(employee: any): Promise<(day: string) => Decimal> {
  const history = await rows(
    `SELECT basic_salary AS basic, DATE_FORMAT(effective_from, '%Y-%m-%d') AS fromDay
       FROM payroll_salary_history WHERE employee_id = ? ORDER BY effective_from ASC`,
    employee.id,
  );
  const fallback = dec(employee.basicSalary);
  return (day: string) => {
    let current: Decimal | null = null;
    for (const h of history) if (h.fromDay <= day) current = dec(h.basic);
    return current ?? (history.length ? dec(history[0].basic) : fallback);
  };
}

export async function loanBalances(employeeId: string, excludeRunId?: string) {
  const loans = await rows(
    `SELECT l.id, l.reference, l.loan_type AS loanType, l.principal, l.instalment, l.first_period AS firstPeriod, l.status,
            COALESCE((SELECT SUM(x.amount) FROM payroll_loan_ledger x
                       WHERE x.loan_id = l.id AND x.entry_type <> 'DISBURSEMENT' ${excludeRunId ? "AND (x.payroll_run_id IS NULL OR x.payroll_run_id <> ?)" : ""}), 0) AS recovered
       FROM payroll_loans l WHERE l.employee_id = ? ORDER BY l.created_at ASC`,
    ...(excludeRunId ? [excludeRunId, employeeId] : [employeeId]),
  );
  return loans.map((l) => ({ ...l, outstanding: dec(l.principal).sub(dec(l.recovered)) }));
}

export async function loadPeriodInputs(employee: any, run: { id: string; startDate: Date; endDate: Date }): Promise<PeriodInputs> {
  const window = employmentWindowForPeriod(employee, { startDate: run.startDate, endDate: run.endDate });
  const period = periodKeyFor(run.endDate);
  const notes: string[] = [];
  const exceptions: string[] = [];
  const divisor = new Decimal(window.divisor);
  const hourlyRate = (await rows(`SELECT hourly_rate AS r FROM employees WHERE id = ?`, employee.id))[0]?.r;
  const hourly = hourlyRate !== null && hourlyRate !== undefined;
  const salaryOn = await salaryTimeline(employee);

  // Basic salary segments over the employed window (salary changes split the window).
  const basicSegments: PeriodInputs["basicSegments"] = [];
  let basicEarned = new Decimal(0);
  if (!hourly && window.employedDays > 0) {
    let segStart = window.start;
    let segSalary = salaryOn(window.start);
    const days = eachDay(window.start, window.end);
    for (let i = 1; i <= days.length; i++) {
      const day = days[i];
      const salary = day ? salaryOn(day) : null;
      if (!day || !salary!.eq(segSalary)) {
        const to = days[i - 1];
        const n = payrollDayCount(segStart, to);
        const amount = money(segSalary.mul(n).div(divisor));
        basicSegments.push({ from: segStart, to, days: n, monthlySalary: segSalary.toFixed(2), amount: amount.toFixed(2) });
        basicEarned = basicEarned.add(amount);
        if (day) { segStart = day; segSalary = salary!; }
      }
    }
    const fullMonth = basicSegments.length === 1 && window.employedDays === window.divisor;
    if (fullMonth) {
      basicEarned = dec(basicSegments[0].monthlySalary);
      basicSegments[0].amount = basicEarned.toFixed(2);
    } else {
      notes.push(
        `Basic prorated on calendar days (divisor ${window.divisor}): ` +
          basicSegments.map((s) => `${s.from} to ${s.to}: ${s.monthlySalary} x ${s.days}/${window.divisor} = ${s.amount}`).join("; "),
      );
    }
  }
  if (window.joiner) notes.push(`Joiner: employed from ${window.start} (${window.employedDays} of ${window.divisor} days).`);
  if (window.leaver) notes.push(`Final pay: employment ended ${window.end} (${window.employedDays} of ${window.divisor} days).`);
  const allowanceFactor = window.employedDays >= window.divisor ? new Decimal(1) : new Decimal(window.employedDays).div(divisor);
  if (allowanceFactor.lt(1)) notes.push(`Fixed allowances prorated by ${window.employedDays}/${window.divisor}.`);

  // Approved unpaid leave inside the employed window: one deduction per workday, never doubled by overlaps.
  const leave = await rows(
    `SELECT id, DATE_FORMAT(start_date,'%Y-%m-%d') AS s, DATE_FORMAT(end_date,'%Y-%m-%d') AS e
       FROM payroll_leave_requests
      WHERE employee_id = ? AND status = 'APPROVED' AND is_paid = 0 AND end_date >= ? AND start_date <= ?`,
    employee.id, window.start, window.end,
  );
  const unpaidDates = new Set<string>();
  for (const l of leave) {
    for (const day of eachDay(l.s > window.start ? l.s : window.start, l.e < window.end ? l.e : window.end)) {
      if (weekday(day)) unpaidDates.add(day);
    }
  }
  let unpaidAmount = new Decimal(0);
  if (!hourly) for (const day of unpaidDates) unpaidAmount = unpaidAmount.add(salaryOn(day).div(divisor));
  unpaidAmount = money(unpaidAmount);
  const unpaidDays = [...unpaidDates].sort();
  if (unpaidDays.length && !hourly) {
    notes.push(`Unpaid leave ${unpaidDays.length} day(s) (${unpaidDays.join(", ")}): basic / ${window.divisor} x ${unpaidDays.length} = ${unpaidAmount.toFixed(2)} deducted.`);
  }

  // Time and attendance: only APPROVED entries pay; pending ones are listed as excluded.
  const entries = await rows(
    `SELECT hour_type AS hourType, hours, rate, status, source, batch_ref AS batchRef, source_record_id AS sourceRecordId,
            approved_by AS approvedBy, DATE_FORMAT(approved_at,'%Y-%m-%d %H:%i') AS approvedAt
       FROM payroll_time_entries WHERE employee_id = ? AND period = ? ORDER BY created_at ASC`,
    employee.id, period,
  );
  const approved = entries.filter((e) => e.status === "APPROVED");
  const sum = (list: any[]) => list.reduce((a, e) => a.add(dec(e.hours)), new Decimal(0));
  const normal = approved.filter((e) => e.hourType === "NORMAL");
  const normalHours = sum(normal);
  const normalRate = normal.length ? dec(normal[0].rate) : dec(hourlyRate);
  const normalAmount = money(normal.reduce((a, e) => a.add(dec(e.hours).mul(dec(e.rate))), new Decimal(0)));
  const overtime = approved.filter((e) => e.hourType === "OVERTIME").map((e) => ({
    hours: dec(e.hours).toFixed(2), rate: dec(e.rate).toFixed(2), amount: money(dec(e.hours).mul(dec(e.rate))).toFixed(2),
    approvedBy: e.approvedBy, approvedAt: e.approvedAt, sourceRecordId: e.sourceRecordId, batchRef: e.batchRef,
  }));
  const overtimeAmount = overtime.reduce((a, o) => a.add(dec(o.amount)), new Decimal(0));
  const unpaidEntries = approved.filter((e) => e.hourType === "UNPAID_LEAVE");
  const unpaidHours = sum(unpaidEntries);
  const unpaidHoursAmount = money(unpaidEntries.reduce((a, e) => a.add(dec(e.hours).mul(dec(e.rate))), new Decimal(0)));
  const pendingExcluded = entries.filter((e) => e.status !== "APPROVED").map((e) => ({ hourType: e.hourType, hours: dec(e.hours).toFixed(2), sourceRecordId: e.sourceRecordId }));
  if (hourly) {
    basicEarned = normalAmount;
    if (normalHours.gt(0)) notes.push(`Hours worked: ${normalHours.toFixed(2)} approved hours x ${normalRate.toFixed(2)} = ${normalAmount.toFixed(2)} (source ${[...new Set(normal.map((e) => e.batchRef || e.source))].join(", ")}).`);
    const failed = await runCached(`failedTimeSync:${period}`, () => rows(
      `SELECT batch_ref AS ref, error FROM payroll_time_sync_batches b
        WHERE period = ? AND status = 'FAILED'
          AND NOT EXISTS (SELECT 1 FROM payroll_time_sync_batches ok WHERE ok.status = 'SUCCESS' AND (ok.batch_ref = b.batch_ref OR (ok.period = b.period AND ok.source = b.source AND ok.created_at > b.created_at)))
        ORDER BY created_at DESC LIMIT 1`,
      period,
    ));
    if (failed.length) exceptions.push(`Attendance sync ${failed[0].ref} failed and has not been retried successfully: ${failed[0].error}. Hours are incomplete.`);
    if (normalHours.lte(0)) exceptions.push(`No approved attendance hours for ${period}. Import and approve hours before finalising.`);
  }
  if (overtime.length) notes.push(`Overtime: ${overtime.map((o) => `${o.hours}h x ${o.rate} = ${o.amount} (approved ${o.approvedAt} by ${o.approvedBy})`).join("; ")}.`);
  if (unpaidHours.gt(0)) notes.push(`Unpaid leave hours: ${unpaidHours.toFixed(2)}h deducted = ${unpaidHoursAmount.toFixed(2)}.`);
  if (pendingExcluded.length) notes.push(`Not paid (awaiting approval): ${pendingExcluded.map((p) => `${p.hourType} ${p.hours}h`).join(", ")}.`);

  // Loans and advances.
  const loans: PeriodInputs["loans"] = [];
  for (const l of await loanBalances(employee.id, run.id)) {
    if (l.status !== "ACTIVE" || l.firstPeriod > period || l.outstanding.lte(0)) continue;
    const finalSettlement = window.leaver;
    const requested = finalSettlement ? l.outstanding : Decimal.min(dec(l.instalment), l.outstanding);
    loans.push({ loanId: l.id, reference: l.reference, loanType: l.loanType, opening: l.outstanding, instalment: dec(l.instalment), requested: money(requested), finalSettlement });
  }
  if (window.leaver && loans.length) {
    notes.push(`Final pay with open ${loans.length === 1 ? "loan" : "loans"}: recovering the outstanding balance, capped at net pay; any remainder stays open on the loan.`);
  }

  // Approved prior-period statutory corrections not yet applied elsewhere (UAT PAY-TAX-017).
  const corrections = (await rows(
    `SELECT id, original_period AS originalPeriod, item, pay_delta AS payDelta, tax_delta AS taxDelta, old_paye AS oldPaye, new_paye AS newPaye
       FROM payroll_statutory_corrections
      WHERE employee_id = ? AND ((status = 'APPROVED' AND applied_run_id IS NULL) OR (status IN ('APPROVED','APPLIED') AND applied_run_id = ?))`,
    employee.id, run.id,
  )).map((c) => ({ id: c.id, originalPeriod: c.originalPeriod, item: c.item, payDelta: money(dec(c.payDelta)), taxDelta: money(dec(c.taxDelta)), oldPaye: dec(c.oldPaye).toFixed(2), newPaye: dec(c.newPaye).toFixed(2) }));
  for (const c of corrections) notes.push(`Correction to ${c.originalPeriod} (${c.item}): pay ${c.payDelta.toFixed(2)}, PAYE/AIDS ${c.taxDelta.toFixed(2)} (PAYE ${c.oldPaye} to ${c.newPaye}).`);

  // Non-cash benefits among the employee's active components.
  const nonCash = (await rows(
    `SELECT s.allowanceTypeId AS id, t.name, s.amount FROM salary_structures s JOIN allowance_types t ON t.id = s.allowanceTypeId
      WHERE s.employeeId = ? AND t.is_non_cash = 1 AND s.isActive = 1 AND s.effectiveDate <= ? AND (s.endDate IS NULL OR s.endDate >= ?)`,
    employee.id, window.end, window.start,
  ).catch(() => [])).map((r) => ({ allowanceTypeId: r.id, name: r.name, amount: money(dec(r.amount)) }));
  if (nonCash.length) notes.push(`Non-cash benefits (taxed, not paid in cash): ${nonCash.map((n) => `${n.name} ${n.amount.toFixed(2)}`).join(", ")}.`);

  return {
    window, period, hourly, basicSegments, basicEarned, allowanceFactor,
    unpaidLeave: { days: unpaidDays.length, dates: unpaidDays, amount: hourly ? new Decimal(0) : unpaidAmount, requestIds: leave.map((l) => l.id) },
    time: { normalHours, normalRate, normalAmount, overtime, overtimeAmount, unpaidHours, unpaidAmount: unpaidHoursAmount, pendingExcluded,
      sources: approved.map((e) => ({ hourType: e.hourType, hours: dec(e.hours).toFixed(2), rate: dec(e.rate).toFixed(2), source: e.source, batchRef: e.batchRef, sourceRecordId: e.sourceRecordId })) },
    loans, nonCash, corrections, exceptions, notes,
  };
}

/** Catalogue rows for system-generated lines, created on first use. */
export async function ensureSystemPayrollTypes(actorId?: string) {
  const creator = actorId || (await prisma.user.findFirst({ select: { id: true }, orderBy: { createdAt: "asc" } }))?.id;
  const allowance = async (code: string, name: string, isTaxable = true) =>
    (await prisma.allowanceTypes.findUnique({ where: { code } })) ||
    prisma.allowanceTypes.create({ data: { code, name, isTaxable, createdById: creator, description: "System line generated by payroll inputs." } });
  const deduction = async (code: string, name: string) =>
    (await prisma.deductionTypes.findUnique({ where: { code } })) ||
    prisma.deductionTypes.create({ data: { code, name, rate: 0, isStatutory: false, effectiveDate: new Date("2000-01-01"), createdById: creator, description: "System line generated by payroll inputs." } });
  // GL defaults for system deductions when the catalogue row has no mapping yet: loan and advance
  // recoveries reduce the staff-loan receivable asset; a PAYE correction posts with PAYE.
  const mapIfMissing = async (row: any, accountId?: string | null) => {
    if (row && !row.glAccountId && accountId) return prisma.deductionTypes.update({ where: { id: row.id }, data: { glAccountId: accountId } });
    return row;
  };
  const receivable = (await prisma.chartOfAccounts.findFirst({
    where: { isActive: true, accountType: { contains: "Asset" }, OR: [{ accountName: { contains: "Staff Loan" } }, { accountName: { contains: "Employee Loan" } }] },
    select: { id: true },
  }))?.id;
  const payeAccount = (await prisma.deductionTypes.findUnique({ where: { code: "PAYE" }, select: { glAccountId: true } }))?.glAccountId;
  return {
    overtime: await allowance("PAY_OVERTIME", "Overtime"),
    unpaidLeave: await allowance("PAY_UNPAID_LEAVE", "Unpaid leave"),
    loan: await mapIfMissing(await deduction("STAFF_LOAN", "Staff loan recovery"), receivable),
    advance: await mapIfMissing(await deduction("STAFF_ADVANCE", "Salary advance recovery"), receivable),
    correctionEarning: await allowance("PAY_PRIOR_CORRECTION", "Prior-period correction", false),
    payeCorrection: await mapIfMissing(await deduction("PAYE_CORRECTION", "PAYE correction"), payeAccount),
  };
}
