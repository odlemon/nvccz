import type { PrismaClient } from '@prisma/client';
import {
  fetchZimrateRates,
  pickUsdZwg,
  type ZimrateRatesPayload,
  type ZimrateUsdZwgRow
} from './ZimrateRateService';
import { fetchRbzUsdZwgAsk, type RbzUsdZwgAsk } from './RbzExchangeRateService';
import { ACCOUNTING_ASK_SOURCES } from '../config/accountingRateBasis';

/**
 * Live Zimrate first. When `UAT_ZIMRATE_FALLBACK=1`, on failure builds a minimal payload from the last
 * USD/ZWG snapshot in the DB plus `UAT_STUB_ZWG_PER_ZAR` (ZWG per 1 ZAR) so USD→ZAR invoice UATs can run offline.
 */
export async function fetchZimrateRatesOrUatFallback(client: PrismaClient): Promise<ZimrateRatesPayload> {
  try {
    return await fetchZimrateRates();
  } catch (e) {
    if (process.env.UAT_ZIMRATE_FALLBACK !== "1") {
      throw e;
    }
    const stored = await getLastStoredUsdZwgFromDb(client);
    if (!stored) {
      throw e;
    }
    const usd = stored.rate;
    const zwgPerZar = Number(process.env.UAT_STUB_ZWG_PER_ZAR ?? "1.65");
    if (!Number.isFinite(zwgPerZar) || zwgPerZar <= 0) {
      throw new Error("UAT_STUB_ZWG_PER_ZAR must be a positive number (ZWG per 1 ZAR)");
    }
    console.warn(
      "[fetchZimrateRatesOrUatFallback] live Zimrate failed; using DB USD/ZWG snapshot + synthetic ZAR/ZWG (UAT only)"
    );
    return {
      data: {
        rates: [
          {
            currency_pair: "USD/ZWG",
            bid: usd,
            ask: usd,
            avg: usd,
            date_label: "uat-fallback"
          },
          {
            currency_pair: "ZAR/ZWG",
            bid: zwgPerZar,
            ask: zwgPerZar,
            avg: zwgPerZar,
            date_label: "uat-fallback"
          }
        ]
      },
      meta: {
        last_updated: "",
        count: 2,
        timestamp: new Date().toISOString()
      }
    };
  }
}

export type UsdZwgResolved =
  | { source: 'zimrate'; row: ZimrateUsdZwgRow; meta: ZimrateRatesPayload['meta'] }
  | { source: 'stored'; rate: number; usedAt: Date };

/**
 * Latest non-null USD/ZWG snapshot saved on any accounting row (same columns the middleware fills).
 */
export async function getLastStoredUsdZwgFromDb(
  client: PrismaClient
): Promise<{ rate: number; usedAt: Date } | null> {
  try {
    const rows = await client.$queryRawUnsafe<Array<{ r: unknown; ts: unknown }>>(`
      SELECT r, ts FROM (
        SELECT \`usd_zwg_rate_snapshot\` + 0 AS r, \`createdAt\` AS ts FROM \`journal_entries\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`expenses\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`revenues\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`invoices\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`created_at\` FROM \`purchase_invoices\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`procurement_invoices\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`credit_notes\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`cashbook_entries\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`assets\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`stock_movements\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`inventory_items\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`depreciation_records\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
        UNION ALL
        SELECT \`usd_zwg_rate_snapshot\` + 0, \`createdAt\` FROM \`asset_disposal_records\`
          WHERE \`usd_zwg_rate_snapshot\` IS NOT NULL
      ) AS x
      WHERE r IS NOT NULL AND r > 0
      ORDER BY ts DESC
      LIMIT 1
    `);
    const row = rows[0];
    if (!row) return null;
    const rate = Number(row.r);
    if (!Number.isFinite(rate) || rate <= 0) return null;
    const usedAt = row.ts instanceof Date ? row.ts : new Date(String(row.ts));
    if (Number.isNaN(usedAt.getTime())) return null;
    return { rate, usedAt };
  } catch (e) {
    console.warn('[UsdZwgRateResolver] last stored rate query failed:', e);
    return null;
  }
}

export async function resolveUsdZwgWithSource(client: PrismaClient): Promise<UsdZwgResolved | null> {
  try {
    const full = await fetchZimrateRates();
    const row = pickUsdZwg(full);
    if (row && typeof row.ask === 'number' && Number.isFinite(row.ask) && row.ask > 0) {
      return { source: 'zimrate', row, meta: full.meta };
    }
    console.warn('[UsdZwgRateResolver] Zimrate response missing an ask quote for USD/ZWG');
  } catch (e) {
    console.warn('[UsdZwgRateResolver] Zimrate unavailable for ask quote:', e);
  }
  // Existing scalar snapshots have no rate-basis metadata. Reusing one here could silently
  // apply the historic mid/average quote after the client asked for ask. Fail closed until
  // an ask quote is available instead of mispricing newly captured transactions.
  return null;
}

