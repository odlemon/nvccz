import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";

export class VATService {
  /**
   * Active VAT rate is stored in DB (`vat_rates.is_active = true`).
   * We keep a small in-memory cache to avoid querying on every line-item calculation.
   */
  private static cachedDecimalRate: number = 0.15;
  private static lastLoadedAtMs: number = 0;
  private static refreshInFlight: Promise<number> | null = null;
  /** currencyId -> decimal rate from `accounting_currency_vat_rates` (Settings > VAT rates). Null until loaded / table absent. */
  private static currencyRates: Map<string, number> | null = null;
  static readonly DEFAULT_CURRENCY_RATE = 0.15;
  private static readonly CACHE_TTL_MS = 30_000;

  static async refreshActiveVatRate(force = false): Promise<number> {
    const now = Date.now();
    if (!force && now - this.lastLoadedAtMs < this.CACHE_TTL_MS) {
      return this.cachedDecimalRate;
    }
    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = (async () => {
      const row = await prisma.vatRate.findFirst({
        where: { isActive: true },
        // the standard rate is the highest active one (a 0% exempt row may be newer)
        orderBy: [{ rateDecimal: "desc" }, { createdAt: "desc" }]
      });
      if (row) {
        const n = Number(row.rateDecimal);
        if (Number.isFinite(n) && n >= 0) {
          this.cachedDecimalRate = n;
        }
      }
      await this.loadCurrencyRates();
      this.lastLoadedAtMs = Date.now();
      return this.cachedDecimalRate;
    })().finally(() => {
      this.refreshInFlight = null;
    });

    return this.refreshInFlight;
  }

  private static async loadCurrencyRates(): Promise<void> {
    try {
      const rows = await prisma.$queryRawUnsafe<Array<{ currency_id: string; rate_decimal: any }>>(
        "SELECT currency_id, rate_decimal FROM accounting_currency_vat_rates"
      );
      const m = new Map<string, number>();
      for (const r of rows) {
        const n = Number(r.rate_decimal);
        if (Number.isFinite(n) && n >= 0 && n <= 1) m.set(r.currency_id, n);
      }
      this.currencyRates = m;
    } catch {
      this.currencyRates = null; // table not migrated in this environment: keep the single active rate
    }
  }

  /**
   * Default VAT rate (decimal) for a document in this currency: the currency's row under Settings > VAT rates, 15% when the
   * currency has none. Without a currency (or before the per-currency table exists) it is the single active rate.
   * A rate given on the document itself always wins over this default.
   */
  static getDecimalRateForCurrency(currencyId?: string | null): number {
    const base = this.getCachedDecimalRate();
    if (!currencyId || !this.currencyRates) return base;
    const r = this.currencyRates.get(currencyId);
    return r == null ? this.DEFAULT_CURRENCY_RATE : r;
  }

  /** Async form of getDecimalRateForCurrency that refreshes the cache first (use at the start of a request). */
  static async rateForCurrency(currencyId?: string | null): Promise<number> {
    await this.refreshActiveVatRate().catch(() => undefined);
    return this.getDecimalRateForCurrency(currencyId);
  }

  /** Per-currency rows for the Settings page (every active currency, 15% where no row is stored). */
  static async listCurrencyRates(): Promise<Array<{ currencyId: string; code: string; name: string; isDefault: boolean; rateDecimal: number; ratePercent: number; stored: boolean; updatedAt: Date | null }>> {
    const rows = await prisma.$queryRawUnsafe<Array<any>>(
      `SELECT c.id, c.code, c.name, c.isDefault, v.rate_decimal, v.updated_at FROM currencies c LEFT JOIN accounting_currency_vat_rates v ON v.currency_id = c.id WHERE c.isActive = 1 ORDER BY c.isDefault DESC, c.code ASC`
    );
    return rows.map((r) => {
      const rate = r.rate_decimal == null ? this.DEFAULT_CURRENCY_RATE : Number(r.rate_decimal);
      return { currencyId: r.id, code: r.code, name: r.name, isDefault: !!r.isDefault, rateDecimal: rate, ratePercent: Math.round(rate * 1e6) / 1e4, stored: r.rate_decimal != null, updatedAt: r.updated_at ?? null };
    });
  }

  static async setCurrencyRate(currencyId: string, rateDecimal: number, userId?: string | null): Promise<void> {
    const { randomUUID } = await import("crypto");
    await prisma.$executeRawUnsafe(
      `INSERT INTO accounting_currency_vat_rates (id, currency_id, rate_decimal, updated_by_id) VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE rate_decimal = VALUES(rate_decimal), updated_by_id = VALUES(updated_by_id)`,
      randomUUID(), currencyId, rateDecimal, userId ?? null
    );
    await this.refreshActiveVatRate(true);
  }

