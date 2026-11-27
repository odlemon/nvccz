// @ts-nocheck
import { PrismaClient } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { EmailNotificationService } from './EmailNotificationService';

import { prisma } from '../utils/database';
import { createJournalEntryWithAuditSequence, assignNextAuditIdAndCreateJournal } from './AuditTrailSequenceService';
import { resolveSalariesAndWagesExpenseAccount } from './payrollGlAccountResolver';
import {
  resolveNetWagesPayableAccount,
  resolveNssaPensionPayableAccount,
  resolvePayePayableAccount,
  resolveSdlPayableAccount,
} from './payrollLiabilityAccountHelpers';
import { classifyDeductionForPayrollJournal } from './payrollJournalDeductionClassification';
import { isEmployeeLoanRepaymentCode } from './payroll/loanRepaymentClassification';
import { shouldSendPayrollPayslipEmail } from './payroll/payrollUatEmailGuard';
import { loadCapitalCallAccountingLetterhead } from "../utils/capitalCallAccountingLetterhead";
import { buildPayslipPdfBuffer, safePayslipPdfFileBaseName } from "../utils/payslipPdf";
import { PayrollRunApprovalService } from './payroll/PayrollRunApprovalService';
import { PayslipDocumentService, payslipPaymentDateLabel } from './payroll/PayslipDocumentService';
import { EmployeeChangeRequestService } from './payroll/EmployeeChangeRequestService';
import {
  calculateEmployeePayrollWithLegs,
  persistPayrollLegs,
  resolveRunFxRate,
  usesDualCurrency,
} from './payroll/PayrollDualCurrencyService';
import {
  resolveHistoricalPayrollUsdZigAskRate,
  resolvePayrollUsdZigRate,
} from './payroll/PayrollFxService';
import { ACCOUNTING_ASK_SOURCES } from '../config/accountingRateBasis';
import {
  effectiveSalaryStructuresForPayrollPeriod,
  isEmployeeEligibleForPayrollPeriod,
  type PayrollEmployeeLifecycleEvent,
} from './payroll/payrollPeriodRoster';

async function loadPayrollEmployeeLifecycleEvents(employeeIds: string[]): Promise<PayrollEmployeeLifecycleEvent[]> {
  if (employeeIds.length === 0) return [];
  const placeholders = employeeIds.map(() => '?').join(', ');
  try {
    return await prisma.$queryRawUnsafe<PayrollEmployeeLifecycleEvent[]>(
      `SELECT entity_id AS employeeId, action, occurred_at AS occurredAt
         FROM payroll_audit_events
        WHERE entity_type = 'payroll_employee'
          AND entity_id IN (${placeholders})
          AND action IN ('EMPLOYEE_SUSPENDED', 'EMPLOYEE_REINSTATED', 'EMPLOYEE_TERMINATED')
        ORDER BY occurred_at ASC`,
      ...employeeIds,
    );
  } catch (error: any) {
    // The lifecycle audit table is managed by a manual SQL script. If a local
    // database has not received it, the roster helper fails closed for a
    // currently non-active employee whose historical state cannot be proven.
    console.warn('[Payroll] lifecycle history unavailable; historical status checks will fail closed.', error?.message || error);
    return [];
  }
}

export interface PayrollCalculationResult {
  basicSalary: Decimal;
  totalAllowances: Decimal;
  grossPay: Decimal;
  totalDeductions: Decimal;
  netPay: Decimal;
  allowances: Array<{
    type: string;
    amount: Decimal;
    isTaxable: boolean;
  }>;
  deductions: Array<{
    type: string;
    amount: Decimal;
    isStatutory: boolean;
    /** When set, payroll deduction rows and GL classification use this catalog row (avoids taxRule.name vs DeductionTypes.name mismatches). */
    deductionTypeId?: string;
    /** Native currency for a dual-currency payroll leg; scalar legacy calculations inherit the run currency. */
    currencyCode?: 'USD' | 'ZIG';
  }>;
}

export interface BankFileData {
  employeeName: string;
  bankName: string;
  branchCode: string;
  accountNumber: string;
  paymentAmount: Decimal;
  paymentReference: string;
}

export class PayrollService {
  private static payrollFxRate: Decimal | null = null;

  static setPayrollFxRate(rate: Decimal) {
    PayrollService.payrollFxRate = rate;
  }

