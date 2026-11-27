import { Prisma, type ShortTermInvestmentApyRate } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { randomBytes } from "crypto";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { classifyAuditEvent } from "./audit/auditEventTypes";
import {
  assignNextAuditIdAndCreateJournal,
  createJournalEntryWithAuditSequence,
  reserveAuditSequencesInTx,
  resolveDefaultForecastEntityId,
  type PrismaLike,
} from "./AuditTrailSequenceService";
import { JournalEntryService } from "./JournalEntryService";
import { MultiCurrencyService } from "./MultiCurrencyService";
import {
  ShortTermInvestmentAccrualCalculator,
  stiPostedDailyAccrual,
  stiRound2,
  type StiCompoundingMethod,
  type StiDayCountConvention,
} from "./ShortTermInvestmentAccrualCalculator";
import { logger } from "../utils/logger";
import { normalizeApyInputToDecimal } from "../utils/stiApyInput";
import PeriodLockService from "./PeriodLockService";

const SETTINGS_ID = "default";

/** True when Prisma reports duplicate (instrument_id, accrual_date) on STI accrual insert. */
function isStiAccrualDateUniqueConflict(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const err = e as { code?: string; meta?: { target?: string | string[]; modelName?: string } };
  if (err.code !== "P2002") return false;
  const raw = err.meta?.target;
  const t = Array.isArray(raw) ? raw.join(" ") : String(raw ?? "");
  if (t.includes("instrument_id_accrual_date") || t.includes("short_term_investment_accruals")) {
    return true;
  }
  if (err.meta?.modelName === "ShortTermInvestmentAccrual") return true;
  return false;
}

export type StiPostingMode = "DRAFT" | "APPROVED";

