import { Decimal } from "decimal.js";
import { allocateToCents, sumCents } from "./centsAllocation";

/**
 * Pure money helpers for the accounting dashboard. The dashboard reads its figures from the Income Statement and
 * Balance Sheet services; everything here only arranges those cent figures so displayed lines add up to their totals.
 */

/** The calendar day a server-local Date falls on, as a noon-UTC instant (what the report services expect). */
export function anchorLocalDay(d: Date): Date {
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0, 0));
}

export function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Percent of total for each row, in hundredths, adding up to exactly 100.00 when the rows add up to the total
 * (largest remainder); otherwise each is rounded on its own.
 */
export function percentsOfTotal(amounts: number[], total: number): number[] {
  if (amounts.length === 0) return [];
  if (!total) return amounts.map(() => 0);
  const entries = amounts.map((a, i) => ({ key: String(i), value: new Decimal(a).div(total).times(100) }));
  const rowsSum = sumCents(amounts);
  const target = rowsSum === sumCents([total]) ? 100 : undefined;
  const out = allocateToCents(entries, target);
  return amounts.map((_, i) => out.get(String(i))!.toNumber());
}

export function withPercents<T extends { amount: number }>(rows: T[], total: number): Array<T & { percent: number }> {
  const pct = percentsOfTotal(rows.map((r) => r.amount), total);
  return rows.map((r, i) => ({ ...r, percent: pct[i] }));
}

/** Change and percent change between two cent figures (percent to hundredths). */
export function changeBetween(current: number, benchmark: number): { change: number; changePercent: number } {
  const change = new Decimal(current).minus(benchmark);
  const changePercent = benchmark !== 0 ? change.div(benchmark).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP) : new Decimal(0);
  return { change: change.toDecimalPlaces(2).toNumber() + 0, changePercent: changePercent.toNumber() + 0 };
}

/** Round exact month figures to cents so they add up to the period figure the statement reports. */
export function allocateMonths(exact: number[], periodTotal: number): number[] {
  const out = allocateToCents(
    exact.map((v, i) => ({ key: String(i), value: v })),
    periodTotal
  );
  return exact.map((_, i) => out.get(String(i))!.toNumber() + 0);
}

export type PnlAccountMeta = { accountNo: string; accountName: string; accountType: string; financialStatement?: string | null };

/**
 * Whether a 6000-6999 income statement account is reported below the line. In the template chart that range holds
 * other income and expense (FX gains/losses, unrealised investment gains/losses, bad debts, rounding), which belong
 * below the line. In the NVCCZ chart it holds payroll (salaries, NSSA, PAYE, ZIMDEF, levies), which is an operating
 * expense: below the line it was left out of "Net Income Before Taxes" and the dashboard's expenses. So a 6xxx
 * account is below the line only when it is typed as other income/expense or income, or is an FX, gain/loss,
 * bad-debt or rounding account; any other 6xxx expense is an operating expense.
 */
export function isBelowTheLinePnlAccount(meta: { accountNo: string; accountName?: string | null; accountType?: string | null }): boolean {
  const no = parseInt(String(meta.accountNo), 10);
  if (Number.isNaN(no) || no < 6000 || no > 6999) return false;
  const type = String(meta.accountType || "");
  if (/^other\s*(income|expense)$/i.test(type) || type === "Revenue" || type === "Income") return true;
  return /foreign exchange|\bfx\b|exchange (gain|loss)|gain|loss|bad debt|rounding/i.test(String(meta.accountName || ""));
}

/**
 * Where an income statement account lands, exactly as IncomeStatementService.buildIncomeStatementSections decides.
 * `net` is the signed contribution to net income of (debit - credit) on the account.
 */
export function classifyPnlAccount(meta: PnlAccountMeta, debit: Decimal.Value, credit: Decimal.Value) {
  if (!String(meta.financialStatement || "").startsWith("Income Statement")) return null;
  const no = parseInt(meta.accountNo, 10);
  if (Number.isNaN(no) || no === 0) return null;
  const d = new Decimal(debit);
  const c = new Decimal(credit);
  const isIncomeType = meta.accountType === "Revenue" || meta.accountType === "Income";
  const isTaxExpense = meta.accountType === "Expense" && /(corporate|income) tax/i.test(meta.accountName || "");
  const out = { revenue: new Decimal(0), operating: new Decimal(0), tax: new Decimal(0), below: new Decimal(0) };
  const natural = isIncomeType ? c.minus(d) : d.minus(c);
  if (isBelowTheLinePnlAccount(meta)) {
    out.below = meta.accountType === "Expense" ? natural.neg() : natural;
  } else if (isIncomeType) {
    out.revenue = natural;
  } else if (isTaxExpense) {
    out.tax = natural;
  } else {
    out.operating = natural;
  }
  return out;
}

export type BsRow = { accountNo: string; accountName: string; balance: number };

/** Fixed asset figures read straight from the Balance Sheet's fixed asset rows (the ledger). */
export function splitFixedAssets(rows: BsRow[], total: number) {
  const accum = rows.find((r) => r.accountNo === "ACCUM-DEPR");
  const other = rows.filter((r) => r.accountNo !== "ACCUM-DEPR" && r.accountName === "Portfolio Investments");
  const cost = rows.filter((r) => r.accountNo !== "ACCUM-DEPR" && r.accountName !== "Portfolio Investments");
  const costTotal = sumCents(cost.map((r) => r.balance));
  const accumulated = accum ? new Decimal(accum.balance).neg().toNumber() + 0 : 0;
  const net = new Decimal(costTotal).minus(accumulated).toDecimalPlaces(2).toNumber();
  return {
    cost: costTotal,
    accumulatedDepreciation: accumulated,
    netBookValue: net,
    otherNonCurrent: sumCents(other.map((r) => r.balance)),
    total,
  };
}
