import { PrismaClient } from '@prisma/client';

type Spec = {
  accountNo: string;
  accountName: string;
  accountType: string;
  financialStatement: 'Balance Sheet' | 'Income Statement';
  naturalBalance: 'DEBIT' | 'CREDIT';
};

type Replacement = { currentNo: string; replacementNo: string; reason: string };

// These are proposals only. They preserve current account rows and require a
// separate, reference-aware recode before any replacement account is created.
const replacementProposals: Replacement[] = [
  { currentNo: '1000', replacementNo: '1002', reason: 'preserve current cash meaning; reserve PDF Land and Buildings at 1000' },
  { currentNo: '1010', replacementNo: '1011', reason: 'preserve current petty-cash meaning; reserve PDF PPE at 1010' },
  { currentNo: '1100', replacementNo: '1102', reason: 'preserve current operating-bank meaning; reserve PDF Bank Account - ZIG at 1100' },
  { currentNo: '1200', replacementNo: '1320', reason: 'preserve current receivables meaning; reserve PDF petty cash at 1200' },
  { currentNo: '1300', replacementNo: '1301', reason: 'preserve current prepayments meaning; reserve PDF Prepaid Expenses - Rent at 1300' },
  { currentNo: '1502', replacementNo: '1503', reason: 'preserve current portfolio-investment meaning' },
  { currentNo: '2100', replacementNo: '2051', reason: 'preserve current VAT-output meaning; reserve PDF VAT payable at 2050' },
  { currentNo: '2110', replacementNo: '2111', reason: 'preserve current VAT-input clearing meaning; reserve PDF deferred income at 2110' },
  { currentNo: '4000', replacementNo: '4003', reason: 'preserve current sales-revenue meaning; reserve PDF grant income at 4000' },
  { currentNo: '4050', replacementNo: '4055', reason: 'preserve current unrealized-FX meaning; reserve PDF interest income at 4050' },
  { currentNo: '5010', replacementNo: '5011', reason: 'preserve current payroll-expense meaning; reserve PDF Gross Salaries & Wages at 5010' },
  { currentNo: '6000', replacementNo: '6015', reason: 'preserve current FX-gain meaning; reserve PDF disposal gain at 6000' },
  { currentNo: '6050', replacementNo: '6065', reason: 'preserve current FX-loss meaning; reserve PDF disposal loss at 6050' },
];