export function accrualDateFromIso(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

export function addOneCalendarDayIso(iso: string): string {
  const [y, mo, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  dt.setUTCDate(dt.getUTCDate() + 1);
  return dt.toISOString().slice(0, 10);
}

export function compareIsoDate(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** YYYY-MM-DD in IANA time zone (e.g. fiscal "today"). */
export function formatYyyyMmDdInTimeZone(d: Date, ianaTimeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: ianaTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

async function getOrCreateSettingsRow(): Promise<{
  postingMode: string;
  fiscalTimezone: string | null;
}> {
  const row = await prisma.shortTermInvestmentSettings.upsert({
    where: { id: SETTINGS_ID },
    create: {
      id: SETTINGS_ID,
      postingMode: "DRAFT",
    },
    update: {},
  });
  return row;
}

export async function resolveStiFiscalIanaTimezone(): Promise<string> {
  const settings = await prisma.shortTermInvestmentSettings.findUnique({
    where: { id: SETTINGS_ID },
  });
  if (settings?.fiscalTimezone?.trim()) {
    return settings.fiscalTimezone.trim();
  }
  const cp = await prisma.companyProfile.findFirst({
    select: { fiscalTimezone: true },
  });
  if (cp?.fiscalTimezone?.trim()) {
    return cp.fiscalTimezone.trim();
  }
  const env = process.env.FISCAL_TIMEZONE?.trim();
  if (env) return env;
  // The organisation keeps its books in Zimbabwe: with no tenant time zone configured, the fiscal day (and the 23:59
  // accrual run, AccountingJobService) follows Harare time, not the server's UTC (SRD UAT 8.4).
  return "Africa/Harare";
}

export class ShortTermInvestmentService {
  static async getSettings() {
    await getOrCreateSettingsRow();
    return prisma.shortTermInvestmentSettings.findUnique({
      where: { id: SETTINGS_ID },
    });
  }

  static async updateSettings(params: {
    postingMode?: StiPostingMode;
    fiscalTimezone?: string | null;
    userId: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }) {
    const before = await getOrCreateSettingsRow();
    const data: Prisma.ShortTermInvestmentSettingsUpdateInput = {};
    if (params.postingMode != null) {
      if (params.postingMode !== "DRAFT" && params.postingMode !== "APPROVED") {
        throw new Error("postingMode must be DRAFT or APPROVED");
      }
      data.postingMode = params.postingMode;
    }
    if (params.fiscalTimezone !== undefined) {
      data.fiscalTimezone = params.fiscalTimezone;
    }
    const updated = await prisma.shortTermInvestmentSettings.update({
      where: { id: SETTINGS_ID },
      data,
    });
    await AuditService.log({
      userId: params.userId,
      action: "UPDATE",
      entityType: "ShortTermInvestmentSettings",
      entityId: SETTINGS_ID,
      oldValues: before,
      newValues: updated,
      ipAddress: params.ipAddress ?? undefined,
      userAgent: params.userAgent ?? undefined,
    });
    return updated;
  }

  static async pickApyForDate(instrumentId: string, accrualIso: string) {
    const accrualDay = accrualDateFromIso(accrualIso);
    return prisma.shortTermInvestmentApyRate.findFirst({
      where: {
        instrumentId,
        effectiveFrom: { lte: accrualDay },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: accrualDay } }],
      },
      orderBy: { effectiveFrom: "desc" },
    });
  }

  /** If no effective row matches effectiveTo window, fall back to latest effective_from <= day. */
  static async pickApyForDateLoose(instrumentId: string, accrualIso: string) {
    const accrualDay = accrualDateFromIso(accrualIso);
    const row = await prisma.shortTermInvestmentApyRate.findFirst({
      where: { instrumentId, effectiveFrom: { lte: accrualDay } },
      orderBy: { effectiveFrom: "desc" },
    });
    return row;
  }

  /** In-memory APY row pick matching `pickApyForDate` then `pickApyForDateLoose`. */
  private static pickApyForIsoFromRates(rates: ShortTermInvestmentApyRate[], accrualIso: string) {
    const accrualDay = accrualDateFromIso(accrualIso);
    let best: ShortTermInvestmentApyRate | null = null;
    for (const r of rates) {
      if (r.effectiveFrom > accrualDay) continue;
      const toOk = r.effectiveTo == null || r.effectiveTo >= accrualDay;
      if (!toOk) continue;
      if (!best || r.effectiveFrom > best.effectiveFrom) best = r;
    }
    if (best) return best;
    for (const r of rates) {
      if (r.effectiveFrom <= accrualDay) {
        if (!best || r.effectiveFrom > best.effectiveFrom) best = r;
      }
    }
    return best;
  }

  private static jeReferenceForAccrual(instrumentId: string, iso: string): string {
    const suffix = randomBytes(3).toString("hex").toUpperCase();
    return `STI-${instrumentId.slice(0, 8)}-${iso.replace(/-/g, "")}-${suffix}`;
  }

  private static headerAmountFromLines(debitTotal: Decimal): Decimal {
    return new Decimal(debitTotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
  }

  static async createAccrualJournalInTx(
    tx: Prisma.TransactionClient,
    args: {
      instrument: {
        id: string;
        name: string;
        currencyId: string;
        accruedInterestGlAccountId: string;
        interestIncomeGlAccountId: string;
        negativeYieldExpenseGlAccountId: string;
      };
      accrualIso: string;
      amount: Decimal;
      postingMode: StiPostingMode;
      actorId: string;
      descriptionExtra?: string;
      /** When bulk-reserved (e.g. catch-up), avoids per-JE sequence round-trips. */
      auditTrailSequenceNumber?: number;
    }
  ) {
    // `amount` is already the 2dp posted amount (see stiPostedDailyAccrual); round defensively.
    const absAmt = stiRound2(args.amount.abs());
    if (absAmt.equals(0)) {
      return { journalEntry: null as null };
    }

    const lines: Array<{
      chartOfAccountId: string;
      debit: Decimal;
      credit: Decimal;
      description: string;
    }> = [];

    if (args.amount.gte(0)) {
      lines.push({
        chartOfAccountId: args.instrument.accruedInterestGlAccountId,
        debit: absAmt,
        credit: new Decimal(0),
        description: `Accrued interest ${args.instrument.name} ${args.accrualIso}`,
      });
      lines.push({
        chartOfAccountId: args.instrument.interestIncomeGlAccountId,
        debit: new Decimal(0),
        credit: absAmt,
        description: `Interest income ${args.instrument.name} ${args.accrualIso}`,
      });
    } else {
      lines.push({
        chartOfAccountId: args.instrument.negativeYieldExpenseGlAccountId,
        debit: absAmt,
        credit: new Decimal(0),
        description: `Negative yield expense ${args.instrument.name} ${args.accrualIso}`,
      });
      lines.push({
        chartOfAccountId: args.instrument.accruedInterestGlAccountId,
        debit: new Decimal(0),
        credit: absAmt,
        description: `Accrued interest (reduction) ${args.instrument.name} ${args.accrualIso}`,
      });
    }

    const debitTotal = lines.reduce((s, l) => s.plus(l.debit), new Decimal(0));

    const status = args.postingMode === "APPROVED" ? "POSTED" : "PENDING";
    const jePayload = {
      transactionDate: accrualDateFromIso(args.accrualIso),
      referenceNumber: this.jeReferenceForAccrual(args.instrument.id, args.accrualIso),
      description: `Short-term investment accrual — ${args.instrument.name} (${args.accrualIso})${args.descriptionExtra ?? ""}`,
      totalAmount: this.headerAmountFromLines(debitTotal),
      currencyId: args.instrument.currencyId,
      status,
      createdById: args.actorId,
    };

    await PeriodLockService.assertModuleDateOpen({
      moduleCode: "GL",
      accountingDate: jePayload.transactionDate,
      userId: args.actorId,
      source: "JOB",
      actionType: "STI_ACCRUAL_JE",
    });

    const je =
      args.auditTrailSequenceNumber != null
        ? await tx.journalEntry.create({
            data: {
              ...jePayload,
              auditTrailSequenceNumber: args.auditTrailSequenceNumber,
              forecastEntityId: await resolveDefaultForecastEntityId(tx as PrismaLike),
            },
          })
        : await assignNextAuditIdAndCreateJournal(tx, jePayload);

    for (const line of lines) {
      await tx.journalEntryLine.create({
        data: {
          journalEntryId: je.id,
          chartOfAccountId: line.chartOfAccountId,
          debitAmount: line.debit,
          creditAmount: line.credit,
          description: line.description,
        },
      });
    }

    return { journalEntry: je };
  }

  static async maybeFillFunctionalReporting(params: {
    instrumentCurrencyId: string;
    functionalCurrencyId: string | null | undefined;
    amountInstrument: Decimal;
    accrualIso: string;
  }): Promise<{
    reportingAmountFunctional: Decimal | null;
    functionalCurrencyId: string | null;
    fxRateUsed: Decimal | null;
  }> {
    const fc = params.functionalCurrencyId;
    if (!fc || fc === params.instrumentCurrencyId) {
      return { reportingAmountFunctional: null, functionalCurrencyId: null, fxRateUsed: null };
    }
    try {
      const conv = await MultiCurrencyService.convertCurrency({
        amount: params.amountInstrument.toNumber(),
        fromCurrencyId: params.instrumentCurrencyId,
        toCurrencyId: fc,
        date: accrualDateFromIso(params.accrualIso),
      });
      return {
        reportingAmountFunctional: new Decimal(conv.convertedAmount),
        functionalCurrencyId: fc,
        fxRateUsed: new Decimal(conv.exchangeRate),
      };
    } catch {
      return { reportingAmountFunctional: null, functionalCurrencyId: fc, fxRateUsed: null };
    }
  }

  /**
   * Core accrual for one instrument and fiscal calendar day (YYYY-MM-DD).
   * Idempotent via unique (instrumentId, accrualDate).
   */
  static async accrueOneCalendarDay(params: {
    instrumentId: string;
    accrualIso: string;
    actorId: string;
    postingModeOverride?: StiPostingMode;
  }): Promise<{
    outcome: "created" | "skipped" | "duplicate";
    reason?: string;
    accrualId?: string;
    journalEntryId?: string | null;
  }> {
    const settings = await getOrCreateSettingsRow();
    const postingMode = params.postingModeOverride ?? (settings.postingMode as StiPostingMode);

    const instrument = await prisma.shortTermInvestmentInstrument.findUnique({
      where: { id: params.instrumentId },
    });
    if (!instrument || instrument.status !== "ACTIVE") {
      return { outcome: "skipped", reason: "not_active_or_missing" };
    }

    if (compareIsoDate(params.accrualIso, instrument.startDate.toISOString().slice(0, 10)) < 0) {
      return { outcome: "skipped", reason: "before_start" };
    }
    if (
      instrument.maturityDate &&
      compareIsoDate(params.accrualIso, instrument.maturityDate.toISOString().slice(0, 10)) > 0
    ) {
      return { outcome: "skipped", reason: "after_maturity" };
    }

    const existing = await prisma.shortTermInvestmentAccrual.findUnique({
      where: {
        instrumentId_accrualDate: {
          instrumentId: params.instrumentId,
          accrualDate: accrualDateFromIso(params.accrualIso),
        },
      },
    });
    if (existing) {
      return { outcome: "duplicate", accrualId: existing.id, journalEntryId: existing.journalEntryId };
    }

    const rate =
      (await this.pickApyForDate(params.instrumentId, params.accrualIso)) ??
      (await this.pickApyForDateLoose(params.instrumentId, params.accrualIso));
    if (!rate) {
      return { outcome: "skipped", reason: "no_apy_rate" };
    }

    const lastAccrual = await prisma.shortTermInvestmentAccrual.findFirst({
      where: { instrumentId: params.instrumentId },
      orderBy: { accrualDate: "desc" },
    });
    const accruedBefore = lastAccrual
      ? new Decimal(lastAccrual.runningAccruedBalance.toString())
      : new Decimal(0);

    const { dailyAmount } = ShortTermInvestmentAccrualCalculator.computeOneDay({
      compoundingMethod: instrument.compoundingMethod as StiCompoundingMethod,
      dayCount: instrument.dayCountConvention as StiDayCountConvention,
      apy: rate.apy,
      principal: instrument.principal,
      accruedInterestBefore: accruedBefore,
      accrualDateIso: params.accrualIso,
    });

    const exact = dailyAmount.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
    const newRun = accruedBefore.plus(exact);
    // Posted (2dp) amount: round2(cumulative now) - round2(cumulative before); no per-day drift.
    const rounded = stiPostedDailyAccrual(accruedBefore, newRun);

    const rep = await this.maybeFillFunctionalReporting({
      instrumentCurrencyId: instrument.currencyId,
      functionalCurrencyId: instrument.functionalCurrencyId,
      amountInstrument: rounded,
      accrualIso: params.accrualIso,
    });

    const capitalErosion = new Decimal(rate.apy.toString()).isNegative();
    if (capitalErosion !== instrument.capitalErosion) {
      await prisma.shortTermInvestmentInstrument.update({
        where: { id: instrument.id },
        data: { capitalErosion },
      });
    }

    if (!instrument.dayCountLocked) {
      await prisma.shortTermInvestmentInstrument.update({
        where: { id: instrument.id },
        data: { dayCountLocked: true },
      });
    }

    try {
      return await prisma.$transaction(
        async (tx) => {
        if (rounded.isZero()) {
          const row = await tx.shortTermInvestmentAccrual.create({
            data: {
              instrumentId: instrument.id,
              accrualDate: accrualDateFromIso(params.accrualIso),
              amountInstrumentCcy: new Decimal(0),
              runningAccruedBalance: newRun,
              apyRateId: rate.id,
              status: "POSTED",
              reportingAmountFunctional: rep.reportingAmountFunctional,
              functionalCurrencyId: rep.functionalCurrencyId,
              fxRateUsed: rep.fxRateUsed,
            },
          });
          return {
            outcome: "created" as const,
            accrualId: row.id,
            journalEntryId: null,
          };
        }

        const { journalEntry } = await ShortTermInvestmentService.createAccrualJournalInTx(tx, {
          instrument: {
            id: instrument.id,
            name: instrument.name,
            currencyId: instrument.currencyId,
            accruedInterestGlAccountId: instrument.accruedInterestGlAccountId,
            interestIncomeGlAccountId: instrument.interestIncomeGlAccountId,
            negativeYieldExpenseGlAccountId: instrument.negativeYieldExpenseGlAccountId,
          },
          accrualIso: params.accrualIso,
          amount: rounded,
          postingMode,
          actorId: params.actorId,
        });

        if (!journalEntry) {
          throw new Error("Expected journal entry for non-zero accrual");
        }

        const jeStatus = journalEntry.status;
        const row = await tx.shortTermInvestmentAccrual.create({
          data: {
            instrumentId: instrument.id,
            accrualDate: accrualDateFromIso(params.accrualIso),
            amountInstrumentCcy: rounded,
            runningAccruedBalance: newRun,
            apyRateId: rate.id,
            journalEntryId: journalEntry.id,
            status: jeStatus === "POSTED" ? "POSTED" : "PENDING_POST",
            reportingAmountFunctional: rep.reportingAmountFunctional,
            functionalCurrencyId: rep.functionalCurrencyId,
            fxRateUsed: rep.fxRateUsed,
          },
        });

        await AuditService.log({
          userId: params.actorId,
          action: "CREATE",
          entityType: "ShortTermInvestmentAccrual",
          entityId: row.id,
          newValues: {
            id: row.id,
            instrumentId: row.instrumentId,
            accrualDate: row.accrualDate,
            amountInstrumentCcy: row.amountInstrumentCcy.toString(),
            journalEntryId: row.journalEntryId,
          },
        });

        return {
          outcome: "created" as const,
          accrualId: row.id,
          journalEntryId: journalEntry.id,
        };
        },
        {
          maxWait: 60_000,
          timeout: 120_000,
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        }
      );
    } catch (e: any) {
      if (isStiAccrualDateUniqueConflict(e)) {
        const existingAfterConflict = await prisma.shortTermInvestmentAccrual.findUnique({
          where: {
            instrumentId_accrualDate: {
              instrumentId: params.instrumentId,
              accrualDate: accrualDateFromIso(params.accrualIso),
            },
          },
        });
        if (existingAfterConflict) {
          return {
            outcome: "duplicate" as const,
            accrualId: existingAfterConflict.id,
            journalEntryId: existingAfterConflict.journalEntryId,
          };
        }
      }
      throw e;
    }
  }

  /**
   * Runs the STI accrual catch-up pass at most once per cooldown (when set), keyed by
   * `lastAccrualWatermark`. On each run, fills missing days through fiscal "today" (login backfill).
   * Swallows DB/module errors (e.g. STI tables not migrated) so callers never fail.
   */
  static async maybeRunDailyAccrualAfterLogin(actorId: string): Promise<void> {
    const cooldownMsRaw = Number(process.env.STI_LOGIN_ACCRUAL_COOLDOWN_MS);
    // Default: run STI check on every login. Cooldown applies only when explicitly configured.
    const cooldownMs = Number.isFinite(cooldownMsRaw) && cooldownMsRaw > 0 ? cooldownMsRaw : 0;

    try {
      logger.info("STI login accrual check started", { actorId, cooldownMs });
      const existing = await prisma.shortTermInvestmentSettings.findUnique({
        where: { id: SETTINGS_ID },
        select: { lastAccrualWatermark: true },
      });
      const last = existing?.lastAccrualWatermark;
      if (last != null) {
        const elapsed = Date.now() - last.getTime();
        if (elapsed < cooldownMs) {
          logger.info("STI login accrual skipped by cooldown", {
            actorId,
            cooldownMs,
            elapsedMs: elapsed,
            lastAccrualWatermark: last.toISOString(),
          });
          return;
        }
      }

      await getOrCreateSettingsRow();
      const result = await this.runDailyAccrualJob({ actorId });
      logger.info("STI login accrual run completed", {
        actorId,
        fiscalDate: result.fiscalDate,
        processed: result.processed,
        duplicates: result.duplicates,
        skipped: result.skipped,
        errors: result.errors.length,
      });
    } catch (e: any) {
      logger.warn("Short-term investment login accrual skipped", {
        message: e?.message ?? String(e),
        code: e?.code,
        actorId,
      });
    }
  }

  static async runDailyAccrualJob(params: {
    asOfIso?: string;
    actorId: string;
  }): Promise<{
    fiscalDate: string;
    processed: number;
    skipped: number;
    duplicates: number;
    errors: string[];
  }> {
    const tz = await resolveStiFiscalIanaTimezone();
    const fiscalToday =
      params.asOfIso?.trim() ||
      formatYyyyMmDdInTimeZone(new Date(), tz);
    const active = await prisma.shortTermInvestmentInstrument.findMany({
      where: { status: "ACTIVE" },
      select: { id: true },
    });

    const errors: string[] = [];
    let processed = 0;
    let skipped = 0;
    let duplicates = 0;

    for (const row of active) {
      try {
        // Login-triggered run: backfill every missing calendar day from (last accrual + 1) or
        // instrument start through fiscal "today" — same as POST .../catch-up but automatic on login.
        const catchUpRows = await this.catchUpAccruals({
          instrumentId: row.id,
          throughIso: fiscalToday,
          actorId: params.actorId,
        });
        let created = 0;
        let dup = 0;
        let skip = 0;
        for (const c of catchUpRows) {
          if (c.outcome === "created") {
            created += 1;
            processed += 1;
          } else if (c.outcome === "duplicate") {
            dup += 1;
            duplicates += 1;
          } else {
            skip += 1;
            skipped += 1;
          }
        }
        logger.info("STI accrual instrument catch-up finished", {
          instrumentId: row.id,
          throughIso: fiscalToday,
          dayResults: catchUpRows.length,
          created,
          duplicate: dup,
          skipped: skip,
        });
      } catch (e: any) {
        errors.push(`${row.id}: ${e?.message ?? e}`);
        logger.error("STI accrual instrument failed", {
          instrumentId: row.id,
          fiscalDate: fiscalToday,
          message: e?.message ?? String(e),
          code: e?.code,
        });
      }
    }

    // Persist wall-clock completion time for login throttle (see `maybeRunDailyAccrualAfterLogin`).
    await prisma.shortTermInvestmentSettings.update({
      where: { id: SETTINGS_ID },
      data: { lastAccrualWatermark: new Date() },
    });

    logger.info("STI daily accrual job finished", {
      actorId: params.actorId,
      fiscalDate: fiscalToday,
      activeInstrumentCount: active.length,
      processed,
      duplicates,
      skipped,
      errors: errors.length,
    });

    return { fiscalDate: fiscalToday, processed, skipped, duplicates, errors };
  }

  static async catchUpAccruals(params: {
    instrumentId: string;
    throughIso: string;
    actorId: string;
  }) {
    const instrument = await prisma.shortTermInvestmentInstrument.findUnique({
      where: { id: params.instrumentId },
    });
    if (!instrument) throw new Error("Instrument not found");
    if (instrument.status !== "ACTIVE") throw new Error("Instrument is not ACTIVE");

    const settings = await getOrCreateSettingsRow();
    const postingMode = settings.postingMode as StiPostingMode;

    const start = instrument.startDate.toISOString().slice(0, 10);
    const end = params.throughIso;
    // interest is earned day by day: never for a day that has not happened yet (tenant time)
    const fiscalToday = formatYyyyMmDdInTimeZone(new Date(), await resolveStiFiscalIanaTimezone());
    if (compareIsoDate(end, fiscalToday) > 0) {
      throw new Error(`Interest can only be accrued up to today (${fiscalToday}); ${end} has not happened yet.`);
    }

    const [apyRates, lastAccrualFull] = await Promise.all([
      prisma.shortTermInvestmentApyRate.findMany({
        where: { instrumentId: params.instrumentId },
        orderBy: { effectiveFrom: "asc" },
      }),
      prisma.shortTermInvestmentAccrual.findFirst({
        where: { instrumentId: params.instrumentId },
        orderBy: { accrualDate: "desc" },
      }),
    ]);

    const d = lastAccrualFull?.accrualDate.toISOString().slice(0, 10) ?? null;
    const firstDay = d ? addOneCalendarDayIso(d) : start;
    const results: Array<{ day: string; outcome: string }> = [];
    if (compareIsoDate(firstDay, end) > 0) {
      return results;
    }

    const firstDayDate = accrualDateFromIso(firstDay);
    const endDate = accrualDateFromIso(end);

    await PeriodLockService.assertGlDateRangeOpenForAccruals(
      firstDayDate,
      endDate,
      params.actorId,
      "STI_CATCH_UP"
    );

    const existingRows = await prisma.shortTermInvestmentAccrual.findMany({
      where: {
        instrumentId: params.instrumentId,
        accrualDate: { gte: firstDayDate, lte: endDate },
      },
      select: { accrualDate: true, runningAccruedBalance: true },
    });
    const existingByIso = new Map<string, string>();
    for (const row of existingRows) {
      existingByIso.set(row.accrualDate.toISOString().slice(0, 10), row.runningAccruedBalance.toString());
    }

    const maturityIso = instrument.maturityDate ? instrument.maturityDate.toISOString().slice(0, 10) : null;
    const instrumentCurrencyId = instrument.currencyId;
    const functionalCurrencyId = instrument.functionalCurrencyId;

    type FxRep = Awaited<ReturnType<typeof ShortTermInvestmentService.maybeFillFunctionalReporting>>;
    const fxCache = new Map<string, FxRep>();

    async function fxFor(iso: string, amountInstrument: Decimal): Promise<FxRep> {
      const key = `${iso}:${amountInstrument.toFixed(6)}`;
      const hit = fxCache.get(key);
      if (hit) return hit;
      const rep = await ShortTermInvestmentService.maybeFillFunctionalReporting({
        instrumentCurrencyId,
        functionalCurrencyId,
        amountInstrument,
        accrualIso: iso,
      });
      fxCache.set(key, rep);
      return rep;
    }

    type WorkAccrual =
      | {
          kind: "zero";
          iso: string;
          newRun: Decimal;
          rateId: string;
          rep: FxRep;
        }
      | {
          kind: "je";
          iso: string;
          rounded: Decimal;
          newRun: Decimal;
          rateId: string;
          rep: FxRep;
        };

    const workAccruals: WorkAccrual[] = [];
    let accruedBefore = lastAccrualFull
      ? new Decimal(lastAccrualFull.runningAccruedBalance.toString())
      : new Decimal(0);
    let lastCapitalErosion = instrument.capitalErosion;

    for (
      let cursor = firstDay;
      compareIsoDate(cursor, end) <= 0;
      cursor = addOneCalendarDayIso(cursor)
    ) {
      if (compareIsoDate(cursor, start) < 0) {
        results.push({ day: cursor, outcome: "skipped" });
        break;
      }
      if (maturityIso && compareIsoDate(cursor, maturityIso) > 0) {
        results.push({ day: cursor, outcome: "skipped" });
        break;
      }

      const existingBal = existingByIso.get(cursor);
      if (existingBal !== undefined) {
        results.push({ day: cursor, outcome: "duplicate" });
        accruedBefore = new Decimal(existingBal);
        continue;
      }

      const rate = ShortTermInvestmentService.pickApyForIsoFromRates(apyRates, cursor);
      if (!rate) {
        results.push({ day: cursor, outcome: "skipped" });
        continue;
      }

      const { dailyAmount } = ShortTermInvestmentAccrualCalculator.computeOneDay({
        compoundingMethod: instrument.compoundingMethod as StiCompoundingMethod,
        dayCount: instrument.dayCountConvention as StiDayCountConvention,
        apy: rate.apy,
        principal: instrument.principal,
        accruedInterestBefore: accruedBefore,
        accrualDateIso: cursor,
      });

      const exact = dailyAmount.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
      const newRun = accruedBefore.plus(exact);
      // Posted (2dp) amount: round2(cumulative now) - round2(cumulative before); no per-day drift.
      const rounded = stiPostedDailyAccrual(accruedBefore, newRun);
      const rep = await fxFor(cursor, rounded);

      lastCapitalErosion = new Decimal(rate.apy.toString()).isNegative();

      if (rounded.isZero()) {
        workAccruals.push({ kind: "zero", iso: cursor, newRun, rateId: rate.id, rep });
      } else {
        workAccruals.push({
          kind: "je",
          iso: cursor,
          rounded,
          newRun,
          rateId: rate.id,
          rep,
        });
      }
      results.push({ day: cursor, outcome: "created" });
      accruedBefore = newRun;
    }

    if (workAccruals.length === 0) {
      return results;
    }

    const jeCount = workAccruals.filter((w) => w.kind === "je").length;

    const instrumentPayload: Prisma.ShortTermInvestmentInstrumentUpdateInput = {};
    if (lastCapitalErosion !== instrument.capitalErosion) {
      instrumentPayload.capitalErosion = lastCapitalErosion;
    }
    if (!instrument.dayCountLocked) {
      instrumentPayload.dayCountLocked = true;
    }

    await prisma.$transaction(
      async (tx) => {
        let nextAudit: number | null = null;
        if (jeCount > 0) {
          nextAudit = await reserveAuditSequencesInTx(tx, jeCount);
        }

        for (const w of workAccruals) {
          if (w.kind === "zero") {
            await tx.shortTermInvestmentAccrual.create({
              data: {
                instrumentId: instrument.id,
                accrualDate: accrualDateFromIso(w.iso),
                amountInstrumentCcy: new Decimal(0),
                runningAccruedBalance: w.newRun,
                apyRateId: w.rateId,
                status: "POSTED",
                reportingAmountFunctional: w.rep.reportingAmountFunctional,
                functionalCurrencyId: w.rep.functionalCurrencyId,
                fxRateUsed: w.rep.fxRateUsed,
              },
            });
            continue;
          }

          if (nextAudit == null) {
            throw new Error("Expected reserved audit sequence for non-zero accrual");
          }

          const { journalEntry } = await ShortTermInvestmentService.createAccrualJournalInTx(tx, {
            instrument: {
              id: instrument.id,
              name: instrument.name,
              currencyId: instrument.currencyId,
              accruedInterestGlAccountId: instrument.accruedInterestGlAccountId,
              interestIncomeGlAccountId: instrument.interestIncomeGlAccountId,
              negativeYieldExpenseGlAccountId: instrument.negativeYieldExpenseGlAccountId,
            },
            accrualIso: w.iso,
            amount: w.rounded,
            postingMode,
            actorId: params.actorId,
            auditTrailSequenceNumber: nextAudit,
          });
          nextAudit += 1;

          if (!journalEntry) {
            throw new Error("Expected journal entry for non-zero accrual");
          }

          const jeStatus = journalEntry.status;
          await tx.shortTermInvestmentAccrual.create({
            data: {
              instrumentId: instrument.id,
              accrualDate: accrualDateFromIso(w.iso),
              amountInstrumentCcy: w.rounded,
              runningAccruedBalance: w.newRun,
              apyRateId: w.rateId,
              journalEntryId: journalEntry.id,
              status: jeStatus === "POSTED" ? "POSTED" : "PENDING_POST",
              reportingAmountFunctional: w.rep.reportingAmountFunctional,
              functionalCurrencyId: w.rep.functionalCurrencyId,
              fxRateUsed: w.rep.fxRateUsed,
            },
          });
        }

        if (Object.keys(instrumentPayload).length > 0) {
          await tx.shortTermInvestmentInstrument.update({
            where: { id: instrument.id },
            data: instrumentPayload,
          });
        }
      },
      { maxWait: 120_000, timeout: 900_000 }
    );

    await AuditService.log({
      userId: params.actorId,
      action: "CREATE",
      entityType: "ShortTermInvestmentAccrualCatchUp",
      entityId: params.instrumentId,
      newValues: {
        instrumentId: params.instrumentId,
        fromDay: firstDay,
        throughIso: end,
        rowsCreated: workAccruals.length,
      },
    });

    return results;
  }

  /**
   * Post a draft accrual journal. The approver's full user (with role) is passed to the posting service, which decides
   * authority (manage_ledger / CFO / admin) — passing only an id meant it never could, so no accrual was ever approvable.
   * The accrual is a calculation, not a person's entry: whoever it is recorded under (the scheduled run's actor, or the
   * person who ran a catch-up) may still approve it; the approval is the check (DECISIONS D10).
   */
  static async approveAccrualJournal(accrualId: string, actor: any) {
    const user = typeof actor === "string" ? await prisma.user.findUnique({ where: { id: actor }, include: { role: true } }) : actor;
    const userId = user?.id;
    const acc = await prisma.shortTermInvestmentAccrual.findUnique({
      where: { id: accrualId },
    });
    if (!acc) {
      throw new Error(
        "Accrual not found — use the accrual row id from GET /instruments/:id, not the instrument id"
      );
    }
    if (!acc.journalEntryId) {
      throw new Error("Accrual has no journal entry");
    }
    if (acc.status !== "PENDING_POST") {
      throw new Error("Accrual is not pending post");
    }
    await JournalEntryService.postJournalEntry(acc.journalEntryId, userId, { user, allowCreatorPost: true });
    await prisma.shortTermInvestmentAccrual.update({
      where: { id: accrualId },
      data: { status: "POSTED" },
    });
    return prisma.shortTermInvestmentAccrual.findUnique({ where: { id: accrualId } });
  }

  /**
   * Posts every PENDING_POST accrual for an instrument (draft posting mode).
   * Continues on individual failures; returns a summary for the client.
   */
  static async approveAllPendingAccrualJournalsForInstrument(
    instrumentId: string,
    actor: any
  ): Promise<{
    instrumentId: string;
    pendingFound: number;
    approved: number;
    skipped: Array<{ accrualId: string; reason: string }>;
    failures: Array<{ accrualId: string; error: string }>;
  }> {
    const inst = await prisma.shortTermInvestmentInstrument.findUnique({
      where: { id: instrumentId },
      select: { id: true },
    });
    if (!inst) {
      throw new Error("Instrument not found");
    }

    const pending = await prisma.shortTermInvestmentAccrual.findMany({
      where: { instrumentId, status: "PENDING_POST" },
      orderBy: { accrualDate: "asc" },
      select: { id: true, journalEntryId: true },
    });

    const skipped: Array<{ accrualId: string; reason: string }> = [];
    const failures: Array<{ accrualId: string; error: string }> = [];
    let approved = 0;

    for (const row of pending) {
      if (!row.journalEntryId) {
        skipped.push({ accrualId: row.id, reason: "Accrual has no journal entry" });
        continue;
      }
      try {
        await ShortTermInvestmentService.approveAccrualJournal(row.id, actor);
        approved += 1;
      } catch (e: any) {
        failures.push({
          accrualId: row.id,
          error: e?.message ?? String(e),
        });
      }
    }

    return {
      instrumentId,
      pendingFound: pending.length,
      approved,
      skipped,
      failures,
    };
  }

  static async reverseAccrualLinkedJournal(accrualId: string, actorId: string) {
    const acc = await prisma.shortTermInvestmentAccrual.findUnique({
      where: { id: accrualId },
    });
    if (!acc?.journalEntryId) return;
    if (acc.status === "REVERSED") return;

    const je = await prisma.journalEntry.findUnique({
      where: { id: acc.journalEntryId },
    });
    if (!je || je.status === "VOID") {
      await prisma.shortTermInvestmentAccrual.update({
        where: { id: accrualId },
        data: { status: "REVERSED" },
      });
      return;
    }

    if (je.status === "POSTED") {
      await JournalEntryService.voidJournalEntry(je.id, actorId);
      const reversal = await prisma.journalEntry.findFirst({
        where: { referenceNumber: `VR-${je.referenceNumber}` },
        orderBy: { createdAt: "desc" },
      });
      await prisma.shortTermInvestmentAccrual.update({
        where: { id: accrualId },
        data: {
          status: "REVERSED",
          reversalJournalEntryId: reversal?.id ?? null,
        },
      });
      return;
    }

    if (je.status === "PENDING") {
      await JournalEntryService.voidJournalEntry(je.id, actorId);
      await prisma.shortTermInvestmentAccrual.update({
        where: { id: accrualId },
        data: { status: "REVERSED" },
      });
    }
  }

  static async voidInstrument(params: { instrumentId: string; actorId: string; reason?: string | null }) {
    const inst = await prisma.shortTermInvestmentInstrument.findUnique({
      where: { id: params.instrumentId },
    });
    if (!inst) throw new Error("Instrument not found");
    if (inst.status === "VOIDED") return inst;

    const accruals = await prisma.shortTermInvestmentAccrual.findMany({
      where: { instrumentId: params.instrumentId, journalEntryId: { not: null } },
      orderBy: { accrualDate: "desc" },
    });
    for (const a of accruals) {
      await this.reverseAccrualLinkedJournal(a.id, params.actorId);
    }

    if (inst.liquidationJournalEntryId) {
      try {
        await JournalEntryService.voidJournalEntry(inst.liquidationJournalEntryId, params.actorId);
      } catch {
        /* ignore */
      }
    }

    // A voided placement never happened: the cash it moved into the investment goes back to the bank (a draft placement
    // journal is voided; a posted one is reversed by the void).
    const placements = await prisma.journalEntry.findMany({
      where: { referenceNumber: { startsWith: `STI-PLC-${inst.id.slice(0, 8)}-` }, status: { not: "VOID" } },
      select: { id: true },
    });
    for (const pj of placements) {
      await JournalEntryService.voidJournalEntry(pj.id, params.actorId);
    }

    const updated = await prisma.shortTermInvestmentInstrument.update({
      where: { id: params.instrumentId },
      data: {
        status: "VOIDED",
        voidedAt: new Date(),
        voidedById: params.actorId,
      },
    });

    await AuditService.log({
      userId: params.actorId,
      action: "UPDATE",
      entityType: "ShortTermInvestmentInstrument",
      entityId: params.instrumentId,
      oldValues: inst,
      newValues: { ...updated, voidReason: params.reason ?? null },
    });

    return updated;
  }

  static async liquidateInstrument(params: {
    instrumentId: string;
    settlementIso: string;
    cashReceived: number;
    actorId: string;
  }) {
    const settlementIso = params.settlementIso.slice(0, 10);
    const todayIso = formatYyyyMmDdInTimeZone(new Date(), await resolveStiFiscalIanaTimezone());
    if (compareIsoDate(settlementIso, todayIso) > 0) {
      throw new Error(`An investment can only be settled on or before today (${todayIso}).`);
    }
    const settlementDay = accrualDateFromIso(settlementIso);

    const instrument = await prisma.shortTermInvestmentInstrument.findUnique({
      where: { id: params.instrumentId },
      include: { settlementBank: true },
    });
    if (!instrument) throw new Error("Instrument not found");
    if (instrument.status !== "ACTIVE") throw new Error("Instrument must be ACTIVE to settle");

    const startIso = instrument.startDate.toISOString().slice(0, 10);
    const onOrAfterStart = compareIsoDate(settlementIso, startIso) >= 0;

    let lastAccrual = await prisma.shortTermInvestmentAccrual.findFirst({
      where: { instrumentId: params.instrumentId, accrualDate: { lte: settlementDay } },
      orderBy: { accrualDate: "desc" },
    });
    const lastIso = lastAccrual?.accrualDate.toISOString().slice(0, 10) ?? null;
    const needsCatchUp =
      onOrAfterStart && (!lastIso || compareIsoDate(lastIso, settlementIso) < 0);

    if (needsCatchUp) {
      await this.catchUpAccruals({
        instrumentId: params.instrumentId,
        throughIso: settlementIso,
        actorId: params.actorId,
      });
      lastAccrual = await prisma.shortTermInvestmentAccrual.findFirst({
        where: { instrumentId: params.instrumentId, accrualDate: { lte: settlementDay } },
        orderBy: { accrualDate: "desc" },
      });
    }

    const bankGl = instrument.settlementBank?.glAccountId;
    if (!bankGl) {
      throw new Error("Settlement bank must have a linked GL account (Cash / CACE)");
    }
    // Posted accrued interest = round2(exact cumulative), which equals the sum of the posted 2dp daily accruals.
    const accrued = stiRound2(
      lastAccrual ? new Decimal(lastAccrual.runningAccruedBalance.toString()) : new Decimal(0)
    );
    const principal = stiRound2(new Decimal(instrument.principal.toString()));
    const cash = stiRound2(new Decimal(params.cashReceived));
    // All three are 2dp, so the plug is an exact 2dp amount and debits equal credits. Any difference between
    // cash and principal + accrued goes to the existing interest-income plug line.
    const plug = cash.minus(principal).minus(accrued);

    const settings = await getOrCreateSettingsRow();
    const postingMode = settings.postingMode as StiPostingMode;

    let carryingFunctional: Decimal | null = null;
    if (instrument.functionalCurrencyId && instrument.currencyId !== instrument.functionalCurrencyId) {
      try {
        const conv = await MultiCurrencyService.convertCurrency({
          amount: principal.plus(accrued).toNumber(),
          fromCurrencyId: instrument.currencyId,
          toCurrencyId: instrument.functionalCurrencyId,
          date: settlementDay,
        });
        carryingFunctional = new Decimal(conv.convertedAmount);
      } catch {
        carryingFunctional = null;
      }
    }

    // Realised FX = what the settlement journal removes from the investment accounts, translated at the settlement-date
    // rate, minus the functional-currency book value those accounts carry (placement + posted accruals + net revaluation
    // already booked). The settlement plug (cash minus principal minus accrued) is NOT part of this: it is already
    // booked to interest income in the settlement journal, so including it would count the same cents twice.
    let realizedFxDiff = new Decimal(0);
    if (instrument.realizedFxGlAccountId && instrument.functionalCurrencyId && carryingFunctional != null) {
      const historical = await this.historicalFunctionalBook({ instrument, throughDate: settlementDay });
      if (historical == null) {
        logger.warn(`STI ${instrument.id}: realised FX skipped, historical functional book could not be determined`);
      } else {
        realizedFxDiff = stiRound2(carryingFunctional.minus(historical));
      }
    }

    const ref = `STI-SET-${instrument.id.slice(0, 8)}-${settlementIso.replace(/-/g, "")}-${randomBytes(2).toString("hex").toUpperCase()}`;

    await prisma.$transaction(
      async (tx) => {
        const lineSpecs: Array<{
          chartOfAccountId: string;
          debit: Decimal;
          credit: Decimal;
          description: string;
        }> = [
          {
            chartOfAccountId: bankGl,
            debit: cash,
            credit: new Decimal(0),
            description: `STI settlement receipt — ${instrument.name}`,
          },
          {
            chartOfAccountId: instrument.principalGlAccountId,
            debit: new Decimal(0),
            credit: principal,
            description: `Principal — ${instrument.name}`,
          },
          {
            chartOfAccountId: instrument.accruedInterestGlAccountId,
            debit: new Decimal(0),
            credit: accrued,
            description: `Accrued interest — ${instrument.name}`,
          },
        ];

        if (plug.gt(0)) {
          lineSpecs.push({
            chartOfAccountId: instrument.interestIncomeGlAccountId,
            debit: new Decimal(0),
            credit: plug,
            description: `Settlement plug (premium) — ${instrument.name}`,
          });
        } else if (plug.lt(0)) {
          lineSpecs.push({
            chartOfAccountId: instrument.interestIncomeGlAccountId,
            debit: plug.abs(),
            credit: new Decimal(0),
            description: `Settlement plug (shortfall) — ${instrument.name}`,
          });
        }

        const debitTotal = lineSpecs.reduce((s, l) => s.plus(l.debit), new Decimal(0));

        const je = await assignNextAuditIdAndCreateJournal(tx, {
          transactionDate: settlementDay,
          referenceNumber: ref,
          description: `Short-term investment settlement — ${instrument.name} (${settlementIso})`,
          totalAmount: this.headerAmountFromLines(debitTotal),
          currencyId: instrument.currencyId,
          status: postingMode === "APPROVED" ? "POSTED" : "PENDING",
          createdById: params.actorId,
        });

        for (const line of lineSpecs) {
          await tx.journalEntryLine.create({
            data: {
              journalEntryId: je.id,
              chartOfAccountId: line.chartOfAccountId,
              debitAmount: line.debit,
              creditAmount: line.credit,
              description: line.description,
            },
          });
        }

        // the cash received is a cashbook line on the settlement bank, so the bank account reconciles
        if (instrument.settlementBankId) {
          const { recordBankLeg } = await import("./CashbookJournalLinkService");
          await recordBankLeg(tx, { bankId: instrument.settlementBankId, journalEntryId: je.id, journalStatus: je.status, type: "RECEIPT", amount: cash, transactionDate: settlementDay, description: `Investment settled: ${instrument.name}`, reference: ref, contraAccountId: instrument.principalGlAccountId, createdById: params.actorId });
        }

        await tx.shortTermInvestmentInstrument.update({
          where: { id: instrument.id },
          data: {
            status: "SETTLED",
            liquidationJournalEntryId: je.id,
            liquidationDate: settlementDay,
            liquidationCashReceived: cash,
            carryingFunctionalAtSettlement: carryingFunctional,
          },
        });

        // Realised FX journal: header and both lines are created in this same transaction, so a failure anywhere
        // rolls back the whole settlement (no one-sided or orphan journal, no swallowed error).
        if (instrument.realizedFxGlAccountId && instrument.functionalCurrencyId && realizedFxDiff.abs().gte("0.01")) {
          const fxRef = `STI-RFX-${instrument.id.slice(0, 8)}-${randomBytes(2).toString("hex").toUpperCase()}`;
          await ShortTermInvestmentService.createFxJournalInTx(tx, {
            transactionDate: settlementDay,
            referenceNumber: fxRef,
            description: `STI realized FX — ${instrument.name}`,
            currencyId: instrument.functionalCurrencyId,
            status: postingMode === "APPROVED" ? "POSTED" : "PENDING",
            createdById: params.actorId,
            diff: realizedFxDiff,
            fxGlAccountId: instrument.realizedFxGlAccountId,
            investmentGlAccountId: instrument.principalGlAccountId,
            fxGainDescription: "Realized FX gain (functional)",
            fxLossDescription: "Realized FX loss (functional)",
            investmentDescription: "STI carrying value settlement (functional)",
          });
        }

        await AuditService.log({
          userId: params.actorId,
          action: "CREATE",
          entityType: "JournalEntry",
          entityId: je.id,
          newValues: { journalEntryId: je.id, referenceNumber: ref, stiSettlement: instrument.id },
        });
      },
      { maxWait: 60_000, timeout: 120_000 }
    );

    const updatedInst = await prisma.shortTermInvestmentInstrument.findUnique({
      where: { id: params.instrumentId },
    });

    return updatedInst;
  }

  /**
   * Posts a two-line FX journal (header + lines) inside the caller's transaction. diff > 0 is a gain:
   * Dr investment, Cr FX gain. diff < 0 is a loss: Dr FX loss, Cr investment.
   */
  static async createFxJournalInTx(
    tx: Prisma.TransactionClient,
    p: {
      transactionDate: Date;
      referenceNumber: string;
      description: string;
      currencyId: string;
      status: string;
      createdById: string;
      diff: Decimal;
      fxGlAccountId: string;
      investmentGlAccountId: string;
      fxGainDescription: string;
      fxLossDescription: string;
      investmentDescription: string;
    }
  ) {
    const amount = stiRound2(p.diff.abs());
    const gain = p.diff.gt(0);
    const je = await assignNextAuditIdAndCreateJournal(tx, {
      transactionDate: p.transactionDate,
      referenceNumber: p.referenceNumber,
      description: p.description,
      totalAmount: amount,
      currencyId: p.currencyId,
      status: p.status,
      createdById: p.createdById,
    });
    await tx.journalEntryLine.create({
      data: {
        journalEntryId: je.id,
        chartOfAccountId: p.fxGlAccountId,
        debitAmount: gain ? new Decimal(0) : amount,
        creditAmount: gain ? amount : new Decimal(0),
        description: gain ? p.fxGainDescription : p.fxLossDescription,
      },
    });
    await tx.journalEntryLine.create({
      data: {
        journalEntryId: je.id,
        chartOfAccountId: p.investmentGlAccountId,
        debitAmount: gain ? amount : new Decimal(0),
        creditAmount: gain ? new Decimal(0) : amount,
        description: p.investmentDescription,
      },
    });
    return je;
  }

  /**
   * Net (debit - credit) of the instrument's revaluation journals already booked to the investment GL account.
   * Voided / rejected revaluation journals do not count (a void reverses the journal and drops both from reports).
   */
  static async bookedRevaluationFunctional(
    client: Prisma.TransactionClient | typeof prisma,
    instrumentId: string,
    investmentGlAccountId: string
  ): Promise<Decimal> {
    const rows = await (client as any).shortTermInvestmentFxRevaluation.findMany({
      where: { instrumentId, journalEntry: { status: { notIn: ["VOID", "REJECTED"] } } },
      select: {
        journalEntry: {
          select: {
            journalEntryLines: {
              where: { chartOfAccountId: investmentGlAccountId },
              select: { debitAmount: true, creditAmount: true },
            },
          },
        },
      },
    });
    let net = new Decimal(0);
    for (const r of rows) {
      for (const l of r.journalEntry?.journalEntryLines ?? []) {
        net = net.plus(l.debitAmount.toString()).minus(l.creditAmount.toString());
      }
    }
    return net;
  }

  /**
   * Functional-currency book value of the investment accounts at `throughDate`: principal at the placement-date rate
   * plus each posted (2dp) accrual at its own rate plus revaluation already booked. Null when it cannot be derived.
   */
  static async historicalFunctionalBook(p: {
    instrument: {
      id: string;
      principal: any;
      currencyId: string;
      functionalCurrencyId: string | null;
      startDate: Date;
      principalGlAccountId: string;
    };
    throughDate: Date;
  }): Promise<Decimal | null> {
    const inst = p.instrument;
    if (!inst.functionalCurrencyId) return null;
    try {
      const placed = await MultiCurrencyService.convertCurrency({
        amount: stiRound2(new Decimal(inst.principal.toString())).toNumber(),
        fromCurrencyId: inst.currencyId,
        toCurrencyId: inst.functionalCurrencyId,
        date: inst.startDate,
      });
      let book = new Decimal(placed.convertedAmount);
      const accruals = await prisma.shortTermInvestmentAccrual.findMany({
        where: { instrumentId: inst.id, accrualDate: { lte: p.throughDate } },
      });
      for (const a of accruals) {
        if (a.reportingAmountFunctional != null) {
          book = book.plus(a.reportingAmountFunctional.toString());
        } else {
          const amt = new Decimal(a.amountInstrumentCcy.toString());
          if (amt.isZero()) continue;
          const c = await MultiCurrencyService.convertCurrency({
            amount: amt.toNumber(),
            fromCurrencyId: inst.currencyId,
            toCurrencyId: inst.functionalCurrencyId,
            date: accrualDateFromIso(a.accrualDate.toISOString().slice(0, 10)),
          });
          book = book.plus(c.convertedAmount);
        }
      }
      const reval = await this.bookedRevaluationFunctional(prisma, inst.id, inst.principalGlAccountId);
      return book.plus(reval);
    } catch {
      return null;
    }
  }

  /** YYYY-MM — last calendar day as YYYY-MM-DD (UTC calendar). */
  static lastDayIsoOfYearMonth(yearMonth: string): string {
    const [ys, ms] = yearMonth.split("-");
    const y = Number(ys);
    const m = Number(ms);
    if (!y || !m) throw new Error("yearMonth must be YYYY-MM");
    const last = new Date(Date.UTC(y, m, 0));
    return last.toISOString().slice(0, 10);
  }

  /**
   * Month-end unrealized FX: compares sum of translated accrual ticks vs fresh translation of carrying
   * at month-end; posts to `unrealizedFxGlAccountId` when configured.
   */
  static async runMonthEndRevaluation(params: { yearMonth: string; actorId: string }) {
    const monthEndIso = this.lastDayIsoOfYearMonth(params.yearMonth);
    const monthEnd = accrualDateFromIso(monthEndIso);

    const instruments = await prisma.shortTermInvestmentInstrument.findMany({
      where: {
        status: "ACTIVE",
        functionalCurrencyId: { not: null },
        unrealizedFxGlAccountId: { not: null },
      },
    });

    const summary: Array<{ instrumentId: string; outcome: string }> = [];

    for (const inst of instruments) {
      const existing = await prisma.shortTermInvestmentFxRevaluation.findUnique({
        where: {
          instrumentId_yearMonth: { instrumentId: inst.id, yearMonth: params.yearMonth },
        },
      });
      if (existing) {
        summary.push({ instrumentId: inst.id, outcome: "already_recorded" });
        continue;
      }

      const lastAccrual = await prisma.shortTermInvestmentAccrual.findFirst({
        where: {
          instrumentId: inst.id,
          accrualDate: { lte: monthEnd },
        },
        orderBy: { accrualDate: "desc" },
      });
      // The GL holds the posted 2dp accrued interest (round2 of the running balance), not the exact 6dp balance.
      const accrued = stiRound2(
        lastAccrual ? new Decimal(lastAccrual.runningAccruedBalance.toString()) : new Decimal(0)
      );
      const principal = stiRound2(new Decimal(inst.principal.toString()));
      const carrying = principal.plus(accrued);

      let bookFunctional = new Decimal(0);
      try {
        const pConv = await MultiCurrencyService.convertCurrency({
          amount: principal.toNumber(),
          fromCurrencyId: inst.currencyId,
          toCurrencyId: inst.functionalCurrencyId!,
          date: monthEnd,
        });
        bookFunctional = new Decimal(pConv.convertedAmount);
      } catch {
        bookFunctional = new Decimal(0);
      }

      const accruals = await prisma.shortTermInvestmentAccrual.findMany({
        where: {
          instrumentId: inst.id,
          accrualDate: { lte: monthEnd },
        },
      });
      for (const a of accruals) {
        if (a.reportingAmountFunctional != null) {
          bookFunctional = bookFunctional.plus(a.reportingAmountFunctional.toString());
        } else {
          try {
            const c = await MultiCurrencyService.convertCurrency({
              amount: new Decimal(a.amountInstrumentCcy.toString()).toNumber(),
              fromCurrencyId: inst.currencyId,
              toCurrencyId: inst.functionalCurrencyId!,
              date: accrualDateFromIso(a.accrualDate.toISOString().slice(0, 10)),
            });
            bookFunctional = bookFunctional.plus(c.convertedAmount);
          } catch {
            /* skip tick */
          }
        }
      }

      try {
        const revised = await MultiCurrencyService.convertCurrency({
          amount: carrying.toNumber(),
          fromCurrencyId: inst.currencyId,
          toCurrencyId: inst.functionalCurrencyId!,
          date: monthEnd,
        });
        const revisedCarrying = stiRound2(revised.convertedAmount);
        // Target cumulative revaluation (revised carrying minus book, both on posted 2dp amounts) less what earlier
        // revaluation journals already booked: only the increment is posted.
        const bookedBefore = await this.bookedRevaluationFunctional(prisma, inst.id, inst.principalGlAccountId);
        const targetCumulative = revisedCarrying.minus(stiRound2(bookFunctional));
        const diff = stiRound2(targetCumulative.minus(bookedBefore));
        if (diff.abs().lt("0.01")) {
          summary.push({ instrumentId: inst.id, outcome: "immaterial" });
          continue;
        }

        const settings = await getOrCreateSettingsRow();
        const postingMode = settings.postingMode as StiPostingMode;
        const fxRef = `STI-UFX-${inst.id.slice(0, 8)}-${params.yearMonth}-${randomBytes(2).toString("hex").toUpperCase()}`;

        // Header, both lines and the revaluation record commit together or not at all.
        await prisma.$transaction(
          async (tx) => {
            const je = await ShortTermInvestmentService.createFxJournalInTx(tx, {
              transactionDate: monthEnd,
              referenceNumber: fxRef,
              description: `STI unrealized FX reval ${params.yearMonth} — ${inst.name}`,
              currencyId: inst.functionalCurrencyId!,
              status: postingMode === "APPROVED" ? "POSTED" : "PENDING",
              createdById: params.actorId,
              diff,
              fxGlAccountId: inst.unrealizedFxGlAccountId!,
              investmentGlAccountId: inst.principalGlAccountId,
              fxGainDescription: "Unrealized FX gain (functional)",
              fxLossDescription: "Unrealized FX loss (functional)",
              investmentDescription: "STI carrying value revaluation (functional)",
            });
            await tx.shortTermInvestmentFxRevaluation.create({
              data: {
                instrumentId: inst.id,
                yearMonth: params.yearMonth,
                journalEntryId: je.id,
                priorCarryingFunctional: stiRound2(bookFunctional).plus(bookedBefore).toDecimalPlaces(6),
                revisedCarryingFunctional: revisedCarrying.toDecimalPlaces(6),
              },
            });
          },
          { maxWait: 30_000, timeout: 60_000 }
        );

        summary.push({ instrumentId: inst.id, outcome: "posted" });
      } catch (e: any) {
        summary.push({ instrumentId: inst.id, outcome: `error:${e?.message ?? e}` });
      }
    }

    return { monthEndIso, summary };
  }

  /**
   * Principal + accrued interest through `throughIso` (inclusive), day-by-day, matching posted accrual math
   * (used for projected maturity cash / liquidity buckets).
   */
  private static projectPrincipalPlusAccruedThroughIso(params: {
    principal: Decimal;
    startIso: string;
    throughIso: string;
    compoundingMethod: StiCompoundingMethod;
    dayCount: StiDayCountConvention;
    apyRates: ShortTermInvestmentApyRate[];
  }): Decimal {
    const principal = new Decimal(params.principal.toString());
    let accruedBefore = new Decimal(0);
    if (compareIsoDate(params.startIso, params.throughIso) > 0) {
      return principal;
    }
    for (
      let cursor = params.startIso;
      compareIsoDate(cursor, params.throughIso) <= 0;
      cursor = addOneCalendarDayIso(cursor)
    ) {
      const rate = ShortTermInvestmentService.pickApyForIsoFromRates(params.apyRates, cursor);
      if (!rate) continue;
      const { dailyAmount } = ShortTermInvestmentAccrualCalculator.computeOneDay({
        compoundingMethod: params.compoundingMethod,
        dayCount: params.dayCount,
        apy: rate.apy,
        principal,
        accruedInterestBefore: accruedBefore,
        accrualDateIso: cursor,
      });
      const rounded = dailyAmount.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
      accruedBefore = accruedBefore.plus(rounded);
    }
    return principal.plus(accruedBefore);
  }

  static readonly dashboardDocumentation = {
    settlementVarianceEntry: {
      instrumentId: "string — short_term_investment_instruments.id",
      instrumentName: "string",
      settlementDate: "YYYY-MM-DD — liquidation / settlement calendar date",
      expectedSettledAmountInstrumentCcy:
        "number — principal + accrued (last accrual row) expected at settlement, instrument currency",
      actualSettledAmountInstrumentCcy: "number | null — cash received, instrument currency",
      varianceInstrumentCcy:
        "number | null — actualSettledAmountInstrumentCcy minus expectedSettledAmountInstrumentCcy",
    },
    alertEntry: {
      type: "PENDING_APPROVAL | CAPITAL_EROSION | RATE_CHANGE",
      instrumentId: "string",
      instrumentName: "string — optional",
      message: "string",
      triggeredAt: "ISO-8601 datetime",
    },
    /** Daily Yield Report series: one row per calendar day in the as-of month through `asOf`. */
    dailyYieldInMonthEntry: {
      accrualDate: "YYYY-MM-DD — UTC calendar date for the bucket (same as dateLabel)",
      dateLabel:
        "YYYY-MM-DD — use this (or accrualDate) for chart tooltip / category name; do not show only “Day DD”",
      amountSum: "number — sum of accrual amounts that day (instrument functional mix per query rules)",
    },
  } as const;

  static async getDashboard(params: { asOfIso: string; broker?: string; userId?: string }) {
    const asOf = accrualDateFromIso(params.asOfIso);
    const active = await prisma.shortTermInvestmentInstrument.findMany({
      where: {
        status: "ACTIVE",
        ...(params.broker != null && params.broker.trim()
          ? { broker: params.broker.trim() }
          : {}),
      },
      include: {
        currency: true,
        functionalCurrency: true,
        apyRates: { orderBy: { effectiveFrom: "asc" } },
      },
    });

    let portfolioPrincipal = new Decimal(0);
    let portfolioAccrued = new Decimal(0);
    const maturityBuckets: Record<string, Decimal> = {
      d30: new Decimal(0),
      d60: new Decimal(0),
      d90: new Decimal(0),
      d90p: new Decimal(0),
    };

    const asOfIsoStr = params.asOfIso.slice(0, 10);
    const monthStartIso = `${asOf.getUTCFullYear()}-${String(asOf.getUTCMonth() + 1).padStart(2, "0")}-01`;

    // Portfolio figures are in the reporting (base) currency: a ZiG placement is translated at the as-of rate before it
    // is added to a USD one. A currency with no rate on or before the as-of date is left out of the totals and alerted.
    const base = await prisma.currency.findFirst({ where: { isDefault: true }, select: { id: true, code: true } });
    const rateToBase = new Map<string, number | null>();
    const missingRate = new Set<string>();
    const toBase = async (amount: number, currencyId: string, currencyCode?: string): Promise<number | null> => {
      if (!base || currencyId === base.id) return amount;
      if (!rateToBase.has(currencyId)) {
        const conv = await MultiCurrencyService.convertCurrency({ amount: 1, fromCurrencyId: currencyId, toCurrencyId: base.id, date: asOf }).catch(() => null);
        rateToBase.set(currencyId, conv && Number.isFinite(conv.exchangeRate) && conv.exchangeRate > 0 ? conv.exchangeRate : null);
      }
      const r = rateToBase.get(currencyId);
      if (r == null) { missingRate.add(currencyCode || currencyId); return null; }
      return amount * r;
    };

    const instrumentsOut: Array<{
      instrumentId: string;
      instrumentName: string;
      broker: string | null;
      currencyCode: string;
      principal: number;
      accruedInterest: number;
      carryingValue: number;
      carryingValueReporting: number | null;
      maturityDate: string | null;
      projectedMaturityValueInstrumentCcy: number | null;
      apyAsOf: number | null;
      status: "active" | "capital_erosion";
    }> = [];

    const alerts: Array<{
      type: "PENDING_APPROVAL" | "PENDING_SETTLEMENT" | "CAPITAL_EROSION" | "RATE_CHANGE" | "FX_RATE_MISSING";
      instrumentId: string;
      instrumentName?: string;
      message: string;
      triggeredAt: string;
    }> = [];

    const rateAlertWindowStart = asOf.getTime() - 7 * 86400000;
    const rateAlertWindowEnd = asOf.getTime() + 86400000 - 1;

    for (const inst of active) {
      const last = await prisma.shortTermInvestmentAccrual.findFirst({
        where: { instrumentId: inst.id, accrualDate: { lte: asOf } },
        orderBy: { accrualDate: "desc" },
      });
      const acc = last ? new Decimal(last.runningAccruedBalance.toString()) : new Decimal(0);

      const principalN = new Decimal(inst.principal.toString()).toNumber();
      const accN = acc.toNumber();
      const carryingN = principalN + accN;
      const principalBase = await toBase(principalN, inst.currencyId, inst.currency.code);
      const accruedBase = await toBase(accN, inst.currencyId, inst.currency.code);
      if (principalBase != null) portfolioPrincipal = portfolioPrincipal.plus(principalBase);
      if (accruedBase != null) portfolioAccrued = portfolioAccrued.plus(accruedBase);

      const startIso = inst.startDate.toISOString().slice(0, 10);
      const maturityIso = inst.maturityDate ? inst.maturityDate.toISOString().slice(0, 10) : null;

      let projectedMaturity: number | null = null;
      if (maturityIso && compareIsoDate(startIso, maturityIso) <= 0) {
        projectedMaturity = ShortTermInvestmentService.projectPrincipalPlusAccruedThroughIso({
          principal: new Decimal(inst.principal.toString()),
          startIso,
          throughIso: maturityIso,
          compoundingMethod: inst.compoundingMethod as StiCompoundingMethod,
          dayCount: inst.dayCountConvention as StiDayCountConvention,
          apyRates: inst.apyRates,
        }).toNumber();
      }

      if (maturityIso) {
        const daysToMaturity = Math.ceil(
          (accrualDateFromIso(maturityIso).getTime() - asOf.getTime()) / 86400000
        );
        const bucketBase = await toBase(projectedMaturity ?? carryingN, inst.currencyId, inst.currency.code);
        const bucketAmount = new Decimal(bucketBase ?? 0);
        if (daysToMaturity <= 30) maturityBuckets.d30 = maturityBuckets.d30.plus(bucketAmount);
        else if (daysToMaturity <= 60) maturityBuckets.d60 = maturityBuckets.d60.plus(bucketAmount);
        else if (daysToMaturity <= 90) maturityBuckets.d90 = maturityBuckets.d90.plus(bucketAmount);
        else maturityBuckets.d90p = maturityBuckets.d90p.plus(bucketAmount);
      }

      const apyRow =
        compareIsoDate(asOfIsoStr, startIso) >= 0
          ? ShortTermInvestmentService.pickApyForIsoFromRates(inst.apyRates, asOfIsoStr)
          : null;
      const apyAsOf = apyRow ? new Decimal(apyRow.apy.toString()).toNumber() : null;

      instrumentsOut.push({
        instrumentId: inst.id,
        instrumentName: inst.name,
        broker: inst.broker ?? null,
        currencyCode: inst.currency.code,
        principal: principalN,
        accruedInterest: accN,
        carryingValue: carryingN,
        carryingValueReporting: principalBase != null && accruedBase != null ? principalBase + accruedBase : null,
        maturityDate: maturityIso,
        projectedMaturityValueInstrumentCcy: projectedMaturity,
        apyAsOf,
        status: inst.capitalErosion ? "capital_erosion" : "active",
      });

      if (inst.capitalErosion) {
        alerts.push({
          type: "CAPITAL_EROSION",
          instrumentId: inst.id,
          instrumentName: inst.name,
          message: "Instrument is marked as negative yield (capital erosion) for the current APY schedule.",
          triggeredAt: inst.updatedAt.toISOString(),
        });
      }

      // the rate an investment was placed at is not a change; later entries are
      for (const r of inst.apyRates.slice(1)) {
        const t = r.createdAt.getTime();
        if (t >= rateAlertWindowStart && t <= rateAlertWindowEnd) {
          alerts.push({
            type: "RATE_CHANGE",
            instrumentId: inst.id,
            instrumentName: inst.name,
            message: `APY schedule updated (effective from ${r.effectiveFrom.toISOString().slice(0, 10)}).`,
            triggeredAt: r.createdAt.toISOString(),
          });
        }
      }
    }

    // Portfolio net yield: sum of accrual ticks for the month-to-date (or broker-scoped), not lifetime running balances.
    // This gives a true net appreciation/depreciation measure for the reporting window.
    const monthAccruals = await prisma.shortTermInvestmentAccrual.findMany({
      where: {
        accrualDate: { gte: accrualDateFromIso(monthStartIso), lte: asOf },
        instrument: {
          status: { not: "VOIDED" },
          ...(params.broker != null && params.broker.trim() ? { broker: params.broker.trim() } : {}),
        },
      },
      select: {
        accrualDate: true,
        amountInstrumentCcy: true,
        reportingAmountFunctional: true,
        functionalCurrencyId: true,
        instrument: { select: { currencyId: true, currency: { select: { code: true } } } },
      },
    });
    const amountByDay = new Map<string, number>();
    let netYieldMonthToDateBase = 0;
    for (const r of monthAccruals) {
      const amt = r.amountInstrumentCcy.toNumber();
      const inBase =
        base && r.functionalCurrencyId === base.id && r.reportingAmountFunctional != null
          ? r.reportingAmountFunctional.toNumber()
          : await toBase(amt, r.instrument.currencyId, r.instrument.currency.code);
      if (inBase == null) continue;
      const iso = r.accrualDate.toISOString().slice(0, 10);
      amountByDay.set(iso, (amountByDay.get(iso) ?? 0) + inBase);
      netYieldMonthToDateBase += inBase;
    }

    const pendingAccruals = await prisma.shortTermInvestmentAccrual.findMany({
      where: {
        status: "PENDING_POST",
        accrualDate: { lte: asOf },
        instrument: { status: "ACTIVE" },
      },
      // No small cap: the page counts drafts per investment and labels "Approve N interest journals" from these rows.
      take: 5000,
      include: { instrument: { select: { name: true } } },
      orderBy: { accrualDate: "desc" },
    });
    for (const p of pendingAccruals) {
      alerts.push({
        type: "PENDING_APPROVAL",
        instrumentId: p.instrumentId,
        instrumentName: p.instrument.name,
        message: `Accrual ${p.accrualDate.toISOString().slice(0, 10)} awaits journal posting approval.`,
        triggeredAt: p.accrualDate.toISOString(),
      });
    }

    const dailyYieldInMonth: Array<{
      accrualDate: string;
      /** Same as accrualDate; explicit field for UIs that need a tooltip/category label. */
      dateLabel: string;
      amountSum: number;
    }> = [];
    for (
      let cursor = monthStartIso;
      compareIsoDate(cursor, asOfIsoStr) <= 0;
      cursor = addOneCalendarDayIso(cursor)
    ) {
      dailyYieldInMonth.push({
        accrualDate: cursor,
        dateLabel: cursor,
        amountSum: amountByDay.get(cursor) ?? 0,
      });
    }

    const settled = await prisma.shortTermInvestmentInstrument.findMany({
      where: { status: "SETTLED", liquidationCashReceived: { not: null } },
      select: {
        id: true,
        name: true,
        principal: true,
        liquidationCashReceived: true,
        liquidationDate: true,
      },
    });

    const settlementVariance: Array<{
      instrumentId: string;
      instrumentName: string;
      settlementDate: string | null;
      expectedSettledAmountInstrumentCcy: number;
      actualSettledAmountInstrumentCcy: number | null;
      varianceInstrumentCcy: number | null;
    }> = [];

    for (const s of settled) {
      const last = await prisma.shortTermInvestmentAccrual.findFirst({
        where: { instrumentId: s.id },
        orderBy: { accrualDate: "desc" },
      });
      const acc = last ? new Decimal(last.runningAccruedBalance.toString()) : new Decimal(0);
      const expected = new Decimal(s.principal.toString()).plus(acc).toNumber();
      const actual = s.liquidationCashReceived
        ? new Decimal(s.liquidationCashReceived.toString()).toNumber()
        : null;
      const variance = actual != null ? actual - expected : null;
      settlementVariance.push({
        instrumentId: s.id,
        instrumentName: s.name,
        settlementDate: s.liquidationDate ? s.liquidationDate.toISOString().slice(0, 10) : null,
        expectedSettledAmountInstrumentCcy: expected,
        actualSettledAmountInstrumentCcy: actual,
        varianceInstrumentCcy: variance,
      });
    }

    // a settlement journal still in draft: the cash has come back but the ledger does not show it yet
    const draftSettlements = await prisma.shortTermInvestmentInstrument.findMany({
      where: { status: "SETTLED", liquidationJournalEntryId: { not: null } },
      select: { id: true, name: true, liquidationDate: true, liquidationJournalEntryId: true },
    });
    if (draftSettlements.length) {
      const pendingJes = new Set(
        (await prisma.journalEntry.findMany({
          where: { id: { in: draftSettlements.map((d) => d.liquidationJournalEntryId as string) }, status: "PENDING" },
          select: { id: true },
        })).map((j) => j.id)
      );
      for (const d of draftSettlements) {
        if (!pendingJes.has(d.liquidationJournalEntryId as string)) continue;
        alerts.push({
          type: "PENDING_SETTLEMENT",
          instrumentId: d.id,
          instrumentName: d.name,
          message: `Settlement of ${d.liquidationDate ? d.liquidationDate.toISOString().slice(0, 10) : "—"} awaits journal posting approval.`,
          triggeredAt: (d.liquidationDate || new Date()).toISOString(),
        });
      }
    }

    for (const code of missingRate) {
      alerts.push({
        type: "FX_RATE_MISSING",
        instrumentId: "",
        message: `No ${code} to ${base ? base.code : "base"} rate on or before ${asOfIsoStr}: ${code} investments are left out of the portfolio totals until a rate is entered.`,
        triggeredAt: new Date().toISOString(),
      });
    }

    // placements over the approval threshold wait for the CFO before any instrument exists
    const pendingRequests = params.userId
      ? await prisma.approvalRequest.findMany({
          where: {
            stageType: "INVESTMENT_BOOKING",
            status: "PENDING",
            OR: [
              { requestedById: params.userId },
              { approvals: { some: { status: "PENDING", OR: [{ approverId: params.userId }, { delegatedToId: params.userId }] } } },
            ],
          },
          orderBy: { requestDate: "desc" },
          take: 50,
          select: { entityData: true, requestDate: true, requestedBy: { select: { firstName: true, lastName: true, email: true } } },
        }).catch(() => [] as any[])
      : [];
    const pendingPlacements = pendingRequests.map((r: any) => {
      const d = (r.entityData || {}) as any;
      const who = r.requestedBy ? [r.requestedBy.firstName, r.requestedBy.lastName].filter(Boolean).join(" ") || r.requestedBy.email : null;
      const initialApy = d.initialApy;
      const apyAsOf = initialApy && typeof initialApy === "object" && initialApy.percent != null
        ? Number(initialApy.percent) / 100
        : initialApy != null && Number.isFinite(Number(initialApy))
          ? Number(initialApy)
          : null;
      return {
        name: d.name ?? null,
        category: d.category ?? null,
        broker: d.broker ?? null,
        principal: d.principal != null ? Number(d.principal) : null,
        currencyCode: d.currencyCode ?? null,
        amountUsd: d.amountUsd != null ? Number(d.amountUsd) : null,
        apyAsOf,
        compoundingMethod: d.compoundingMethod ?? null,
        dayCountConvention: d.dayCountConvention ?? null,
        startDate: d.startDateIso ?? null,
        maturityDate: d.maturityDateIso ?? null,
        requestedBy: who,
        requestedAt: r.requestDate.toISOString(),
      };
    });

    return {
      asOf: params.asOfIso,
      reportingCurrency: base ? base.code : null,
      pendingPlacements,
      portfolio: {
        principalTotal: portfolioPrincipal.toNumber(),
        accruedInterestTotal: portfolioAccrued.toNumber(),
        carryingTotal: portfolioPrincipal.plus(portfolioAccrued).toNumber(),
      },
      netYield: {
        // Portfolio-level net interest accrued through `asOf` across the included instruments.
        // Positive = net interest income; Negative = net interest expense / capital erosion.
        accruedInterestTotal: portfolioAccrued.toNumber(),
        monthToDate: Math.round(netYieldMonthToDateBase * 1e6) / 1e6,
      },
      instruments: instrumentsOut,
      dailyYieldInMonth,
      maturityBuckets: {
        within30Days: maturityBuckets.d30.toNumber(),
        days31to60: maturityBuckets.d60.toNumber(),
        days61to90: maturityBuckets.d90.toNumber(),
        over90Days: maturityBuckets.d90p.toNumber(),
      },
      settlementVariance,
      alerts,
      documentation: ShortTermInvestmentService.dashboardDocumentation,
    };
  }

  /**
   * Validate that each GL account referenced by an STI instrument is active AND of the
   * accounting family the settlement journal entry expects. Prevents mis-configured
   * instruments from posting nonsensical entries (e.g. crediting "Allowance for Doubtful
   * Debts" as accrued interest, or crediting "Event Budget Allocation" as principal).
   *
   * Hard rules:
   *   • principalGlAccountId, accruedInterestGlAccountId → must be an Asset-family type
   *     (Asset / Current Asset / Non-Current Asset / Fixed Asset / Long-Term Asset).
   *     Must NOT be Contra-Asset (e.g. Allowance / Accumulated Depreciation).
   *   • interestIncomeGlAccountId → must be Revenue / Other Income.
   *   • negativeYieldExpenseGlAccountId → must be Expense / Other Expense / Cost of Sales.
   *   • unrealized / realized FX accounts (when provided) → must be Revenue- or
   *     Expense-family (to accept either gain or loss postings).
   *
   * Soft rule:
   *   • Account name must not contain obviously-disqualifying keywords
   *     (allowance, doubtful, accumulated depreciation, budget, allocation, write[- ]?off,
   *     provision, reserve). These never belong on an STI instrument.
   */
  static async validateStiGlAccounts(params: {
    principalGlAccountId: string;
    accruedInterestGlAccountId: string;
    interestIncomeGlAccountId: string;
    negativeYieldExpenseGlAccountId: string;
    unrealizedFxGlAccountId?: string | null;
    realizedFxGlAccountId?: string | null;
  }): Promise<void> {
    const ids = [
      params.principalGlAccountId,
      params.accruedInterestGlAccountId,
      params.interestIncomeGlAccountId,
      params.negativeYieldExpenseGlAccountId,
      params.unrealizedFxGlAccountId || null,
      params.realizedFxGlAccountId || null,
    ].filter((x): x is string => !!x);

    if (ids.length === 0) {
      throw new Error("STI instrument must have GL accounts configured");
    }

    const rows = await prisma.chartOfAccounts.findMany({
      where: { id: { in: ids } },
      select: { id: true, accountNo: true, accountName: true, accountType: true, isActive: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));

    const ASSET_FAMILY = new Set([
      "asset",
      "current asset",
      "non-current asset",
      "fixed asset",
      "long-term asset",
    ]);
    const REVENUE_FAMILY = new Set(["revenue", "income", "other income"]);
    const EXPENSE_FAMILY = new Set(["expense", "other expense", "cost of sales", "cost of goods sold"]);
    const REVENUE_OR_EXPENSE = new Set([...REVENUE_FAMILY, ...EXPENSE_FAMILY]);
    const FORBIDDEN_NAME_PATTERNS = [
      /allowance/i,
      /doubtful/i,
      /accumulated\s*depreciation/i,
      /budget/i,
      /allocation/i,
      /write[- ]?off/i,
      /provision/i,
      /\breserve\b/i,
    ];

    const check = (
      role: string,
      id: string | null | undefined,
      allowed: Set<string>,
      roleHint: string
    ) => {
      if (!id) return; // optional account — skip
      const row = byId.get(id);
      if (!row) {
        throw new Error(
          `STI ${role} GL account not found (id=${id})`
        );
      }
      if (!row.isActive) {
        throw new Error(
          `STI ${role} GL account "${row.accountNo} ${row.accountName}" is inactive`
        );
      }
      const typeNorm = String(row.accountType || "").trim().toLowerCase();
      if (!allowed.has(typeNorm)) {
        throw new Error(
          `STI ${role} must be a ${roleHint} account; ` +
            `"${row.accountNo} ${row.accountName}" is of type "${row.accountType}"`
        );
      }
      for (const rx of FORBIDDEN_NAME_PATTERNS) {
        if (rx.test(row.accountName)) {
          throw new Error(
            `STI ${role} account "${row.accountNo} ${row.accountName}" has a disqualifying name (matches ${rx}). ` +
              `Pick a dedicated short-term-investment GL account instead.`
          );
        }
      }
    };

    check("principalGlAccountId", params.principalGlAccountId, ASSET_FAMILY, "Short-Term Investments / Asset-family");
    check("accruedInterestGlAccountId", params.accruedInterestGlAccountId, ASSET_FAMILY, "Accrued Interest Receivable / Asset-family");
    check("interestIncomeGlAccountId", params.interestIncomeGlAccountId, REVENUE_FAMILY, "Interest Income / Revenue-family");
    check("negativeYieldExpenseGlAccountId", params.negativeYieldExpenseGlAccountId, EXPENSE_FAMILY, "Negative-Yield Expense / Expense-family");
    check("unrealizedFxGlAccountId", params.unrealizedFxGlAccountId, REVENUE_OR_EXPENSE, "Unrealized FX Gain/Loss — Revenue- or Expense-family");
    check("realizedFxGlAccountId", params.realizedFxGlAccountId, REVENUE_OR_EXPENSE, "Realized FX Gain/Loss — Revenue- or Expense-family");

    // Additional cross-check: the three primary accounts must all be distinct.
    // Using the same account for principal AND accrued OR principal AND interest-income
    // leads to collapsed postings that obscure economics.
    const triad: Array<[string, string]> = [
      ["principalGlAccountId", params.principalGlAccountId],
      ["accruedInterestGlAccountId", params.accruedInterestGlAccountId],
      ["interestIncomeGlAccountId", params.interestIncomeGlAccountId],
    ];
    for (let i = 0; i < triad.length; i++) {
      for (let j = i + 1; j < triad.length; j++) {
        if (triad[i][1] === triad[j][1]) {
          const row = byId.get(triad[i][1]);
          throw new Error(
            `STI ${triad[i][0]} and ${triad[j][0]} cannot be the same GL account ` +
              `("${row?.accountNo} ${row?.accountName}"). Use distinct accounts.`
          );
        }
      }
    }
  }

  static async createInstrument(
    payload: {
      name: string;
      category?: string | null;
      broker?: string | null;
      principal: number | string;
      currencyId: string;
      functionalCurrencyId?: string | null;
      compoundingMethod: string;
      dayCountConvention?: string;
      settlementBankId: string;
      principalGlAccountId: string;
      accruedInterestGlAccountId: string;
      interestIncomeGlAccountId: string;
      negativeYieldExpenseGlAccountId: string;
      unrealizedFxGlAccountId?: string | null;
      realizedFxGlAccountId?: string | null;
      startDateIso: string;
      maturityDateIso?: string | null;
      initialApy: string | number;
      initialApyEffectiveFromIso?: string;
    },
    ctx: { userId: string; ipAddress?: string | null; userAgent?: string | null }
  ) {
    // For backdated instruments, default APY effective date to instrument start date.
    // This ensures catch-up accrual has an active rate from day one.
    const eff = payload.initialApyEffectiveFromIso ?? payload.startDateIso;

    const allowedDayCounts: StiDayCountConvention[] = ["ACTUAL_365", "ACTUAL_360", "THIRTY_360"];
    const dayCountConvention = (payload.dayCountConvention ?? "ACTUAL_365") as StiDayCountConvention;
    if (!allowedDayCounts.includes(dayCountConvention)) {
      throw new Error(`Unsupported dayCountConvention: ${payload.dayCountConvention}`);
    }

    const allowedCompounding: StiCompoundingMethod[] = ["SIMPLE", "COMPOUND_DAILY", "COMPOUND_MONTHLY"];
    const compoundingMethod = payload.compoundingMethod as StiCompoundingMethod;
    if (!allowedCompounding.includes(compoundingMethod)) {
      throw new Error(`Unsupported compoundingMethod: ${payload.compoundingMethod}`);
    }

    // UAT: block instrument creation if settlement bank lacks a linked Cash/GL account.
    const settlementBank = await prisma.bank.findUnique({
      where: { id: payload.settlementBankId },
      select: { id: true, glAccountId: true, isActive: true },
    });
    if (!settlementBank || !settlementBank.isActive) {
      throw new Error("Settlement bank not found or inactive");
    }
    if (!settlementBank.glAccountId) {
      throw new Error("Settlement bank must have a linked GL account (Cash / CACE)");
    }

    // Strict validation of the GL accounts the JE posting logic will use. Without this,
    // callers were attaching unrelated accounts (e.g. "Allowance for Doubtful Debts",
    // "Event Budget Allocation") which produced misleading journal entries and cash-flow
    // line items at settlement time.
    await ShortTermInvestmentService.validateStiGlAccounts({
      principalGlAccountId: payload.principalGlAccountId,
      accruedInterestGlAccountId: payload.accruedInterestGlAccountId,
      interestIncomeGlAccountId: payload.interestIncomeGlAccountId,
      negativeYieldExpenseGlAccountId: payload.negativeYieldExpenseGlAccountId,
      unrealizedFxGlAccountId: payload.unrealizedFxGlAccountId ?? null,
      realizedFxGlAccountId: payload.realizedFxGlAccountId ?? null,
    });

    // Reject up-front when the funding bank is already reconciled past the start date, so nothing is created.
    await ShortTermInvestmentService.assertStartDateOpenForBank(settlementBank.id, payload.startDateIso);

    // Instrument, placement journal and bank (cashbook) leg are ONE transaction: if the cashbook line cannot be
    // created (reconciled-period lock etc.) everything rolls back, so the bank ledger and cashbook never diverge.
    const settings2 = await getOrCreateSettingsRow();
    const placementMode = settings2.postingMode as StiPostingMode;
    const placementRef = (id: string) => `STI-PLC-${id.slice(0, 8)}-${payload.startDateIso.replace(/-/g, "")}`;
    const { recordBankLeg } = await import("./CashbookJournalLinkService");
    const row = await prisma.$transaction(
      async (tx) => {
        const row = await tx.shortTermInvestmentInstrument.create({
        data: {
          name: payload.name,
          category: payload.category ?? undefined,
          broker: payload.broker ?? undefined,
          principal: new Decimal(payload.principal.toString()),
          currencyId: payload.currencyId,
          functionalCurrencyId: payload.functionalCurrencyId ?? undefined,
          compoundingMethod,
          dayCountConvention,
          settlementBankId: payload.settlementBankId,
          principalGlAccountId: payload.principalGlAccountId,
          accruedInterestGlAccountId: payload.accruedInterestGlAccountId,
          interestIncomeGlAccountId: payload.interestIncomeGlAccountId,
          negativeYieldExpenseGlAccountId: payload.negativeYieldExpenseGlAccountId,
          unrealizedFxGlAccountId: payload.unrealizedFxGlAccountId ?? undefined,
          realizedFxGlAccountId: payload.realizedFxGlAccountId ?? undefined,
          startDate: accrualDateFromIso(payload.startDateIso),
          maturityDate: payload.maturityDateIso
            ? accrualDateFromIso(payload.maturityDateIso)
            : undefined,
          createdById: ctx.userId,
          apyRates: {
            create: {
              effectiveFrom: accrualDateFromIso(eff),
              apy: normalizeApyInputToDecimal(payload.initialApy),
              createdById: ctx.userId,
            },
          },
        },
        include: { apyRates: true },
      });

        // Written with the tx client (AuditService.log uses the global client) so the audit row rolls back with the booking.
        await tx.auditLog.create({
          data: {
            userId: ctx.userId,
            action: "CREATE",
            entityType: "ShortTermInvestmentInstrument",
            entityId: row.id,
            newValues: { id: row.id, name: row.name, principal: row.principal.toString() } as any,
            ipAddress: ctx.ipAddress ? String(ctx.ipAddress).slice(0, 191) : undefined,
            userAgent: ctx.userAgent ? String(ctx.userAgent).slice(0, 500) : undefined,
            eventType: classifyAuditEvent("CREATE", "ShortTermInvestmentInstrument"),
          },
        });

        // Placement journal: DR principal GL / CR settlement bank GL, plus the matching cashbook payment.
        const ref = placementRef(row.id);
        const exists = await tx.journalEntry.findFirst({ where: { referenceNumber: ref }, select: { id: true } });
        if (!exists) {
          const placementJE = await assignNextAuditIdAndCreateJournal(tx, {
            transactionDate: accrualDateFromIso(payload.startDateIso),
            referenceNumber: ref,
            description: `Short-term investment placement — ${row.name} (${payload.startDateIso})`,
            totalAmount: row.principal,
            currencyId: row.currencyId,
            status: placementMode === "APPROVED" ? "POSTED" : "PENDING",
            createdById: ctx.userId,
          });
          await tx.journalEntryLine.create({
            data: { journalEntryId: placementJE.id, chartOfAccountId: row.principalGlAccountId, debitAmount: row.principal, creditAmount: 0, description: `Investment principal placed — ${row.name}` },
          });
          await tx.journalEntryLine.create({
            data: { journalEntryId: placementJE.id, chartOfAccountId: settlementBank.glAccountId!, debitAmount: 0, creditAmount: row.principal, description: `Cash deployed to ${row.name}` },
          });
          await recordBankLeg(tx, { bankId: settlementBank.id, journalEntryId: placementJE.id, journalStatus: placementJE.status, type: "PAYMENT", amount: row.principal, transactionDate: accrualDateFromIso(payload.startDateIso), description: `Investment placed: ${row.name}`, reference: ref, contraAccountId: row.principalGlAccountId, createdById: ctx.userId });
        }
        return row;
      },
      { maxWait: 60_000, timeout: 120_000 }
    );

    // Backfill from instrument `startDate` through fiscal "today" immediately so backdated
    // instruments do not appear to accrue only from `createdAt` (which happens if nothing
    // runs catch-up until the first login / daily job).
    let initialAccrualCatchUpWarning: string | undefined;
    try {
      const tz = await resolveStiFiscalIanaTimezone();
      const fiscalToday = formatYyyyMmDdInTimeZone(new Date(), tz);
      await this.catchUpAccruals({
        instrumentId: row.id,
        throughIso: fiscalToday,
        actorId: ctx.userId,
      });
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      logger.warn("STI createInstrument initial catch-up failed", {
        instrumentId: row.id,
        message,
      });
      initialAccrualCatchUpWarning = message;
    }

    return initialAccrualCatchUpWarning
      ? ({ ...row, initialAccrualCatchUpWarning } as typeof row & { initialAccrualCatchUpWarning: string })
      : row;
  }

  /**
   * The funding bank is reconciled up to a date: nothing may be booked to it on or before that date. Checked at
   * request time and again at booking, so the maker is told immediately instead of the CFO's approval failing.
   */
  static async assertStartDateOpenForBank(bankId: string, startDateIso: string) {
    const last = await prisma.cashbookReconciliationSession.findFirst({
      where: { bankId, status: "FINALIZED" },
      orderBy: { statementDate: "desc" },
      select: { statementDate: true, bank: { select: { name: true } } },
    });
    if (!last) return;
    const through = last.statementDate.toISOString().slice(0, 10);
    if (String(startDateIso).slice(0, 10) <= through) {
      const fmt = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
      throw Object.assign(
        new Error(`Start date must be after ${fmt(through)} because ${last.bank?.name || "this bank"} is reconciled up to ${fmt(through)}.`),
        { statusCode: 409, code: "BANK_PERIOD_RECONCILED" }
      );
    }
  }

  static async appendApyRate(params: {
    instrumentId: string;
    effectiveFromIso: string;
    apy: string | number;
    userId: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }) {
    const inst = await prisma.shortTermInvestmentInstrument.findUnique({
      where: { id: params.instrumentId },
    });
    if (!inst) throw new Error("Instrument not found");
    if (inst.status !== "ACTIVE") throw new Error("Can only add rates to ACTIVE instruments");

    // UAT: capture previous effective rate for immutable audit trail.
    const prev = await prisma.shortTermInvestmentApyRate.findFirst({
      where: {
        instrumentId: params.instrumentId,
        effectiveFrom: { lte: accrualDateFromIso(params.effectiveFromIso) },
      },
      orderBy: { effectiveFrom: "desc" },
    });

    // A rate effective on a day already accrued restates those days (SRD 2.5: the new rate from its effective date
    // forward). Only days still in draft can be restated; posted interest is ledger history, so the change can then
    // take effect from the day after the last posted day.
    const effDay = accrualDateFromIso(params.effectiveFromIso);
    const affected = await prisma.shortTermInvestmentAccrual.findMany({
      where: { instrumentId: params.instrumentId, accrualDate: { gte: effDay } },
      select: { id: true, accrualDate: true, status: true, journalEntryId: true, journalEntry: { select: { status: true } } },
      orderBy: { accrualDate: "asc" },
    });
    const posted = affected.filter((a) => a.status !== "PENDING_POST" || (a.journalEntry && a.journalEntry.status !== "PENDING"));
    if (posted.length) {
      const lastPostedIso = posted[posted.length - 1].accrualDate.toISOString().slice(0, 10);
      throw new Error(
        `Interest from ${params.effectiveFromIso.slice(0, 10)} is already posted to the ledger (through ${lastPostedIso}). A new rate can take effect from ${addOneCalendarDayIso(lastPostedIso)} onwards.`
      );
    }

    const row = await prisma.shortTermInvestmentApyRate.create({
      data: {
        instrumentId: params.instrumentId,
        effectiveFrom: accrualDateFromIso(params.effectiveFromIso),
        apy: normalizeApyInputToDecimal(params.apy),
        createdById: params.userId,
      },
    });

    await AuditService.log({
      userId: params.userId,
      action: "CREATE",
      entityType: "ShortTermInvestmentApyRate",
      entityId: row.id,
      oldValues: prev
        ? { id: prev.id, effectiveFrom: prev.effectiveFrom, apy: prev.apy.toString() }
        : null,
      newValues: {
        id: row.id,
        effectiveFrom: row.effectiveFrom,
        apy: row.apy.toString(),
        ...(affected.length ? { restatedDays: affected.length } : {}),
      },
      ipAddress: params.ipAddress ?? undefined,
      userAgent: params.userAgent ?? undefined,
    });

    if (affected.length) {
      const throughIso = affected[affected.length - 1].accrualDate.toISOString().slice(0, 10);
      const draftJeIds = affected.map((a) => a.journalEntryId).filter((x): x is string => !!x);
      await prisma.$transaction(async (tx) => {
        await tx.shortTermInvestmentAccrual.deleteMany({ where: { id: { in: affected.map((a) => a.id) } } });
        // withdrawn, not deleted: every journal keeps its audit number (no gaps in the sequence)
        if (draftJeIds.length) await tx.journalEntry.updateMany({ where: { id: { in: draftJeIds }, status: "PENDING" }, data: { status: "VOID" } });
      });
      if (draftJeIds.length) {
        const { default: AuditService } = await import("./AuditService");
        for (const jid of draftJeIds) {
          await AuditService.log({ userId: params.userId, action: "VOID", entityType: "JournalEntry", entityId: jid, newValues: { status: "VOID", discardedDraft: true, reason: `Interest restated for the new rate from ${String(row.effectiveFrom.toISOString()).slice(0, 10)}` } }).catch(() => null);
        }
      }
      await this.catchUpAccruals({ instrumentId: params.instrumentId, throughIso, actorId: params.userId });
    }

    return affected.length ? { ...row, restatedDays: affected.length } : row;
  }
}
