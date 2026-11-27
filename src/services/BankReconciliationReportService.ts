// @ts-nocheck
/**
 * Bank reconciliation statement, the report an accountant signs:
 *
 *   Balance per bank statement
 *   + Deposits in transit      (book receipts not yet on the statement)
 *   - Outstanding payments     (book payments not yet on the statement)
 *   = Adjusted bank balance
 *
 *   Ledger balance before adjustments
 *   +/- Adjustments            (bank-only lines booked from the statement: charges, interest, unidentified deposits)
 *   = Adjusted ledger balance  (the bank account's general-ledger balance at the statement date)
 *
 *   Difference = adjusted bank balance - adjusted ledger balance (zero when reconciled)
 */
import { prisma } from "../utils/database";
import FiscalCalendarService from "./FiscalCalendarService";
import { BankReconciliationWorkbenchService as W } from "./BankReconciliationWorkbenchService";

const r2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: any) => (v == null ? 0 : Number(v.toString ? v.toString() : v) || 0);
const dayKey = (d: Date, tz: string) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
const fail = (message: string, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export class BankReconciliationReportService {
  static async report(sessionId: string) {
    const wb: any = await W.workbench(sessionId);
    const session = wb.session;
    const tz = await FiscalCalendarService.getFiscalTimezone();
    const stmtDay = new Date(session.statementDate).toISOString().slice(0, 10);
    const bank = await prisma.bank.findUnique({ where: { id: session.bankId }, select: { id: true, name: true, accountNumber: true, glAccountId: true, currency: { select: { code: true } }, glAccount: { select: { accountNo: true, accountName: true } } } });

    // book entries still outstanding at the statement date: posted, dated on/before it, and not cleared by this or an earlier reconciliation
    const sessions = await prisma.cashbookReconciliationSession.findMany({ where: { bankId: session.bankId, status: "FINALIZED" }, select: { id: true, statementDate: true } });
    const sessionDate = new Map(sessions.map((x) => [x.id, x.statementDate.toISOString().slice(0, 10)]));
    const ticked = new Set((wb.entries || []).filter((e: any) => e.ticked).map((e: any) => e.id));
    const end = new Date(new Date(session.statementDate).getTime() + 3 * 86400000);
    const posted = await prisma.cashbookEntry.findMany({ where: { bankId: session.bankId, status: "POSTED", NOT: { AND: [{ reference: { startsWith: "OB-" } }, { description: { startsWith: "Opening balances" } }] }, transactionDate: { lte: end } }, select: { id: true, type: true, amount: true, transactionDate: true, reference: true, description: true, isReconciled: true, cashbookReconciliationSessionId: true }, orderBy: { transactionDate: "asc" } });
    const outstanding = posted
      .map((e) => ({ ...e, day: dayKey(e.transactionDate, tz) }))
      .filter((e) => e.day <= stmtDay)
      .filter((e) => {
        if (ticked.has(e.id) && session.status === "DRAFT") return false;
        if (!e.isReconciled) return !(session.status === "FINALIZED" && e.cashbookReconciliationSessionId === session.id);
        if (e.cashbookReconciliationSessionId === session.id) return false;
        const d = e.cashbookReconciliationSessionId ? sessionDate.get(e.cashbookReconciliationSessionId) : null;
        return d ? d > stmtDay : false; // cleared by a later reconciliation: it was outstanding at this statement date
      })
      .map((e) => ({ id: e.id, date: e.day, reference: e.reference, description: e.description, amount: num(e.amount), type: e.type }));
    const deposits = outstanding.filter((e) => e.type === "RECEIPT");
    const payments = outstanding.filter((e) => e.type === "PAYMENT");
    const depositsTotal = r2(deposits.reduce((t, e) => t + e.amount, 0));
    const paymentsTotal = r2(payments.reduce((t, e) => t + e.amount, 0));

    // ledger balance of the bank account at the statement date. A void is the original marked VOID plus an audit-only VR-/REV- reversal,
    // so reversals are left out with the voided originals (as Accounting's statements do); counting them overstated the ledger by the voided amount (UAT-D-130).
    let ledger = 0;
    if (bank?.glAccountId) {
      // A cashbook void leaves the original journal POSTED and adds a POSTED VR- reversal, so both sides are counted (they net to
      // zero). A reversal whose original is no longer POSTED (journal-level void marks it VOID/REVERSED) is left out with it.
      const lines = await prisma.journalEntryLine.findMany({ where: { chartOfAccountId: bank.glAccountId, journalEntry: { status: "POSTED", transactionDate: { lte: end } } }, select: { debitAmount: true, creditAmount: true, journalEntry: { select: { transactionDate: true, referenceNumber: true } } } });
      const revRef = (ref: string | null | undefined) => (ref && /^(VR|REV)-/.test(ref) ? ref.replace(/^(VR|REV)-/, "") : null);
      const originalRefs = Array.from(new Set(lines.map((l) => revRef(l.journalEntry.referenceNumber)).filter(Boolean) as string[]));
      // (a cashbook void's VR- reference does not always carry the original's reference, so a reversal is kept unless its
      // original is found and is no longer POSTED)
      const notPostedOriginals = new Set(originalRefs.length ? (await prisma.journalEntry.findMany({ where: { referenceNumber: { in: originalRefs }, status: { not: "POSTED" } }, select: { referenceNumber: true } })).map((j) => j.referenceNumber) : []);
      ledger = r2(lines.filter((l) => dayKey(l.journalEntry.transactionDate, tz) <= stmtDay).filter((l) => { const o = revRef(l.journalEntry.referenceNumber); return !o || !notPostedOriginals.has(o); }).reduce((t, l) => t + num(l.debitAmount) - num(l.creditAmount), 0));
    }

    // adjustments: statement lines that had no book entry and were booked from the reconciliation
    const bookedRows: any[] = wb.statement
      ? await prisma.$queryRawUnsafe("SELECT m.item_id, m.cashbook_entry_id, m.gl_account_id FROM bank_statement_item_matches m JOIN bank_statement_items i ON i.id = m.item_id WHERE i.statementId = ? AND m.method = 'BOOKED'", wb.statement.id)
      : [];
    const accounts = bookedRows.length ? await prisma.chartOfAccounts.findMany({ where: { id: { in: bookedRows.map((b) => b.gl_account_id).filter(Boolean) } }, select: { id: true, accountNo: true, accountName: true } }) : [];
    const adjustments = (wb.items || []).filter((i: any) => bookedRows.some((b) => b.item_id === i.id)).map((i: any) => {
      const row = bookedRows.find((b) => b.item_id === i.id);
      const acct = accounts.find((a) => a.id === row.gl_account_id);
      const amount = i.credit > 0 ? i.credit : -i.debit;
      return { date: String(i.date).slice(0, 10), reference: i.reference, description: i.description, account: acct ? `${acct.accountNo} ${acct.accountName}` : null, amount: r2(amount), journal: amount >= 0 ? "Dr Bank / Cr Account" : "Dr Account / Cr Bank" };
    });
    const adjustmentsNet = r2(adjustments.reduce((t, a) => t + a.amount, 0));

    const statementBalance = num(session.statementEndBalance);
    const adjustedBank = r2(statementBalance + depositsTotal - paymentsTotal);
    const adjustedLedger = ledger;
    const difference = r2(adjustedBank - adjustedLedger);
    const unmatchedLines = (wb.items || []).filter((i: any) => !i.matched);
    return {
      bank: { id: bank?.id, name: bank?.name, accountNumber: bank?.accountNumber, currency: bank?.currency?.code || null, ledgerAccount: bank?.glAccount ? `${bank.glAccount.accountNo} ${bank.glAccount.accountName}` : null },
      session: { id: session.id, status: session.status, statementDate: stmtDay, reference: session.reference, preparedBy: session.preparedByName, signedOffBy: session.signedOffByName, signedOffAt: session.finishedAt },
      statement: wb.statement ? { fileName: wb.statement.fileName, openingBalance: wb.statement.openingBalance, closingBalance: wb.statement.closingBalance, totalDebits: wb.statement.totalDebits, totalCredits: wb.statement.totalCredits, lines: wb.items.length, matchedLines: wb.items.length - unmatchedLines.length, unmatchedLines: unmatchedLines.length } : null,
      bankSide: { statementBalance, depositsInTransit: { total: depositsTotal, items: deposits }, outstandingPayments: { total: paymentsTotal, items: payments }, adjustedBankBalance: adjustedBank },
      bookSide: { ledgerBalanceBeforeAdjustments: r2(adjustedLedger - adjustmentsNet), adjustments: { net: adjustmentsNet, items: adjustments }, adjustedLedgerBalance: adjustedLedger },
      difference,
      reconciled: Math.abs(difference) <= 0.01 && unmatchedLines.length === 0,
      matchedLines: (wb.items || []).filter((i: any) => i.matched).map((i: any) => ({ date: String(i.date).slice(0, 10), reference: i.reference, description: i.description, moneyOut: i.debit, moneyIn: i.credit, method: i.method, entries: i.entries.map((e: any) => e.reference || e.description) })),
      unmatchedLines: unmatchedLines.map((i: any) => ({ date: String(i.date).slice(0, 10), reference: i.reference, description: i.description, moneyOut: i.debit, moneyIn: i.credit })),
    };
  }

  /** The report as CSV (one line per figure, then the outstanding and adjustment details). */
  static async csv(sessionId: string): Promise<{ filename: string; body: string }> {
    const r: any = await this.report(sessionId);
    const q = (v: any) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const m = (n: number) => Number(n).toFixed(2);
    const out: string[][] = [
      ["Bank reconciliation statement"],
      ["Bank account", r.bank.name, r.bank.accountNumber, r.bank.currency],
      ["Statement date", r.session.statementDate],
      ["Status", r.session.status === "FINALIZED" ? "Signed off" : "In progress", r.session.signedOffBy || ""],
      [],
      ["Balance per bank statement", m(r.bankSide.statementBalance)],
      ["Add: deposits in transit", m(r.bankSide.depositsInTransit.total)],
      ["Less: outstanding payments", m(r.bankSide.outstandingPayments.total)],
      ["Adjusted bank balance", m(r.bankSide.adjustedBankBalance)],
      [],
      ["Ledger balance before adjustments", m(r.bookSide.ledgerBalanceBeforeAdjustments)],
      ["Adjustments booked from the statement", m(r.bookSide.adjustments.net)],
      ["Adjusted ledger balance", m(r.bookSide.adjustedLedgerBalance)],
      [],
      ["Difference", m(r.difference)],
      [],
      ["Deposits in transit"], ["Date", "Reference", "Description", "Amount"],
      ...r.bankSide.depositsInTransit.items.map((e) => [e.date, e.reference || "", e.description, m(e.amount)]),
      [],
      ["Outstanding payments"], ["Date", "Reference", "Description", "Amount"],
      ...r.bankSide.outstandingPayments.items.map((e) => [e.date, e.reference || "", e.description, m(e.amount)]),
      [],
      ["Adjustments booked from the statement"], ["Date", "Reference", "Description", "Account", "Amount"],
      ...r.bookSide.adjustments.items.map((a) => [a.date, a.reference || "", a.description, a.account || "", m(a.amount)]),
      [],
      ["Unmatched statement lines"], ["Date", "Reference", "Description", "Money out", "Money in"],
      ...r.unmatchedLines.map((l) => [l.date, l.reference || "", l.description, m(l.moneyOut), m(l.moneyIn)]),
    ];
    return { filename: `bank-reconciliation-${(r.bank.name || "bank").replace(/[^A-Za-z0-9]+/g, "-")}-${r.session.statementDate}.csv`, body: out.map((row) => row.map(q).join(",")).join("\r\n") };
  }
}
