import type { PrismaClient } from '@prisma/client';

export const COA_KEYS = {
  CASH_AND_CASH_EQUIVALENTS: 'CASH_AND_CASH_EQUIVALENTS',
  VAT_INPUT: 'VAT_INPUT',
  VAT_OUTPUT: 'VAT_OUTPUT',
  ACCOUNTS_RECEIVABLE: 'ACCOUNTS_RECEIVABLE',
  ACCOUNTS_PAYABLE: 'ACCOUNTS_PAYABLE',
  PORTFOLIO_INVESTMENT: 'PORTFOLIO_INVESTMENT',
  UNREALIZED_GAIN: 'UNREALIZED_GAIN',
  UNREALIZED_LOSS: 'UNREALIZED_LOSS',
  CORPORATE_TAX_EXPENSE: 'CORPORATE_TAX_EXPENSE',
  ZIMRA_LIABILITY: 'ZIMRA_LIABILITY',
  PAYROLL_EXPENSE: 'PAYROLL_EXPENSE',
  SALES_REVENUE: 'SALES_REVENUE',
} as const;

type CoaKey = (typeof COA_KEYS)[keyof typeof COA_KEYS];

const mappings: Record<CoaKey, { idEnv: string; numberEnv: string; names: string[]; numbers: string[] }> = {
  [COA_KEYS.CASH_AND_CASH_EQUIVALENTS]: {
    idEnv: 'CASH_AND_CASH_EQUIVALENTS_GL_ACCOUNT_ID',
    numberEnv: 'CASH_AND_CASH_EQUIVALENTS_ACCOUNT_NO',
    names: ['Cash and Cash Equivalents', 'Cash — Bank Operating'],
    numbers: ['1000'],
  },
  [COA_KEYS.VAT_INPUT]: {
    idEnv: 'VAT_INPUT_GL_ACCOUNT_ID',
    numberEnv: 'VAT_INPUT_ACCOUNT_NO',
    names: ['VAT Input Recoverable', 'VAT Input (clearing) / VAT Payable'],
    numbers: ['1101'],
  },
  [COA_KEYS.VAT_OUTPUT]: {
    idEnv: 'VAT_OUTPUT_GL_ACCOUNT_ID',
    numberEnv: 'VAT_OUTPUT_ACCOUNT_NO',
    names: ['VAT Output Payable'],
    numbers: ['2100'],
  },
  [COA_KEYS.ACCOUNTS_RECEIVABLE]: {
    idEnv: 'ACCOUNTS_RECEIVABLE_GL_ACCOUNT_ID',
    numberEnv: 'ACCOUNTS_RECEIVABLE_ACCOUNT_NO',
    names: ['Accounts Receivable', 'Accounts Receivable — LP Commitments'],
    numbers: ['1200'],
  },
  [COA_KEYS.ACCOUNTS_PAYABLE]: {
    idEnv: 'ACCOUNTS_PAYABLE_GL_ACCOUNT_ID',
    numberEnv: 'ACCOUNTS_PAYABLE_ACCOUNT_NO',
    names: ['Accounts Payable'],
    numbers: ['2000'],
  },
  [COA_KEYS.PORTFOLIO_INVESTMENT]: {
    idEnv: 'PORTFOLIO_INVESTMENT_GL_ACCOUNT_ID',
    numberEnv: 'PORTFOLIO_INVESTMENT_ACCOUNT_NO',
    names: ['Investment Asset — Portfolio', 'Investment in Portfolio Companies'],
    numbers: ['1502', '1500'],
  },
  [COA_KEYS.UNREALIZED_GAIN]: {
    idEnv: 'UNREALIZED_GAIN_GL_ACCOUNT_ID',
    numberEnv: 'UNREALIZED_GAIN_ACCOUNT_NO',
    names: ['Unrealized Foreign Exchange Gain/Loss', 'Unrealized Gain on Investments'],
    numbers: ['4050'],
  },
  [COA_KEYS.UNREALIZED_LOSS]: {
    idEnv: 'UNREALIZED_LOSS_GL_ACCOUNT_ID',
    numberEnv: 'UNREALIZED_LOSS_ACCOUNT_NO',
    names: ['Foreign Exchange Loss', 'Unrealized Loss on Investments'],
    numbers: ['6050'],
  },
  [COA_KEYS.CORPORATE_TAX_EXPENSE]: {
    idEnv: 'CORPORATE_TAX_EXPENSE_GL_ACCOUNT_ID',
    numberEnv: 'CORPORATE_TAX_EXPENSE_ACCOUNT_NO',
    names: ['Corporate Tax Expense'],
    numbers: ['5500'],
  },
  [COA_KEYS.ZIMRA_LIABILITY]: {
    idEnv: 'ZIMRA_LIABILITY_GL_ACCOUNT_ID',
    numberEnv: 'ZIMRA_LIABILITY_ACCOUNT_NO',
    names: ['Corporate Tax Liabilities — ZIMRA', 'ZIMRA Payable'],
    numbers: ['2210'],
  },
  [COA_KEYS.PAYROLL_EXPENSE]: {
    idEnv: 'PAYROLL_EXPENSE_GL_ACCOUNT_ID',
    numberEnv: 'PAYROLL_EXPENSE_ACCOUNT_NO',
    names: ['Payroll Expense (Gross Pay)', 'Gross Salaries & Wages Expense', 'Salaries and Wages'],
    numbers: ['5010', '5030'],
  },
  [COA_KEYS.SALES_REVENUE]: {
    idEnv: 'SALES_REVENUE_GL_ACCOUNT_ID',
    numberEnv: 'SALES_REVENUE_ACCOUNT_NO',
    names: ['Sales Revenue', 'Consulting Services', 'Grant Income'],
    numbers: ['4000'],
  },
};

export function configuredChartOfAccountsNumber(key: CoaKey, fallback: string): string {
  return process.env[mappings[key].numberEnv]?.trim() || fallback;
}

/** Non-posting summary bucket used only for reporting compatibility. */
export function reportingBucketAccountNo(): string {
  return process.env.REPORTING_CASH_ACCOUNT_NO?.trim() || '1000';
}

export async function resolveChartOfAccountsKey(prisma: PrismaClient, key: CoaKey) {
  const mapping = mappings[key];
  const configuredId = process.env[mapping.idEnv]?.trim();
  if (configuredId) {
    const account = await prisma.chartOfAccounts.findUnique({ where: { id: configuredId } });
    if (account?.isActive) return account;
  }

  const configuredNumber = process.env[mapping.numberEnv]?.trim();
  if (configuredNumber) {
    const account = await prisma.chartOfAccounts.findFirst({
      where: { accountNo: configuredNumber, isActive: true },
    });
    if (account) return account;
  }

  const byName = await prisma.chartOfAccounts.findFirst({
    where: { isActive: true, OR: mapping.names.map((accountName) => ({ accountName })) },
    orderBy: { accountNo: 'asc' },
  });
  if (byName) return byName;

  const byNumber = await prisma.chartOfAccounts.findFirst({
    where: { accountNo: { in: mapping.numbers }, isActive: true },
    orderBy: { accountNo: 'asc' },
  });
  if (byNumber) return byNumber;

  throw new Error(`No active chart-of-accounts mapping found for ${key}`);
}
