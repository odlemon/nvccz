// @ts-nocheck
/**
 * Portfolio exits and dividend receipts (UAT C7, workstream 13).
 *
 * Exit lifecycle:  DRAFT (settlement journal could not be created) -> PENDING_SETTLEMENT (journal created in Accounting, waiting for
 * its approval there) -> COMPLETED (settlement journal POSTED; company is Exited and leaves AUM). The person who completes an exit
 * is never the person who submitted it.
 *
 * Settlement journal (all on the exit date), P = proceeds, C = recorded cost, A = valuation adjustments carried in 1502:
 *   Dr bank GL P                       Cr 1501 C
 *   result R = P - C:  gain -> Cr 4150 R,  loss -> Dr 6160 |R|
 *   reverse 1502:      A > 0 -> Dr 6100 A / Cr 1502 A,   A < 0 -> Dr 1502 |A| / Cr 6150 |A|
 * so 1501 and 1502 are cleared for the company and only the realised result stays in the income statement.
 */
import { randomUUID } from "crypto";
import { prisma } from "../../utils/database";
import { PortfolioCompanyAccountingService } from "../PortfolioCompanyAccountingService";

export class ExitError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const EXIT_TYPES = ["ACQUISITION", "SECONDARY_SALE", "IPO", "BUYBACK", "WRITE_OFF"];
const r2 = (n: number) => Math.round(n * 100) / 100;
const acct = {
  cost: () => process.env.PORTFOLIO_COST_ACCOUNT_NO?.trim() || "1501",
  valuation: () => process.env.PORTFOLIO_INVESTMENT_ACCOUNT_NO?.trim() || "1502",
  unrealGain: () => process.env.UNREALIZED_GAIN_ACCOUNT_NO?.trim() || "6100",
  unrealLoss: () => process.env.UNREALIZED_LOSS_ACCOUNT_NO?.trim() || "6150",
  realGain: () => process.env.REALIZED_GAIN_ACCOUNT_NO?.trim() || "4150",
  realLoss: () => process.env.REALIZED_LOSS_ACCOUNT_NO?.trim() || "6160",
};

