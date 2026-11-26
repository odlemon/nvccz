/**
 * Negative cash balances are allowed but warned about (decision 2026-11-26): a payment or transfer that takes a bank / cash
 * account below zero is accepted, and the response carries `warnings: [{ code: "OVERDRAFT", ... }]` naming the account and
 * by how much it is overdrawn. Balance = posted cashbook receipts - posted payments on that bank (the Cashbook position).
 */
import { prisma } from "./database";

export type OverdraftWarning = {
  code: "OVERDRAFT";
  bankId: string;
  bankName: string;
  currency: string | null;
  balanceBefore: number;
  amount: number;
  balanceAfter: number;
  overdrawnBy: number;
  message: string;
};

const r2 = (x: number) => Math.round(x * 100) / 100;

export async function cashbookOverdraftWarning(bankId: string, amount: number): Promise<OverdraftWarning | null> {
  if (!bankId || !(Number(amount) > 0)) return null;
  const bank = await prisma.bank.findUnique({ where: { id: bankId }, select: { id: true, name: true, currency: { select: { code: true } } } });
  if (!bank) return null;
  const byType = await prisma.cashbookEntry.groupBy({ by: ["type"], where: { bankId, status: "POSTED" }, _sum: { amount: true } });
  const sum = (t: string) => Number(byType.find((g: any) => g.type === t)?._sum?.amount ?? 0);
  const before = r2(sum("RECEIPT") - sum("PAYMENT"));
  const after = r2(before - Number(amount));
  if (after >= 0) return null;
  const overdrawnBy = r2(-after);
  const cur = bank.currency?.code || null;
  const fmt = (n: number) => `${cur ? cur + " " : ""}${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return {
    code: "OVERDRAFT", bankId, bankName: bank.name, currency: cur, balanceBefore: before, amount: r2(Number(amount)), balanceAfter: after, overdrawnBy,
    message: `This will overdraw ${bank.name} by ${fmt(overdrawnBy)}`,
  };
}

/** Adds `warnings` to a success payload without changing its shape otherwise. */
export function withWarnings<T>(payload: T, warning: OverdraftWarning | null): T {
  if (!warning || !payload || typeof payload !== "object") return payload;
  const p: any = payload;
  p.warnings = [...(Array.isArray(p.warnings) ? p.warnings : []), warning];
  return payload;
}
