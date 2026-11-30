import Decimal from "decimal.js";
import { prisma } from "../../utils/database";
import { resolveUsdZwgWithSource } from "../UsdZwgRateResolver";

import { ACCOUNTING_ASK_SOURCES } from "../../config/accountingRateBasis";

// Payroll accepts the same ask-basis sources as Accounting (RBZ_ASK, MANUAL_ASK, ZIMRATE_ASK) so a published RBZ ask
// rate that Accounting already uses does not leave payroll with "no ask rate" (UAT-D-172 decision).
const ASK_RATE_SOURCES = ACCOUNTING_ASK_SOURCES;

export type PayrollUsdZigQuote = { rate: Decimal; effectiveDate: Date | null; source: string };

async function storedUsdZigAskRate(asOf: Date): Promise<Decimal | null> {
  return (await storedUsdZigAskQuote(asOf))?.rate ?? null;
}

async function storedUsdZigAskQuote(asOf: Date): Promise<PayrollUsdZigQuote | null> {
  const currencies = await prisma.currency.findMany({
    where: { isActive: true },
    select: { id: true, code: true },
  });
  const usd = currencies.find((currency) => currency.code.toUpperCase() === "USD");
  const zigIds = currencies
    .filter((currency) => ["ZIG", "ZWG"].includes(currency.code.toUpperCase()))
    .map((currency) => currency.id);
  if (!usd || zigIds.length === 0) return null;

  const rateFilter = {
    isActive: true,
    date: { lte: asOf },
    source: { in: ASK_RATE_SOURCES },
    // A zero or negative record must never become the payroll rate, nor hide the
    // last valid rate behind it (UAT PAY-FX-006).
    rate: { gt: 0 },
  };
  const direct = await prisma.exchangeRate.findFirst({
    where: { ...rateFilter, fromCurrencyId: usd.id, toCurrencyId: { in: zigIds } },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    select: { rate: true, date: true, source: true },
  });
  const directRate = new Decimal(direct?.rate?.toString() ?? "0");
  if (directRate.isFinite() && directRate.gt(0)) return { rate: directRate, effectiveDate: direct!.date, source: String(direct!.source) };

  const inverse = await prisma.exchangeRate.findFirst({
    where: { ...rateFilter, fromCurrencyId: { in: zigIds }, toCurrencyId: usd.id },
    orderBy: [{ date: "desc" }, { createdAt: "desc" }],
    select: { rate: true, date: true, source: true },
  });
  const inverseRate = new Decimal(inverse?.rate?.toString() ?? "0");
  if (inverseRate.isFinite() && inverseRate.gt(0)) return { rate: new Decimal(1).div(inverseRate), effectiveDate: inverse!.date, source: String(inverse!.source) };
  return null;
}

/** Strict period-end quote lookup. Historical payroll must never fall back to
 * a live quote or trust an unclassified rate already stored on its draft run. */
export async function resolveHistoricalPayrollUsdZigAskRate(asOf: Date): Promise<Decimal> {
  const stored = await storedUsdZigAskRate(asOf);
  if (stored) return stored;
  throw new Error(
    `No classified historical USD/ZiG ask rate exists on or before ${asOf.toISOString().slice(0, 10)}. ` +
      "The payroll run was not processed; record or authorize the period's ask rate first."
  );
}

/** USD per 1 ZIG is 1/rate when rate is ZIG per USD */
export async function resolvePayrollUsdZigRate(asOf?: Date): Promise<Decimal> {
  return (await resolvePayrollUsdZigQuote(asOf)).rate;
}

/**
 * The approved ask rate effective on `asOf` (a run's period end), with the date and source it
 * came from. Run creation, preview and processing all resolve through this, so the rate shown
 * in preview is the rate processing applies (UAT PAY-FX-008).
 */
export async function resolvePayrollUsdZigQuote(asOf?: Date): Promise<PayrollUsdZigQuote> {
  const effectiveDate = asOf ?? new Date();
  const stored = await storedUsdZigAskQuote(effectiveDate);
  if (stored) return stored;

  // The resolver returns the live provider ask quote only. If no explicitly
  // classified stored ask quote exists, use that quote; never substitute a mid
  // rate or a hard-coded rate for payroll calculations.
  const resolved = await resolveUsdZwgWithSource(prisma);
  const liveAsk =
    resolved?.source === "zimrate" && typeof resolved.row.ask === "number"
      ? new Decimal(resolved.row.ask)
      : null;
  if (liveAsk?.isFinite() && liveAsk.gt(0)) return { rate: liveAsk, effectiveDate: new Date(), source: "ZIMRATE_LIVE_ASK" };

  throw new Error("No active USD/ZiG ask rate is available for this payroll run. Record or fetch an ask rate before creating or refreshing the run.");
}

export function convertAmountBetweenCurrencies(
  amount: Decimal,
  fromCode: string,
  toCode: string,
  usdZigRate: Decimal
): Decimal {
  const from = String(fromCode || "USD").toUpperCase();
  const to = String(toCode || "USD").toUpperCase();
  if (from === to) return amount;
  if (from === "USD" && (to === "ZIG" || to === "ZWG")) {
    return amount.mul(usdZigRate);
  }
  if ((from === "ZIG" || from === "ZWG") && to === "USD") {
    return amount.div(usdZigRate);
  }
  return amount;
}