let tableReady = false;
export async function ensureExitTable() {
  if (tableReady) return;
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS portfolio_company_exits (
    id VARCHAR(64) NOT NULL PRIMARY KEY,
    portfolio_company_id VARCHAR(191) COLLATE utf8mb4_unicode_ci NOT NULL,
    fund_id VARCHAR(191) COLLATE utf8mb4_unicode_ci NULL,
    exit_type VARCHAR(32) COLLATE utf8mb4_unicode_ci NOT NULL,
    exit_date DATE NOT NULL,
    cost_basis DECIMAL(15,2) NOT NULL,
    valuation_adjustment DECIMAL(15,2) NOT NULL DEFAULT 0,
    proceeds DECIMAL(15,2) NOT NULL,
    realized_result DECIMAL(15,2) NOT NULL,
    roi_pct DECIMAL(9,2) NULL,
    decision_ref VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
    evidence_note TEXT COLLATE utf8mb4_unicode_ci NULL,
    bank_id VARCHAR(191) COLLATE utf8mb4_unicode_ci NULL,
    status VARCHAR(24) COLLATE utf8mb4_unicode_ci NOT NULL,
    settlement_journal_id VARCHAR(191) COLLATE utf8mb4_unicode_ci NULL,
    settlement_error TEXT COLLATE utf8mb4_unicode_ci NULL,
    created_by VARCHAR(191) COLLATE utf8mb4_unicode_ci NOT NULL,
    completed_by VARCHAR(191) COLLATE utf8mb4_unicode_ci NULL,
    created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    completed_at DATETIME(3) NULL,
    KEY idx_exit_company (portfolio_company_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  tableReady = true;
}

async function costBasis(companyId: string, upToIso: string): Promise<number> {
  const rows: any[] = await prisma.$queryRawUnsafe(
    `SELECT COALESCE(SUM(fd.amount),0) AS c FROM fund_disbursements fd
       JOIN investment_implementations ii ON ii.id = fd.investmentImplementationId
      WHERE ii.portfolioCompanyId = ? AND fd.status = 'DISBURSED' AND fd.disbursementDate <= ?`,
    companyId,
    new Date(upToIso + "T23:59:59.999Z")
  );
  return r2(Number(rows[0]?.c || 0));
}

async function valuationAdjustments(companyId: string): Promise<{ adjustments: number; latest: number | null }> {
  const rows: any[] = await prisma.$queryRawUnsafe(
    // Only adjustments whose VAL journal is POSTED are carried in 1502; approved-but-unposted ones must not be reversed.
    `SELECT COALESCE(SUM(v.difference),0) AS a
       FROM portfolio_company_valuations v
       JOIN journal_entries je ON je.id = v.journalEntryId AND je.status = 'POSTED'
      WHERE v.portfolioCompanyId = ?`,
    companyId
  ).catch(() => [{ a: 0 }]);
  const last: any[] = await prisma.$queryRawUnsafe(
    `SELECT newAmount FROM portfolio_company_valuations WHERE portfolioCompanyId = ? ORDER BY valuationDate DESC, createdAt DESC LIMIT 1`,
    companyId
  ).catch(() => []);
  return { adjustments: r2(Number(rows[0]?.a || 0)), latest: last[0] ? Number(last[0].newAmount) : null };
}

async function bankGl(bankId?: string): Promise<{ id: string; accountNo: string }> {
  const bank = bankId
    ? await prisma.bank.findUnique({ where: { id: bankId }, select: { id: true, isActive: true, glAccount: { select: { accountNo: true } } } })
    : await prisma.bank.findFirst({ where: { isActive: true }, orderBy: { createdAt: "asc" }, select: { id: true, isActive: true, glAccount: { select: { accountNo: true } } } });
  if (!bank || !bank.isActive || !bank.glAccount?.accountNo) throw new ExitError(422, "BANK_NOT_CONFIGURED", "Choose an active bank account that is linked to a ledger account.");
  return { id: bank.id, accountNo: String(bank.glAccount.accountNo) };
}

function settlementLines(p: { proceeds: number; cost: number; adjustments: number; bankAccountNo: string | null }) {
  const lines: any[] = [];
  const { proceeds: P, cost: C, adjustments: A } = p;
  if (P > 0) lines.push({ accountCode: p.bankAccountNo, debitAmount: P, creditAmount: 0, description: "Cash received on exit (Dr bank)" });
  if (C > 0) lines.push({ accountCode: acct.cost(), debitAmount: 0, creditAmount: C, description: "Derecognise investment at cost (Cr)" });
  const R = r2(P - C);
  if (R > 0) lines.push({ accountCode: acct.realGain(), debitAmount: 0, creditAmount: R, description: "Realised gain on disposal (Cr)" });
  if (R < 0) lines.push({ accountCode: acct.realLoss(), debitAmount: Math.abs(R), creditAmount: 0, description: "Realised loss on disposal (Dr)" });
  if (A > 0) {
    lines.push({ accountCode: acct.unrealGain(), debitAmount: A, creditAmount: 0, description: "Reverse unrealised gain (Dr)" });
    lines.push({ accountCode: acct.valuation(), debitAmount: 0, creditAmount: A, description: "Clear valuation adjustment (Cr)" });
  } else if (A < 0) {
    lines.push({ accountCode: acct.valuation(), debitAmount: Math.abs(A), creditAmount: 0, description: "Clear valuation adjustment (Dr)" });
    lines.push({ accountCode: acct.unrealLoss(), debitAmount: 0, creditAmount: Math.abs(A), description: "Reverse unrealised loss (Cr)" });
  }
  return lines;
}

/**
 * The realised gain/loss account for an investment disposal. An env override wins; otherwise the chart's own
 * "Realised Gain/Loss on Investments" account is used (whatever its number), and only if the chart has none is one
 * created, at the default number or the next free one. The bare default code alone failed on charts that keep the
 * account elsewhere (4120) and would land on "Gain on Disposal of Assets" where 4150 holds that account.
 */
async function realisedAccountNo(kind: "gain" | "loss"): Promise<string> {
  const env = (kind === "gain" ? process.env.REALIZED_GAIN_ACCOUNT_NO : process.env.REALIZED_LOSS_ACCOUNT_NO)?.trim();
  if (env) return env;
  const word = kind === "gain" ? "Gain" : "Loss";
  for (const spelling of ["Realised", "Realized"]) {
    const hit = await prisma.chartOfAccounts.findFirst({ where: { isActive: true, accountName: { contains: `${spelling} ${word} on Investment` } }, select: { accountNo: true } });
    if (hit?.accountNo) return String(hit.accountNo);
  }
  const accountType = kind === "gain" ? "Revenue" : "Expense";
  let no = Number(kind === "gain" ? acct.realGain() : acct.realLoss());
  for (let i = 0; i < 50; i++, no++) {
    if (await prisma.chartOfAccounts.findFirst({ where: { accountNo: String(no) }, select: { id: true } })) continue;
    await prisma.chartOfAccounts.create({
      data: { accountNo: String(no), accountName: `Realised ${word} on Investments`, accountType, naturalBalance: kind === "gain" ? "CREDIT" : "DEBIT", financialStatement: "Income Statement", isActive: true } as any,
    });
    return String(no);
  }
  return kind === "gain" ? acct.realGain() : acct.realLoss();
}

async function createSettlementJournal(exit: any, userId: string, companyName: string): Promise<string> {
  const bank = Number(exit.proceeds) > 0 ? await bankGl(exit.bank_id || undefined) : null;
  const lines = settlementLines({ proceeds: Number(exit.proceeds), cost: Number(exit.cost_basis), adjustments: Number(exit.valuation_adjustment), bankAccountNo: bank ? bank.accountNo : null });
  for (const l of lines) {
    if (l.accountCode === acct.realGain() && /Realised gain/.test(l.description)) l.accountCode = await realisedAccountNo("gain");
    if (l.accountCode === acct.realLoss() && /Realised loss/.test(l.description)) l.accountCode = await realisedAccountNo("loss");
  }
  const currencyId = await (PortfolioCompanyAccountingService as any).getDefaultCurrencyId();
  const { journalEntryId } = await (PortfolioCompanyAccountingService as any).createJournalEntryFromAccountCodes({
    createdById: userId,
    transactionDateIso: new Date(exit.exit_date).toISOString().slice(0, 10),
    description: `${exit.exit_type === "WRITE_OFF" ? "Write-off" : "Exit"} of ${companyName}`,
    currencyId,
    referenceNumber: `EXIT-${String(exit.id).slice(0, 12).toUpperCase()}`,
    lines,
  });
  return journalEntryId;
}

export async function createExit(user: any, body: any) {
  await ensureExitTable();
  const userId = user.id || user.userId;
  const companyId = String(body.companyId || "");
  const type = String(body.exitType || "").toUpperCase();
  const decisionRef = String(body.decisionRef || "").trim();
  if (!companyId) throw new ExitError(400, "COMPANY_REQUIRED", "Choose the portfolio company.");
  if (!EXIT_TYPES.includes(type)) throw new ExitError(400, "EXIT_TYPE_INVALID", "Choose an exit type.");
  const dateIso = String(body.exitDate || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso) || Number.isNaN(new Date(dateIso).getTime())) throw new ExitError(400, "DATE_REQUIRED", "Enter the exit date.");
  if (new Date(dateIso).getTime() > Date.now() + 86400000) throw new ExitError(400, "DATE_FUTURE", "The exit date cannot be in the future.");
  const proceeds = Number(body.proceeds);
  if (body.proceeds === "" || body.proceeds === null || body.proceeds === undefined || !Number.isFinite(proceeds) || proceeds < 0) throw new ExitError(400, "PROCEEDS_INVALID", "Enter the proceeds (zero or more).");
  if (type === "WRITE_OFF" && proceeds !== 0) throw new ExitError(400, "WRITE_OFF_PROCEEDS", "A write-off has no proceeds. Use a sale type if cash was received.");
  if (type !== "WRITE_OFF" && proceeds <= 0) throw new ExitError(400, "PROCEEDS_REQUIRED", "Enter the cash proceeds. Only a write-off may have zero proceeds.");
  if (!decisionRef) throw new ExitError(400, "EVIDENCE_REQUIRED", "Enter the decision or disposal proof reference (for example the board resolution or sale agreement number).");

  const cos: any[] = await prisma.$queryRawUnsafe(`SELECT id, name, fundId FROM portfolio_companies WHERE id = ? LIMIT 1`, companyId);
  const company = cos[0];
  if (!company) throw new ExitError(404, "COMPANY_NOT_FOUND", "Portfolio company not found.");
  const open: any[] = await prisma.$queryRawUnsafe(`SELECT id, status FROM portfolio_company_exits WHERE portfolio_company_id = ? AND status <> 'CANCELLED' LIMIT 1`, companyId);
  if (open[0]) throw new ExitError(409, "EXIT_EXISTS", `This company already has an exit (${String(open[0].status).replace(/_/g, " ").toLowerCase()}).`);

  const cost = await costBasis(companyId, dateIso);
  if (cost <= 0) throw new ExitError(422, "NO_COST_RECORDED", "No investment cost is recorded for this company, so an exit result cannot be calculated. Record the disbursement first.");
  const { adjustments } = await valuationAdjustments(companyId);
  const result = r2(proceeds - cost);
  const id = randomUUID();
  const row = {
    id, portfolio_company_id: companyId, fund_id: company.fundId || null, exit_type: type, exit_date: dateIso, cost_basis: cost,
    valuation_adjustment: adjustments, proceeds: r2(proceeds), realized_result: result, roi_pct: Math.round((result / cost) * 10000) / 100,
    decision_ref: decisionRef, evidence_note: String(body.evidenceNote || "").trim() || null, bank_id: body.bankId || null,
  };
  await prisma.$executeRawUnsafe(
    `INSERT INTO portfolio_company_exits (id, portfolio_company_id, fund_id, exit_type, exit_date, cost_basis, valuation_adjustment, proceeds, realized_result, roi_pct, decision_ref, evidence_note, bank_id, status, created_by)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'DRAFT',?)`,
    row.id, row.portfolio_company_id, row.fund_id, row.exit_type, row.exit_date, row.cost_basis, row.valuation_adjustment, row.proceeds, row.realized_result, row.roi_pct, row.decision_ref, row.evidence_note, row.bank_id, userId
  );
  await prisma.auditLog.create({ data: { userId, action: "PORTFOLIO_EXIT_SUBMITTED", entityType: "PORTFOLIO_COMPANY", entityId: companyId, newValues: { exitId: id, type, proceeds, cost } } }).catch(() => undefined);
  return trySettlement(id, userId, company.name);
}

/** Creates the Accounting journal for a DRAFT exit. A failure leaves the exit as DRAFT with the reason, ready for a retry. */
export async function trySettlement(id: string, userId: string, companyName?: string) {
  const rows: any[] = await prisma.$queryRawUnsafe(`SELECT e.*, pc.name AS company_name FROM portfolio_company_exits e JOIN portfolio_companies pc ON pc.id = e.portfolio_company_id WHERE e.id = ? LIMIT 1`, id);
  const exit = rows[0];
  if (!exit) throw new ExitError(404, "EXIT_NOT_FOUND", "Exit not found.");
  if (exit.status !== "DRAFT") return { ...(await getExit(id)), warning: null };
  try {
    const journalId = await createSettlementJournal(exit, userId, companyName || exit.company_name);
    await prisma.$executeRawUnsafe(`UPDATE portfolio_company_exits SET status = 'PENDING_SETTLEMENT', settlement_journal_id = ?, settlement_error = NULL WHERE id = ? AND status = 'DRAFT'`, journalId, id);
    return { ...(await getExit(id)), warning: null };
  } catch (e: any) {
    const msg = String(e?.message || e).slice(0, 500);
    await prisma.$executeRawUnsafe(`UPDATE portfolio_company_exits SET settlement_error = ? WHERE id = ?`, msg, id);
    return { ...(await getExit(id)), warning: "Accounting could not create the settlement journal: " + msg };
  }
}

export async function completeExit(user: any, id: string) {
  await ensureExitTable();
  const userId = user.id || user.userId;
  const rows: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM portfolio_company_exits WHERE id = ? LIMIT 1`, id);
  const exit = rows[0];
  if (!exit) throw new ExitError(404, "EXIT_NOT_FOUND", "Exit not found.");
  if (exit.status === "COMPLETED") throw new ExitError(409, "EXIT_COMPLETED", "This exit is already completed.");
  if (exit.status === "DRAFT") throw new ExitError(409, "EXIT_SETTLEMENT_MISSING", "Accounting has not received this exit yet. Retry the settlement first: " + (exit.settlement_error || "no journal was created") + ".");
  if (String(exit.created_by) === String(userId)) throw new ExitError(403, "SELF_APPROVAL", "The person who submitted an exit cannot complete it. Ask another authorised user.");
  const j: any[] = await prisma.$queryRawUnsafe(`SELECT status, referenceNumber FROM journal_entries WHERE id = ? LIMIT 1`, exit.settlement_journal_id);
  const journal = j[0];
  if (!journal || journal.status !== "POSTED") {
    throw new ExitError(
      409,
      "EXIT_SETTLEMENT_PENDING",
      `Settlement is not confirmed: journal ${journal ? journal.referenceNumber : ""} is ${journal ? String(journal.status).toLowerCase() : "missing"} in Accounting. Ask an Accounting approver to post it, then complete the exit again.`
    );
  }
  const done = await prisma.$executeRawUnsafe(`UPDATE portfolio_company_exits SET status = 'COMPLETED', completed_by = ?, completed_at = NOW(3) WHERE id = ? AND status = 'PENDING_SETTLEMENT'`, userId, id);
  if (Number(done) !== 1) throw new ExitError(409, "EXIT_COMPLETED", "This exit was already completed.");
  await prisma.$executeRawUnsafe(`UPDATE portfolio_companies SET endDate = ?, status = 'EXITED', updatedAt = NOW(3) WHERE id = ?`, exit.exit_date, exit.portfolio_company_id).catch(() => undefined);
  await prisma.auditLog.create({ data: { userId, action: "PORTFOLIO_EXIT_COMPLETED", entityType: "PORTFOLIO_COMPANY", entityId: exit.portfolio_company_id, newValues: { exitId: id, journal: exit.settlement_journal_id } } }).catch(() => undefined);
  return getExit(id);
}

export async function cancelExit(user: any, id: string) {
  await ensureExitTable();
  const rows: any[] = await prisma.$queryRawUnsafe(`SELECT status FROM portfolio_company_exits WHERE id = ? LIMIT 1`, id);
  if (!rows[0]) throw new ExitError(404, "EXIT_NOT_FOUND", "Exit not found.");
  if (rows[0].status === "COMPLETED") throw new ExitError(409, "EXIT_COMPLETED", "A completed exit cannot be cancelled.");
  await prisma.$executeRawUnsafe(`UPDATE portfolio_company_exits SET status = 'CANCELLED' WHERE id = ?`, id);
  return getExit(id);
}

function present(r: any) {
  const cost = Number(r.cost_basis);
  const proceeds = Number(r.proceeds);
  return {
    id: r.id,
    companyId: r.portfolio_company_id,
    companyName: r.company_name,
    fundId: r.fund_id,
    exitType: r.exit_type,
    exitDate: new Date(r.exit_date).toISOString().slice(0, 10),
    costBasis: cost,
    proceeds,
    realizedResult: Number(r.realized_result),
    roiPct: r.roi_pct === null ? null : Number(r.roi_pct),
    valuationAdjustment: Number(r.valuation_adjustment),
    decisionRef: r.decision_ref,
    evidenceNote: r.evidence_note,
    status: r.status,
    settlementJournalId: r.settlement_journal_id,
    settlementReference: r.settlement_reference || null,
    settlementJournalStatus: r.journal_status || null,
    settlementError: r.settlement_error,
    createdBy: r.created_by,
    completedAt: r.completed_at,
    methodology: `Simple ROI = (proceeds - recorded cost) / recorded cost = (${fmt2(proceeds)} - ${fmt2(cost)}) / ${fmt2(cost)}. Cost is the sum of disbursements made to the company. Fees, dividends received and time value are not included.`,
  };
}

const SELECT_EXIT = `SELECT e.*, pc.name AS company_name, je.status AS journal_status, je.referenceNumber AS settlement_reference
  FROM portfolio_company_exits e JOIN portfolio_companies pc ON pc.id = e.portfolio_company_id
  LEFT JOIN journal_entries je ON je.id = e.settlement_journal_id`;

export async function getExit(id: string) {
  const rows: any[] = await prisma.$queryRawUnsafe(`${SELECT_EXIT} WHERE e.id = ? LIMIT 1`, id);
  return rows[0] ? present(rows[0]) : null;
}

export async function listExits() {
  await ensureExitTable();
  const rows: any[] = await prisma.$queryRawUnsafe(`${SELECT_EXIT} WHERE e.status <> 'CANCELLED' ORDER BY e.created_at DESC LIMIT 200`);
  return rows.map(present);
}

export async function exitedCompanyIds(asOf: Date): Promise<Set<string>> {
  await ensureExitTable();
  const rows: any[] = await prisma.$queryRawUnsafe(`SELECT portfolio_company_id FROM portfolio_company_exits WHERE status = 'COMPLETED' AND exit_date <= ?`, asOf).catch(() => []);
  return new Set(rows.map((r) => String(r.portfolio_company_id)));
}

// ── Dividends ─────────────────────────────────────────────────────────────────────────────────────
export async function recordDividendReceipt(user: any, body: any) {
  const userId = user.id || user.userId;
  const companyId = String(body.companyId || "");
  const amount = Number(body.amount);
  const dateIso = String(body.dividendDate || "").slice(0, 10);
  const reference = String(body.reference || "").trim();
  if (!companyId) throw new ExitError(400, "COMPANY_REQUIRED", "Choose the portfolio company.");
  if (!Number.isFinite(amount) || amount <= 0) throw new ExitError(400, "AMOUNT_INVALID", "Enter a dividend amount greater than zero.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso) || Number.isNaN(new Date(dateIso).getTime())) throw new ExitError(400, "DATE_REQUIRED", "Enter the date the dividend was received.");
  if (new Date(dateIso).getTime() > Date.now() + 86400000) throw new ExitError(400, "DATE_FUTURE", "The receipt date cannot be in the future.");
  if (!reference) throw new ExitError(400, "REFERENCE_REQUIRED", "Enter the bank receipt reference as source evidence.");
  const dup: any[] = await prisma.$queryRawUnsafe(
    `SELECT id FROM portfolio_company_dividends WHERE portfolioCompanyId = ? AND dividendDate = ? AND amount = ? AND notes LIKE ? LIMIT 1`,
    companyId, dateIso, amount, `%[${reference}]%`
  ).catch(() => []);
  if (dup[0]) throw new ExitError(409, "DIVIDEND_DUPLICATE", "This dividend receipt is already recorded (same company, date, amount and bank reference).");
  const noteText = `[${reference}] ${String(body.notes || "").trim()}`.trim();
  const result = await PortfolioCompanyAccountingService.recordDividend({
    portfolioCompanyId: companyId, amount, dividendDate: dateIso, approvedById: userId, notes: noteText, bankId: body.bankId || undefined,
  } as any);
  await prisma.auditLog.create({ data: { userId, action: "PORTFOLIO_DIVIDEND_RECORDED", entityType: "PORTFOLIO_COMPANY", entityId: companyId, newValues: { dividendId: result.dividendId, amount, reference } } }).catch(() => undefined);
  return result;
}

export async function listDividends() {
  const rows: any[] = await prisma.$queryRawUnsafe(
    `SELECT d.id, d.portfolioCompanyId AS companyId, pc.name AS companyName, d.amount, d.dividendDate, d.notes, d.journalEntryId,
            je.status AS journalStatus, je.referenceNumber AS journalReference
       FROM portfolio_company_dividends d JOIN portfolio_companies pc ON pc.id = d.portfolioCompanyId
       LEFT JOIN journal_entries je ON je.id = d.journalEntryId
      ORDER BY d.dividendDate DESC, d.createdAt DESC LIMIT 200`
  ).catch(() => []);
  return rows.map((r) => ({ ...r, amount: Number(r.amount), dividendDate: new Date(r.dividendDate).toISOString().slice(0, 10) }));
}

export async function exitOptions() {
  await ensureExitTable();
  const cos: any[] = await prisma.$queryRawUnsafe(
    `SELECT pc.id, pc.name, pc.fundId, f.name AS fundName, pc.endDate FROM portfolio_companies pc LEFT JOIN funds f ON f.id = pc.fundId ORDER BY pc.name`
  );
  const banks: any[] = await prisma.$queryRawUnsafe(
    `SELECT b.id, b.name, a.accountNo FROM banks b LEFT JOIN chart_of_accounts a ON a.id = b.glAccountId WHERE b.isActive = 1 AND a.accountNo IS NOT NULL ORDER BY b.name`
  ).catch(() => []);
  return { companies: cos, banks };
}

function fmt2(n: number): string {
  return Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
