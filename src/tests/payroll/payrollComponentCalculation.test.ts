// @ts-nocheck
import { Decimal } from '@prisma/client/runtime/library';

jest.mock('../../utils/database', () => ({
  prisma: {
    salaryStructure: { findMany: jest.fn() },
    employeeDeduction: { findMany: jest.fn() },
    deductionTypes: { findMany: jest.fn() },
    statutoryLevyConfig: { findMany: jest.fn() },
    zimraTaxBracket: { findMany: jest.fn() },
  },
}));

import { prisma } from '../../utils/database';
import { calculateEmployeePayrollWithLegs } from '../../services/payroll/PayrollDualCurrencyService';
import { calculateProgressivePaye, loadLevyConfig } from '../../services/payroll/ZimraStatutoryEngine';

describe('payroll component currency and calculation', () => {
  it('uses each allowance currency and tax treatment and applies an assigned percentage to both legs', async () => {
    const start = new Date('2026-01-01');
    prisma.salaryStructure.findMany.mockResolvedValue([
      { allowanceTypeId: 'housing', amount: '100', currency: { code: 'USD' }, allowanceType: { name: 'Housing', code: 'HOUSING', isTaxable: false } },
      { allowanceTypeId: 'transport', amount: '240', currency: { code: 'ZiG' }, allowanceType: { name: 'Transport', code: 'TRANSPORT', isTaxable: true } },
      { allowanceTypeId: 'bonus', amount: '0', currency: { code: 'USD' }, allowanceType: { name: 'Bonus', code: 'BONUS', isTaxable: true, calculationMethod: 'PERCENT_BASIC', calculationRate: '5' } },
    ]);
    prisma.employeeDeduction.findMany.mockResolvedValue([{
      amount: null, rate: null,
      deductionType: { id: 'loan', name: 'Loan', code: 'LOAN', isStatutory: false, isActive: true, effectiveDate: start, endDate: null, rate: '10', threshold: null, ceiling: null, currency: null },
    }]);
    prisma.deductionTypes.findMany.mockResolvedValue([]);
    prisma.statutoryLevyConfig.findMany.mockResolvedValue([
      { levyCode: 'NSSA_RATE', rate: new Decimal(0) }, { levyCode: 'NSSA_CEILING', ceiling: new Decimal(700) },
      { levyCode: 'AIDS_RATE', rate: new Decimal(0) }, { levyCode: 'SDL_RATE', rate: new Decimal(0) },
    ]);
    prisma.zimraTaxBracket.findMany.mockResolvedValue([{ lowerBound: new Decimal(0), upperBound: null, marginalRate: new Decimal('0.1'), deductionOffset: new Decimal(0) }]);

    const result = await calculateEmployeePayrollWithLegs({ id: 'employee', basicSalary: '1000', salarySplitUsdPct: '1', salarySplitZigPct: '0' }, new Date('2026-10-01'), new Decimal(24));

    expect(result.legs.map(l => [l.currencyCode, l.grossPay.toString(), l.payeAmount.toString(), l.otherDeductions.toString()])).toEqual([
      ['USD', '1150', '105', '115'], ['ZIG', '240', '24', '24'],
    ]);
    expect(result.totalAllowances.toString()).toBe('160');
    expect(result.grossPay.toString()).toBe('1160');
    expect(result.totalDeductions.toString()).toBe('222');
    expect(result.netPay.toString()).toBe('938');
    expect(result.deductions.filter(d => d.deductionTypeId === 'loan').map(d => [d.currencyCode, d.amount.toString()])).toEqual([
      ['USD', '115'], ['ZIG', '24'],
    ]);
  });

  it('keeps neutral and currency-specific fixed deductions in native USD and ZiG legs', async () => {
    const effectiveDate = new Date('2026-01-01');
    prisma.salaryStructure.findMany.mockResolvedValue([]);
    const deductionType = (id, code, currency) => ({
      id, name: code, code, isStatutory: false, isActive: true,
      effectiveDate, endDate: null, rate: '0', threshold: null, ceiling: null,
      currency: currency ? { code: currency } : null,
    });
    prisma.employeeDeduction.findMany.mockResolvedValue([
      { amount: new Decimal(100), rate: null, deductionType: deductionType('neutral', 'LOAN', null) },
      { amount: new Decimal(25), rate: null, deductionType: deductionType('usd', 'USD_ONLY', 'USD') },
      { amount: new Decimal(600), rate: null, deductionType: deductionType('zig', 'ZIG_ONLY', 'ZIG') },
    ]);
    prisma.deductionTypes.findMany.mockResolvedValue([]);
    prisma.statutoryLevyConfig.findMany.mockResolvedValue([
      { levyCode: 'NSSA_RATE', rate: new Decimal(0) }, { levyCode: 'NSSA_CEILING', ceiling: new Decimal(700) },
      { levyCode: 'AIDS_RATE', rate: new Decimal(0) }, { levyCode: 'SDL_RATE', rate: new Decimal(0) },
    ]);
    prisma.zimraTaxBracket.findMany.mockResolvedValue([{ lowerBound: new Decimal(0), upperBound: null, marginalRate: new Decimal(0), deductionOffset: new Decimal(0) }]);

    const result = await calculateEmployeePayrollWithLegs({
      id: 'employee', basicSalary: '1000', salarySplitUsdPct: '0.5', salarySplitZigPct: '0.5',
    }, new Date('2026-10-01'), new Decimal(24));

    const custom = result.deductions.filter(d => d.deductionTypeId);
    expect(custom.map(d => [d.deductionTypeId, d.currencyCode, d.amount.toString()])).toEqual([
      ['neutral', 'USD', '50'], ['neutral', 'ZIG', '1200'], ['usd', 'USD', '25'], ['zig', 'ZIG', '600'],
    ]);
    expect(result.legs.map(leg => [leg.currencyCode, leg.otherDeductions.toString()])).toEqual([
      ['USD', '75'], ['ZIG', '1800'],
    ]);
    expect(result.totalDeductions.toString()).toBe('150');
  });

  it('uses the latest effective rate for a bracket and levy', async () => {
    prisma.zimraTaxBracket.findMany.mockResolvedValue([
      { lowerBound: new Decimal(0), upperBound: null, marginalRate: new Decimal('0.2'), deductionOffset: new Decimal(0) },
      { lowerBound: new Decimal(0), upperBound: null, marginalRate: new Decimal('0.1'), deductionOffset: new Decimal(0) },
    ]);
    prisma.statutoryLevyConfig.findMany.mockResolvedValue([
      { levyCode: 'AIDS_RATE', rate: new Decimal('0.03') },
      { levyCode: 'AIDS_RATE', rate: new Decimal('0.04') },
    ]);
    const date = new Date('2026-10-01');
    expect((await calculateProgressivePaye(new Decimal(1000), 'USD', date)).toString()).toBe('200');
    expect((await loadLevyConfig('USD', date)).aidsRate.toString()).toBe('0.04');
    expect(prisma.zimraTaxBracket.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: [{ lowerBound: 'asc' }, { effectiveFrom: 'desc' }] }));
    expect(prisma.statutoryLevyConfig.findMany).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { effectiveFrom: 'asc' } }));
  });

  it('refuses a tax table with a gap rather than calculating from the wrong band', async () => {
    prisma.zimraTaxBracket.findMany.mockResolvedValue([
      { lowerBound: new Decimal(0), upperBound: new Decimal(500), marginalRate: new Decimal(0), deductionOffset: new Decimal(0) },
      { lowerBound: new Decimal(600), upperBound: null, marginalRate: new Decimal('0.2'), deductionOffset: new Decimal(0) },
    ]);
    await expect(calculateProgressivePaye(new Decimal(700), 'USD', new Date('2026-10-01'))).rejects.toThrow('gap or overlap');
  });
});