export type UsdZwgAskResolved = {
  source: 'rbz';
  row: RbzUsdZwgAsk;
  rate: number;
  rateBasis: 'ASK';
};

/** Accounting-only USD/ZiG rate. Uses the exact ASK RATE published by RBZ, never a calculated midpoint or third-party fallback. */
export async function resolveUsdZwgAskWithSource(): Promise<UsdZwgAskResolved | null> {
  try {
    const row = await fetchRbzUsdZwgAsk();
    return { source: 'rbz', row, rate: row.rate, rateBasis: 'ASK' };
  } catch (e) {
    const error = e as any;
    console.warn('[UsdZwgRateResolver] Official RBZ USD/ZWG ASK unavailable for Accounting:', error?.message || 'source unavailable');
  }
  return null;
}

// Short-lived cache so bulk operations (e.g. backfill) don't hammer Zimrate on every DB write
let _cachedAvg: { value: number; expiresAt: number } | null = null;
/** Separate cache for consolidated reports (live-first path) so middleware DB-first cache stays independent. */
let _cachedConsolidatedUsdZwg: { value: number; expiresAt: number } | null = null;
let _cachedAccountingAsk: { value: number; expiresAt: number } | null = null;
const RATE_CACHE_TTL_MS = 60_000;

/**
 * For Prisma middleware: numeric avg or null. Cached for 60 s.
 * Prefer last stored DB snapshot first so journal/cashbook creates stay fast (Zimrate can take 30s+ or hang on slow networks).
 * Fall back to live Zimrate + stored only when nothing exists in DB yet.
 */
export async function resolveUsdZwgAvgForSnapshot(client: PrismaClient): Promise<number | null> {
  if (_cachedAvg && Date.now() < _cachedAvg.expiresAt) {
    return _cachedAvg.value;
  }
  const r = await resolveUsdZwgWithSource(client);
  if (!r) return null;
  const value = r.source === 'zimrate' ? Number(r.row.ask) : r.rate;
  if (!Number.isFinite(value) || value <= 0) return null;
  _cachedAvg = { value, expiresAt: Date.now() + RATE_CACHE_TTL_MS };
  return value;
}

/**
 * USD/ZWG for consolidated reports: live Zimrate first (`resolveUsdZwgWithSource`), then last stored
 * snapshot from transactions if the API fails or omits USD/ZWG. Does not prefer DB over live (unlike
 * `resolveUsdZwgAvgForSnapshot`, which is optimized for middleware).
 */
export async function resolveUsdZwgAvgForConsolidatedReport(client: PrismaClient): Promise<number | null> {
  if (_cachedConsolidatedUsdZwg && Date.now() < _cachedConsolidatedUsdZwg.expiresAt) {
    return _cachedConsolidatedUsdZwg.value;
  }
  const r = await resolveUsdZwgWithSource(client);
  if (!r) return null;
  const value = r.source === 'zimrate' ? Number(r.row.ask) : r.rate;
  if (!Number.isFinite(value) || value <= 0) return null;
  _cachedConsolidatedUsdZwg = { value, expiresAt: Date.now() + RATE_CACHE_TTL_MS };
  return value;
}

export type StoredAccountingAskDetail = { rate: number; rateDate: Date; source: string | null; capturedAt: Date | null };

/** Latest stored ask-basis USD/ZiG rate on or before a date, with the date and source of the row that supplied it. */
export async function readStoredAccountingAskDetail(client: PrismaClient, asOf?: Date | string | null): Promise<StoredAccountingAskDetail | null> {
  try {
    const currencies = await client.currency.findMany({
      where: { isActive: true, code: { in: ["USD", "ZWG", "ZIG", "ZWL"] } },
      select: { id: true, code: true },
    });
    const usd = currencies.find((currency) => currency.code.toUpperCase() === "USD");
    const local = ["ZWG", "ZIG", "ZWL"].map((code) => currencies.find((currency) => currency.code.toUpperCase() === code)).find(Boolean);
    if (!usd || !local) return null;

    const allowed = { source: { in: ACCOUNTING_ASK_SOURCES }, isActive: true, date: { lte: asOf && !Number.isNaN(new Date(asOf).getTime()) ? new Date(new Date(asOf).setUTCHours(23, 59, 59, 999)) : new Date() } };
    const direct = await client.exchangeRate.findFirst({ where: { ...allowed, fromCurrencyId: usd.id, toCurrencyId: local.id }, orderBy: { date: "desc" } });
    const directRate = Number(direct?.rate);
    if (direct && Number.isFinite(directRate) && directRate > 0) {
      return { rate: directRate, rateDate: direct.date, source: (direct as any).source ?? null, capturedAt: (direct as any).createdAt ?? null };
    }

    const inverse = await client.exchangeRate.findFirst({ where: { ...allowed, fromCurrencyId: local.id, toCurrencyId: usd.id }, orderBy: { date: "desc" } });
    const inverseRate = Number(inverse?.rate);
    if (inverse && Number.isFinite(inverseRate) && inverseRate > 0) {
      return { rate: 1 / inverseRate, rateDate: inverse.date, source: (inverse as any).source ?? null, capturedAt: (inverse as any).createdAt ?? null };
    }
    return null;
  } catch (e) {
    console.warn("[UsdZwgRateResolver] Stored Accounting USD/ZWG ask-rate lookup failed; will try RBZ", (e as any)?.message || "database unavailable");
    return null;
  }
}