  /** Synchronous accessor used by existing callers (value stays fresh via `refreshActiveVatRate`). */
  private static getCachedDecimalRate(): number {
    // Best-effort background refresh if stale.
    if (Date.now() - this.lastLoadedAtMs > this.CACHE_TTL_MS && !this.refreshInFlight) {
      void this.refreshActiveVatRate(false);
    }
    return this.cachedDecimalRate;
  }

  /** VAT contained in a VAT-inclusive (gross) amount: gross x rate / (1 + rate), to 2 dp. */
  static vatFromGross(gross: number, rate: number): number {
    if (!(rate > 0)) return 0;
    // Decimal, half-up: float Math.round misses exact half-cents
    return Number(new Decimal(String(gross)).times(String(rate)).div(new Decimal(1).plus(String(rate))).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
  }

  /** Decimal multiplier for standard rate (use for line-item `vatRate` fields, etc.). */
  static getDecimalRate(): number {
    return this.getCachedDecimalRate();
  }

  /**
   * Cashbook / CSV codes that map to the standard rate. Label `15%` means "standard rate" (15.5%).
   */
  /**
   * A general-ledger cashbook line may carry a blank code, 15% / 15.5% (standard rate), 0% or EXEMPT. Anything else is refused
   * instead of being silently treated as zero-rated, and an Input VAT code is refused on a receipt (sales) line, an Output
   * VAT code on a payment (purchase) line. Returns the refusal message, or null when the code can be used.
   */
  static cashbookVatCodeError(vatCode: string | undefined | null, direction: 'RECEIPT' | 'PAYMENT'): string | null {
    const raw = String(vatCode ?? '').trim();
    if (raw === '') return null;
    const c = raw.toUpperCase().replace(/\s+/g, '');
    if (['15%', '15.5%', 'STANDARD', '0%', 'EXEMPT'].includes(c)) return null;
    const allowed = 'Use 15%, 0% or EXEMPT.';
    if (direction === 'RECEIPT' && /^INPUT/.test(c)) return `The Input VAT code "${raw}" cannot be used on a receipt (sales) line. ${allowed}`;
    if (direction === 'PAYMENT' && /^OUTPUT/.test(c)) return `The Output VAT code "${raw}" cannot be used on a payment (purchase) line. ${allowed}`;
    return `The VAT code "${raw}" is not recognised. ${allowed}`;
  }

  static standardRateFromVatCode(vatCode: string | undefined | null, currencyId?: string | null): number {
    if (vatCode == null || String(vatCode).trim() === '') return 0;
    const c = String(vatCode).trim().toUpperCase().replace(/\s+/g, '');
    if (c === '15%' || c === '15.5%' || c === 'STANDARD') return this.getDecimalRateForCurrency(currencyId);
    return 0;
  }

  /**
   * Calculate VAT amount from a given amount
   * @param amount - The base amount (excluding VAT)
   * @returns The VAT amount
   */
  static calculateVAT(amount: number | Decimal, currencyId?: string | null): number {
    const numericAmount = typeof amount === 'number' ? amount : parseFloat(amount.toString());
    const rate = this.getDecimalRateForCurrency(currencyId);
    return Number(new Decimal(String(numericAmount)).times(String(rate)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)); // 2 dp, half-up (float Math.round misses exact half-cents)
  }

  /**
   * Calculate total amount including VAT
   * @param baseAmount - The base amount (excluding VAT)
   * @returns The total amount including VAT
   */
  static calculateTotalWithVAT(baseAmount: number | Decimal): number {
    const numericAmount = typeof baseAmount === 'number' ? baseAmount : parseFloat(baseAmount.toString());
    const rate = this.getCachedDecimalRate();
    return Math.round(numericAmount * (1 + rate) * 100) / 100;
  }

  /**
   * Extract VAT amount from a total amount that includes VAT
   * @param totalAmount - The total amount including VAT
   * @returns The VAT amount
   */
  static extractVATFromTotal(totalAmount: number | Decimal): number {
    const numericAmount = typeof totalAmount === 'number' ? totalAmount : parseFloat(totalAmount.toString());
    const rate = this.getCachedDecimalRate();
    const baseAmount = numericAmount / (1 + rate);
    return Math.round((numericAmount - baseAmount) * 100) / 100;
  }

  /**
   * Get the VAT rate as a percentage
   * @returns The VAT rate as a percentage
   */
  static getVATRate(currencyId?: string | null): number {
    return this.getDecimalRateForCurrency(currencyId) * 100;
  }

  /**
   * Check if an amount is VAT eligible
   * @param amount - The amount to check
   * @param isTaxable - Whether the transaction is taxable
   * @returns True if VAT should be applied
   */
  static isVATEligible(amount: number | Decimal, isTaxable: boolean): boolean {
    if (!isTaxable) return false;
    const numericAmount = typeof amount === 'number' ? amount : parseFloat(amount.toString());
    return numericAmount > 0;
  }
}

export default VATService; 