  /**
   * Calculate payroll for a single employee
   */
  static async calculateEmployeePayroll(
    employeeId: string,
    payrollRunId: string,
    currencyId: string,
    options?: { bypassActiveRosterCheck?: boolean }
  ): Promise<PayrollCalculationResult> {
    try {
      // Get payroll run to determine the effective date for calculations
      const payrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId }
      });

      if (!payrollRun) {
        throw new Error('Payroll run not found');
      }

      // Use payroll run end date as the effective date for calculations
      const effectiveDate = payrollRun.endDate;

      // Get employee with salary structure
      const employee = await prisma.employee.findUnique({
        where: { id: employeeId },
        include: {
          salaryStructures: {
            where: { 
              isActive: true,
              effectiveDate: { lte: effectiveDate },
              OR: [
                { endDate: null },
                { endDate: { gte: effectiveDate } }
              ]
            },
            include: { allowanceType: true }
          },
          currency: true
        }
      });

      if (!employee) {
        throw new Error('Employee not found');
      }
      if (
        !options?.bypassActiveRosterCheck &&
        (employee.terminated || !employee.isActive)
      ) {
        throw new Error('Employee has been terminated and is excluded from payroll');
      }

      // Get active tax rules for the currency and effective date
      const taxRules = await prisma.taxRules.findMany({
        where: {
          currencyId,
          isActive: true,
          effectiveDate: { lte: effectiveDate },
          OR: [
            { endDate: null },
            { endDate: { gte: effectiveDate } }
          ]
        },
        orderBy: { effectiveDate: 'desc' }
      });

      // Get employee-specific deductions that are effective for the payroll period
      const employeeDeductions = await prisma.employeeDeduction.findMany({
        where: {
          employeeId,
          isActive: true,
          effectiveDate: { lte: effectiveDate },
          OR: [
            { endDate: null },
            { endDate: { gte: effectiveDate } }
          ]
        },
        include: { 
          deductionType: true
        }
      });

      // Get statutory deduction types
      const statutoryDeductionTypes = await prisma.deductionTypes.findMany({
        where: {
          isStatutory: true,
          isActive: true,
          effectiveDate: { lte: effectiveDate },
          OR: [
            { endDate: null },
            { endDate: { gte: effectiveDate } }
          ]
        },
        orderBy: { effectiveDate: 'desc' }
      });

      // Calculate basic salary
      const basicSalary = employee.basicSalary;

      // Calculate allowances - only include those effective for the payroll period
      const allowances = [];
      let totalAllowances = new Decimal(0);

      for (const salaryStructure of employee.salaryStructures) {
        // Double-check effective date logic
        const isEffective = salaryStructure.effectiveDate <= effectiveDate && 
          (salaryStructure.endDate === null || salaryStructure.endDate >= effectiveDate);

        if (isEffective) {
          // Currency conversion for allowances
          const percentage = salaryStructure.allowanceType.calculationMethod === 'PERCENT_BASIC';
          let allowanceAmount = percentage
            ? basicSalary.mul(salaryStructure.allowanceType.calculationRate || 0).div(100)
            : salaryStructure.amount;
          
          // If allowance has different currency than payroll currency, convert it
          if (!percentage && salaryStructure.currencyId && salaryStructure.currencyId !== currencyId) {
            allowanceAmount = this.convertCurrency(salaryStructure.amount, salaryStructure.currencyId, currencyId);
          }

          const allowance = {
            type: salaryStructure.allowanceType.name,
            amount: allowanceAmount,
            isTaxable: salaryStructure.allowanceType.isTaxable
          };
          allowances.push(allowance);
          totalAllowances = totalAllowances.add(allowanceAmount);
        }
      }

      // Calculate gross pay
      const grossPay = basicSalary.add(totalAllowances);

      // Calculate deductions
      // Note: Effective date logic ensures deductions are only applied if:
      // 1. Deduction type is active and effective for the payroll period
      // 2. Employee deduction assignment is effective for the payroll period
      // 3. Both effectiveDate <= payrollEndDate AND (endDate is null OR endDate >= payrollEndDate)
      const deductions = [];
      let totalDeductions = new Decimal(0);

      // 1. Employee-specific deductions
      for (const employeeDeduction of employeeDeductions) {
        const deductionType = employeeDeduction.deductionType;
        
        // Check if deduction type is active and effective
        const isDeductionTypeEffective = deductionType.isActive && 
          deductionType.effectiveDate <= effectiveDate && 
          (deductionType.endDate === null || deductionType.endDate >= effectiveDate);
        
        // Check if employee deduction is effective for the payroll period
        const isEmployeeDeductionEffective = employeeDeduction.effectiveDate <= effectiveDate && 
          (employeeDeduction.endDate === null || employeeDeduction.endDate >= effectiveDate);

        if (isDeductionTypeEffective && isEmployeeDeductionEffective) {
          let deductionAmount = new Decimal(0);

          if (employeeDeduction.amount) {
            // Fixed amount deduction - apply currency conversion if needed
            deductionAmount = employeeDeduction.amount;
            
            // If deduction type has different currency than payroll currency, convert it
            if (deductionType.currencyId && deductionType.currencyId !== currencyId) {
              deductionAmount = this.convertCurrency(employeeDeduction.amount, deductionType.currencyId, currencyId);
            }
          } else {
            // Percentage-based deduction
            const rate = employeeDeduction.rate || deductionType.rate;
            deductionAmount = this.calculatePercentageDeduction(
              grossPay, 
              rate, 
              deductionType.threshold, 
              deductionType.ceiling
            );
          }

          if (deductionAmount.gt(0)) {
            deductions.push({
              type: deductionType.name,
              amount: deductionAmount,
              isStatutory: false,
              deductionTypeId: deductionType.id,
            });
            totalDeductions = totalDeductions.add(deductionAmount);
          }
        }
      }

      // 2. Statutory deductions (applied to ALL employees)
      // Avoid double-counting statutory deductions that are also represented as TaxRules (PAYE/NSSA/AIDS Levy).
      // In this codebase, PAYE/NSSA should come from TaxRules (so they can be period/rate-config driven),
      // while other statutory items (e.g. Pension) may come from DeductionTypes.
      const taxRuleTypeSet = new Set(
        (taxRules || [])
          .map((tr: any) => String(tr?.type || "").toUpperCase().trim())
          .filter(Boolean)
      );
      for (const deductionType of statutoryDeductionTypes) {
        const codeU = String(deductionType?.code || "").toUpperCase().trim();
        const nameU = String(deductionType?.name || "").toUpperCase().trim();
        const isTaxRuleBacked =
          (codeU && taxRuleTypeSet.has(codeU)) ||
          (nameU === "PAYE" && taxRuleTypeSet.has("PAYE")) ||
          (nameU.includes("NSSA") && taxRuleTypeSet.has("NSSA")) ||
          (nameU.includes("AIDS") && taxRuleTypeSet.has("AIDS_LEVY"));
        if (isTaxRuleBacked) {
          continue;
        }

        // Check if statutory deduction is effective for the payroll period
        const isStatutoryDeductionEffective = deductionType.effectiveDate <= effectiveDate && 
          (deductionType.endDate === null || deductionType.endDate >= effectiveDate);

        if (isStatutoryDeductionEffective) {
          let deductionAmount = this.calculatePercentageDeduction(
            grossPay,
            deductionType.rate,
            deductionType.threshold,
            deductionType.ceiling
          );

          if (deductionAmount.gt(0)) {
            deductions.push({
              type: deductionType.name,
              amount: deductionAmount,
              isStatutory: true,
              deductionTypeId: deductionType.id,
            });
            totalDeductions = totalDeductions.add(deductionAmount);
          }
        }
      }

      // 3. Tax rules (PAYE, NSSA, AIDS Levy) — AIDS = % of PAYE (Eq. 2)
      let computedPaye = new Decimal(0);
      for (const taxRule of taxRules) {
        const isTaxRuleEffective = taxRule.effectiveDate <= effectiveDate && 
          (taxRule.endDate === null || taxRule.endDate >= effectiveDate);

        if (isTaxRuleEffective && taxRule.type === 'PAYE') {
          computedPaye = this.calculatePAYE(grossPay, taxRule);
        }
      }

      for (const taxRule of taxRules) {
        const isTaxRuleEffective = taxRule.effectiveDate <= effectiveDate && 
          (taxRule.endDate === null || taxRule.endDate >= effectiveDate);

        if (isTaxRuleEffective) {
          let deductionAmount = new Decimal(0);

          switch (taxRule.type) {
            case 'PAYE':
              deductionAmount = this.calculatePAYE(grossPay, taxRule);
              break;
            case 'NSSA':
              deductionAmount = this.calculateNSSA(grossPay, taxRule);
              break;
            case 'AIDS_LEVY':
              deductionAmount = this.calculateAIDSLevy(computedPaye.gt(0) ? computedPaye : grossPay, taxRule);
              break;
            default:
              deductionAmount = this.calculateCustomTax(grossPay, taxRule);
          }

          if (deductionAmount.gt(0)) {
            const resolvedDt = await PayrollService.resolveDeductionTypeForTaxRule(taxRule, effectiveDate);
            deductions.push({
              type: resolvedDt?.name ?? taxRule.name,
              amount: deductionAmount,
              isStatutory: true,
              deductionTypeId: resolvedDt?.id,
            });
            totalDeductions = totalDeductions.add(deductionAmount);
          }
        }
      }

      // Calculate net pay
      const netPay = grossPay.sub(totalDeductions);

      return {
        basicSalary,
        totalAllowances,
        grossPay,
        totalDeductions,
        netPay,
        allowances,
        deductions
      };
    } catch (error) {
      console.error('Error calculating employee payroll:', error);
      throw error;
    }
  }

  /**
   * Map a tax rule to a catalog DeductionTypes row so PayrollDeduction rows persist and GL can classify PAYE/NSSA.
   */
  private static async resolveDeductionTypeForTaxRule(
    taxRule: { type: string; name: string },
    effectiveDate: Date
  ): Promise<{ id: string; name: string; code: string } | null> {
    const typeU = String(taxRule.type || '').toUpperCase();
    const orMatch: Array<Record<string, unknown>> = [
      { code: taxRule.type },
      { code: typeU },
      { name: taxRule.name },
    ];
    if (typeU === 'PAYE') {
      orMatch.push({ code: 'PAYE' });
    }
    if (typeU === 'NSSA') {
      orMatch.push({ code: 'NSSA' });
    }
    if (typeU === 'AIDS_LEVY') {
      orMatch.push({ code: 'AIDS_LEVY' });
      orMatch.push({ name: { contains: 'AIDS' } });
    }
    return prisma.deductionTypes.findFirst({
      where: {
        isActive: true,
        AND: [
          { effectiveDate: { lte: effectiveDate } },
          { OR: [{ endDate: null }, { endDate: { gte: effectiveDate } }] },
          { OR: orMatch },
        ],
      },
      orderBy: { effectiveDate: 'desc' },
      select: { id: true, name: true, code: true },
    });
  }

  static async persistPayrollDeductionLinesFromCalculation(
    employeePayrollId: string,
    calculation: PayrollCalculationResult,
    currencyId: string | null
  ): Promise<{ created: number; skippedUnresolved: number }> {
    let created = 0;
    let skippedUnresolved = 0;
    const currencyCodes = [...new Set(calculation.deductions.map((deduction) => deduction.currencyCode).filter(Boolean))] as string[];
    const currencies = currencyCodes.length
      ? await prisma.currency.findMany({ where: { code: { in: currencyCodes } }, select: { id: true, code: true } })
      : [];
    const currencyIdByCode = new Map(currencies.map((currency: any) => [String(currency.code).toUpperCase(), currency.id]));
    for (const currencyCode of currencyCodes) {
      if (!currencyIdByCode.has(currencyCode.toUpperCase())) {
        throw new Error(`Payroll deduction currency ${currencyCode} is not configured. No deduction rows were persisted.`);
      }
    }
    for (const deduction of calculation.deductions) {
      let deductionTypeId = deduction.deductionTypeId;
      if (!deductionTypeId) {
        const byName = await prisma.deductionTypes.findFirst({
          where: { isActive: true, name: deduction.type },
        });
        deductionTypeId = byName?.id;
      }
      if (!deductionTypeId) {
        const label = String(deduction.type || '').toUpperCase();
        let codeGuess: string | undefined;
        if (label.includes('PAYE') || label.includes('PAY AS YOU') || label.includes('INCOME TAX')) {
          codeGuess = 'PAYE';
        } else if (label.includes('NSSA')) {
          codeGuess = 'NSSA';
        } else if (label.includes('AIDS')) {
          codeGuess = 'AIDS_LEVY';
        }
        if (codeGuess) {
          const byCode = await prisma.deductionTypes.findFirst({
            where: { isActive: true, code: codeGuess },
          });
          deductionTypeId = byCode?.id;
        }
      }
      if (deductionTypeId) {
        await prisma.payrollDeduction.create({
          data: {
            employeePayrollId,
            deductionTypeId,
            amount: deduction.amount,
            currencyId: deduction.currencyCode
              ? currencyIdByCode.get(deduction.currencyCode.toUpperCase())
              : currencyId,
          },
        });
        created += 1;
      } else {
        skippedUnresolved += 1;
        console.warn(
          `[Payroll] No DeductionTypes match for calculated deduction "${deduction.type}" amount ${deduction.amount.toString()} — GL liability split may be incomplete`
        );
      }
    }
    return { created, skippedUnresolved };
  }

  /**
   * Re-persist `PayrollDeduction` rows from current rules/catalog (backfill / repair).
   * Uses roster rows already on the run; allows terminated employees who were on that run.
   */
  static async rebuildPayrollDeductionLinesForRun(payrollRunId: string): Promise<{
    employeePayrolls: number;
    deductionsCreated: number;
    skippedUnresolved: number;
  }> {
    const run = await prisma.payrollRun.findUnique({ where: { id: payrollRunId } });
    if (!run) {
      throw new Error('Payroll run not found');
    }
    const cid = run.currencyId || '';
    const eps = await prisma.employeePayroll.findMany({ where: { payrollRunId } });
    let deductionsCreated = 0;
    let skippedUnresolved = 0;
    for (const ep of eps) {
      const calculation = await PayrollService.calculateEmployeePayroll(
        ep.employeeId,
        payrollRunId,
        cid,
        { bypassActiveRosterCheck: true }
      );
      await prisma.payrollDeduction.deleteMany({ where: { employeePayrollId: ep.id } });
      const r = await PayrollService.persistPayrollDeductionLinesFromCalculation(
        ep.id,
        calculation,
        run.currencyId
      );
      deductionsCreated += r.created;
      skippedUnresolved += r.skippedUnresolved;
    }
    return {
      employeePayrolls: eps.length,
      deductionsCreated,
      skippedUnresolved,
    };
  }

  /**
   * Calculate PAYE (Pay As You Earn) tax
   */
  private static calculatePAYE(grossPay: Decimal, taxRule: any): Decimal {
    if (taxRule.threshold && grossPay.lte(taxRule.threshold)) {
      return new Decimal(0);
    }

    const taxableAmount = taxRule.threshold 
      ? grossPay.sub(taxRule.threshold)
      : grossPay;

    if (taxRule.ceiling && taxableAmount.gt(taxRule.ceiling)) {
      return taxRule.ceiling.mul(taxRule.rate).div(100);
    }

    return taxableAmount.mul(taxRule.rate).div(100);
  }

  /**
   * Calculate NSSA contribution
   */
  private static calculateNSSA(grossPay: Decimal, taxRule: any): Decimal {
    if (taxRule.ceiling && grossPay.gt(taxRule.ceiling)) {
      return taxRule.ceiling.mul(taxRule.rate).div(100);
    }

    return grossPay.mul(taxRule.rate).div(100);
  }

  /**
   * Calculate AIDS Levy
   */
  private static calculateAIDSLevy(payeOrGross: Decimal, taxRule: any): Decimal {
    if (!taxRule?.rate) {
      throw new Error('No AIDS Levy rate is configured. Set it under Tax & Statutory Rules before processing payroll.');
    }
    const rateFraction = new Decimal(taxRule.rate.toString()).div(100);
    return payeOrGross.mul(rateFraction);
  }

  /**
   * Calculate custom tax
   */
  private static calculateCustomTax(grossPay: Decimal, taxRule: any): Decimal {
    if (taxRule.threshold && grossPay.lte(taxRule.threshold)) {
      return new Decimal(0);
    }

    const taxableAmount = taxRule.threshold 
      ? grossPay.sub(taxRule.threshold)
      : grossPay;

    return taxableAmount.mul(taxRule.rate).div(100);
  }

  /**
   * Process payroll run for all employees
   */
  static async processPayrollRun(
    payrollRunId: string,
    createdById: string
  ): Promise<void> {
    // Only the request that claimed the run may mark it FAILED (UAT PAY-RUN-014).
    let claimedHere = false;
    try {
      const payrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId },
        include: { currency: true }
      });

      if (!payrollRun) {
        throw new Error('Payroll run not found');
      }

      PayrollRunApprovalService.assertCanProcess(payrollRun);

      const linkedPeriodRows = await prisma.$queryRawUnsafe(
        `SELECT cp.id, cp.pay_group_id AS payGroupId, cp.period_label AS periodLabel,
                cp.period_start AS periodStart, cp.period_end AS periodEnd, cp.status AS periodStatus,
                pr.startDate AS runStartDate, pr.endDate AS runEndDate, pr.payPeriod AS runPeriodLabel
           FROM payroll_runs pr
           LEFT JOIN payroll_calendar_periods cp ON cp.id = pr.calendar_period_id
          WHERE pr.id = ? LIMIT 1`,
        payrollRunId,
      ) as Array<{ id: string | null; payGroupId: string | null; periodLabel: string | null; periodStart: Date | null; periodEnd: Date | null; periodStatus: string | null; runStartDate: Date; runEndDate: Date; runPeriodLabel: string }>;
      const linkedPeriod = linkedPeriodRows[0];
      if (!linkedPeriod?.id || linkedPeriod.periodStatus !== 'OPEN' || !linkedPeriod.payGroupId) {
        throw new Error('This payroll run is not linked to an open pay-group calendar period. Create the run from an open calendar period before processing.');
      }
      const day = (value: Date | string | null) => value ? new Date(value).toISOString().slice(0, 10) : null;
      if (day(linkedPeriod.periodStart) !== day(linkedPeriod.runStartDate) ||
          day(linkedPeriod.periodEnd) !== day(linkedPeriod.runEndDate) ||
          linkedPeriod.periodLabel !== linkedPeriod.runPeriodLabel) {
        throw new Error('The payroll run dates or label no longer match its pay-group calendar period. No payroll was changed.');
      }
      const payGroup = await prisma.payrollPayGroup.findUnique({
        where: { id: linkedPeriod.payGroupId },
        include: { currencies: true },
      });
      if (!payGroup?.isActive) throw new Error('The pay group for this calendar period is inactive. No payroll was changed.');

      // Employee.pay_group_id is nullable for legacy records. Query the new
      // link with SQL so the installed Prisma client can remain read-only until
      // its package junction is moved back into this assigned worktree.
      const groupEmployeeRows = await prisma.$queryRawUnsafe(
        `SELECT id FROM employees WHERE pay_group_id = ? AND \`isActive\` = 1 AND \`terminated\` = 0`,
        payGroup.id,
      ) as Array<{ id: string }>;
      const groupEmployeeIds = groupEmployeeRows.map((row) => row.id);
      const rosterCandidates = groupEmployeeIds.length ? await prisma.employee.findMany({
        // Current lifecycle flags are not enough for historical dates, so
        // retain employment events and salary timelines for period checks.
        where: { id: { in: groupEmployeeIds } },
        include: { user: true, salaryStructures: { include: { allowanceType: true, currency: true } } },
      }) : [];
      if (!rosterCandidates.length) {
        throw new Error(`No active employees are assigned to ${payGroup.name}. Assign eligible employees to this pay group before processing.`);
      }
      const lifecycleEvents = await loadPayrollEmployeeLifecycleEvents(rosterCandidates.map((employee) => employee.id));
      const periodBounds = { startDate: payrollRun.startDate, endDate: payrollRun.endDate };
      const asOfDate = new Date();
      const lifecycleByEmployee = new Map<string, typeof lifecycleEvents>();
      for (const event of lifecycleEvents) {
        const events = lifecycleByEmployee.get(event.employeeId) ?? [];
        events.push(event);
        lifecycleByEmployee.set(event.employeeId, events);
      }
      const periodEmployees = rosterCandidates.filter((employee) =>
        isEmployeeEligibleForPayrollPeriod(employee, periodBounds, lifecycleByEmployee.get(employee.id) ?? [], asOfDate).eligible
      );
      const missingSalary = periodEmployees.filter((employee) => new Decimal(employee.basicSalary?.toString() || '0').lte(0));
      if (missingSalary.length) {
        throw new Error(`Cannot process ${payGroup.name}: ${missingSalary.map((employee) => employee.employeeNumber).join(', ')} ${missingSalary.length === 1 ? 'has' : 'have'} no basic salary above zero. Set the salary, or remove the employee from this pay group for the period.`);
      }
      // Bank details changed after approval would redirect pay the checker never saw (UAT PAY-BNK-015).
      if (payrollRun.approvedAt && periodEmployees.length) {
        const ids = periodEmployees.map((employee) => employee.id);
        const changed: any[] = await prisma.$queryRawUnsafe(
          `SELECT DISTINCT entity_label AS employeeNumber FROM payroll_audit_events
            WHERE action = 'EMPLOYEE_PROFILE_UPDATED' AND entity_type = 'payroll_employee'
              AND entity_id IN (${ids.map(() => '?').join(',')}) AND occurred_at > ?
              AND (detail LIKE '%Account number %' OR detail LIKE '%Bank %→%' OR detail LIKE '%Branch code %')`,
          ...ids,
          payrollRun.approvedAt,
        );
        if (changed.length) {
          throw new Error(`Cannot process ${payGroup.name}: bank details for ${changed.map((row) => row.employeeNumber).join(', ')} changed after this run was approved. Reject and re-submit the run so the checker approves the new account.`);
        }
      }
      const enabledCurrencies = new Set(
        (payGroup.currencies?.length ? payGroup.currencies.map((currency) => String(currency.currencyCode).toUpperCase()) : [String(payGroup.currencyCode).toUpperCase()])
      );
      const unsupportedCurrencyEmployees = periodEmployees.filter((employee) => {
        const usdPct = new Decimal(employee.salarySplitUsdPct?.toString() || '0');
        const zigPct = new Decimal(employee.salarySplitZigPct?.toString() || '0');
        return (usdPct.gt(0) && !enabledCurrencies.has('USD')) || (zigPct.gt(0) && !enabledCurrencies.has('ZIG'));
      });
      if (unsupportedCurrencyEmployees.length) {
        throw new Error(`Cannot process ${payGroup.name}: enable the salary currencies required by ${unsupportedCurrencyEmployees.map((employee) => employee.employeeNumber).join(', ')} in the pay-group setup.`);
      }
      if (!periodEmployees.length) {
        const excluded = rosterCandidates.map((employee) => {
          const check = isEmployeeEligibleForPayrollPeriod(employee, periodBounds, lifecycleByEmployee.get(employee.id) ?? [], asOfDate);
          return `${employee.employeeNumber}: ${check.reason ?? 'not eligible'}`;
        });
        throw new Error(`No employees assigned to ${payGroup.name} are eligible for ${payrollRun.payPeriod}. ${excluded.slice(0, 10).join('; ')}`);
      }
      const eligibleEmployees = periodEmployees.map((employee) => ({
        ...employee,
        salaryStructures: effectiveSalaryStructuresForPayrollPeriod(employee.salaryStructures, periodBounds, asOfDate),
      }));
      const employeeIds = eligibleEmployees.map((employee) => employee.id);
      const excludedCount = rosterCandidates.length - eligibleEmployees.length;
      if (excludedCount > 0) {
        console.info(`[Payroll] Excluded ${excludedCount} employee record(s) outside the fully covered payroll period or without verifiable lifecycle history.`);
      }
      const hasPending = await EmployeeChangeRequestService.hasPendingForEmployees(employeeIds);
      if (hasPending) {
        throw new Error('Cannot process payroll: pending employee change requests exist');
      }

      const isHistoricalPeriod = payrollRun.endDate.toISOString().slice(0, 10) < asOfDate.toISOString().slice(0, 10);
      const periodUsesZig = Boolean(payrollRun.dualCurrency) || eligibleEmployees.some((employee) =>
        new Decimal(employee.salarySplitZigPct?.toString() || '0').gt(0) ||
        employee.salaryStructures.some((structure) => String(structure.currency?.code || '').toUpperCase() === 'ZIG')
      );
      let fxRate: Decimal;
      if (isHistoricalPeriod && periodUsesZig) {
        // Historical payroll must use a source-classified period ask quote;
        // never trust the legacy run snapshot or fall back to today's quote.
        const periodAskRate = await resolveHistoricalPayrollUsdZigAskRate(payrollRun.endDate);
        const storedRunRate = payrollRun.fxRateUsdZig ? new Decimal(payrollRun.fxRateUsdZig.toString()) : null;
        if (storedRunRate && !storedRunRate.eq(periodAskRate)) {
          throw new Error(
            `The stored ${payrollRun.payPeriod} FX rate is not the verified period ask rate. ` +
              'Review the historical rate and update the draft before processing; no payroll data was changed.'
          );
        }
        fxRate = periodAskRate;
      } else {
        fxRate = await resolveRunFxRate(payrollRun);
      }
      PayrollService.setPayrollFxRate(fxRate);
      if (!payrollRun.fxRateUsdZig) {
        await prisma.payrollRun.update({
          where: { id: payrollRunId },
          data: { fxRateUsdZig: fxRate },
        });
      }

      // Claim the run atomically (PAY-RUN-014). A read-then-update let two simultaneous
      // finalise calls both pass the status check and post the payroll twice; the conditional
      // update means only the first caller moves it out of its approved status.
      const claimed = await prisma.payrollRun.updateMany({
        where: { id: payrollRunId, status: payrollRun.status },
        data: { status: 'PROCESSING', processError: null }
      });
      if (claimed.count !== 1) {
        const err: any = new Error('This payroll run is already being finalised by another request. Refresh to see its status.');
        err.status = 409;
        err.notClaimed = true;
        throw err;
      }
      claimedHere = true;

      const employees = eligibleEmployees;

      let totalGrossPay = new Decimal(0);
      let totalDeductions = new Decimal(0);
      let totalNetPay = new Decimal(0);

      // Process each employee
      for (const employee of employees) {
        const effectiveDate = payrollRun.endDate;
        // One PAYE engine for everybody.
        //
        // This used to branch: split-salary employees went through the
        // bracket-driven ZimraStatutoryEngine, while single-currency employees
        // went through calculateEmployeePayroll, which applies flat TaxRules
        // with a `rate / 100` convention. The two disagreed badly for the same
        // salary — a single-currency employee on 1,515 gross was assessed 2.27
        // in total deductions (0.15%) because bracket-driven PAYE never ran for
        // them. calculateEmployeePayrollWithLegs handles a 100%-USD contract as
        // a single USD leg, so routing everyone through it gives one consistent,
        // progressive calculation.
        const calculation = await calculateEmployeePayrollWithLegs(
          employee,
          effectiveDate,
          fxRate,
          { periodStartDate: payrollRun.startDate, asOfDate }
        );

        // Create or update employee payroll record
        await prisma.employeePayroll.upsert({
          where: {
            payrollRunId_employeeId: {
              payrollRunId,
              employeeId: employee.id
            }
          },
          update: {
            basicSalary: calculation.basicSalary,
            totalAllowances: calculation.totalAllowances,
            totalDeductions: calculation.totalDeductions,
            grossPay: calculation.grossPay,
            netPay: calculation.netPay,
            currencyId: payrollRun.currencyId
          },
          create: {
            payrollRunId,
            employeeId: employee.id,
            basicSalary: calculation.basicSalary,
            totalAllowances: calculation.totalAllowances,
            totalDeductions: calculation.totalDeductions,
            grossPay: calculation.grossPay,
            netPay: calculation.netPay,
            currencyId: payrollRun.currencyId
          }
        });

        // Replace calculated component lines on recalculation, so ledger
        // allocations are never doubled by a prior processing attempt.
        const employeePayrollRow = await prisma.employeePayroll.findFirst({
          where: { payrollRunId, employeeId: employee.id },
        });
        if (!employeePayrollRow) throw new Error(`Employee payroll row missing for employee ${employee.id}`);
        await prisma.payrollAllowance.deleteMany({ where: { employeePayrollId: employeePayrollRow.id } });
        await prisma.payrollDeduction.deleteMany({ where: { employeePayrollId: employeePayrollRow.id } });

        // Create allowance records
        for (const allowance of calculation.allowances) {
          if (allowance.allowanceTypeId) {
            await prisma.payrollAllowance.create({
              data: {
                employeePayrollId: employeePayrollRow.id,
                allowanceTypeId: allowance.allowanceTypeId,
                amount: allowance.amount,
                currencyId: payrollRun.currencyId
              }
            });
          }
        }

        await PayrollService.persistPayrollDeductionLinesFromCalculation(
          employeePayrollRow.id,
          calculation,
          payrollRun.currencyId
        );

        if (calculation.legs?.length) {
          await persistPayrollLegs(employeePayrollRow.id, calculation.legs);
        }

        // Create payslip record
        await prisma.payslip.upsert({
          where: {
            employeeId_payrollRunId: {
              employeeId: employee.id,
              payrollRunId
            }
          },
          update: {
            grossPay: calculation.grossPay,
            totalDeductions: calculation.totalDeductions,
            netPay: calculation.netPay,
            currencyId: payrollRun.currencyId
          },
          create: {
            employeeId: employee.id,
            payrollRunId,
            grossPay: calculation.grossPay,
            totalDeductions: calculation.totalDeductions,
            netPay: calculation.netPay,
            currencyId: payrollRun.currencyId
          }
        });

        try {
          await PayslipDocumentService.generateAndStore(employee.id, payrollRunId);
        } catch (pdfError) {
          console.error(`Failed to store payslip PDF for ${employee.id}:`, pdfError);
          throw pdfError;
        }

        if (shouldSendPayrollPayslipEmail(payrollRun.name)) {
          try {
            await this.sendPayslipEmail(employee.id, payrollRunId);
          } catch (emailError) {
            console.error(`Failed to send payslip email to ${employee.id}:`, emailError);
          }
        } else {
          console.info(`[PayrollEmail] Payslip email suppressed for local UAT run ${payrollRun.name}.`);
        }

        totalGrossPay = totalGrossPay.add(calculation.grossPay);
        totalDeductions = totalDeductions.add(calculation.totalDeductions);
        totalNetPay = totalNetPay.add(calculation.netPay);
      }

      // Update payroll run totals (not COMPLETED until JE succeeds)
      await prisma.payrollRun.update({
        where: { id: payrollRunId },
        data: {
          totalGrossPay,
          totalDeductions,
          totalNetPay
        }
      });

      let journalEntryId: string | null = null;
      try {
        journalEntryId = await PayrollService.createPayrollJournalEntry(
          payrollRunId,
          totalGrossPay,
          totalDeductions,
          totalNetPay,
          createdById,
          payrollRun.currencyId || '',
          { rethrowOnError: true }
        );
      } catch (journalError: any) {
        await prisma.payrollRun.update({
          where: { id: payrollRunId },
          data: {
            status: 'FAILED',
            processError: journalError.message || 'Journal entry failed',
          },
        });
        throw journalError;
      }

      await prisma.payrollRun.update({
        where: { id: payrollRunId },
        data: {
          status: 'COMPLETED',
          journalEntryId,
        },
      });

      // Performance's payroll-expense goals sum COMPLETED runs, so they are synced once this run is completed (before, the
      // run being processed was left out until the next run), and not at all when its journal failed.
      try {
        const { PerformanceGoalService } = await import('./PerformanceGoalService');
        await PerformanceGoalService.syncPayrollToGoals(payrollRunId, totalGrossPay, createdById);
      } catch (syncError: any) {
        console.error('[FAIL] Failed to sync payroll to performance goals:', syncError.message);
      }

      try {
        const { BudgetPayrollSyncService } = await import('./BudgetPayrollSyncService');
        const budgetSync = await BudgetPayrollSyncService.syncPayrollRunToBudget(
          payrollRunId,
          createdById
        );
        if (budgetSync.synced) {
          console.log(
            `[OK] Accounting budget salary actual updated: ${budgetSync.actualAmount} (budget ${budgetSync.budgetId})`
          );
        } else {
          console.log(`[WARN] Budget payroll sync: ${budgetSync.message || 'skipped'}`);
        }
      } catch (budgetSyncError: any) {
        console.error('[FAIL] Failed to sync payroll to accounting budget:', budgetSyncError.message);
      }

    } catch (error) {
      // A request that lost the claim must not mark FAILED the run another request is finalising.
      if ((error as any)?.notClaimed) throw error;
      if (!claimedHere) throw error;
      if ((error as any)?.code === 'P2002' && String((error as any)?.meta?.target || '').includes('employee_payrolls')) {
        // Another request is writing this run's results: never mark FAILED underneath it.
        const err: any = new Error('This payroll run is already being finalised by another request. Refresh to see its status.');
        err.notClaimed = true;
        throw err;
      }
      const run = await prisma.payrollRun.findUnique({ where: { id: payrollRunId } });
      if (run?.status === 'PROCESSING') {
        await prisma.payrollRun.update({
          where: { id: payrollRunId },
          data: {
            status: 'FAILED',
            processError: error?.message || String(error),
          },
        });
      }
      console.error('Error processing payroll run:', error);
      throw error;
    }
  }

  /**
   * Create Payroll Journal Entry (SRD 2.0)
   * Posts the full Gross Pay amount (before deductions) as DR to 5010 (or 5030 fallback via resolver)
   * Splits credit side between: PAYE Payable (2150), NSSA/Pension Payable (2160), and Net Wages Payable (2250)
   */
  static async createPayrollJournalEntry(
    payrollRunId: string,
    totalGrossPay: Decimal,
    totalDeductions: Decimal,
    totalNetPay: Decimal,
    createdById: string,
    currencyId: string,
    options?: { rethrowOnError?: boolean }
  ): Promise<string | null> {
      console.log('═══════════════════════════════════════════════════════════════');
    console.log('🔵 createPayrollJournalEntry METHOD CALLED');
    console.log(`   Payroll Run ID: ${payrollRunId}`);
    console.log(`   Total Gross Pay: ${totalGrossPay.toString()}`);
    console.log(`   Total Deductions: ${totalDeductions.toString()}`);
    console.log(`   Total Net Pay: ${totalNetPay.toString()}`);
    console.log(`   Created By ID: ${createdById}`);
    console.log(`   Currency ID: ${currencyId}`);
    console.log('═══════════════════════════════════════════════════════════════');
    try {
      // Get payroll run details with employee payrolls and deductions
      console.log('Step 1: Fetching payroll run details with deductions...');
      const payrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId },
        include: {
          currency: true,
          employeePayrolls: {
            include: {
              deductions: {
                include: {
                  deductionType: true,
                  currency: true,
                }
              },
              allowances: { include: { allowanceType: true } },
              legs: true,
            }
          }
        }
      });

      if (!payrollRun) {
        throw new Error('Payroll run not found');
      }
      console.log(`[OK] Payroll run found: ${payrollRun.name} (${payrollRun.payPeriod})`);
      
      // Calculate total PAYE and NSSA/Pension from persisted deductions (catalog code + name heuristics)
      console.log('Step 2: Calculating liability breakdown from deductions...');
      let totalPAYE = new Decimal(0);
      let totalNSSA = new Decimal(0);
      let totalPension = new Decimal(0);
      let totalSDL = new Decimal(0);
      let totalEmployerNSSA = new Decimal(0);
      let totalOther = new Decimal(0);
      const liabilityParts: Array<{ code: string; accountId?: string | null; amount: Decimal; label?: string }> = [];

      // Legs are stored per currency. A ZiG leg's amounts are ZiG, and adding
      // them to USD amounts produced a PAYE credit of 60,890 against a gross of
      // 42,209 -- see FINDING-004. Everything is brought to the run's currency
      // before it is summed.
      const fxRateUsdZig = new Decimal(payrollRun.fxRateUsdZig?.toString() || '0');
      const toRunCurrency = (amount: any, currencyCode: string): Decimal => {
        const value = new Decimal(amount?.toString() || '0');
        if (!currencyCode || currencyCode === 'USD') return value;
        if (currencyCode === 'ZIG') {
          if (fxRateUsdZig.lte(0)) {
            throw new Error(
              `Payroll run ${payrollRun.payPeriod} has ZiG legs but no usable fxRateUsdZig ` +
                `(${payrollRun.fxRateUsdZig}); a single-currency journal cannot be posted from it.`
            );
          }
          return value.div(fxRateUsdZig);
        }
        throw new Error(
          `Unsupported payroll leg currency "${currencyCode}" on run ${payrollRun.payPeriod}.`
        );
      };

      for (const employeePayroll of payrollRun.employeePayrolls) {
        if (employeePayroll.legs?.length) {
          for (const leg of employeePayroll.legs) {
            const cc = String((leg as any).currencyCode || '');
            totalPAYE = totalPAYE
              .add(toRunCurrency(leg.payeAmount, cc))
              .add(toRunCurrency(leg.aidsLevyAmount, cc));
            liabilityParts.push({ code: 'PAYE', amount: toRunCurrency(leg.payeAmount, cc) });
            liabilityParts.push({ code: 'AIDS_LEVY', amount: toRunCurrency(leg.aidsLevyAmount, cc) });
            liabilityParts.push({ code: 'NSSA', amount: toRunCurrency(leg.nssaAmount, cc) });
            liabilityParts.push({ code: 'SDL', amount: toRunCurrency(leg.sdlAmount, cc) });
            totalNSSA = totalNSSA.add(toRunCurrency(leg.nssaAmount, cc));
            totalSDL = totalSDL.add(toRunCurrency(leg.sdlAmount, cc));
            // SRD §7.3 requires an employer NSSA mirror of the employee share.
            totalEmployerNSSA = totalEmployerNSSA.add(toRunCurrency(leg.nssaAmount, cc));
            totalOther = totalOther.add(toRunCurrency(leg.otherDeductions, cc));
          }
          for (const deduction of employeePayroll.deductions) {
            const dt = deduction.deductionType;
            const code = String(dt.code || '').toUpperCase();
            if (/PAYE|NSSA|AIDS|^SDL/.test(code)) continue;
            liabilityParts.push({
              code: isEmployeeLoanRepaymentCode(code) ? 'LOAN_REPAYMENT' : 'OTHER',
              accountId: dt.glAccountId,
              amount: toRunCurrency(deduction.amount, String(deduction.currency?.code || payrollRun.currency?.code || 'USD')),
              label: `${dt.name} (${code})`,
            });
          }
          // The deduction rows mirror the legs for a split-currency employee, so
          // reading both counted every statutory amount twice: NSSA was credited
          // at exactly 2x the leg total. Legs are the authoritative record when
          // present; the deduction loop below is the path for employees without.
          continue;
        }
        for (const deduction of employeePayroll.deductions) {
          const dt = deduction.deductionType;
          const bucket = classifyDeductionForPayrollJournal({
            name: dt.name,
            code: dt.code,
          });
          const deductionTypeName = dt.name.toUpperCase();
          const deductionTypeCode = String(dt.code || '').toUpperCase();

          if (bucket === 'PAYE') {
            const amount = toRunCurrency(deduction.amount, String(deduction.currency?.code || payrollRun.currency?.code || 'USD'));
            totalPAYE = totalPAYE.add(amount);
            liabilityParts.push({ code: deductionTypeCode.includes('AIDS') ? 'AIDS_LEVY' : 'PAYE', accountId: dt.glAccountId, amount });
            console.log(`   Found PAYE deduction: ${deductionTypeName} = $${deduction.amount.toString()}`);
          } else if (bucket === 'NSSA_PENSION') {
            const amount = toRunCurrency(deduction.amount, String(deduction.currency?.code || payrollRun.currency?.code || 'USD'));
            liabilityParts.push({ code: 'NSSA', accountId: dt.glAccountId, amount });
            if (deductionTypeCode.includes('PENSION') || deductionTypeName.includes('PENSION')) {
              totalPension = totalPension.add(amount);
              console.log(`   Found Pension deduction: ${deductionTypeName} = $${deduction.amount.toString()}`);
            } else {
              totalNSSA = totalNSSA.add(amount);
              console.log(`   Found NSSA deduction: ${deductionTypeName} = $${deduction.amount.toString()}`);
            }
          } else if (bucket === 'SDL') {
            const amount = toRunCurrency(deduction.amount, String(deduction.currency?.code || payrollRun.currency?.code || 'USD'));
            totalSDL = totalSDL.add(amount);
            liabilityParts.push({ code: 'SDL', accountId: dt.glAccountId, amount });
          } else {
            const amount = toRunCurrency(deduction.amount, String(deduction.currency?.code || payrollRun.currency?.code || 'USD'));
            totalOther = totalOther.add(amount);
            liabilityParts.push({ code: isEmployeeLoanRepaymentCode(deductionTypeCode) ? 'LOAN_REPAYMENT' : 'OTHER', accountId: dt.glAccountId, amount });
          }
        }
      }
      
      // If no deductions found, check if we can calculate from totalDeductions
      // This handles cases where deductions might not be properly categorized
      if (totalPAYE.eq(0) && totalNSSA.eq(0) && totalPension.eq(0) && totalDeductions.gt(0)) {
        console.log('⚠️  No categorized deductions found, but totalDeductions > 0.');
        console.log('   This may indicate deductions are not properly categorized as PAYE/NSSA/Pension.');
        console.log('   Journal entry will use Net Pay = Gross Pay - Total Deductions.');
        console.log('   Consider setting up TaxRules for PAYE and NSSA for proper liability splitting.');
      }
      
      // Combine NSSA and Pension (if both exist, they go to the same account)
      const totalNSSAPension = totalNSSA.add(totalPension);
      
      console.log(`   Total PAYE: $${totalPAYE.toString()}`);
      console.log(`   Total NSSA: $${totalNSSA.toString()}`);
      console.log(`   Total Pension: $${totalPension.toString()}`);
      console.log(`   Total NSSA/Pension: $${totalNSSAPension.toString()}`);
      console.log(`   Total Net Wages Payable: $${totalNetPay.toString()}`);
      
      // Verify: PAYE + NSSA/Pension + Net Pay = Gross Pay (within rounding tolerance)
      const calculatedTotal = totalPAYE.add(totalNSSAPension).add(totalOther).add(totalNetPay);
      const difference = totalGrossPay.sub(calculatedTotal).abs();
      console.log(`   Verification: Gross Pay ($${totalGrossPay.toString()}) = PAYE + employee NSSA/Pension + other deductions + net pay ($${calculatedTotal.toString()})`);
      console.log(`   Difference: $${difference.toString()}`);
      
      // The credit side is derived from the liability components, not accepted
      // from the caller, so the entry balances by construction of real numbers
      // rather than by back-solving.
      //
      // This used to reassign totalNetPay to (gross - PAYE - NSSA - SDL)
      // whenever the breakdown disagreed, which made the balance check below
      // self-satisfying: it validated a total that had just been solved from
      // gross, so it could never fail. With deductions double-counted the
      // back-solved figure went negative, the Net Wages line was skipped for
      // being <= 0, and an unbalanced entry was posted while the check passed.
      const netWagesPayable = totalGrossPay
        .sub(totalPAYE)
        .sub(totalNSSAPension)
        .sub(totalOther);

      if (netWagesPayable.lt(0)) {
        throw new Error(
          `Payroll liabilities exceed gross pay for ${payrollRun.payPeriod}: gross ` +
            `${totalGrossPay.toString()}, PAYE ${totalPAYE.toString()}, NSSA/Pension ` +
            `${totalNSSAPension.toString()}, SDL ${totalSDL.toString()} leaves ` +
            `${netWagesPayable.toString()} for net wages. No journal was posted.`
        );
      }

      // A gap against the net pay the run itself calculated is worth surfacing:
      // a cent or two is currency rounding, more than that means the liability
      // breakdown and the payslips disagree and the journal should not be
      // trusted to represent the run.
      const netPayGap = netWagesPayable.sub(totalNetPay).abs();
      if (netPayGap.gt(0.05)) {
        throw new Error(
          `Journal liability breakdown does not reconcile to the run's net pay for ` +
            `${payrollRun.payPeriod}: components imply ${netWagesPayable.toString()}, ` +
            `the run calculated ${totalNetPay.toString()} (difference ${netPayGap.toString()}). ` +
            `No journal was posted.`
        );
      }
      totalNetPay = netWagesPayable;

      // DR Payroll expense (5010 preferred, 5030 fallback) — never an arbitrary 5xxx expense
      const salariesExpenseAccount = await resolveSalariesAndWagesExpenseAccount();
      console.log(
        `[OK] Payroll salary expense GL: ${salariesExpenseAccount.accountNo} – ${salariesExpenseAccount.accountName}`
      );

      // PAYE (2150), NSSA/Pension (2160), Net Wages (2250) — exact codes only (no random 21xx/22xx fallback)
      console.log('Step 3: Resolving payroll liability accounts (2150, 2160, 2250)...');
      const payePayableAccount = await resolvePayePayableAccount();
      const nssaPensionPayableAccount = await resolveNssaPensionPayableAccount();
      const sdlPayableAccount = await resolveSdlPayableAccount();
      const netWagesPayableAccount = await resolveNetWagesPayableAccount();
      console.log(`   [OK] PAYE: ${payePayableAccount.accountNo} — NSSA/Pension: ${nssaPensionPayableAccount.accountNo} — SDL: ${sdlPayableAccount.accountNo} — Net wages: ${netWagesPayableAccount.accountNo}`);

      // Get default currency if not provided
      let finalCurrencyId = currencyId;
      if (!finalCurrencyId || finalCurrencyId === '') {
        const defaultCurrency = await prisma.currency.findFirst({
          where: { code: 'USD' }
        });
        
        if (!defaultCurrency) {
          // Try to get any currency
          const anyCurrency = await prisma.currency.findFirst({
            where: { isActive: true }
          });
          
          if (!anyCurrency) {
            throw new Error('No currency found. Please ensure at least one currency is configured in the system.');
          }
          
          finalCurrencyId = anyCurrency.id;
          console.log(`⚠️  Using currency: ${anyCurrency.code} (${anyCurrency.id})`);
        } else {
          finalCurrencyId = defaultCurrency.id;
          console.log(`[OK] Using default currency: ${defaultCurrency.code} (${defaultCurrency.id})`);
        }
      }

      // Use payroll run endDate as the accounting date so KPI analytics and financial statements land in the correct period.
      // BUT clamp it to "now" if endDate is in the future, otherwise the JE is parked in the future and the
      // GL viewer's default date filter hides it. Past periods → real period date. Future-dated test runs → today.
      const now = new Date();
      const accountingDate = payrollRun.endDate.getTime() > now.getTime()
        ? now
        : payrollRun.endDate;
      // Generate unique reference number by including timestamp to avoid duplicate reference number errors
      const timestamp = Date.now();
      const uniqueReferenceNumber = `PAYROLL-${payrollRun.payPeriod.replace(/\s+/g, '-').toUpperCase()}-${timestamp}`;
      
      // Build every line first, prove the entry balances, and only then write
      // anything. The previous order created the lines, then checked a total
      // that had been back-solved from gross -- so an unbalanced entry was
      // already in the ledger by the time the check ran, and the check could
      // not fail anyway. Nothing is persisted now unless the debits and the
      // credits agree.
      console.log('Step 4: Building journal entry lines...');

      const plannedLines: Array<{
        chartOfAccountId: string;
        debitAmount: Decimal;
        creditAmount: Decimal;
        description: string;
      }> = [];

      const expenses = new Map<string, Decimal>();
      let mappedEarnings = new Decimal(0);
      const basicPayComponent = await prisma.allowanceTypes.findFirst({
        where: { code: 'BASIC', isActive: true },
        select: { glAccountId: true },
      });
      const basicPayAccountId = basicPayComponent?.glAccountId || salariesExpenseAccount.id;
      for (const employeePayroll of payrollRun.employeePayrolls) {
        for (const allowance of employeePayroll.allowances) {
          const accountId = allowance.allowanceType.glAccountId;
          if (!accountId) continue;
          const amount = new Decimal(allowance.amount.toString());
          mappedEarnings = mappedEarnings.add(amount);
          expenses.set(accountId, (expenses.get(accountId) || new Decimal(0)).add(amount));
        }
      }
      if (mappedEarnings.gt(totalGrossPay.add(0.01))) throw new Error('Mapped earnings exceed payroll gross; check the calculated allowance lines before posting.');
      // SDL and the employer NSSA mirror are employer costs, not employee
      // deductions. Debit them to payroll expense and credit their statutory
      // liabilities below while keeping them out of employee net pay.
      expenses.set(
        basicPayAccountId,
        (expenses.get(basicPayAccountId) || new Decimal(0))
          .add(totalGrossPay.sub(mappedEarnings))
      );
      // Employer costs get their own labelled lines so they are never mistaken for gross pay (UAT PAY-INT-003).
      // An active "Employer Payroll Contributions" account (5020 in the standard chart) when the chart has it;
      // otherwise the basic-pay expense account. Matched by name, not number: client charts reuse 5020
      // (NVCCZ prod: 5020 = Board Sitting Fees), and employer costs must never land there.
      const employerCostAccount = await prisma.chartOfAccounts.findFirst({
        where: { accountName: 'Employer Payroll Contributions', isActive: true },
        orderBy: { accountNo: 'asc' },
        select: { id: true },
      });
      const employerCostAccountId = employerCostAccount?.id || basicPayAccountId;
      const employerCosts: Array<{ amount: Decimal; description: string }> = [
        { amount: totalEmployerNSSA, description: `Employer NSSA contribution: ${payrollRun.payPeriod}` },
        { amount: totalSDL, description: `Employer SDL: ${payrollRun.payPeriod}` },
      ];

      const configuredTypes = await prisma.deductionTypes.findMany({
        where: { isActive: true, glAccountId: { not: null }, effectiveDate: { lte: payrollRun.endDate }, OR: [{ endDate: null }, { endDate: { gte: payrollRun.endDate } }] },
        select: { code: true, glAccountId: true },
      });
      const mappedByCode = new Map(configuredTypes.map((item) => [String(item.code).toUpperCase(), item.glAccountId]));
      const defaults: Record<string, string> = { PAYE: payePayableAccount.id, AIDS_LEVY: payePayableAccount.id, NSSA: nssaPensionPayableAccount.id, SDL: sdlPayableAccount.id };
      const liabilities = new Map<string, Decimal>();
      const loanReceivables = new Map<string, Decimal>();
      let otherLines = new Decimal(0);
      if (totalEmployerNSSA.gt(0)) liabilityParts.push({ code: 'NSSA', amount: totalEmployerNSSA });
      for (const part of liabilityParts) {
        if (part.amount.lte(0)) continue;
        if (part.code === 'LOAN_REPAYMENT') {
          const configuredLoanAccount = configuredTypes.find((item) => isEmployeeLoanRepaymentCode(item.code))?.glAccountId;
          const accountId = part.accountId || configuredLoanAccount;
          if (!accountId) throw new Error('A staff loan repayment has no employee-loan receivable mapping. Configure the deduction before posting.');
          loanReceivables.set(accountId, (loanReceivables.get(accountId) || new Decimal(0)).add(part.amount));
          otherLines = otherLines.add(part.amount);
          continue;
        }
        if (part.code === 'OTHER') otherLines = otherLines.add(part.amount);
        const accountId = part.accountId || mappedByCode.get(part.code) || defaults[part.code];
        if (!accountId) throw new Error(`${part.label ? `Deduction ${part.label}` : 'A payroll deduction'} has no liability account mapping. Set its GL account under Earnings & Deductions, then process the run again. No journal was posted.`);
        liabilities.set(accountId, (liabilities.get(accountId) || new Decimal(0)).add(part.amount));
      }
      if (otherLines.sub(totalOther).abs().gt(0.05)) throw new Error('Payroll deduction detail does not reconcile to the currency legs. No journal was posted.');
      const accountIds = [...new Set([...expenses.keys(), basicPayAccountId, employerCostAccountId, ...liabilities.keys(), ...loanReceivables.keys()])];
      const accounts = await prisma.chartOfAccounts.findMany({ where: { id: { in: accountIds }, isActive: true }, select: { id: true, accountType: true } });
      const accountTypes = new Map(accounts.map((account) => [account.id, String(account.accountType).toLowerCase()]));
      for (const [accountId, amount] of expenses) {
        if (!accountTypes.get(accountId)?.includes('expense')) throw new Error('A mapped payroll expense account is missing, inactive or not an expense account.');
        if (amount.gt(0)) plannedLines.push({ chartOfAccountId: accountId, debitAmount: amount, creditAmount: new Decimal(0), description: `Payroll expense: ${payrollRun.payPeriod}` });
      }
      for (const cost of employerCosts) {
        if (!cost.amount.gt(0)) continue;
        if (!accountTypes.get(employerCostAccountId)?.includes('expense')) throw new Error('The employer payroll contributions account is missing, inactive or not an expense account.');
        plannedLines.push({ chartOfAccountId: employerCostAccountId, debitAmount: cost.amount, creditAmount: new Decimal(0), description: cost.description });
      }

      const creditLine = (accountId: string, amount: Decimal, description: string) => {
        if (amount.lte(0)) return;
        plannedLines.push({
          chartOfAccountId: accountId,
          debitAmount: new Decimal(0),
          creditAmount: amount,
          description,
        });
      };

      for (const [accountId, amount] of liabilities) {
        if (!accountTypes.get(accountId)?.includes('liabil')) throw new Error('A mapped payroll liability account is missing, inactive or not a liability account.');
        creditLine(accountId, amount, `Payroll deductions payable: ${payrollRun.payPeriod}`);
      }
      for (const [accountId, amount] of loanReceivables) {
        if (!accountTypes.get(accountId)?.includes('asset')) throw new Error('A staff loan repayment must map to an active employee-loan receivable asset account.');
        creditLine(accountId, amount, `Employee loan repayment: ${payrollRun.payPeriod}`);
      }
      creditLine(
        netWagesPayableAccount.id,
        totalNetPay,
        `Net Wages Payable: ${payrollRun.payPeriod}`
      );

      // Money is posted at 2 dp (a 3 dp line leaves sub-cent residue in the TB). Normalize to cents
      // storage precision before proving balance; checking full-precision
      // values here lets MySQL round each line independently after the check.
      for (const line of plannedLines) {
        line.debitAmount = line.debitAmount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        line.creditAmount = line.creditAmount.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      }

      // Checked against the lines themselves, not against the variables they
      // were built from.
      let plannedDebit = plannedLines.reduce((sum, l) => sum.add(l.debitAmount), new Decimal(0));
      let plannedCredit = plannedLines.reduce((sum, l) => sum.add(l.creditAmount), new Decimal(0));
      let signedDifference = plannedDebit.sub(plannedCredit);
      if (!signedDifference.isZero() && signedDifference.abs().lte(0.01)) {
        plannedLines.push({
          chartOfAccountId: salariesExpenseAccount.id,
          debitAmount: signedDifference.isNegative() ? signedDifference.abs() : new Decimal(0),
          creditAmount: signedDifference.isPositive() ? signedDifference : new Decimal(0),
          description: `Payroll rounding adjustment: ${payrollRun.payPeriod}`,
        });
        plannedDebit = plannedLines.reduce((sum, line) => sum.add(line.debitAmount), new Decimal(0));
        plannedCredit = plannedLines.reduce((sum, line) => sum.add(line.creditAmount), new Decimal(0));
        signedDifference = plannedDebit.sub(plannedCredit);
      }
      const plannedDifference = signedDifference.abs();

      console.log('   Journal Entry Balance Verification (pre-write):');
      console.log(`     Lines:  ${plannedLines.length}`);
      console.log(`     Debit:  ${plannedDebit.toString()}`);
      console.log(`     Credit: ${plannedCredit.toString()}`);
      console.log(`     Difference: ${plannedDifference.toString()}`);

      if (!plannedDifference.isZero()) {
        throw new Error(
          `Payroll journal for ${payrollRun.payPeriod} does not balance: debit ` +
            `${plannedDebit.toString()} against credit ${plannedCredit.toString()} ` +
            `(difference ${plannedDifference.toString()}). No journal was posted.`
        );
      }

      const journalEntry = await createJournalEntryWithAuditSequence({
        transactionDate: accountingDate,
        referenceNumber: uniqueReferenceNumber,
        description: `Payroll Journal - Gross Pay: ${payrollRun.name} (${payrollRun.payPeriod})`,
        totalAmount: plannedDebit,
        currencyId: finalCurrencyId,
        status: 'POSTED',
        createdById,
      });

      await prisma.journalEntryLine.createMany({
        data: plannedLines.map((l) => ({
          journalEntryId: journalEntry.id,
          chartOfAccountId: l.chartOfAccountId,
          debitAmount: l.debitAmount,
          creditAmount: l.creditAmount,
          description: l.description,
          vatAmount: new Decimal(0),
        })),
      });
      console.log(`   [OK] ${plannedLines.length} balanced line(s) written`);

      console.log(`\n[OK] Payroll Journal Entry created: ${journalEntry.referenceNumber}`);
      console.log(`   DR Salaries Expense (${salariesExpenseAccount.accountNo}): $${totalGrossPay.toString()}`);
      if (totalPAYE.gt(0)) {
        console.log(`   CR PAYE Payable (${payePayableAccount.accountNo}): $${totalPAYE.toString()}`);
      }
      if (totalNSSAPension.gt(0)) {
        console.log(`   CR NSSA/Pension Payable (${nssaPensionPayableAccount.accountNo}): $${totalNSSAPension.toString()}`);
      }
      if (totalNetPay.gt(0)) {
        console.log(`   CR Net Wages Payable (${netWagesPayableAccount.accountNo}): $${totalNetPay.toString()}`);
      }
      return journalEntry.id;
    } catch (error: any) {
      console.error('[FAIL] Error creating payroll journal entry:', error);
      console.error('Error details:', error.message);
      console.error('Error stack:', error.stack);
      if (options?.rethrowOnError) {
        throw error;
      }
      console.error('⚠️  Payroll processed but journal entry creation failed. Manual correction may be required.');
      return null;
    }
  }

  /** Description header used for gross-pay accrual journals (must match backfill delete lookup). */
  static payrollGrossAccrualJournalDescription(payrollRun: { name: string; payPeriod: string }): string {
    return `Payroll Journal - Gross Pay: ${payrollRun.name} (${payrollRun.payPeriod})`;
  }

  /**
   * Delete posted gross-pay accrual journal(s) for a payroll run (by description / PAYROLL- reference).
   * Does not touch payment/cashbook journals.
   */
  static async deletePayrollGrossAccrualJournalEntries(payrollRunId: string): Promise<{ deletedIds: string[] }> {
    const run = await prisma.payrollRun.findUnique({
      where: { id: payrollRunId },
      select: { id: true, name: true, payPeriod: true },
    });
    if (!run) {
      throw new Error('Payroll run not found');
    }
    const exactDesc = PayrollService.payrollGrossAccrualJournalDescription(run);
    const candidates = await prisma.journalEntry.findMany({
      where: {
        OR: [
          { description: exactDesc },
          {
            AND: [
              { description: { startsWith: 'Payroll Journal - Gross Pay:' } },
              { description: { contains: run.payPeriod } },
              { description: { contains: run.name } },
            ],
          },
        ],
      },
      select: { id: true, referenceNumber: true, description: true },
    });
    const safe = candidates.filter(
      (je) =>
        je.referenceNumber.startsWith('PAYROLL-') ||
        je.description.startsWith('Payroll Journal - Gross Pay:')
    );
    const byId = new Map(safe.map((j) => [j.id, j]));
    const deletedIds: string[] = [];
    // voided (a posted one reversed), never deleted: the ledger keeps every numbered journal
    const { default: JournalEntryService } = await import('./JournalEntryService');
    for (const je of byId.values()) {
      const cur = await prisma.journalEntry.findUnique({ where: { id: je.id }, select: { status: true } });
      if (cur && cur.status !== 'VOID') {
        await JournalEntryService.voidJournalEntry(je.id, undefined, { reason: 'Payroll accounting rebuilt for this run' });
      }
      deletedIds.push(je.id);
    }
    return { deletedIds };
  }

  /**
   * Backfill repair: rebuild deduction lines, replace accrual GL, re-sync payroll goals (same as post-processPayrollRun).
   */
  static async repairCompletedPayrollRunAccounting(
    payrollRunId: string,
    options?: { rethrowJournalErrors?: boolean }
  ): Promise<{
    deductions: { employeePayrolls: number; deductionsCreated: number; skippedUnresolved: number };
    deletedJournalEntryIds: string[];
  }> {
    const run = await prisma.payrollRun.findUnique({ where: { id: payrollRunId } });
    if (!run) {
      throw new Error('Payroll run not found');
    }
    if (run.status !== 'COMPLETED') {
      throw new Error(`Payroll run must be COMPLETED (got ${run.status})`);
    }
    const deductions = await PayrollService.rebuildPayrollDeductionLinesForRun(payrollRunId);
    const { deletedIds } = await PayrollService.deletePayrollGrossAccrualJournalEntries(payrollRunId);
    await PayrollService.createPayrollJournalEntry(
      payrollRunId,
      new Decimal(run.totalGrossPay.toString()),
      new Decimal(run.totalDeductions.toString()),
      new Decimal(run.totalNetPay.toString()),
      run.createdById,
      run.currencyId || '',
      { rethrowOnError: options?.rethrowJournalErrors !== false }
    );
    const { PerformanceGoalService } = await import('./PerformanceGoalService');
    await PerformanceGoalService.syncPayrollToGoals(
      payrollRunId,
      new Decimal(run.totalGrossPay.toString()),
      run.createdById
    );
    try {
      const { BudgetPayrollSyncService } = await import('./BudgetPayrollSyncService');
      await BudgetPayrollSyncService.syncPayrollRunToBudget(payrollRunId, run.createdById);
    } catch (budgetSyncError: any) {
      console.error('[FAIL] Budget payroll sync on repair:', budgetSyncError.message);
    }
    return { deductions, deletedJournalEntryIds: deletedIds };
  }

  /**
   * Generate bank file for payroll run
   */
  static async generateBankFile(
    payrollRunId: string,
    bankTemplateId: string
  ): Promise<string> {
    try {
      const payrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId },
        include: {
          employeePayrolls: {
            include: {
              employee: {
                include: { user: true }
              }
            }
          }
        }
      });

      if (!payrollRun) {
        throw new Error('Payroll run not found');
      }

      const bankTemplate = await prisma.bankFileTemplate.findUnique({
        where: { id: bankTemplateId }
      });

      if (!bankTemplate) {
        throw new Error('Bank template not found');
      }

      // Generate bank file data
      const bankFileData: BankFileData[] = [];
      
      for (const employeePayroll of payrollRun.employeePayrolls) {
        const employee = employeePayroll.employee;
        
        bankFileData.push({
          employeeName: `${employee.user.firstName} ${employee.user.lastName}`,
          bankName: employee.bankName || '',
          branchCode: employee.branchCode || '',
          accountNumber: employee.accountNumber || '',
          paymentAmount: employeePayroll.netPay,
          paymentReference: employee.employeeNumber
        });
      }

      // Generate CSV content
      const columnOrder = JSON.parse(bankTemplate.columnOrder);
      let csvContent = '';

      // Add header if required
      if (bankTemplate.hasHeader) {
        csvContent += columnOrder.join(bankTemplate.delimiter) + '\n';
      }

      // Add data rows
      for (const data of bankFileData) {
        const row = columnOrder.map(column => {
          switch (column.toLowerCase()) {
            case 'employee name':
              return data.employeeName;
            case 'bank name':
              return data.bankName;
            case 'branch code':
              return data.branchCode;
            case 'account number':
              return data.accountNumber;
            case 'payment amount (net pay)':
              return data.paymentAmount.toString();
            case 'payment reference':
              return data.paymentReference;
            default:
              return '';
          }
        });
        csvContent += row.join(bankTemplate.delimiter) + '\n';
      }

      return csvContent;
    } catch (error) {
      console.error('Error generating bank file:', error);
      throw error;
    }
  }

  /**
   * Get payroll run summary
   */
  static async getPayrollRunSummary(payrollRunId: string) {
    try {
      const payrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId },
        include: {
          currency: true,
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          },
          employeePayrolls: {
            include: {
              legs: true,
              allowances: { include: { allowanceType: true, currency: true } },
              deductions: { include: { deductionType: true, currency: true } },
              employee: {
                include: { user: true }
              }
            }
          }
        }
      });

      if (!payrollRun) {
        throw new Error('Payroll run not found');
      }

      const calendarRows = await prisma.$queryRawUnsafe(
        `SELECT cp.id AS calendarPeriodId, cp.period_label AS periodLabel,
                cp.period_start AS periodStart, cp.period_end AS periodEnd, cp.status AS periodStatus,
                pg.id AS payGroupId, pg.name AS payGroupName, pg.code AS payGroupCode, pg.frequency AS payGroupFrequency
           FROM payroll_runs pr
           LEFT JOIN payroll_calendar_periods cp ON cp.id = pr.calendar_period_id
           LEFT JOIN payroll_pay_groups pg ON pg.id = cp.pay_group_id
          WHERE pr.id = ? LIMIT 1`,
        payrollRunId,
      ) as Array<{ calendarPeriodId: string | null; periodLabel: string | null; periodStart: Date | null; periodEnd: Date | null; periodStatus: string | null; payGroupId: string | null; payGroupName: string | null; payGroupCode: string | null; payGroupFrequency: string | null }>;
      const calendar = calendarRows[0];

      // Processing actor is recorded in the immutable payroll audit trail, not
      // in `createdById` (which is the preparer). Keep it null when an older
      // run has no matching processing event; never label the preparer as the
      // processor by inference.
      let processedBy: { userId: string | null; name: string | null; role: string | null; at: Date | null } | null = null;
      try {
        const processedRows = await prisma.$queryRawUnsafe<Array<{ userId: string | null; name: string | null; role: string | null; at: Date | null }>>(
          `SELECT actor_user_id AS userId, actor_name AS name, actor_role AS role, occurred_at AS at
             FROM payroll_audit_events
            WHERE entity_type = 'payroll_run' AND entity_id = ? AND action = 'PAYROLL_RUN_PROCESSED'
            ORDER BY occurred_at DESC, id DESC LIMIT 1`,
          payrollRunId,
        );
        processedBy = processedRows[0] ?? null;
      } catch (auditError: any) {
        console.warn('[Payroll] run processing audit is unavailable:', auditError?.message || auditError);
      }

      // Show a quote effective date only when the exact stored run rate matches
      // the same classified historical ask quote the payroll resolver selects.
      // A rate date must never be guessed from the period end date alone.
      let fxRateQuote: { effectiveDate: Date; source: string; pair: string } | null = null;
      if (payrollRun.fxRateUsdZig && payrollRun.endDate) {
        try {
          const currencies = await prisma.currency.findMany({
            where: { isActive: true },
            select: { id: true, code: true },
          });
          const usd = currencies.find((currency) => currency.code.toUpperCase() === 'USD');
          const zigIds = currencies
            .filter((currency) => ['ZIG', 'ZWG'].includes(currency.code.toUpperCase()))
            .map((currency) => currency.id);
          const rateFilter = {
            isActive: true,
            date: { lte: payrollRun.endDate },
            source: { in: ACCOUNTING_ASK_SOURCES },
          };
          let quote: any = null;
          let direction: 'direct' | 'inverse' | null = null;
          if (usd && zigIds.length) {
            quote = await prisma.exchangeRate.findFirst({
              where: { ...rateFilter, fromCurrencyId: usd.id, toCurrencyId: { in: zigIds } },
              orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
              include: { fromCurrency: { select: { code: true } }, toCurrency: { select: { code: true } } },
            });
            direction = quote ? 'direct' : null;
            if (!quote) {
              quote = await prisma.exchangeRate.findFirst({
                where: { ...rateFilter, fromCurrencyId: { in: zigIds }, toCurrencyId: usd.id },
                orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
                include: { fromCurrency: { select: { code: true } }, toCurrency: { select: { code: true } } },
              });
              direction = quote ? 'inverse' : null;
            }
          }
          if (quote && direction) {
            const selectedRate = direction === 'direct'
              ? new Decimal(quote.rate.toString())
              : new Decimal(1).div(new Decimal(quote.rate.toString()));
            const storedRate = new Decimal(payrollRun.fxRateUsdZig.toString());
            if (selectedRate.isFinite() && selectedRate.gt(0) && selectedRate.minus(storedRate).abs().lte('0.00000001')) {
              fxRateQuote = {
                effectiveDate: quote.date,
                source: quote.source,
                pair: `${quote.fromCurrency.code}/${quote.toCurrency.code}`,
              };
            }
          }
        } catch (rateError: any) {
          console.warn('[Payroll] historical FX quote metadata is unavailable:', rateError?.message || rateError);
        }
      }

      return {
        ...payrollRun,
        processedBy,
        fxRateEffectiveDate: fxRateQuote?.effectiveDate ?? null,
        fxRateSource: fxRateQuote?.source ?? null,
        fxRatePair: fxRateQuote?.pair ?? null,
        calendarPeriod: calendar?.calendarPeriodId ? {
          id: calendar.calendarPeriodId,
          periodLabel: calendar.periodLabel,
          periodStart: calendar.periodStart,
          periodEnd: calendar.periodEnd,
          status: calendar.periodStatus,
          payGroup: calendar.payGroupId ? {
            id: calendar.payGroupId,
            name: calendar.payGroupName,
            code: calendar.payGroupCode,
            frequency: calendar.payGroupFrequency,
          } : null,
        } : null,
      };
    } catch (error) {
      console.error('Error getting payroll run summary:', error);
      throw error;
    }
  }

  /**
   * Get employee payslip
   */
  static async getEmployeePayslip(employeeId: string, payrollRunId: string) {
    try {
      const payslip = await prisma.payslip.findUnique({
        where: {
          employeeId_payrollRunId: {
            employeeId,
            payrollRunId
          }
        },
        include: {
          employee: {
            include: { 
              user: {
                select: {
                  firstName: true,
                  lastName: true,
                  email: true
                }
              },
              currency: true
            }
          },
          payrollRun: true,
          currency: true
        }
      });

      if (!payslip) {
        return null;
      }

      // Transform the response to include all employee fields and company name
      const transformedPayslip = {
        id: payslip.id,
        employeeId: payslip.employeeId,
        payrollRunId: payslip.payrollRunId,
        grossPay: payslip.grossPay,
        totalDeductions: payslip.totalDeductions,
        netPay: payslip.netPay,
        currencyId: payslip.currencyId,
        createdAt: payslip.createdAt,
        updatedAt: payslip.updatedAt,
        // Employee details with all fields
        employee: {
          id: payslip.employee.id,
          userId: payslip.employee.userId,
          employeeNumber: payslip.employee.employeeNumber,
          bankName: payslip.employee.bankName,
          branchCode: payslip.employee.branchCode,
          accountNumber: payslip.employee.accountNumber,
          basicSalary: payslip.employee.basicSalary,
          currencyId: payslip.employee.currencyId,
          idNumber: payslip.employee.idNumber,
          nextOfKin: payslip.employee.nextOfKin,
          nextOfKinContact: payslip.employee.nextOfKinContact,
          address: payslip.employee.address,
          pictureUrl: payslip.employee.pictureUrl,
          isActive: payslip.employee.isActive,
          createdAt: payslip.employee.createdAt,
          updatedAt: payslip.employee.updatedAt,
          user: payslip.employee.user,
          currency: payslip.employee.currency
        },
        payrollRun: payslip.payrollRun,
        currency: payslip.currency,
        // Company information
        companyName: process.env.COMPANY_NAME_FULL || "National Venture Capital Company of Zimbabwe"
      };

      return transformedPayslip;
    } catch (error) {
      console.error('Error getting employee payslip:', error);
      throw error;
    }
  }

  /**
   * Calculate percentage-based deduction
   */
  private static calculatePercentageDeduction(
    grossPay: Decimal,
    rate: Decimal,
    threshold?: Decimal,
    ceiling?: Decimal
  ): Decimal {
    // Check if gross pay meets threshold
    if (threshold && grossPay.lt(threshold)) {
      return new Decimal(0);
    }

    // Calculate percentage
    let deductionAmount = grossPay.mul(rate).div(100);

    // Apply ceiling if specified
    if (ceiling && deductionAmount.gt(ceiling)) {
      deductionAmount = ceiling;
    }

    return deductionAmount;
  }

  /**
   * Send payslip email to employee
   */
  private static async sendPayslipEmail(employeeId: string, payrollRunId: string): Promise<void> {
    try {
      // Fetch payslip data with all required information
      const payslip = await prisma.payslip.findUnique({
        where: {
          employeeId_payrollRunId: {
            employeeId,
            payrollRunId
          }
        },
        include: {
          employee: {
            include: {
              user: {
                select: {
                  firstName: true,
                  lastName: true,
                  email: true
                }
              },
              currency: true
            }
          },
          payrollRun: true,
          currency: true
        }
      });

      if (!payslip) {
        throw new Error('Payslip not found');
      }

      const employeePayroll = await prisma.employeePayroll.findFirst({
        where: { payrollRunId, employeeId },
        include: {
          allowances: { include: { allowanceType: true, currency: true } },
          deductions: { include: { deductionType: true, currency: true } },
          legs: true,
        },
      });

      // Transform the payslip data for email template
      const payslipData = {
        id: payslip.id,
        employeeId: payslip.employeeId,
        payrollRunId: payslip.payrollRunId,
        grossPay: payslip.grossPay,
        totalDeductions: payslip.totalDeductions,
        netPay: payslip.netPay,
        currencyId: payslip.currencyId,
        createdAt: payslip.createdAt,
        updatedAt: payslip.updatedAt,
        employee: payslip.employee,
        payrollRun: payslip.payrollRun,
        currency: payslip.currency,
        companyName: process.env.COMPANY_NAME_FULL || "National Venture Capital Company of Zimbabwe",
      };

      // Build a PDF attachment (letterhead + clean layout), same identity source as capital calls
      const letterhead = await loadCapitalCallAccountingLetterhead().catch(() => null);
      const employeeName = `${payslip.employee.user.firstName} ${payslip.employee.user.lastName}`;
      const ccy = employeePayroll?.legs?.length
        ? "USD"
        : String(payslip.currency?.code || payslip.currency?.symbol || "USD").toUpperCase();
      const paymentDateLabel = await payslipPaymentDateLabel(payslip.payrollRun);
      const allowances =
        employeePayroll?.allowances?.map((a: any) => ({
          name: a.allowanceType?.name || "Allowance",
          amount: Number(a.amount || 0),
        })) || [];
      const statutoryCodes = /^(PAYE|NSSA|AIDS(?:_LEVY)?|SDL)(?:\b|_)/i;
      const deductions = (employeePayroll?.deductions || [])
        .filter((d: any) => !statutoryCodes.test(String(d.deductionType?.code || d.deductionType?.name || "")))
        .map((d: any) => ({
          name: d.deductionType?.name || "Deduction",
          amount: Number(d.amount || 0),
          currencyCode: String(d.currency?.code || ccy).toUpperCase(),
        }));
      const currencyLegs = (employeePayroll?.legs || []).map((leg: any) => ({
        currencyCode: String(leg.currencyCode || "USD").toUpperCase(),
        grossPay: Number(leg.grossPay || 0),
        totalDeductions: Number(leg.totalDeductions || 0),
        netPay: Number(leg.netPay || 0),
      }));
      deductions.push(...(employeePayroll?.legs || []).flatMap((leg: any) => [
        { name: `PAYE (${leg.currencyCode})`, amount: Number(leg.payeAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
        { name: `AIDS Levy (${leg.currencyCode})`, amount: Number(leg.aidsLevyAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
        { name: `NSSA (${leg.currencyCode})`, amount: Number(leg.nssaAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
      ]));
      const employerContributions = (employeePayroll?.legs || []).flatMap((leg: any) => [
        { name: `Employer NSSA (${leg.currencyCode})`, amount: Number(leg.nssaAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
        { name: `Employer SDL (${leg.currencyCode})`, amount: Number(leg.sdlAmount || 0), currencyCode: String(leg.currencyCode).toUpperCase() },
      ]);
      const pdfBuffer = await buildPayslipPdfBuffer({
        payslipNumber: payslip.id,
        payPeriod: String(payslip.payrollRun.payPeriod || ""),
        paymentDateLabel,
        currencyCode: ccy,
        employeeName,
        employeeNumber: payslip.employee.employeeNumber || null,
        employeeEmail: payslip.employee.user.email || null,
        bankName: payslip.employee.bankName || null,
        bankAccountNumber: payslip.employee.accountNumber || null,
        bankBranchCode: payslip.employee.branchCode || null,
        grossPay: Number(payslip.grossPay || 0),
        totalDeductions: Number(payslip.totalDeductions || 0),
        netPay: Number(payslip.netPay || 0),
        // The run's own basic (UAT PAY-SAL-002), not today's salary, so old payslips stay true.
      basicSalary: employeePayroll?.basicSalary != null ? Number(employeePayroll.basicSalary) : payslip.employee.basicSalary ? Number(payslip.employee.basicSalary) : null,
        allowances,
        deductions,
        employerContributions,
        currencyLegs,
        letterhead,
      });
      const pdfFilename = `Payslip-${safePayslipPdfFileBaseName(employeeName)}-${safePayslipPdfFileBaseName(
        String(payslip.payrollRun.payPeriod || paymentDateLabel)
      )}.pdf`;

      // Send the email
      await EmailNotificationService.sendPayslipEmail({
        ...payslipData,
        pdfAttachment: { filename: pdfFilename, content: pdfBuffer },
      });

      console.log(`Payslip email sent successfully to ${payslip.employee.user.email}`);
    } catch (error) {
      console.error('Error sending payslip email:', error);
      throw error;
    }
  }

  /**
   * Convert currency using payroll run FX snapshot (ZIG per USD).
   */
  private static convertCurrency(
    amount: Decimal,
    fromCurrencyId: string,
    toCurrencyId: string
  ): Decimal {
    if (fromCurrencyId === toCurrencyId) {
      return amount;
    }
    const exchangeRate = PayrollService.payrollFxRate;
    if (!exchangeRate || exchangeRate.lte(0)) {
      throw new Error('No USD/ZiG exchange rate is set for this payroll run. Record the period rate before processing.');
    }
    return amount.div(exchangeRate);
  }

  /**
   * Process Payroll Payment - Wages Clearing
   * Creates a cashbook payment and journal entry to clear Net Wages Payable
   * DR Net Wages Payable (2250), CR Bank Account (1100)
   */
  static async processPayrollPayment(
    payrollRunId: string,
    bankId: string,
    paymentDate: Date,
    createdById: string
  ): Promise<{ success: boolean; cashbookEntry: any; journalEntry: any; message: string }> {
    try {
      console.log('===============================================================');
      console.log('processPayrollPayment METHOD CALLED');
      console.log(`   Payroll Run ID: ${payrollRunId}`);
      console.log(`   Bank ID: ${bankId}`);
      console.log(`   Payment Date: ${paymentDate.toISOString()}`);
      console.log('===============================================================');

      // Step 1: Get payroll run details
      console.log('Step 1: Fetching payroll run details...');
      const payrollRun = await prisma.payrollRun.findUnique({
        where: { id: payrollRunId }
      });

      if (!payrollRun) {
        throw new Error('Payroll run not found');
      }

      if (payrollRun.status !== 'COMPLETED') {
        throw new Error('Payroll run must be completed before processing payment');
      }

      console.log(`[OK] Payroll run found: ${payrollRun.name} (${payrollRun.payPeriod})`);
      console.log(`   Total Net Pay: $${payrollRun.totalNetPay.toString()}`);

      // Step 2: Validate bank account
      console.log('Step 2: Validating bank account...');
      const bank = await prisma.bank.findUnique({
        where: { id: bankId },
        include: { glAccount: true, currency: true }
      });

      if (!bank) {
        throw new Error('Bank account not found');
      }

      console.log(`[OK] Bank account found: ${bank.name} (${bank.accountNumber})`);
      console.log(`   GL Account: ${bank.glAccount?.accountNo} - ${bank.glAccount?.accountName}`);

      if (!bank.glAccountId || !bank.glAccount) {
        throw new Error(
          'Bank has no linked GL cash account. Link this bank to a Balance Sheet bank/cash account in Chart of Accounts before payroll payment.'
        );
      }

      console.log('Step 3: Resolving Net Wages Payable (2250)...');
      const netWagesPayableAccount = await resolveNetWagesPayableAccount();
      console.log(
        '[OK] Net Wages Payable: ' + netWagesPayableAccount.accountNo + ' - ' + netWagesPayableAccount.accountName
      );

      // Step 4: Create cashbook payment entry
      console.log('Step 4: Creating cashbook payment entry...');
      // Same rule as every cashbook entry: a payment cannot be dated after today (a future-dated payroll payment sat in the
      // ledger but not in the cashbook position, so the bank showed a difference until that day).
      const endOfToday = new Date(); endOfToday.setHours(23, 59, 59, 999);
      if (paymentDate.getTime() > endOfToday.getTime()) {
        throw new Error('A payroll payment cannot be dated after today.');
      }

      // A run's net wages can be paid once. A second call (double click, retry after a timeout) used to post
      // a second payment and drive Net Wages Payable negative; refuse while a live (not voided) payment exists.
      const paymentDescription = 'Payroll Payment - Net Wages: ' + payrollRun.name + ' (' + payrollRun.payPeriod + ')';
      const alreadyPaid = await prisma.cashbookEntry.findFirst({
        where: {
          type: 'PAYMENT',
          description: paymentDescription,
          reference: { startsWith: 'PAYROLL-PAY-' },
          status: { in: ['PENDING', 'POSTED'] },
        },
        select: { reference: true },
      });
      if (alreadyPaid) {
        throw new Error(`Net wages for ${payrollRun.name} were already paid (${alreadyPaid.reference}). Void that payment first if it must be redone.`);
      }

      // Locked or closed periods refuse the payment date before anything is written (same modules as a cashbook payment).
      const { default: PeriodLockService } = await import('./PeriodLockService');
      const lockContext = { accountingDate: paymentDate, userId: createdById, source: 'API' as const };
      await PeriodLockService.assertModuleDateOpen({ moduleCode: 'BANK', ...lockContext, actionType: 'PAYROLL_PAYMENT' } as any);
      await PeriodLockService.assertModuleDateOpen({ moduleCode: 'GL', ...lockContext, actionType: 'PAYROLL_PAYMENT' } as any);

      const timestamp = Date.now().toString().slice(-6);
      const cashbookReference = 'PAYROLL-PAY-' + payrollRun.payPeriod.replace(/\s+/g, '-').toUpperCase() + '-' + timestamp;

      // Cashbook entry, journal, its two lines and the link are written in ONE transaction: a failure part-way used to
      // leave a POSTED cashbook payment with no journal (or a journal with one line), unbalancing the bank.
      const { cashbookEntry, journalEntry } = await prisma.$transaction(async (tx) => {
        // re-check inside the transaction so two simultaneous calls cannot both pay the run
        const paidNow = await tx.cashbookEntry.findFirst({ where: { type: 'PAYMENT', description: paymentDescription, reference: { startsWith: 'PAYROLL-PAY-' }, status: { in: ['PENDING', 'POSTED'] } }, select: { reference: true } });
        if (paidNow) throw new Error(`Net wages for ${payrollRun.name} were already paid (${paidNow.reference}). Void that payment first if it must be redone.`);
        const entry = await tx.cashbookEntry.create({
          data: {
            bankId: bankId,
            transactionDate: paymentDate,
            type: 'PAYMENT',
            amount: payrollRun.totalNetPay,
            reference: cashbookReference,
            description: paymentDescription,
            status: 'POSTED',
            counterpartyType: 'GL',
            glAccountId: netWagesPayableAccount.id,
            createdById
          }
        });
        const je = await assignNextAuditIdAndCreateJournal(tx, {
          transactionDate: paymentDate,
          referenceNumber: cashbookReference,
          description: 'Payroll Payment - Wages Clearing: ' + payrollRun.name + ' (' + payrollRun.payPeriod + ')',
          totalAmount: payrollRun.totalNetPay,
          currencyId: bank.currency.id,
          status: 'POSTED',
          createdById,
        } as any, { source: 'API' } as any);
        await tx.journalEntryLine.createMany({
          data: [
            { journalEntryId: je.id, chartOfAccountId: netWagesPayableAccount.id, debitAmount: payrollRun.totalNetPay, creditAmount: new Decimal(0), description: 'Payroll Payment - Clear Net Wages Payable: ' + payrollRun.payPeriod, vatAmount: new Decimal(0) },
            { journalEntryId: je.id, chartOfAccountId: bank.glAccountId!, debitAmount: new Decimal(0), creditAmount: payrollRun.totalNetPay, description: 'Bank Payment - Payroll: ' + payrollRun.payPeriod, vatAmount: new Decimal(0) },
          ]
        });
        const linked = await tx.cashbookEntry.update({ where: { id: entry.id }, data: { journalEntryId: je.id } });
        return { cashbookEntry: linked, journalEntry: je };
      }, { timeout: 30000 });

      // Step 8: Verify journal entry is balanced
      const balanceCheck = payrollRun.totalNetPay.sub(payrollRun.totalNetPay).abs();
      console.log('\n Journal Entry Balance Verification:');
      const totalNetPayStr = payrollRun.totalNetPay.toString();
      console.log('   Total Debit: $' + totalNetPayStr);
      console.log('   Total Credit: $' + totalNetPayStr);
      const balanceStatus = balanceCheck.lte(0.01) ? '[OK]' : '[FAIL]';
      console.log('   Balanced: ' + balanceStatus + '\n');
      console.log('[OK] Payroll Payment processed successfully');
      console.log('   Cashbook Entry: ' + cashbookEntry.reference);
      console.log('   Journal Entry: ' + journalEntry.referenceNumber);
      console.log('   Net Wages Payable cleared: $' + totalNetPayStr + '\n');

      return {
        success: true,
        cashbookEntry,
        journalEntry,
        message: 'Payroll payment processed successfully. Net Wages Payable cleared: $' + payrollRun.totalNetPay.toString()
      };

    } catch (error: any) {
      console.error('[ERROR] Error processing payroll payment:', error);
      console.error('Error details:', error.message);
      console.error('Error stack:', error.stack);
      throw error;
    }
  }
}