/** Read the latest stored ask-basis USD/ZiG rate for Accounting before consulting RBZ for an initial rate. */
/**
 * Default rate for a new invoice: the latest active stored USD/ZiG rate on or before the invoice date, whatever recorded it
 * (the RBZ/Zimrate ask jobs, a manual ask entry, or the configured rate feed — source URL), so a newer feed rate is not
 * skipped in favour of an older ask row. Only rows explicitly recorded on another basis (mid/average/bid) are left out.
 * Falls back to the ask-only lookup when no such row exists.
 */
const NON_ASK_BASIS = /(_MID|_AVG|_BID|^RBZ_AVG$)/i;
export async function readLatestUsdZwgOnOrBefore(client: PrismaClient, asOf?: Date | string | null): Promise<number | null> {
  try {
    const currencies = await client.currency.findMany({ where: { isActive: true, code: { in: ["USD", "ZWG", "ZIG", "ZWL"] } }, select: { id: true, code: true } });
    const usd = currencies.find((c) => c.code.toUpperCase() === "USD");
    const local = ["ZWG", "ZIG", "ZWL"].map((code) => currencies.find((c) => c.code.toUpperCase() === code)).find(Boolean);
    if (!usd || !local) return null;
    const at = asOf && !Number.isNaN(new Date(asOf).getTime()) ? new Date(new Date(asOf).setUTCHours(23, 59, 59, 999)) : new Date();
    const rows = await client.exchangeRate.findMany({
      where: { isActive: true, date: { lte: at }, OR: [{ fromCurrencyId: usd.id, toCurrencyId: local.id }, { fromCurrencyId: local.id, toCurrencyId: usd.id }] },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      take: 20,
    });
    const row = rows.find((r: any) => !NON_ASK_BASIS.test(String(r.source || "")) && Number(r.rate) > 0);
    if (!row) return readStoredAccountingAsk(client, asOf);
    const isDirect = row.fromCurrencyId === usd.id;
    // a same-date direct and inverse pair: prefer the direct row
    const sameDayDirect = !isDirect ? rows.find((r: any) => r.fromCurrencyId === usd.id && +new Date(r.date) === +new Date(row.date) && !NON_ASK_BASIS.test(String(r.source || "")) && Number(r.rate) > 0) : null;
    if (sameDayDirect) return Number(sameDayDirect.rate);
    return isDirect ? Number(row.rate) : 1 / Number(row.rate);
  } catch (e) {
    return readStoredAccountingAsk(client, asOf);
  }
}

export async function readStoredAccountingAsk(client: PrismaClient, asOf?: Date | string | null): Promise<number | null> {
  return (await readStoredAccountingAskDetail(client, asOf))?.rate ?? null;
}

/** RBZ-published ASK RATE for Accounting transaction snapshots and Accounting reports only. */
export async function resolveUsdZwgAskForAccounting(client?: PrismaClient): Promise<number | null> {
  if (client) {
    const stored = await readStoredAccountingAsk(client);
    if (stored != null) {
      _cachedAccountingAsk = { value: stored, expiresAt: Date.now() + RATE_CACHE_TTL_MS };
      return stored;
    }
  }
  if (_cachedAccountingAsk && Date.now() < _cachedAccountingAsk.expiresAt) return _cachedAccountingAsk.value;
  const resolved = await resolveUsdZwgAskWithSource();
  if (!resolved || !Number.isFinite(resolved.rate) || resolved.rate <= 0) return null;
  _cachedAccountingAsk = { value: resolved.rate, expiresAt: Date.now() + RATE_CACHE_TTL_MS };
  return resolved.rate;
}

/** Force-invalidate the rate cache (call after manual rate updates). */
export function invalidateUsdZwgRateCache(): void {
  _cachedAvg = null;
  _cachedConsolidatedUsdZwg = null;
  _cachedAccountingAsk = null;
}
