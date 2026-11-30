// @ts-nocheck
/**
 * Payroll lifecycle and inputs (UAT 2026-11 gap build). Tables: scripts/sql/payroll_lifecycle_and_inputs.sql.
 *
 *   GET  /runs/:id/preview                      calculate a run without saving anything
 *   POST /employees/:id/salary-changes          effective-dated basic salary      GET same
 *   POST /employees/:id/terminate-effective     terminate with an effective date and reason
 *   POST /employees/:id/rehire                  new employment episode            GET /employees/:id/episodes
 *   PUT  /employees/:id/pay-basis               hourly rate (null = salaried)
 *   POST /loans  GET /loans  GET /loans/:id
 *   POST /leave-requests  GET /leave-requests  POST /leave-requests/:id/approve|reject  GET /leave-transactions
 *   POST /employee/leave-requests  GET /employee/leave-history                (self-service)
 *   POST /time-entries/import  POST /time-entries/sync  POST /time-entries/:id/approve  GET /time-entries  GET /time-sync-batches
 *   PUT  /allowance-types/:id/policy  GET /allowance-exceptions  POST /allowance-exceptions/:id/approve|reject
 *   POST /fx-rate-requests  GET /fx-rate-requests  POST /fx-rate-requests/:id/approve|reject
 *   POST /statutory/versions  GET /statutory/versions  POST /statutory/versions/:id/approve|reject
 *   POST /statutory-corrections  GET /statutory-corrections  POST /statutory-corrections/:id/approve|reject
 *   GET  /payslip-deliveries
 */
import { Request, Response } from "express";
import { randomUUID } from "crypto";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import { PayrollAuditService } from "../services/payroll/PayrollAuditService";
import { PayrollService } from "../services/PayrollService";
import { EmployeeTerminationService } from "../services/EmployeeTerminationService";
import { loadPeriodInputs, ensureSystemPayrollTypes, loanBalances, periodKeyFor } from "../services/payroll/PayrollPeriodInputsService";
import { withPayrollRunCache, mapWithConcurrency, PAYROLL_EMPLOYEE_CONCURRENCY } from "../services/payroll/payrollRunCache";
import { calculateEmployeePayrollWithLegs, resolveRunFxRate, attachSalaryCurrency } from "../services/payroll/PayrollDualCurrencyService";
import { calculateProgressivePaye, loadLevyConfig } from "../services/payroll/ZimraStatutoryEngine";
import {
  employmentWindowForPeriod,
  effectiveSalaryStructuresForPayrollPeriod,
  isEmployeeEligibleForPayrollPeriod,
} from "../services/payroll/payrollPeriodRoster";

