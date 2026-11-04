// @ts-nocheck
import { Decimal } from '@prisma/client/runtime/library';

jest.mock('../../utils/database', () => ({ prisma: {
  payrollRun: { findUnique: jest.fn() },
  deductionTypes: { findMany: jest.fn() },
  currency: { findMany: jest.fn() },
  payrollDeduction: { create: jest.fn() },
  chartOfAccounts: { findMany: jest.fn() },
  journalEntryLine: { createMany: jest.fn() },
} }));
jest.mock('../../services/payrollGlAccountResolver', () => ({ resolveSalariesAndWagesExpenseAccount: jest.fn().mockResolvedValue({ id: 'expense-default', accountNo: '5010', accountName: 'Payroll expense' }) }));
jest.mock('../../services/payrollLiabilityAccountHelpers', () => ({
  resolvePayePayableAccount: jest.fn().mockResolvedValue({ id: 'tax-default', accountNo: '2150' }),
  resolveNssaPensionPayableAccount: jest.fn().mockResolvedValue({ id: 'nssa-default', accountNo: '2160' }),
  resolveSdlPayableAccount: jest.fn().mockResolvedValue({ id: 'sdl-default', accountNo: '2170' }),
  resolveNetWagesPayableAccount: jest.fn().mockResolvedValue({ id: 'net-default', accountNo: '2250' }),
}));
jest.mock('../../services/AuditTrailSequenceService', () => ({ createJournalEntryWithAuditSequence: jest.fn().mockResolvedValue({ id: 'journal', referenceNumber: 'PAYROLL-1' }) }));

import { prisma } from '../../utils/database';
import { PayrollService } from '../../services/PayrollService';
import { createJournalEntryWithAuditSequence } from '../../services/AuditTrailSequenceService';

describe('payroll component journal mappings', () => {
  const deduction = { amount: new Decimal(50), deductionType: { name: 'Loan', code: 'LOAN', glAccountId: 'loan-liability' } };
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.payrollRun.findUnique.mockResolvedValue({
      name: 'October', payPeriod: '2026-10', endDate: new Date('2026-10-28'), fxRateUsdZig: new Decimal(24),
      employeePayrolls: [{
        allowances: [{ amount: new Decimal(100), allowanceType: { glAccountId: 'housing-expense' } }],
        deductions: [deduction],
        legs: [{ currencyCode: 'USD', payeAmount: new Decimal(100), aidsLevyAmount: new Decimal(0), nssaAmount: new Decimal(0), sdlAmount: new Decimal(0), otherDeductions: new Decimal(50) }],
      }],
    });
    prisma.deductionTypes.findMany.mockResolvedValue([{ code: 'PAYE', glAccountId: 'tax-mapped' }]);
    prisma.chartOfAccounts.findMany.mockResolvedValue([
      { id: 'expense-default', accountType: 'Expense' }, { id: 'housing-expense', accountType: 'Expense' },
      { id: 'loan-liability', accountType: 'Current Liability' }, { id: 'tax-mapped', accountType: 'Current Liability' },
    ]);
    prisma.journalEntryLine.createMany.mockResolvedValue({ count: 5 });
  });

  it('posts mapped earnings and deductions while preserving a balanced journal', async () => {
    await PayrollService.createPayrollJournalEntry('run', new Decimal(1100), new Decimal(150), new Decimal(950), 'user', 'usd', { rethrowOnError: true });
    const lines = prisma.journalEntryLine.createMany.mock.calls[0][0].data;
    expect(lines.map(l => [l.chartOfAccountId, l.debitAmount.toString(), l.creditAmount.toString()])).toEqual(expect.arrayContaining([
      ['housing-expense', '100', '0'], ['expense-default', '1000', '0'], ['tax-mapped', '0', '100'],
      ['loan-liability', '0', '50'], ['net-default', '0', '950'],
    ]));
  });

  it('refuses to create a journal when an additional deduction has no liability mapping', async () => {
    const run = await prisma.payrollRun.findUnique();
    run.employeePayrolls[0].deductions[0].deductionType.glAccountId = null;
    await expect(PayrollService.createPayrollJournalEntry('run', new Decimal(1100), new Decimal(150), new Decimal(950), 'user', 'usd', { rethrowOnError: true })).rejects.toThrow('no liability account mapping');
    expect(createJournalEntryWithAuditSequence).not.toHaveBeenCalled();
  });

  it('persists calculated deductions with their own native currency ids', async () => {
    prisma.currency.findMany.mockResolvedValue([{ id: 'currency-usd', code: 'USD' }, { id: 'currency-zig', code: 'ZIG' }]);
    prisma.payrollDeduction.create.mockResolvedValue({});

    const result = await PayrollService.persistPayrollDeductionLinesFromCalculation('employee-payroll', {
      deductions: [
        { type: 'Loan', amount: new Decimal(50), isStatutory: false, deductionTypeId: 'loan', currencyCode: 'USD' },
        { type: 'Loan', amount: new Decimal(1200), isStatutory: false, deductionTypeId: 'loan', currencyCode: 'ZIG' },
      ],
    }, null);

    expect(result).toEqual({ created: 2, skippedUnresolved: 0 });
    expect(prisma.payrollDeduction.create.mock.calls.map(call => [call[0].data.amount.toString(), call[0].data.currencyId])).toEqual([
      ['50', 'currency-usd'], ['1200', 'currency-zig'],
    ]);
  });

  it('converts native currency deductions only when building the USD ledger journal', async () => {
    const run = await prisma.payrollRun.findUnique();
    run.employeePayrolls[0] = {
      allowances: [],
      deductions: [
        { amount: new Decimal(100), currency: { code: 'USD' }, deductionType: { name: 'Loan', code: 'LOAN', glAccountId: 'loan-liability' } },
        { amount: new Decimal(2400), currency: { code: 'ZIG' }, deductionType: { name: 'Loan', code: 'LOAN', glAccountId: 'loan-liability' } },
      ],
      legs: [
        { currencyCode: 'USD', grossPay: new Decimal(1000), payeAmount: new Decimal(0), aidsLevyAmount: new Decimal(0), nssaAmount: new Decimal(0), sdlAmount: new Decimal(0), otherDeductions: new Decimal(100) },
        { currencyCode: 'ZIG', grossPay: new Decimal(24000), payeAmount: new Decimal(0), aidsLevyAmount: new Decimal(0), nssaAmount: new Decimal(0), sdlAmount: new Decimal(0), otherDeductions: new Decimal(2400) },
      ],
    };
    prisma.chartOfAccounts.findMany.mockResolvedValue([{ id: 'expense-default', accountType: 'Expense' }, { id: 'loan-liability', accountType: 'Current Liability' }]);

    await PayrollService.createPayrollJournalEntry('run', new Decimal(2000), new Decimal(200), new Decimal(1800), 'user', 'usd', { rethrowOnError: true });

    const loanCredits = prisma.journalEntryLine.createMany.mock.calls.at(-1)[0].data
      .filter(line => line.chartOfAccountId === 'loan-liability')
      .reduce((total, line) => total + Number(line.creditAmount), 0);
    expect(loanCredits).toBe(200);
  });
});
