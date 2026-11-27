// @ts-nocheck
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../../utils/database";
import { resolvePayrollUsdZigRate } from "./PayrollFxService";
import {
  calculateStatutoryLeg,
  calculateProgressivePaye,
  loadLevyConfig,
  splitGrossByContract,
  type StatutoryLegResult,
} from "./ZimraStatutoryEngine";
import { effectiveSalaryStructuresForPayrollPeriod } from "./payrollPeriodRoster";

export interface DualPayrollCalculation {
  basicSalary: Decimal;
  totalAllowances: Decimal;
  grossPay: Decimal;
  totalDeductions: Decimal;
  netPay: Decimal;
  allowances: Array<{ type: string; allowanceTypeId: string; amount: Decimal; isTaxable: boolean }>;
  deductions: Array<{
    type: string;
    amount: Decimal;
    isStatutory: boolean;
    deductionTypeId?: string;
    currencyCode: CurrencyLegCode;
  }>;
  legs: StatutoryLegResult[];
}

/**
 * Convert a leg amount into the USD reporting currency.
 * USD legs pass through; ZiG legs are divided by the run's USD->ZiG rate.
 */
function toUsd(amount: Decimal, currencyCode: string, fxRateUsdZig: Decimal): Decimal {
  if (currencyCode !== "ZIG") return amount
  if (fxRateUsdZig.lte(0)) return new Decimal(0)
  return amount.div(fxRateUsdZig)
}

function roundPayrollAmount(amount: Decimal, currencyCode: string): Decimal {
  return amount.toDecimalPlaces(currencyCode === "ZIG" ? 3 : 2, Decimal.ROUND_HALF_UP);
}