const id = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 22)}`;
const q = (sql: string, ...a: any[]) => prisma.$queryRawUnsafe(sql, ...a) as Promise<any[]>;
const x = (sql: string, ...a: any[]) => prisma.$executeRawUnsafe(sql, ...a);
const dec = (v: any) => new Decimal(v == null ? "0" : v.toString());
const isDay = (v: any) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;
const isPeriod = (v: any) => typeof v === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const userOf = (req: Request) => (req as any).user;
const audit = (req: Request, action: string, entityType: string, entityId: string, entityLabel: string, detail: string, eventClass = "Change") =>
  PayrollAuditService.record({ action, eventClass, entityType, entityId, entityLabel, detail, actor: userOf(req), req }).catch(() => undefined);

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
const fail = (status: number, message: string) => { throw new HttpError(status, message); };
function handler(fn: (req: Request, res: Response) => Promise<any>) {
  return async (req: Request, res: Response) => {
    try {
      const data = await fn(req, res);
      if (!res.headersSent) res.json({ success: true, data });
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error("[PayrollLifecycle]", e);
      res.status(status).json({ success: false, message: e?.message || "Request failed" });
    }
  };
}

async function employeeOr404(employeeId: string) {
  const e = await prisma.employee.findUnique({ where: { id: employeeId }, include: { user: { select: { firstName: true, lastName: true, email: true } } } });
  if (!e) fail(404, "Employee not found");
  return e;
}
const nameOf = (e: any) => `${e.user?.firstName || ""} ${e.user?.lastName || ""}`.trim();

function workdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

export class PayrollLifecycleController {
  // ---------------------------------------------------------------- run preview
  static preview = handler((req) => withPayrollRunCache(() => PayrollLifecycleController.previewRun(req)));
  static async previewRun(req: any) {
    const stage = Date.now(); const t0 = stage; const timings: Record<string, number> = {};
    const run = await prisma.payrollRun.findUnique({ where: { id: req.params.id } });
    if (!run) fail(404, "Payroll run not found");
    const period = run.calendarPeriodId ? await prisma.payrollCalendarPeriod.findUnique({ where: { id: run.calendarPeriodId } }) : null;
    if (!period) fail(400, "This run is not linked to an open pay-group calendar period.");
    const groupRows = await q(
      "SELECT id FROM employees WHERE pay_group_id = ? AND ((`isActive` = 1 AND `terminated` = 0) OR (`terminated` = 1 AND `terminatedAt` >= ?))",
      period.payGroupId, run.startDate,
    );
    const candidates = groupRows.length ? await attachSalaryCurrency(await prisma.employee.findMany({
      where: { id: { in: groupRows.map((r) => r.id) } },
      include: { user: { select: { firstName: true, lastName: true } }, salaryStructures: { include: { allowanceType: true, currency: true } } },
      orderBy: { employeeNumber: "asc" },
    })) : [];
    const bounds = { startDate: run.startDate, endDate: run.endDate };
    const asOf = new Date();
    let fx = new Decimal(0);
    // Until the run is processed, preview resolves the approved rate effective for the period
    // end, exactly as processing will (UAT PAY-FX-008); a processed run shows its locked rate.
    const locked = ["PROCESSING", "COMPLETED", "PAID", "REVERSED"].includes(String(run.status));
    try { fx = !locked ? new Decimal((await (await import("../services/payroll/PayrollFxService")).resolvePayrollUsdZigQuote(run.endDate)).rate.toString()) : await resolveRunFxRate(run); } catch { fx = dec(run.fxRateUsdZig); }
    const fxDetail = await PayrollService.describeRunFxRate(run.endDate, fx);
    const runStatutory = await PayrollService.describeStatutoryVersions(run.endDate);
    const systemTypes = await ensureSystemPayrollTypes();
    const employees = [], excluded = [], exceptions = [];
    const eligibleForRun: any[] = [];
    const inputsByEmployee = new Map<string, any>();
    timings.setup = Date.now() - t0;
    for (const employee of candidates) {
      const check = isEmployeeEligibleForPayrollPeriod(employee, bounds, [], asOf);
      if (!check.eligible) { excluded.push({ employeeNumber: employee.employeeNumber, name: nameOf(employee), reason: check.reason }); continue; }
      eligibleForRun.push(employee);
    }
    // Period inputs and calculations run with a bounded number in flight (NFR-003); results keep roster order.
    let mark = Date.now();
    const loadedInputs = await mapWithConcurrency(eligibleForRun, PAYROLL_EMPLOYEE_CONCURRENCY, (employee) => loadPeriodInputs(employee, run));
    eligibleForRun.forEach((employee, i) => inputsByEmployee.set(employee.id, loadedInputs[i]));
    timings.inputs = Date.now() - mark; mark = Date.now();
    // The same blocking checks processing applies, all listed together (UAT PAY-RUN-005).
    const payGroup = await prisma.payrollPayGroup.findUnique({ where: { id: period.payGroupId }, include: { currencies: true } });
    const blocking = payGroup ? await PayrollService.collectRunBlockingIssues({ payrollRun: run, payGroup, periodEmployees: eligibleForRun, inputsByEmployee }) : [];
    const byNumber = new Map(eligibleForRun.map((e: any) => [e.employeeNumber, e]));
    for (const text of blocking) {
      const number = text.split(" ")[0].replace(/:$/, "");
      const who = byNumber.get(number);
      exceptions.push({ employeeNumber: who ? number : null, name: who ? nameOf(who) : null, exception: who ? text.slice(text.indexOf(" ") + 1) : text });
    }
    timings.blockingChecks = Date.now() - mark; mark = Date.now();
    const calcResults = await mapWithConcurrency(eligibleForRun, PAYROLL_EMPLOYEE_CONCURRENCY, async (employee) => {
      const inputs = inputsByEmployee.get(employee.id);
      const window = employmentWindowForPeriod(employee, bounds);
      const prepared = { ...employee, salaryStructures: effectiveSalaryStructuresForPayrollPeriod(employee.salaryStructures, { startDate: new Date(`${window.start}T00:00:00Z`), endDate: new Date(`${window.end}T00:00:00Z`) }, asOf) };
      const effectiveDate = window.end < window.periodEnd ? new Date(`${window.end}T00:00:00Z`) : run.endDate;
      try {
        return { calc: await calculateEmployeePayrollWithLegs(prepared, effectiveDate, fx, { periodStartDate: window.joiner ? new Date(`${window.start}T00:00:00Z`) : run.startDate, asOfDate: asOf, inputs, systemTypes }) };
      } catch (e: any) { return { error: e }; }
    });
    timings.calculate = Date.now() - mark;
    // PAY-INT-006: labour allocation uses the department / cost centre in force at period end
    // (a processed run shows the snapshot frozen at processing).
    const { PayrollDepartmentHistoryService } = await import("../services/payroll/PayrollDepartmentHistoryService");
    const deptAt = await PayrollDepartmentHistoryService.departmentsAsOf(eligibleForRun.map((e: any) => e.id), run.endDate);
    if (locked) {
      const snapRows = await q("SELECT employeeId, department_name AS d, cost_centre AS c, DATE_FORMAT(department_effective_from,'%Y-%m-%d') AS f FROM employee_payrolls WHERE payrollRunId = ? AND department_name IS NOT NULL", run.id);
      for (const r of snapRows) deptAt.set(r.employeeId, { departmentName: r.d, costCentre: r.c, effectiveFrom: r.f, source: "RUN_SNAPSHOT" });
    }
    eligibleForRun.forEach((employee, i) => {
      const inputs = inputsByEmployee.get(employee.id);
      const { calc, error } = calcResults[i] as any;
      try {
        if (error) throw error;
        employees.push({
          employeeNumber: employee.employeeNumber, name: nameOf(employee),
          basic: calc.basicSalary.toFixed(2), gross: calc.grossPay.toFixed(2), deductions: calc.totalDeductions.toFixed(2), net: calc.netPay.toFixed(2),
          earnings: calc.allowances.map((a: any) => ({ type: a.type, amount: dec(a.amount).toFixed(2), taxable: a.isTaxable })),
          deductionLines: calc.deductions.filter((d: any) => dec(d.amount).gt(0)).map((d: any) => ({ type: d.type, amount: dec(d.amount).toFixed(2), currency: d.currencyCode })),
          salarySource: calc.salarySource,
          department: deptAt.get(employee.id)?.departmentName ?? null, costCentre: deptAt.get(employee.id)?.costCentre ?? null,
          departmentEffectiveFrom: deptAt.get(employee.id)?.effectiveFrom ?? null, departmentSource: deptAt.get(employee.id)?.source ?? null,
          explanation: PayrollService.withStatutory(PayrollService.explainInputs(inputs, calc, fxDetail), runStatutory),
        });
      } catch (e: any) {
        exceptions.push({ employeeNumber: employee.employeeNumber, name: nameOf(employee), exception: e.message });
      }
    });
    timings.total = Date.now() - t0;
    console.info(`[Payroll] preview ${run.id}: ${eligibleForRun.length} employees, stage ms ${JSON.stringify(timings)}`);
    const pendingFx = await q("SELECT rate, DATE_FORMAT(effective_date,'%Y-%m-%d') AS effectiveDate FROM payroll_fx_rate_requests WHERE status = 'PENDING' AND effective_date <= ? ORDER BY effective_date", run.endDate);
    const alloc = new Map<string, any>();
    for (const e of employees as any[]) {
      const key = `${e.department || "No department"}|${e.costCentre || "No cost centre"}`;
      const g = alloc.get(key) || { department: e.department || "No department", costCentre: e.costCentre || "No cost centre", employees: 0, gross: 0 };
      g.employees += 1; g.gross = Math.round((g.gross + Number(e.gross)) * 100) / 100; alloc.set(key, g);
    }
    const labourAllocation = [...alloc.values()].map((g) => ({ ...g, gross: g.gross.toFixed(2) }));
    return { run: { id: run.id, payPeriod: run.payPeriod, status: run.status, fxRateUsdZig: fx.toString(), fxRateEffectiveDate: fxDetail.effectiveDate, fxRateSource: fxDetail.source, fxRateLocked: locked }, pendingFxRatesNotApplied: pendingFx, employees, excluded, exceptions, labourAllocation, departmentAsOf: run.endDate.toISOString().slice(0, 10) };
  }

  // ---------------------------------------------------------------- salary changes
  static listSalaryChanges = handler(async (req) =>
    q("SELECT id, basic_salary AS basicSalary, DATE_FORMAT(effective_from,'%Y-%m-%d') AS effectiveFrom, reason, created_by AS createdBy, created_at AS createdAt FROM payroll_salary_history WHERE employee_id = ? ORDER BY effective_from", req.params.id));

  static scheduleSalaryChange = handler(async (req) => {
    const e = await employeeOr404(req.params.id);
    const { basicSalary, effectiveFrom, reason } = req.body || {};
    const amount = Number(basicSalary);
    if (!Number.isFinite(amount) || amount <= 0) fail(400, "Basic salary must be a number above zero.");
    if (!isDay(effectiveFrom)) fail(400, "Effective date must be a real date (YYYY-MM-DD).");
    const finalised = await q(
      "SELECT r.payPeriod AS p FROM employee_payrolls ep JOIN payroll_runs r ON r.id = ep.payrollRunId WHERE ep.employeeId = ? AND r.status = 'COMPLETED' AND r.endDate >= ? LIMIT 1",
      e.id, effectiveFrom,
    ).catch(() => []);
    if (finalised.length) fail(409, `${finalised[0].p} is already finalised for this employee. Date the change after it; corrections to a closed period go through a statutory correction.`);
    const existing = await q("SELECT COUNT(*) AS n FROM payroll_salary_history WHERE employee_id = ?", e.id);
    if (Number(existing[0].n) === 0) {
      const from = e.contractEffectiveDate ? e.contractEffectiveDate.toISOString().slice(0, 10) : "2000-01-01";
      if (from < effectiveFrom) await x("INSERT INTO payroll_salary_history (id, employee_id, basic_salary, effective_from, reason, created_by) VALUES (?,?,?,?,?,?)", id("psh"), e.id, e.basicSalary.toString(), from, "Opening salary", userOf(req)?.id);
    }
    await x(
      "INSERT INTO payroll_salary_history (id, employee_id, basic_salary, effective_from, reason, created_by) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE basic_salary = VALUES(basic_salary), reason = VALUES(reason)",
      id("psh"), e.id, amount.toFixed(2), effectiveFrom, reason || null, userOf(req)?.id,
    );
    if (effectiveFrom <= new Date().toISOString().slice(0, 10)) await prisma.employee.update({ where: { id: e.id }, data: { basicSalary: amount } });
    await audit(req, "SALARY_CHANGE_SCHEDULED", "payroll_employee", e.id, e.employeeNumber, `Basic ${e.basicSalary} → ${amount.toFixed(2)} effective ${effectiveFrom}${reason ? ` (${reason})` : ""}`, "Sensitive");
    return PayrollLifecycleController.listSalaryChangesData(e.id);
  });
  static listSalaryChangesData(employeeId: string) {
    return q("SELECT basic_salary AS basicSalary, DATE_FORMAT(effective_from,'%Y-%m-%d') AS effectiveFrom, reason FROM payroll_salary_history WHERE employee_id = ? ORDER BY effective_from", employeeId);
  }

  // ---------------------------------------------------------------- termination / rehire
  static async ensureFirstEpisode(e: any, actorId?: string) {
    const n = await q("SELECT COUNT(*) AS n FROM payroll_employment_episodes WHERE employee_id = ?", e.id);
    if (Number(n[0].n) === 0) {
      await x("INSERT INTO payroll_employment_episodes (id, employee_id, episode_no, start_date, end_date, end_reason, created_by) VALUES (?,?,?,?,?,?,?)",
        id("pee"), e.id, 1, (e.contractEffectiveDate || e.createdAt).toISOString().slice(0, 10),
        e.terminatedAt ? e.terminatedAt.toISOString().slice(0, 10) : null, e.terminationReason || null, actorId || null);
    }
  }

  static terminateEffective = handler(async (req) => {
    const e = await employeeOr404(req.params.id);
    const { effectiveDate, reason } = req.body || {};
    if (!isDay(effectiveDate)) fail(400, "Termination effective date must be a real date (YYYY-MM-DD).");
    if (!reason || !String(reason).trim()) fail(400, "A termination reason is required.");
    const start = e.contractEffectiveDate?.toISOString().slice(0, 10);
    if (start && effectiveDate < start) fail(400, `The effective date is before the employment start (${start}).`);
    const closed = await q(
      "SELECT r.payPeriod AS p FROM employee_payrolls ep JOIN payroll_runs r ON r.id = ep.payrollRunId WHERE ep.employeeId = ? AND r.status = 'COMPLETED' AND r.startDate > ? LIMIT 1",
      e.id, effectiveDate,
    );
    if (closed.length) fail(409, `${closed[0].p} was already paid after this date. Reverse that run first or choose a later date.`);
    await PayrollLifecycleController.ensureFirstEpisode(e, userOf(req)?.id);
    await EmployeeTerminationService.terminateEmployee({ employeeId: e.id, performedBy: userOf(req), reason: String(reason).trim() });
    await prisma.employee.update({ where: { id: e.id }, data: { terminatedAt: new Date(`${effectiveDate}T00:00:00Z`) } });
    await x("UPDATE payroll_employment_episodes SET end_date = ?, end_reason = ? WHERE employee_id = ? AND end_date IS NULL", effectiveDate, String(reason).trim(), e.id);
    await audit(req, "EMPLOYEE_TERMINATION_EFFECTIVE", "payroll_employee", e.id, e.employeeNumber, `Employment ends ${effectiveDate}: ${String(reason).trim()}`);
    const loans = (await loanBalances(e.id)).filter((l) => l.status === "ACTIVE" && l.outstanding.gt(0));
    return {
      employeeNumber: e.employeeNumber, terminatedAt: effectiveDate, reason: String(reason).trim(),
      openLoans: loans.map((l) => ({ reference: l.reference, outstanding: l.outstanding.toFixed(2) })),
      note: loans.length ? "Open loan balance will be recovered from final pay, capped at net pay; any remainder stays open." : undefined,
    };
  });

  static rehire = handler(async (req) => {
    const e = await employeeOr404(req.params.id);
    const { hireDate, reason } = req.body || {};
    if (!e.terminated) fail(409, "Only a terminated employee can be rehired.");
    if (!isDay(hireDate)) fail(400, "Rehire date must be a real date (YYYY-MM-DD).");
    const ended = e.terminatedAt?.toISOString().slice(0, 10);
    if (ended && hireDate <= ended) fail(400, `The rehire date must be after the last employment ended (${ended}).`);
    await PayrollLifecycleController.ensureFirstEpisode(e, userOf(req)?.id);
    const last = await q("SELECT MAX(episode_no) AS n FROM payroll_employment_episodes WHERE employee_id = ?", e.id);
    await x("INSERT INTO payroll_employment_episodes (id, employee_id, episode_no, start_date, created_by) VALUES (?,?,?,?,?)", id("pee"), e.id, Number(last[0].n) + 1, hireDate, userOf(req)?.id);
    await prisma.employee.update({ where: { id: e.id }, data: { terminated: false, terminatedAt: null, terminationReason: null, isActive: true, lifecycleStatus: "ACTIVE", contractEffectiveDate: new Date(`${hireDate}T00:00:00Z`) } });
    await prisma.user.update({ where: { id: e.userId }, data: { status: "ACTIVE", deactivatedAt: null } }).catch(() => undefined);
    await audit(req, "EMPLOYEE_REHIRED", "payroll_employee", e.id, e.employeeNumber, `Rehired from ${hireDate}${reason ? `: ${reason}` : ""}. Prior employment ${ended ? `ended ${ended}` : ""} kept as history.`);
    return { employeeNumber: e.employeeNumber, episodes: await PayrollLifecycleController.episodesData(e.id) };
  });
  static async episodesData(employeeId: string) {
    const rows = await PayrollLifecycleController.storedEpisodes(employeeId);
    if (rows.length) return rows;
    // Never terminated or rehired: the current employment is the only episode.
    const e = await prisma.employee.findUnique({ where: { id: employeeId }, select: { contractEffectiveDate: true, createdAt: true, terminatedAt: true, terminationReason: true } });
    if (!e) return [];
    return [{ episode: 1, startDate: (e.contractEffectiveDate || e.createdAt).toISOString().slice(0, 10), endDate: e.terminatedAt ? e.terminatedAt.toISOString().slice(0, 10) : null, endReason: e.terminationReason || null }];
  }
  static storedEpisodes(employeeId: string) {
    return q("SELECT episode_no AS episode, DATE_FORMAT(start_date,'%Y-%m-%d') AS startDate, DATE_FORMAT(end_date,'%Y-%m-%d') AS endDate, end_reason AS endReason FROM payroll_employment_episodes WHERE employee_id = ? ORDER BY episode_no", employeeId);
  }
  static episodes = handler(async (req) => {
    const e = await employeeOr404(req.params.id);
    const payslips = await q("SELECT r.payPeriod AS period, p.netPay AS net, p.id FROM payslips p JOIN payroll_runs r ON r.id = p.payrollRunId WHERE p.employeeId = ? ORDER BY r.endDate", e.id);
    return { employeeNumber: e.employeeNumber, episodes: await PayrollLifecycleController.episodesData(e.id), payslips };
  });

  static setPayBasis = handler(async (req) => {
    const e = await employeeOr404(req.params.id);
    const raw = req.body?.hourlyRate;
    const rate = raw === null || raw === "" || raw === undefined ? null : Number(raw);
    if (rate !== null && (!Number.isFinite(rate) || rate <= 0)) fail(400, "Hourly rate must be above zero, or empty for a salaried employee.");
    await x("UPDATE employees SET hourly_rate = ? WHERE id = ?", rate, e.id);
    await audit(req, "EMPLOYEE_PAY_BASIS_SET", "payroll_employee", e.id, e.employeeNumber, rate === null ? "Salaried" : `Hourly at ${rate.toFixed(2)}`, "Sensitive");
    return { employeeNumber: e.employeeNumber, hourlyRate: rate };
  });

  // ---------------------------------------------------------------- loans
  static createLoan = handler(async (req) => {
    const { employeeId, loanType = "LOAN", principal, instalment, firstPeriod, reference } = req.body || {};
    const e = await employeeOr404(String(employeeId || ""));
    const p = Number(principal), i = Number(instalment);
    if (!["LOAN", "ADVANCE"].includes(String(loanType))) fail(400, "Type must be LOAN or ADVANCE.");
    if (!Number.isFinite(p) || p <= 0) fail(400, "Principal must be above zero.");
    if (!Number.isFinite(i) || i <= 0 || i > p) fail(400, "Instalment must be above zero and no more than the principal.");
    if (!isPeriod(firstPeriod)) fail(400, "First recovery period must be YYYY-MM.");
    // Every loan needs a reference so the ledger and recovery schedule can be traced
    // (EMP024's loan was recorded with a blank reference).
    if (!String(reference ?? "").trim()) fail(400, "Enter a loan or advance reference.");
    const loanId = id("ploan");
    await x("INSERT INTO payroll_loans (id, employee_id, loan_type, reference, principal, instalment, first_period, created_by, approved_by, approved_at) VALUES (?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))",
      loanId, e.id, loanType, reference || null, p.toFixed(2), i.toFixed(2), firstPeriod, userOf(req)?.id, userOf(req)?.id);
    await x("INSERT INTO payroll_loan_ledger (id, loan_id, entry_type, opening_balance, amount, closing_balance, note, created_by) VALUES (?,?,?,?,?,?,?,?)",
      id("pll"), loanId, "DISBURSEMENT", "0.00", p.toFixed(2), p.toFixed(2), `${loanType === "ADVANCE" ? "Advance" : "Loan"} recorded`, userOf(req)?.id);
    await audit(req, "LOAN_RECORDED", "payroll_loan", loanId, e.employeeNumber, `${loanType} ${p.toFixed(2)} in instalments of ${i.toFixed(2)} from ${firstPeriod}`, "Sensitive");
    return PayrollLifecycleController.loanData(loanId);
  });
  static async loanData(loanId: string) {
    const [l] = await q("SELECT l.*, e.employeeNumber FROM payroll_loans l JOIN employees e ON e.id = l.employee_id WHERE l.id = ?", loanId);
    if (!l) fail(404, "Loan not found");
    const ledger = await q("SELECT entry_type AS entryType, period, payroll_run_id AS payrollRunId, opening_balance AS opening, amount, closing_balance AS closing, note, created_at AS createdAt FROM payroll_loan_ledger WHERE loan_id = ? ORDER BY created_at", loanId);
    const recovered = ledger.filter((r) => r.entryType !== "DISBURSEMENT").reduce((a, r) => a.add(dec(r.amount)), new Decimal(0));
    // A cancelled loan owes nothing going forward, whatever its principal.
    const outstanding = String(l.status).toUpperCase() === "CANCELLED" ? new Decimal(0) : dec(l.principal).sub(recovered);
    const schedule = [];
    let bal = outstanding;
    let [y, m] = (ledger.filter((r) => r.period).map((r) => r.period).sort().pop() || null) ? (() => { const last = ledger.filter((r) => r.period).map((r) => r.period).sort().pop(); const [yy, mm] = last.split("-").map(Number); return mm === 12 ? [yy + 1, 1] : [yy, mm + 1]; })() : l.first_period.split("-").map(Number);
    while (bal.gt(0) && schedule.length < 120) {
      const amt = Decimal.min(dec(l.instalment), bal);
      schedule.push({ period: `${y}-${String(m).padStart(2, "0")}`, amount: amt.toFixed(2), closing: bal.sub(amt).toFixed(2) });
      bal = bal.sub(amt); m++; if (m > 12) { m = 1; y++; }
    }
    return { id: l.id, employeeNumber: l.employeeNumber, type: l.loan_type, reference: l.reference, principal: dec(l.principal).toFixed(2), instalment: dec(l.instalment).toFixed(2), firstPeriod: l.first_period, status: l.status, recovered: recovered.toFixed(2), outstanding: outstanding.toFixed(2), ledger, remainingSchedule: schedule };
  }
  // Edit a loan's reference and/or cancel it. Cancelling (status CANCELLED) is only allowed while no
  // repayment has been recorded; a cancelled loan is excluded from payroll (loanBalances only uses
  // ACTIVE loans). Each change is audited with the old and new values.
  static updateLoan = handler(async (req) => {
    const loanId = String(req.params.id || "");
    const hasReference = req.body?.reference !== undefined;
    const requestedStatus = req.body?.status === undefined ? null : String(req.body.status).trim().toUpperCase();
    if (!hasReference && requestedStatus === null) fail(400, "Enter a loan or advance reference, or a status to change.");
    const reference = hasReference ? String(req.body.reference ?? "").trim() : null;
    if (reference !== null && !reference) fail(400, "Enter a loan or advance reference.");
    if (reference !== null && reference.length > 191) fail(400, "The reference must be 191 characters or fewer.");
    if (requestedStatus !== null && requestedStatus !== "CANCELLED") fail(400, "The only status change allowed here is CANCELLED.");
    const [before] = await q("SELECT l.reference, l.status, e.employeeNumber FROM payroll_loans l JOIN employees e ON e.id = l.employee_id WHERE l.id = ?", loanId);
    if (!before) fail(404, "Loan not found");
    if (reference !== null) {
      await x("UPDATE payroll_loans SET reference = ? WHERE id = ?", reference, loanId);
      await audit(req, "LOAN_REFERENCE_UPDATED", "payroll_loan", loanId, before.employeeNumber, `Reference changed from ${before.reference || "(blank)"} to ${reference}`);
    }
    if (requestedStatus === "CANCELLED") {
      if (String(before.status).toUpperCase() !== "ACTIVE") fail(409, `This loan is already ${String(before.status).toLowerCase()} and cannot be cancelled.`);
      const [{ recovered }] = await q(
        "SELECT COALESCE(SUM(amount), 0) AS recovered FROM payroll_loan_ledger WHERE loan_id = ? AND entry_type <> 'DISBURSEMENT'",
        loanId,
      );
      if (dec(recovered).gt(0)) fail(409, "This loan has recorded repayments, so it cannot be cancelled. Correct the schedule instead.");
      await x("UPDATE payroll_loans SET status = 'CANCELLED' WHERE id = ?", loanId);
      await audit(req, "LOAN_CANCELLED", "payroll_loan", loanId, before.employeeNumber, `Loan status changed from ${before.status} to CANCELLED (no repayments recorded)`);
    }
    return PayrollLifecycleController.loanData(loanId);
  });
  static getLoan = handler(async (req) => PayrollLifecycleController.loanData(req.params.id));
  static listLoans = handler(async (req) => {
    const rows = await q(`SELECT id FROM payroll_loans ${req.query.employeeId ? "WHERE employee_id = ?" : ""} ORDER BY created_at DESC LIMIT 200`, ...(req.query.employeeId ? [String(req.query.employeeId)] : []));
    return Promise.all(rows.map((r) => PayrollLifecycleController.loanData(r.id)));
  });

  // ---------------------------------------------------------------- leave
  static async createLeave(req: Request, employeeId: string) {
    const e = await employeeOr404(employeeId);
    const { leaveType = "ANNUAL", startDate, endDate, isPaid } = req.body || {};
    if (!isDay(startDate) || !isDay(endDate) || endDate < startDate) fail(400, "Enter a real start and end date (YYYY-MM-DD), end on or after start.");
    const type = String(leaveType).trim().toUpperCase();
    const paid = type === "UNPAID" ? false : isPaid === false ? false : true;
    const days = workdays(startDate, endDate).length;
    if (!days) fail(400, "The request covers no workdays.");
    const overlap = await q(
      "SELECT DATE_FORMAT(start_date,'%Y-%m-%d') AS s, DATE_FORMAT(end_date,'%Y-%m-%d') AS e, status FROM payroll_leave_requests WHERE employee_id = ? AND status IN ('PENDING','APPROVED') AND start_date <= ? AND end_date >= ? LIMIT 1",
      e.id, endDate, startDate,
    );
    if (overlap.length) fail(409, `Overlaps the ${overlap[0].status.toLowerCase()} leave request ${overlap[0].s} to ${overlap[0].e}. Each day can be on one leave record only.`);
    const rid = id("plr");
    await x("INSERT INTO payroll_leave_requests (id, employee_id, leave_type, start_date, end_date, days, is_paid, requested_by) VALUES (?,?,?,?,?,?,?,?)", rid, e.id, type, startDate, endDate, days, paid ? 1 : 0, userOf(req)?.id);
    await audit(req, "LEAVE_REQUESTED", "payroll_leave", rid, e.employeeNumber, `${type}${paid ? "" : " (unpaid)"} ${startDate} to ${endDate}: ${days} workday(s)`);
    const [row] = await q("SELECT * FROM payroll_leave_requests WHERE id = ?", rid);
    return row;
  }
  static requestLeave = handler(async (req) => PayrollLifecycleController.createLeave(req, String(req.body?.employeeId || "")));
  static requestOwnLeave = handler(async (req) => {
    const e = await prisma.employee.findUnique({ where: { userId: userOf(req).id } });
    if (!e) fail(404, "Employee record not found");
    return PayrollLifecycleController.createLeave(req, e.id);
  });
  static listLeave = handler(async (req) =>
    q(`SELECT r.id, e.employeeNumber, r.leave_type AS leaveType, DATE_FORMAT(r.start_date,'%Y-%m-%d') AS startDate, DATE_FORMAT(r.end_date,'%Y-%m-%d') AS endDate, r.days, r.is_paid AS isPaid, r.status, r.decided_by AS decidedBy, r.decided_at AS decidedAt, r.decision_note AS note
         FROM payroll_leave_requests r JOIN employees e ON e.id = r.employee_id ${req.query.employeeId ? "WHERE r.employee_id = ?" : ""} ORDER BY r.created_at DESC LIMIT 300`,
      ...(req.query.employeeId ? [String(req.query.employeeId)] : [])));
  static decideLeave = (approve: boolean) => handler(async (req) => {
    const [r] = await q("SELECT * FROM payroll_leave_requests WHERE id = ?", req.params.id);
    if (!r) fail(404, "Leave request not found");
    if (r.status !== "PENDING") fail(409, `This request is already ${r.status.toLowerCase()}.`);
    const e = await employeeOr404(r.employee_id);
    if (approve) {
      const overlap = await q("SELECT id FROM payroll_leave_requests WHERE employee_id = ? AND status = 'APPROVED' AND id <> ? AND start_date <= ? AND end_date >= ? LIMIT 1", r.employee_id, r.id, r.end_date, r.start_date);
      if (overlap.length) fail(409, "Another approved leave record already covers some of these days. Nothing was approved.");
      if (r.is_paid) {
        const bal = await prisma.leaveBalance.findUnique({ where: { employeeId_leaveType: { employeeId: r.employee_id, leaveType: r.leave_type } } });
        const opening = dec(bal?.balance);
        if (opening.lt(dec(r.days))) fail(409, `Only ${opening.toFixed(2)} ${r.leave_type.toLowerCase()} day(s) available; the request needs ${dec(r.days).toFixed(2)}.`);
        const closing = opening.sub(dec(r.days));
        await prisma.leaveBalance.update({ where: { employeeId_leaveType: { employeeId: r.employee_id, leaveType: r.leave_type } }, data: { balance: closing } });
        await x("INSERT INTO payroll_leave_transactions (id, employee_id, leave_type, request_id, entry_type, days, opening_balance, closing_balance, note, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)",
          id("plt"), r.employee_id, r.leave_type, r.id, "TAKEN", dec(r.days).neg().toFixed(2), opening.toFixed(2), closing.toFixed(2), `Approved leave ${r.start_date.toISOString().slice(0, 10)} to ${r.end_date.toISOString().slice(0, 10)}`, userOf(req)?.id);
      }
    }
    await x("UPDATE payroll_leave_requests SET status = ?, decided_by = ?, decided_at = UTC_TIMESTAMP(3), decision_note = ? WHERE id = ?", approve ? "APPROVED" : "REJECTED", userOf(req)?.id, req.body?.note || null, r.id);
    await audit(req, approve ? "LEAVE_APPROVED" : "LEAVE_REJECTED", "payroll_leave", r.id, e.employeeNumber, `${r.leave_type}${r.is_paid ? "" : " (unpaid)"} ${dec(r.days).toFixed(2)} day(s)`);
    const [row] = await q("SELECT * FROM payroll_leave_requests WHERE id = ?", r.id);
    return row;
  });
  static async leaveHistoryData(employeeId: string) {
    const balances = await prisma.leaveBalance.findMany({ where: { employeeId } });
    const transactions = await q("SELECT leave_type AS leaveType, entry_type AS entryType, days, opening_balance AS opening, closing_balance AS closing, note, created_at AS createdAt FROM payroll_leave_transactions WHERE employee_id = ? ORDER BY created_at", employeeId);
    const requests = await q("SELECT leave_type AS leaveType, DATE_FORMAT(start_date,'%Y-%m-%d') AS startDate, DATE_FORMAT(end_date,'%Y-%m-%d') AS endDate, days, is_paid AS isPaid, status FROM payroll_leave_requests WHERE employee_id = ? ORDER BY start_date", employeeId);
    return { balances: balances.map((b) => ({ leaveType: b.leaveType, balance: dec(b.balance).toFixed(2) })), transactions, requests };
  }
  static leaveTransactions = handler(async (req) => PayrollLifecycleController.leaveHistoryData(String(req.query.employeeId || "")));
  static ownLeaveHistory = handler(async (req) => {
    const e = await prisma.employee.findUnique({ where: { userId: userOf(req).id } });
    // No linked employee record: an empty leave history, not an error.
    if (!e) return { balances: [], transactions: [], requests: [] };
    return PayrollLifecycleController.leaveHistoryData(e.id);
  });

  // ---------------------------------------------------------------- time and attendance
  static async ingestTime(req: Request, batchRef: string, source: string, period: string, rowsIn: any[]) {
    const prior = await q("SELECT id FROM payroll_time_sync_batches WHERE batch_ref = ? AND status = 'SUCCESS' LIMIT 1", batchRef);
    if (prior.length) {
      await x("INSERT INTO payroll_time_sync_batches (id, batch_ref, source, period, status, row_count, error, attempted_by) VALUES (?,?,?,?,?,?,?,?)", id("pts"), batchRef, source, period, "DUPLICATE", rowsIn.length, "Batch already imported; nothing added.", userOf(req)?.id);
      await audit(req, "TIME_IMPORT_DUPLICATE", "payroll_time_batch", batchRef, batchRef, `Re-import of ${batchRef} refused: already imported`);
      fail(409, `Batch ${batchRef} was already imported. Nothing was added.`);
    }
    const results = [];
    let inserted = 0;
    for (const [i, r] of rowsIn.entries()) {
      const emp = await prisma.employee.findFirst({ where: { employeeNumber: String(r.employeeNumber || "") } });
      const type = String(r.hourType || "NORMAL").toUpperCase();
      const hours = Number(r.hours);
      if (!emp) { results.push({ row: i + 1, status: "REJECTED", reason: `Unknown employee ${r.employeeNumber}` }); continue; }
      if (!["NORMAL", "OVERTIME", "UNPAID_LEAVE"].includes(type)) { results.push({ row: i + 1, status: "REJECTED", reason: `Unknown hour type ${type}` }); continue; }
      if (!Number.isFinite(hours) || hours <= 0) { results.push({ row: i + 1, status: "REJECTED", reason: "Hours must be above zero" }); continue; }
      const baseRate = (await q("SELECT hourly_rate AS r FROM employees WHERE id = ?", emp.id))[0]?.r;
      const rate = r.rate != null ? Number(r.rate) : Number(baseRate);
      if (!Number.isFinite(rate) || rate <= 0) { results.push({ row: i + 1, status: "REJECTED", reason: "No hourly rate for this employee" }); continue; }
      const status = String(r.status || "PENDING").toUpperCase() === "APPROVED" ? "APPROVED" : "PENDING";
      const sourceRecordId = String(r.sourceRecordId || `${batchRef}:${emp.employeeNumber}:${type}:${i + 1}`);
      const n = await x(
        "INSERT IGNORE INTO payroll_time_entries (id, employee_id, period, hour_type, hours, rate, status, source, batch_ref, source_record_id, approved_by, approved_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        id("pte"), emp.id, period, type, hours.toFixed(2), rate.toFixed(4), status, source, batchRef, sourceRecordId,
        status === "APPROVED" ? (r.approvedBy || source) : null, status === "APPROVED" ? new Date() : null, userOf(req)?.id,
      );
      if (Number(n) === 0) results.push({ row: i + 1, status: "DUPLICATE", reason: `Source record ${sourceRecordId} already imported` });
      else { inserted++; results.push({ row: i + 1, status: "IMPORTED", employeeNumber: emp.employeeNumber, hourType: type, hours, rate, approval: status }); }
    }
    await x("INSERT INTO payroll_time_sync_batches (id, batch_ref, source, period, status, row_count, attempted_by) VALUES (?,?,?,?,?,?,?)", id("pts"), batchRef, source, period, "SUCCESS", inserted, userOf(req)?.id);
    await audit(req, "TIME_IMPORTED", "payroll_time_batch", batchRef, batchRef, `${inserted} time row(s) imported for ${period} from ${source}`);
    return { batchRef, period, imported: inserted, rows: results };
  }
  static importTime = handler(async (req) => {
    const { batchRef, period, rows, source = "UPLOAD" } = req.body || {};
    if (!batchRef || !isPeriod(period) || !Array.isArray(rows) || !rows.length) fail(400, "Provide a batch reference, a YYYY-MM period and at least one row.");
    return PayrollLifecycleController.ingestTime(req, String(batchRef), String(source), period, rows);
  });
  static syncTime = handler(async (req) => {
    const { batchRef, period, sourceUrl } = req.body || {};
    const url = sourceUrl || process.env.PAYROLL_ATTENDANCE_URL;
    if (!batchRef || !isPeriod(period)) fail(400, "Provide a batch reference and a YYYY-MM period.");
    if (!url) fail(400, "No attendance source is configured (PAYROLL_ATTENDANCE_URL).");
    let payload: any;
    try {
      const r = await fetch(`${url}${url.includes("?") ? "&" : "?"}period=${period}&batch=${encodeURIComponent(batchRef)}`, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) throw new Error(`Attendance service returned ${r.status}`);
      payload = await r.json();
      if (!Array.isArray(payload?.rows)) throw new Error("Attendance service response had no rows");
    } catch (e: any) {
      await x("INSERT INTO payroll_time_sync_batches (id, batch_ref, source, period, status, error, attempted_by) VALUES (?,?,?,?,?,?,?)", id("pts"), batchRef, "ATTENDANCE_API", period, "FAILED", e.message, userOf(req)?.id);
      await audit(req, "TIME_SYNC_FAILED", "payroll_time_batch", batchRef, batchRef, `Attendance sync ${batchRef} for ${period} failed: ${e.message}`);
      fail(502, `Attendance sync ${batchRef} failed: ${e.message}. No hours were imported; affected employees are flagged as incomplete.`);
    }
    return PayrollLifecycleController.ingestTime(req, String(batchRef), "ATTENDANCE_API", period, payload.rows);
  });
  static approveTime = handler(async (req) => {
    const [t] = await q("SELECT t.*, e.employeeNumber FROM payroll_time_entries t JOIN employees e ON e.id = t.employee_id WHERE t.id = ?", req.params.id);
    if (!t) fail(404, "Time entry not found");
    if (t.status === "APPROVED") fail(409, "Already approved.");
    await x("UPDATE payroll_time_entries SET status = 'APPROVED', approved_by = ?, approved_at = UTC_TIMESTAMP(3) WHERE id = ?", userOf(req)?.id, t.id);
    await audit(req, "TIME_APPROVED", "payroll_time_entry", t.id, t.employeeNumber, `${t.hour_type} ${dec(t.hours).toFixed(2)}h x ${dec(t.rate).toFixed(2)} for ${t.period}`);
    const [row] = await q("SELECT * FROM payroll_time_entries WHERE id = ?", t.id);
    return row;
  });
  static listTime = handler(async (req) =>
    q(`SELECT t.id, e.employeeNumber, t.period, t.hour_type AS hourType, t.hours, t.rate, t.status, t.source, t.batch_ref AS batchRef, t.source_record_id AS sourceRecordId, t.approved_by AS approvedBy, t.approved_at AS approvedAt
         FROM payroll_time_entries t JOIN employees e ON e.id = t.employee_id WHERE (? IS NULL OR t.period = ?) ORDER BY t.created_at DESC LIMIT 500`,
      req.query.period || null, req.query.period || null));
  static listTimeBatches = handler(async () => q("SELECT batch_ref AS batchRef, source, period, status, row_count AS rowCount, error, created_at AS createdAt FROM payroll_time_sync_batches ORDER BY created_at DESC LIMIT 200"));

  // ---------------------------------------------------------------- allowance policy and exceptions
  static setAllowancePolicy = handler(async (req) => {
    const t = await prisma.allowanceTypes.findUnique({ where: { id: req.params.id } });
    if (!t) fail(404, "Allowance type not found");
    const { isNonCash, maxAmount } = req.body || {};
    const max = maxAmount === null || maxAmount === "" || maxAmount === undefined ? null : Number(maxAmount);
    if (max !== null && (!Number.isFinite(max) || max <= 0)) fail(400, "Limit must be above zero, or empty for no limit.");
    await x("UPDATE allowance_types SET is_non_cash = ?, max_amount = ? WHERE id = ?", isNonCash ? 1 : 0, max, t.id);
    await audit(req, "ALLOWANCE_POLICY_SET", "payroll_component", t.id, t.code, `${isNonCash ? "Non-cash taxable benefit" : "Cash"}; limit ${max === null ? "none" : max.toFixed(2)}`);
    return { id: t.id, code: t.code, isNonCash: !!isNonCash, maxAmount: max };
  });
  static listAllowanceExceptions = handler(async () =>
    q(`SELECT x.id, e.employeeNumber, t.name AS allowance, x.requested_amount AS requested, x.limit_amount AS limitAmount, DATE_FORMAT(x.effective_date,'%Y-%m-%d') AS effectiveDate, x.status, x.requested_by AS requestedBy, x.decided_by AS decidedBy, x.decided_at AS decidedAt, x.decision_note AS note, x.created_at AS createdAt
         FROM payroll_allowance_exceptions x JOIN employees e ON e.id = x.employee_id JOIN allowance_types t ON t.id = x.allowance_type_id ORDER BY x.created_at DESC LIMIT 300`));
  static decideAllowanceException = (approve: boolean) => handler(async (req) => {
    const [r] = await q("SELECT * FROM payroll_allowance_exceptions WHERE id = ?", req.params.id);
    if (!r) fail(404, "Exception not found");
    if (r.status !== "PENDING") fail(409, `Already ${r.status.toLowerCase()}.`);
    if (approve && r.requested_by === userOf(req)?.id) fail(403, "The person who requested an over-limit amount cannot approve it.");
    const e = await employeeOr404(r.employee_id);
    if (approve) {
      await prisma.salaryStructure.create({ data: { employeeId: r.employee_id, allowanceTypeId: r.allowance_type_id, amount: dec(r.requested_amount), effectiveDate: r.effective_date, isActive: true } });
    }
    await x("UPDATE payroll_allowance_exceptions SET status = ?, decided_by = ?, decided_at = UTC_TIMESTAMP(3), decision_note = ? WHERE id = ?", approve ? "APPROVED" : "REJECTED", userOf(req)?.id, req.body?.note || null, r.id);
    await audit(req, approve ? "ALLOWANCE_EXCEPTION_APPROVED" : "ALLOWANCE_EXCEPTION_REJECTED", "payroll_component", r.id, e.employeeNumber, `Requested ${dec(r.requested_amount).toFixed(2)} over limit ${dec(r.limit_amount).toFixed(2)}`, "Sensitive");
    const [row] = await q("SELECT * FROM payroll_allowance_exceptions WHERE id = ?", r.id);
    return row;
  });

  // ---------------------------------------------------------------- FX maker-checker
  static requestFxRate = handler(async (req) => {
    const rate = Number(req.body?.rate), effectiveDate = req.body?.effectiveDate;
    if (!Number.isFinite(rate) || rate <= 0) fail(400, "Rate must be above zero.");
    if (!isDay(effectiveDate)) fail(400, "Effective date must be a real date (YYYY-MM-DD).");
    const rid = id("pfx");
    await x("INSERT INTO payroll_fx_rate_requests (id, rate, effective_date, requested_by, note) VALUES (?,?,?,?,?)", rid, rate.toFixed(6), effectiveDate, userOf(req).id, req.body?.note || null);
    await audit(req, "FX_RATE_REQUESTED", "payroll_fx_rate", rid, `USD/ZiG ${rate}`, `Pending USD/ZiG ${rate} from ${effectiveDate}; not used until approved`, "Sensitive");
    return (await q("SELECT * FROM payroll_fx_rate_requests WHERE id = ?", rid))[0];
  });
  static listFxRequests = handler(async () => q("SELECT id, rate, DATE_FORMAT(effective_date,'%Y-%m-%d') AS effectiveDate, status, requested_by AS requestedBy, decided_by AS decidedBy, decided_at AS decidedAt, exchange_rate_id AS exchangeRateId, created_at AS createdAt FROM payroll_fx_rate_requests ORDER BY created_at DESC LIMIT 100"));
  static decideFx = (approve: boolean) => handler(async (req) => {
    const [r] = await q("SELECT * FROM payroll_fx_rate_requests WHERE id = ?", req.params.id);
    if (!r) fail(404, "Rate request not found");
    if (r.status !== "PENDING") fail(409, `Already ${r.status.toLowerCase()}.`);
    if (approve && r.requested_by === userOf(req).id) fail(403, "The maker of a rate cannot approve it. Another authorised user must check it.");
    let exchangeRateId = null;
    if (approve) {
      const currencies = await prisma.currency.findMany({ where: { isActive: true }, select: { id: true, code: true } });
      const usd = currencies.find((c) => c.code.toUpperCase() === "USD");
      const zig = currencies.find((c) => ["ZIG", "ZWG"].includes(c.code.toUpperCase()));
      if (!usd || !zig) fail(400, "USD and ZiG currencies must be configured.");
      const date = new Date(`${r.effective_date.toISOString().slice(0, 10)}T00:00:00Z`);
      const existing = await prisma.exchangeRate.findUnique({ where: { date_fromCurrencyId_toCurrencyId: { date, fromCurrencyId: usd.id, toCurrencyId: zig.id } } });
      if (existing) fail(409, `A USD/ZiG rate already exists for ${r.effective_date.toISOString().slice(0, 10)}. Choose another effective date.`);
      const er = await prisma.exchangeRate.create({ data: { date, fromCurrencyId: usd.id, toCurrencyId: zig.id, rate: dec(r.rate), source: "MANUAL_ASK", createdById: r.requested_by } });
      exchangeRateId = er.id;
    }
    await x("UPDATE payroll_fx_rate_requests SET status = ?, decided_by = ?, decided_at = UTC_TIMESTAMP(3), exchange_rate_id = ? WHERE id = ?", approve ? "APPROVED" : "REJECTED", userOf(req).id, exchangeRateId, r.id);
    await audit(req, approve ? "FX_RATE_APPROVED" : "FX_RATE_REJECTED", "payroll_fx_rate", r.id, `USD/ZiG ${dec(r.rate)}`, `${approve ? "Approved" : "Rejected"} USD/ZiG ${dec(r.rate)} from ${r.effective_date.toISOString().slice(0, 10)}`, "Sensitive");
    return (await q("SELECT * FROM payroll_fx_rate_requests WHERE id = ?", r.id))[0];
  });

  // ---------------------------------------------------------------- statutory versions (maker-checker)
  static createStatutoryVersion = handler(async (req) => {
    const { label, currencyCode = "USD", effectiveFrom, brackets, levies } = req.body || {};
    if (!label || !String(label).trim()) fail(400, "A version label is required.");
    if (!["USD", "ZIG"].includes(String(currencyCode).toUpperCase())) fail(400, "Currency must be USD or ZIG.");
    if (!isDay(effectiveFrom)) fail(400, "Effective date must be a real date (YYYY-MM-DD).");
    if (!Array.isArray(brackets) || !brackets.length) fail(400, "At least one PAYE band is required.");
    for (const b of brackets) {
      if (!Number.isFinite(Number(b.lowerBound)) || !Number.isFinite(Number(b.marginalRate)) || Number(b.marginalRate) < 0 || Number(b.marginalRate) > 1) fail(400, "Each band needs a lower bound and a rate between 0 and 1.");
    }
    const vid = id("psv");
    await x("INSERT INTO payroll_statutory_versions (id, label, currency_code, effective_from, payload, created_by) VALUES (?,?,?,?,?,?)",
      vid, String(label).trim(), String(currencyCode).toUpperCase(), effectiveFrom, JSON.stringify({ brackets, levies: levies || {} }), userOf(req).id);
    await audit(req, "STATUTORY_VERSION_DRAFTED", "payroll_statutory_version", vid, String(label).trim(), `Draft ${currencyCode} rate set from ${effectiveFrom}; not active until approved`, "Sensitive");
    return (await q("SELECT * FROM payroll_statutory_versions WHERE id = ?", vid))[0];
  });
  static listStatutoryVersions = handler(async () =>
    q(`SELECT v.id, v.label, v.currency_code AS currencyCode, DATE_FORMAT(v.effective_from,'%Y-%m-%d') AS effectiveFrom, v.payload, v.status,
        v.created_by AS createdBy, v.approved_by AS approvedBy, v.approved_at AS approvedAt, v.created_at AS createdAt,
        TRIM(CONCAT(COALESCE(cu.firstName,''),' ',COALESCE(cu.lastName,''))) AS createdByName,
        TRIM(CONCAT(COALESCE(au.firstName,''),' ',COALESCE(au.lastName,''))) AS approvedByName
       FROM payroll_statutory_versions v LEFT JOIN users cu ON cu.id = v.created_by LEFT JOIN users au ON au.id = v.approved_by
       ORDER BY v.effective_from DESC, v.created_at DESC`));
  static decideStatutoryVersion = (approve: boolean) => handler(async (req) => {
    const [v] = await q("SELECT * FROM payroll_statutory_versions WHERE id = ?", req.params.id);
    if (!v) fail(404, "Version not found");
    if (v.status !== "DRAFT") fail(409, `Already ${v.status.toLowerCase()}.`);
    if (approve && v.created_by === userOf(req).id) fail(403, "The maker of a rate set cannot approve it.");
    if (approve) {
      const payload = typeof v.payload === "string" ? JSON.parse(v.payload) : v.payload;
      const from = new Date(`${v.effective_from.toISOString().slice(0, 10)}T00:00:00Z`);
      const dayBefore = new Date(from.getTime() - 86400000);
      await prisma.$transaction(async (tx) => {
        // The new set runs until the day before the next later active set (if any) starts.
        const nextBand = await tx.zimraTaxBracket.findFirst({ where: { currencyCode: v.currency_code, isActive: true, effectiveFrom: { gt: from } }, orderBy: { effectiveFrom: "asc" } });
        const bandTo = nextBand ? new Date(nextBand.effectiveFrom.getTime() - 86400000) : null;
        await tx.zimraTaxBracket.updateMany({ where: { currencyCode: v.currency_code, isActive: true, effectiveFrom: { lt: from }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }] }, data: { effectiveTo: dayBefore } });
        // A set approved for the same start date replaces the bands already starting then.
        await tx.zimraTaxBracket.updateMany({ where: { currencyCode: v.currency_code, isActive: true, effectiveFrom: from }, data: { isActive: false } });
        for (const b of payload.brackets) {
          await tx.zimraTaxBracket.create({ data: { currencyCode: v.currency_code, lowerBound: dec(b.lowerBound), upperBound: b.upperBound == null ? null : dec(b.upperBound), marginalRate: dec(b.marginalRate), deductionOffset: dec(b.deductionOffset || 0), effectiveFrom: from, effectiveTo: bandTo } });
        }
        for (const [code, cfg] of Object.entries(payload.levies || {})) {
          const nextLevy = await tx.statutoryLevyConfig.findFirst({ where: { levyCode: code, currencyCode: v.currency_code, isActive: true, effectiveFrom: { gt: from } }, orderBy: { effectiveFrom: "asc" } });
          const levyTo = nextLevy ? new Date(nextLevy.effectiveFrom.getTime() - 86400000) : null;
          await tx.statutoryLevyConfig.updateMany({ where: { levyCode: code, currencyCode: v.currency_code, isActive: true, effectiveFrom: { lt: from }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: from } }] }, data: { effectiveTo: dayBefore } });
          await tx.statutoryLevyConfig.upsert({
            where: { levyCode_currencyCode_effectiveFrom: { levyCode: code, currencyCode: v.currency_code, effectiveFrom: from } },
            create: { levyCode: code, currencyCode: v.currency_code, rate: (cfg as any).rate == null ? null : dec((cfg as any).rate), ceiling: (cfg as any).ceiling == null ? null : dec((cfg as any).ceiling), effectiveFrom: from, effectiveTo: levyTo },
            update: { rate: (cfg as any).rate == null ? null : dec((cfg as any).rate), ceiling: (cfg as any).ceiling == null ? null : dec((cfg as any).ceiling), isActive: true, effectiveTo: levyTo },
          });
        }
      });
    }
    await x("UPDATE payroll_statutory_versions SET status = ?, approved_by = ?, approved_at = UTC_TIMESTAMP(3) WHERE id = ?", approve ? "APPROVED" : "REJECTED", userOf(req).id, v.id);
    await audit(req, approve ? "STATUTORY_VERSION_APPROVED" : "STATUTORY_VERSION_REJECTED", "payroll_statutory_version", v.id, v.label, `${approve ? "Activated" : "Rejected"} ${v.currency_code} rate set from ${v.effective_from.toISOString().slice(0, 10)}`, "Sensitive");
    return (await q("SELECT * FROM payroll_statutory_versions WHERE id = ?", v.id))[0];
  });

  // ---------------------------------------------------------------- prior-period statutory corrections
  static createCorrection = handler(async (req) => {
    const { employeeId, originalRunId, item, adjustment, reason } = req.body || {};
    const e = await employeeOr404(String(employeeId || ""));
    const run = await prisma.payrollRun.findUnique({ where: { id: String(originalRunId || "") } });
    if (!run || run.status !== "COMPLETED") fail(400, "Choose a finalised (completed) payroll run to correct.");
    const ep = await prisma.employeePayroll.findFirst({ where: { payrollRunId: run.id, employeeId: e.id }, include: { legs: true } });
    if (!ep) fail(400, "The employee was not paid in that run.");
    const delta = Number(adjustment);
    if (!Number.isFinite(delta) || delta === 0) fail(400, "Adjustment must be a non-zero amount.");
    if (!item || !reason) fail(400, "Item and reason are required.");
    const usdLeg = (ep as any).legs?.find((l: any) => l.currencyCode === "USD");
    const oldTaxable = dec(ep.grossPay);
    const oldPaye = dec(usdLeg?.payeAmount ?? 0), oldAids = dec(usdLeg?.aidsLevyAmount ?? 0);
    const newTaxable = oldTaxable.add(delta);
    const newPaye = (await calculateProgressivePaye(newTaxable, "USD", run.endDate)).toDecimalPlaces(2);
    const levy = await loadLevyConfig("USD", run.endDate);
    const newAids = newPaye.mul(levy.aidsRate).toDecimalPlaces(2);
    const taxDelta = newPaye.sub(oldPaye).add(newAids.sub(oldAids));
    const cid = id("psc");
    await x(`INSERT INTO payroll_statutory_corrections (id, employee_id, original_run_id, original_period, item, old_amount, new_amount, old_taxable, new_taxable, old_paye, new_paye, old_aids, new_aids, pay_delta, tax_delta, reason, requested_by)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      cid, e.id, run.id, run.payPeriod, String(item), "0", delta.toFixed(2), oldTaxable.toFixed(2), newTaxable.toFixed(2), oldPaye.toFixed(2), newPaye.toFixed(2), oldAids.toFixed(2), newAids.toFixed(2), delta.toFixed(2), taxDelta.toFixed(2), String(reason), userOf(req).id);
    await audit(req, "STATUTORY_CORRECTION_REQUESTED", "payroll_correction", cid, e.employeeNumber, `${run.payPeriod} ${item} ${delta > 0 ? "+" : ""}${delta.toFixed(2)}: taxable ${oldTaxable.toFixed(2)} → ${newTaxable.toFixed(2)}, PAYE ${oldPaye.toFixed(2)} → ${newPaye.toFixed(2)}`, "Sensitive");
    return (await q("SELECT * FROM payroll_statutory_corrections WHERE id = ?", cid))[0];
  });
  static listCorrections = handler(async () =>
    q(`SELECT c.*, c.pay_delta AS adjustment, c.tax_delta AS taxAdjustment, c.original_run_id AS originalRunId, c.original_period AS originalPeriod, e.employeeNumber
         FROM payroll_statutory_corrections c JOIN employees e ON e.id = c.employee_id ORDER BY c.created_at DESC LIMIT 200`));
  static decideCorrection = (approve: boolean) => handler(async (req) => {
    const [c] = await q("SELECT * FROM payroll_statutory_corrections WHERE id = ?", req.params.id);
    if (!c) fail(404, "Correction not found");
    if (c.status !== "PENDING") fail(409, `Already ${c.status.toLowerCase()}.`);
    if (approve && c.requested_by === userOf(req).id) fail(403, "The requester of a correction cannot approve it.");
    await x("UPDATE payroll_statutory_corrections SET status = ?, approved_by = ?, approved_at = UTC_TIMESTAMP(3) WHERE id = ?", approve ? "APPROVED" : "REJECTED", userOf(req).id, c.id);
    await audit(req, approve ? "STATUTORY_CORRECTION_APPROVED" : "STATUTORY_CORRECTION_REJECTED", "payroll_correction", c.id, c.original_period, `${c.item}: applied in the next processed run as a labelled correction`, "Sensitive");
    return (await q("SELECT * FROM payroll_statutory_corrections WHERE id = ?", c.id))[0];
  });

  // ---------------------------------------------------------------- payslip delivery log
  static listDeliveries = handler(async (req) =>
    q(`SELECT d.channel, d.status, d.recipient, d.detail, d.created_at AS createdAt, e.employeeNumber, r.payPeriod
         FROM payroll_payslip_deliveries d JOIN employees e ON e.id = d.employee_id JOIN payroll_runs r ON r.id = d.payroll_run_id
        WHERE (? IS NULL OR d.payroll_run_id = ?) AND (? IS NULL OR d.employee_id = ?) ORDER BY d.created_at DESC LIMIT 500`,
      req.query.payrollRunId || null, req.query.payrollRunId || null, req.query.employeeId || null, req.query.employeeId || null));
}

export async function recordPayslipDelivery(row: { payslipId?: string | null; employeeId: string; payrollRunId: string; channel: string; status: string; recipient?: string | null; detail?: string | null; actorId?: string | null }) {
  await x("INSERT INTO payroll_payslip_deliveries (id, payslip_id, employee_id, payroll_run_id, channel, status, recipient, detail, actor_id) VALUES (?,?,?,?,?,?,?,?,?)",
    id("ppd"), row.payslipId || null, row.employeeId, row.payrollRunId, row.channel, row.status, row.recipient || null, row.detail ? String(row.detail).slice(0, 1000) : null, row.actorId || null).catch((e) => console.warn("[Payroll] delivery log failed", e?.message));
}