// Exact rows from the Arcus COA PDF that are safe to add when absent.
// Conflicting production rows are reported and never repurposed by this script.
const srdAccounts: Spec[] = [
  ['1000', 'Land and Buildings', 'Fixed Asset', 'Balance Sheet', 'DEBIT'],
  ['1010', 'Property, Plant and Equipment', 'Fixed Asset', 'Balance Sheet', 'DEBIT'],
  ['1100', 'Bank Account - ZIG', 'Current Asset', 'Balance Sheet', 'DEBIT'],
  ['1110', 'Bank Account - USD', 'Current Asset', 'Balance Sheet', 'DEBIT'],
  ['1120', 'Treasury Bills', 'Current Asset', 'Balance Sheet', 'DEBIT'],
  ['1200', 'Petty Cash / Cash Float', 'Current Asset', 'Balance Sheet', 'DEBIT'],
  ['1300', 'Prepaid Expenses - Rent', 'Current Asset', 'Balance Sheet', 'DEBIT'],
  ['1500', 'Investment in Portfolio Companies', 'Non-Current Asset', 'Balance Sheet', 'DEBIT'],
  ['2000', 'Accounts Payable', 'Current Liability', 'Balance Sheet', 'CREDIT'],
  ['2050', 'VAT / Sales Tax Payable', 'Current Liability', 'Balance Sheet', 'CREDIT'],
  ['2110', 'Unearned Revenue / Deferred Income', 'Current Liability', 'Balance Sheet', 'CREDIT'],
  ['2150', 'PAYE Payable', 'Current Liability', 'Balance Sheet', 'CREDIT'],
  ['2160', 'NSSA / Pension Payable', 'Current Liability', 'Balance Sheet', 'CREDIT'],
  ['2200', 'Net Wages Payable', 'Current Liability', 'Balance Sheet', 'CREDIT'],
  ['3000', 'Share Capital', 'Equity', 'Balance Sheet', 'CREDIT'],
  ['3100', 'Retained Earnings', 'Equity', 'Balance Sheet', 'CREDIT'],
  ['3200', 'Current Year Earnings', 'Equity', 'Balance Sheet', 'CREDIT'],
  ['4001', 'Management Fees', 'Revenue', 'Income Statement', 'CREDIT'],
  ['4002', 'Performance Fees', 'Revenue', 'Income Statement', 'CREDIT'],
  ['4050', 'Interest Income - Bank Deposits', 'Revenue', 'Income Statement', 'CREDIT'],
  ['5010', 'Gross Salaries & Wages Expense', 'Expense', 'Income Statement', 'DEBIT'],
  ['5020', 'Employer Payroll Contributions', 'Expense', 'Income Statement', 'DEBIT'],
  ['5100', 'Rent Expense', 'Expense', 'Income Statement', 'DEBIT'],
  ['5130', 'Depreciation Expense', 'Expense', 'Income Statement', 'DEBIT'],
  ['5160', 'Professional Fees', 'Expense', 'Income Statement', 'DEBIT'],
  ['6000', 'Gain on Disposal of Fixed Asset', 'Other Income', 'Income Statement', 'CREDIT'],
  ['6050', 'Loss on Disposal of Fixed Asset', 'Other Expense', 'Income Statement', 'DEBIT'],
  ['6100', 'Unrealized Gain on Investments', 'Other Income', 'Income Statement', 'CREDIT'],
  ['6150', 'Unrealized Loss on Investments', 'Other Expense', 'Income Statement', 'DEBIT'],
  ['6200', 'Bad Debt Expense', 'Other Expense', 'Income Statement', 'DEBIT'],
].map(([accountNo, accountName, accountType, financialStatement, naturalBalance]) => ({
  accountNo,
  accountName,
  accountType,
  financialStatement: financialStatement as Spec['financialStatement'],
  naturalBalance: naturalBalance as Spec['naturalBalance'],
}));

function isApply() {
  return process.argv.includes('--apply') && process.env.ALLOW_COA_PDF_MIGRATION === 'true';
}

function isAddMissingOnly() {
  return process.argv.includes('--add-missing') && process.env.ALLOW_COA_PDF_MIGRATION === 'true';
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const existing = await prisma.chartOfAccounts.findMany({
      where: { accountNo: { in: srdAccounts.map((account) => account.accountNo) } },
      select: { id: true, accountNo: true, accountName: true, accountType: true, financialStatement: true, naturalBalance: true, parentId: true },
      orderBy: { accountNo: 'asc' },
    });
    const byNo = new Map(existing.map((account) => [account.accountNo, account]));
    const replacementRows = await prisma.chartOfAccounts.findMany({
      where: { accountNo: { in: replacementProposals.map((proposal) => proposal.replacementNo) } },
      select: { accountNo: true, accountName: true },
    });
    const matching = srdAccounts.filter((spec) => {
      const row = byNo.get(spec.accountNo);
      return row && row.accountName === spec.accountName && row.accountType === spec.accountType && row.financialStatement === spec.financialStatement;
    });
    const conflicts = srdAccounts.filter((spec) => byNo.has(spec.accountNo) && !matching.some((row) => row.accountNo === spec.accountNo));
    const missing = srdAccounts.filter((spec) => !byNo.has(spec.accountNo));
    console.log(JSON.stringify({ mode: isApply() ? 'apply' : isAddMissingOnly() ? 'add-missing' : 'dry-run', matching, conflicts, missing, replacementProposals, occupiedReplacementCandidates: replacementRows }, null, 2));

    if (!isApply() && !isAddMissingOnly()) return;
    if (conflicts.length && isApply()) {
      throw new Error(`Refusing to write while ${conflicts.length} SRD account-number conflicts remain; use an explicit replacement mapping first.`);
    }
    await prisma.$transaction(async (tx) => {
      for (const spec of missing) {
        await tx.chartOfAccounts.create({ data: { ...spec, isActive: true } });
      }
    });
    console.log(`ADDED_SRD_ACCOUNTS=${missing.length}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