export async function calculateEmployeePayrollWithLegs(
  employee: any,
  effectiveDate: Date,
  fxRateUsdZig: Decimal,
  periodContext: { periodStartDate?: Date; asOfDate?: Date } = {},
): Promise<DualPayrollCalculation> {
  let usdPct = new Decimal(employee.salarySplitUsdPct?.toString() || "1");
  const zigPct = new Decimal(employee.salarySplitZigPct?.toString() || "0");
  if (usdPct.eq(0) && zigPct.eq(0)) usdPct = new Decimal(1);
  const basicSalary = new Decimal(employee.basicSalary?.toString() || "0");

  // Allowances used to be dropped entirely on this path (`totalAllowances: 0`,
  // `allowances: []`), so any employee on a split contract silently lost their
  // housing/transport/medical lines while single-currency employees kept theirs.
  // Load the same active salary structures the single-currency path uses.
  const periodBounds = { startDate: periodContext.periodStartDate || effectiveDate, endDate: effectiveDate };
  const asOfDate = periodContext.asOfDate || new Date();
  const historicalPeriod = effectiveDate.toISOString().slice(0, 10) < asOfDate.toISOString().slice(0, 10);
  const loadedStructures = await prisma.salaryStructure.findMany({
    where: {
      employeeId: employee.id,
      ...(!historicalPeriod ? { isActive: true } : {}),
      effectiveDate: { lte: periodBounds.startDate },
      OR: [{ endDate: null }, { endDate: { gte: effectiveDate } }],
    },
    include: { allowanceType: true, currency: true },
  });
  const structures = effectiveSalaryStructuresForPayrollPeriod(loadedStructures, periodBounds, asOfDate);

  let { usdGross, zigGross } = splitGrossByContract(basicSalary, usdPct, zigPct, fxRateUsdZig);
  // Basic pay per leg, before allowances: the base for employee-assigned percentage
  // deductions (UAT PAY-DED-002 — a 5% deduction on basic must not move when an
  // allowance changes).
  const basicByLeg = { USD: usdGross, ZIG: zigGross };
  let taxableUsd = usdGross, taxableZig = zigGross;
  const allowances = structures.map((s: any) => {
    const currency = String(s.currency?.code || '').toUpperCase();
    if (currency && currency !== 'USD' && currency !== 'ZIG') throw new Error(`Allowance ${s.allowanceType.code} uses unsupported payroll currency ${currency}`);
    if (currency === 'ZIG' && fxRateUsdZig.lte(0)) throw new Error('A valid USD/ZiG rate is required for ZiG allowances');
    const percentage = s.allowanceType?.calculationMethod === 'PERCENT_BASIC';
    const calculatedUsd = percentage ? basicSalary.mul(new Decimal(s.allowanceType.calculationRate?.toString() || '0')).div(100) : null;
    const amount = calculatedUsd ? (currency === 'ZIG' ? calculatedUsd.mul(fxRateUsdZig) : calculatedUsd) : new Decimal(s.amount?.toString() || '0');
    const split = currency === 'USD' ? { usdGross: amount, zigGross: new Decimal(0) }
      : currency === 'ZIG' ? { usdGross: new Decimal(0), zigGross: amount }
      : splitGrossByContract(amount, usdPct, zigPct, fxRateUsdZig);
    usdGross = usdGross.add(split.usdGross); zigGross = zigGross.add(split.zigGross);
    const isTaxable = s.allowanceType?.isTaxable !== false;
    if (isTaxable) { taxableUsd = taxableUsd.add(split.usdGross); taxableZig = taxableZig.add(split.zigGross); }
    return { type: s.allowanceType?.name ?? 'Allowance', allowanceTypeId: s.allowanceTypeId,
      amount: currency === 'ZIG' ? amount.div(fxRateUsdZig) : amount, isTaxable };
  });
  const totalAllowances = allowances.reduce(
    (sum, a) => sum.add(a.amount),
    new Decimal(0)
  );

  const packageGross = basicSalary.add(totalAllowances);

  // Employee-specific deductions use the existing catalogue's percentage
  // convention (5 means 5%). A currency-specific deduction belongs only to
  // that leg; a currency-neutral fixed amount is split with the salary.
  const assignments = await prisma.employeeDeduction.findMany({
    where: { employeeId: employee.id, isActive: true, effectiveDate: { lte: effectiveDate },
      OR: [{ endDate: null }, { endDate: { gte: effectiveDate } }] },
    include: { deductionType: { include: { currency: true } } },
  });
  const statutoryTypes = await prisma.deductionTypes.findMany({
    where: { isActive: true, isStatutory: true, effectiveDate: { lte: effectiveDate },
      OR: [{ endDate: null }, { endDate: { gte: effectiveDate } }] },
    include: { currency: true },
  });
  const additionalStatutory = statutoryTypes
    .filter((type) => !/PAYE|NSSA|AIDS|^SDL/.test(String(type.code || '').toUpperCase()))
    .map((deductionType) => ({ deductionType, amount: null, rate: null, automatic: true }));
  const extraByLeg = { USD: new Decimal(0), ZIG: new Decimal(0) };
  const extraByType = new Map<string, { type: string; amount: Decimal; isStatutory: boolean; deductionTypeId: string; currencyCode: CurrencyLegCode }>();
  for (const assignment of [...assignments, ...additionalStatutory]) {
    const type = assignment.deductionType;
    if (!type || (type.isStatutory && !assignment.automatic) || !type.isActive || type.effectiveDate > effectiveDate || (type.endDate && type.endDate < effectiveDate)) continue;
    const typeCurrency = String(type.currency?.code || '').toUpperCase();
    if (typeCurrency && typeCurrency !== 'USD' && typeCurrency !== 'ZIG') {
      throw new Error(`Deduction ${type.code} uses unsupported payroll currency ${typeCurrency}`);
    }
    for (const leg of [{ code: 'USD', gross: usdGross, pct: usdPct }, { code: 'ZIG', gross: zigGross, pct: zigPct }]) {
      if (leg.gross.lte(0) || (typeCurrency && typeCurrency !== leg.code)) continue;
      const scale = !typeCurrency && leg.code === 'ZIG' ? fxRateUsdZig : new Decimal(1);
      let amount: Decimal;
      if (assignment.amount !== null && assignment.amount !== undefined) {
        amount = new Decimal(assignment.amount.toString());
        if (!typeCurrency) amount = amount.mul(leg.pct).mul(scale);
      } else {
        const threshold = type.threshold == null ? null : new Decimal(type.threshold.toString()).mul(scale);
        const ceiling = type.ceiling == null ? null : new Decimal(type.ceiling.toString()).mul(scale);
        const rate = new Decimal((assignment.rate ?? type.rate).toString());
        const base = (assignment as any).automatic ? leg.gross : basicByLeg[leg.code as 'USD' | 'ZIG'];
        amount = threshold && leg.gross.lt(threshold) ? new Decimal(0) : base.mul(rate).div(100);
        if (ceiling && amount.gt(ceiling)) amount = ceiling;
      }
      amount = amount.toDecimalPlaces(leg.code === 'ZIG' ? 3 : 2, Decimal.ROUND_HALF_UP);
      extraByLeg[leg.code] = extraByLeg[leg.code].add(amount);
      const key = `${type.id}:${leg.code}`;
      const existing = extraByType.get(key);
      extraByType.set(key, {
        type: type.name,
        amount: (existing?.amount || new Decimal(0)).add(amount),
        isStatutory: type.isStatutory,
        deductionTypeId: type.id,
        currencyCode: leg.code,
      });
    }
  }

  const legs: StatutoryLegResult[] = [];

  if (usdGross.gt(0) && zigGross.gt(0)) {
    // ZIMRA's mixed-currency guidance requires the combined remuneration to
    // use the USD PAYE table, with the resulting tax apportioned to each leg.
    // Calculate against the run's locked rate so previews, payslips and the GL
    // all use the same conversion basis.
    if (fxRateUsdZig.lte(0)) throw new Error("A valid USD/ZiG rate is required to calculate mixed-currency PAYE and NSSA.");
    const taxableTotalUsd = taxableUsd.add(toUsd(taxableZig, "ZIG", fxRateUsdZig));
    const grossTotalUsd = usdGross.add(toUsd(zigGross, "ZIG", fxRateUsdZig));
    const totalPayeUsd = await calculateProgressivePaye(
      taxableTotalUsd,
      "USD",
      effectiveDate
    );
    const usdTaxShare = taxableTotalUsd.gt(0) ? taxableUsd.div(taxableTotalUsd) : usdGross.div(grossTotalUsd);
    const zigTaxShare = taxableTotalUsd.gt(0) ? toUsd(taxableZig, "ZIG", fxRateUsdZig).div(taxableTotalUsd) : toUsd(zigGross, "ZIG", fxRateUsdZig).div(grossTotalUsd);
    const usdPaye = roundPayrollAmount(totalPayeUsd.mul(usdTaxShare), "USD");
    const zigPaye = roundPayrollAmount(totalPayeUsd.mul(zigTaxShare).mul(fxRateUsdZig), "ZIG");

    // NSSA is one contribution on combined insurable earnings, capped at the
    // USD statutory ceiling. Allocate that contribution between currency legs
    // so a split salary does not receive the ceiling twice.
    const usdLevy = await loadLevyConfig("USD", effectiveDate);
    const totalNssaUsd = Decimal.min(grossTotalUsd, usdLevy.nssaCeiling).mul(usdLevy.nssaRate);
    const usdNssa = roundPayrollAmount(totalNssaUsd.mul(usdGross.div(grossTotalUsd)), "USD");
    const zigNssa = roundPayrollAmount(totalNssaUsd.mul(toUsd(zigGross, "ZIG", fxRateUsdZig).div(grossTotalUsd)).mul(fxRateUsdZig), "ZIG");

    legs.push(await calculateStatutoryLeg(usdGross, "USD", effectiveDate, extraByLeg.USD, taxableUsd, usdPaye, usdNssa));
    legs.push(await calculateStatutoryLeg(zigGross, "ZIG", effectiveDate, extraByLeg.ZIG, taxableZig, zigPaye, zigNssa));
  } else {
    if (usdGross.gt(0)) {
      legs.push(await calculateStatutoryLeg(usdGross, "USD", effectiveDate, extraByLeg.USD, taxableUsd));
    }
    if (zigGross.gt(0)) {
      legs.push(await calculateStatutoryLeg(zigGross, "ZIG", effectiveDate, extraByLeg.ZIG, taxableZig));
    }
  }

  if (!legs.length) {
    legs.push(await calculateStatutoryLeg(packageGross, "USD", effectiveDate));
  }
  if (legs.some((leg) => leg.netPay.lt(0))) {
    throw new Error(`Deductions exceed gross pay for employee ${employee.employeeNumber || employee.id}.`);
  }

  // The employee-level scalars are REPORTING values in USD. They previously
  // added a USD leg to a ZiG leg as if they were the same unit, which produced
  // figures roughly 4x too large (a 2,975 basic reported a 25,849 gross) and
  // made run totals meaningless. The true per-currency amounts stay on `legs`,
  // which is what payslips and bank files read.
  // Rounded to cents (UAT PAY-FX-005): unrounded ZiG conversions stored 938.4424829…
  // and made run totals drift. Net is derived so gross − deductions = net exactly.
  const grossPay = legs.reduce(
    (s, l) => s.add(toUsd(l.grossPay, l.currencyCode, fxRateUsdZig)),
    new Decimal(0)
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const totalDeductions = legs.reduce(
    (s, l) => s.add(toUsd(l.totalDeductions, l.currencyCode, fxRateUsdZig)),
    new Decimal(0)
  ).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const netPay = grossPay.sub(totalDeductions);

  const deductions = legs.flatMap((leg) => [
    { type: `PAYE (${leg.currencyCode})`, amount: leg.payeAmount, isStatutory: true, currencyCode: leg.currencyCode },
    { type: `AIDS Levy (${leg.currencyCode})`, amount: leg.aidsLevyAmount, isStatutory: true, currencyCode: leg.currencyCode },
    { type: `NSSA (${leg.currencyCode})`, amount: leg.nssaAmount, isStatutory: true, currencyCode: leg.currencyCode },
  ]);
  deductions.push(...extraByType.values());

  return {
    basicSalary,
    totalAllowances,
    grossPay,
    totalDeductions,
    netPay,
    allowances,
    deductions,
    legs,
  };
}

export async function persistPayrollLegs(employeePayrollId: string, legs: StatutoryLegResult[]) {
  for (const leg of legs) {
    await prisma.employeePayrollLeg.upsert({
      where: {
        employeePayrollId_currencyCode: {
          employeePayrollId,
          currencyCode: leg.currencyCode,
        },
      },
      create: {
        employeePayrollId,
        currencyCode: leg.currencyCode,
        grossPay: leg.grossPay,
        payeAmount: leg.payeAmount,
        aidsLevyAmount: leg.aidsLevyAmount,
        nssaAmount: leg.nssaAmount,
        sdlAmount: leg.sdlAmount,
        otherDeductions: leg.otherDeductions,
        totalDeductions: leg.totalDeductions,
        netPay: leg.netPay,
      },
      update: {
        grossPay: leg.grossPay,
        payeAmount: leg.payeAmount,
        aidsLevyAmount: leg.aidsLevyAmount,
        nssaAmount: leg.nssaAmount,
        sdlAmount: leg.sdlAmount,
        otherDeductions: leg.otherDeductions,
        totalDeductions: leg.totalDeductions,
        netPay: leg.netPay,
      },
    });
  }
}

export async function resolveRunFxRate(payrollRun: { fxRateUsdZig?: any }): Promise<Decimal> {
  if (payrollRun.fxRateUsdZig) {
    return new Decimal(payrollRun.fxRateUsdZig.toString());
  }
  return resolvePayrollUsdZigRate();
}

export function usesDualCurrency(employee: any, payrollRun: any): boolean {
  if (payrollRun?.dualCurrency) return true;
  const zigPct = new Decimal(employee.salarySplitZigPct?.toString() || "0");
  return zigPct.gt(0);
}
