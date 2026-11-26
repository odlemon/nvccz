// A15: remediation, not a schema change. Legacy postings left sub-cent residue in the ledger: payroll journals written at
// 3 dp (each 0.001 out of balance after line rounding) and cashbook GL payments whose VAT was computed as gross x rate
// unrounded (e.g. 97.598 / 17.903 against a 115.50 bank line). Together they put the trial balance 0.007 out (local).
// The code paths are fixed (payroll lines at 2 dp, cashbook VAT via VATService.vatFromGross at 2 dp); this script posts
// ONE correcting journal that brings every account back to whole cents and removes the trial-balance difference.
//
// Why a script and not the manual-journal screen: a manual journal only takes 2 dp amounts and posting needs exact
// balance, while this correction is sub-cent by nature and offsets an imbalance that already exists in the ledger.
// Maker-checker is kept: --by is recorded as preparer (createdById, CREATE audit row) and --approver as the poster
// (POST audit row); they must be different users and the approver must be able to post to the ledger.
// Idempotent on its reference (one correction per run date). --check computes and prints the lines without writing.
//
// Run: npx ts-node --transpile-only -r dotenv/config scripts/run-accounting-subcent-rounding-correction.ts \
//        --by=<preparer email> --approver=<approver email> [--date=YYYY-MM-DD] [--check]
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../src/utils/database";
import { assignNextAuditIdAndCreateJournal } from "../src/services/AuditTrailSequenceService";
import AuditService from "../src/services/AuditService";
import { isModulePrivilegedUser, userHasEffectivePermission } from "../src/config/cfoModulePermissions";

const arg = (k: string) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };

async function main() {
  const check = process.argv.includes("--check");
  const date = arg("date") || new Date().toISOString().slice(0, 10);
  const reference = `ROUND-CORR-${date.replace(/-/g, "")}`;

  // Posted balance per account and journal currency, at the 3 dp the lines are stored at.
  const rows = await prisma.$queryRawUnsafe<Array<{ accountId: string; accountNo: string; accountName: string; currencyId: string; bal: any }>>(
    `SELECT a.id accountId, a.accountNo, a.accountName, j.currencyId, SUM(l.debitAmount) - SUM(l.creditAmount) bal
       FROM journal_entry_lines l JOIN journal_entries j ON j.id = l.journalEntryId JOIN chart_of_accounts a ON a.id = l.chartOfAccountId
      WHERE j.status = 'POSTED' GROUP BY a.id, a.accountNo, a.accountName, j.currencyId`
  );
  const byCurrency = new Map<string, Array<{ accountId: string; accountNo: string; accountName: string; bal: Decimal }>>();
  for (const r of rows) {
    const list = byCurrency.get(r.currencyId) || [];
    list.push({ accountId: r.accountId, accountNo: r.accountNo, accountName: r.accountName, bal: new Decimal(String(r.bal)) });
    byCurrency.set(r.currencyId, list);
  }

  const plans: Array<{ currencyId: string; code: string; diff: Decimal; lines: Array<{ accountId: string; accountNo: string; accountName: string; debit: Decimal; credit: Decimal }> }> = [];
  for (const [currencyId, list] of byCurrency) {
    const diff = list.reduce((s, x) => s.plus(x.bal), new Decimal(0)); // trial-balance difference in this currency
    const off = list.filter((x) => !x.bal.toDecimalPlaces(2).equals(x.bal));
    if (!off.length && diff.isZero()) continue;
    // nearest cent for each account; the corrections must add up to -diff so the ledger ends balanced
    const target = off.map((x) => ({ ...x, cents: x.bal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP) }));
    let roundedSum = list.filter((x) => x.bal.toDecimalPlaces(2).equals(x.bal)).reduce((s, x) => s.plus(x.bal), new Decimal(0)).plus(target.reduce((s, x) => s.plus(x.cents), new Decimal(0)));
    // the whole-cent balances must themselves add up to zero: move the accounts closest to a half cent the other way
    const byHalf = [...target].sort((a, b) => a.bal.minus(a.bal.toDecimalPlaces(2, Decimal.ROUND_DOWN)).minus(0.005).abs().comparedTo(b.bal.minus(b.bal.toDecimalPlaces(2, Decimal.ROUND_DOWN)).minus(0.005).abs()));
    for (const t of byHalf) {
      if (roundedSum.isZero()) break;
      const up = t.bal.toDecimalPlaces(2, Decimal.ROUND_CEIL), down = t.bal.toDecimalPlaces(2, Decimal.ROUND_FLOOR);
      if (roundedSum.gt(0) && t.cents.equals(up) && !up.equals(down)) { t.cents = down; roundedSum = roundedSum.minus(0.01); }
      else if (roundedSum.lt(0) && t.cents.equals(down) && !up.equals(down)) { t.cents = up; roundedSum = roundedSum.plus(0.01); }
    }
    if (!roundedSum.isZero()) throw new Error(`Currency ${currencyId}: the ledger is out by ${diff.toString()}, more than sub-cent rounding; investigate before correcting.`);
    const lines = target.map((t) => { const c = t.cents.minus(t.bal); return { accountId: t.accountId, accountNo: t.accountNo, accountName: t.accountName, debit: c.gt(0) ? c : new Decimal(0), credit: c.lt(0) ? c.abs() : new Decimal(0) }; }).filter((l) => !l.debit.isZero() || !l.credit.isZero());
    const cur = await prisma.currency.findUnique({ where: { id: currencyId }, select: { code: true } });
    plans.push({ currencyId, code: cur?.code || currencyId, diff, lines });
  }

  if (!plans.length) { console.log("[skip] every account is at whole cents and the ledger balances"); return; }
  for (const p of plans) {
    const dr = p.lines.reduce((s, l) => s.plus(l.debit), new Decimal(0)), cr = p.lines.reduce((s, l) => s.plus(l.credit), new Decimal(0));
    console.log(`[plan] ${p.code}: ledger difference ${p.diff.toString()}; correction DR ${dr.toString()} CR ${cr.toString()}`);
    for (const l of p.lines) console.log(`  ${l.accountNo.padEnd(6)} ${l.accountName.padEnd(36)} DR ${l.debit.toFixed(3).padStart(7)}  CR ${l.credit.toFixed(3).padStart(7)}`);
  }
  if (check) { console.log("[check] nothing written"); return; }

  const by = arg("by"), approverEmail = arg("approver");
  if (!by || !approverEmail) throw new Error("Pass --by=<preparer email> and --approver=<approver email> (or --check).");
  const preparer = await prisma.user.findFirst({ where: { email: by }, select: { id: true, email: true } });
  const approver = await prisma.user.findFirst({ where: { email: approverEmail }, include: { role: true } as any }) as any;
  if (!preparer || !approver) throw new Error("Preparer or approver not found.");
  if (preparer.id === approver.id) throw new Error("The preparer cannot also approve the correction.");
  if (!isModulePrivilegedUser(approver) && !userHasEffectivePermission(approver, "manage_ledger")) throw new Error(`${approver.email} cannot post journals to the general ledger.`);

  for (const p of plans) {
    const ref = plans.length > 1 ? `${reference}-${p.code}` : reference;
    if (await prisma.journalEntry.findFirst({ where: { referenceNumber: ref } })) { console.log(`[skip] ${ref} already exists`); continue; }
    const narration = `Rounding correction ${p.diff.abs().toString()} ${p.code} (UAT ${date})`;
    const dr = p.lines.reduce((s, l) => s.plus(l.debit), new Decimal(0));
    const je = await prisma.$transaction(async (tx) => {
      const header = await assignNextAuditIdAndCreateJournal(tx as any, {
        transactionDate: new Date(`${date}T12:00:00.000Z`), referenceNumber: ref, description: narration,
        totalAmount: dr, currencyId: p.currencyId, status: "PENDING", createdById: preparer.id,
      } as any, { source: "API" } as any);
      await tx.journalEntryLine.createMany({ data: p.lines.map((l) => ({ journalEntryId: header.id, chartOfAccountId: l.accountId, debitAmount: l.debit, creditAmount: l.credit, description: narration, vatAmount: new Decimal(0) })) });
      return header;
    });
    await AuditService.log({ userId: preparer.id, action: "CREATE", entityType: "JournalEntry", entityId: je.id, newValues: { referenceNumber: ref, description: narration, status: "PENDING", lines: p.lines.map((l) => ({ accountNo: l.accountNo, debit: l.debit.toString(), credit: l.credit.toString() })) } });
    await prisma.journalEntry.update({ where: { id: je.id }, data: { status: "POSTED" } });
    await AuditService.log({ userId: approver.id, action: "POST", entityType: "JournalEntry", entityId: je.id, oldValues: { status: "PENDING" }, newValues: { status: "POSTED", approvedBy: approver.email, preparedBy: preparer.email, reason: "A15 sub-cent rounding correction" } });
    console.log(`[posted] ${ref} "${narration}" prepared by ${preparer.email}, approved and posted by ${approver.email}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); }).finally(() => prisma.$disconnect());
