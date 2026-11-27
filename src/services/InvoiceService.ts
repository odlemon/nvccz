// @ts-nocheck
import { Prisma, PrismaClient, Invoice, Customer, Currency } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import { prismaJournalEntryRateSelect } from "../config/accountingSnapshotResponseSelect";
import VATService from "./VATService";
import JournalEntryService, { CreateInvoiceJournalEntryParams } from "./JournalEntryService";
import AuditService from "./AuditService";
import { resolveUsdZwgAskForAccounting, readStoredAccountingAsk, readLatestUsdZwgOnOrBefore } from "./UsdZwgRateResolver";
import { MultiCurrencyService } from "./MultiCurrencyService";
import {
  buildInvoiceEquivalentAtCreation,
  type InvoiceEquivalentAtCreation
} from "../utils/invoiceEquivalentAtCreation";
import PeriodLockService from "./PeriodLockService";
import { nextUnifiedInvoiceNumber } from "../utils/accountingDocumentNumbers";

export type { InvoiceEquivalentAtCreation };

export interface CreateInvoiceParams {
  /** Document-level VAT rate (decimal); overrides the currency default for lines without their own VAT code. */
  vatRate?: number;
  customerId: string;
  /** When payment is due; defaults to the invoice date plus the customer's payment terms (30 days if none). */
  dueDate?: Date | null;
  amount: number;
  currencyId: string;
  transactionDate: Date;
  description: string;
  items?: any[]; // JSON array of invoice line items
  invoiceNumber?: string;
  isTaxable: boolean;
  createdById: string;
  /** Optional override; normally omitted so middleware sets USD/ZWG from Zimrate / stored snapshot. */
  exchangeRateAtCreation?: number;
  /**
   * When set with exchangeRateAtCreation, skips extra Zimrate calls in Prisma middleware and invoice JE create.
   * Use the same USD/ZWG avg you already fetched (e.g. scripts / bulk jobs).
   */
  usdZwgRateSnapshot?: number;
}

export interface MarkAsPaidParams {
  paymentMethod?: string;
  paymentCurrencyId?: string; // Currency used for payment
  /** Required for cross-currency: actual amount received in payment currency (e.g. ZAR). */
  paymentAmount?: number;
  /** ZAR bank used for settlement (USD invoice paid in ZAR). */
  bankId?: string;
  /**
   * Optional USD→ZWL (ZiG) rate at payment for `ForexGainLoss.exchangeRate` when paying USD in ZWL.
   * Omit to resolve from `exchange_rates` (may fail if none configured).
   */
  paymentExchangeRate?: number;
}

/** Populated on successful mark-as-paid: normalized conversion + realized FX for API clients. */
export type PaymentSettlementPath =
  | "SAME_CURRENCY"
  | "LEGACY_INVOICE_RATE"
  | "USD_ZWL"
  | "USD_ZWL_ZAR";

export interface PaymentSettlementConvertedAmounts {
  invoiceTotalInInvoiceCurrency: number;
  invoiceCurrencyCode: string;
  /** Functional/book amount at invoice (e.g. USD total × exchangeRateAtCreation → ZWL). */
  bookValueAtInvoiceCreation?: number;
  bookCurrencyCode?: string;
  /** Actual or implied settlement in payment currency. */
  paymentAmountInPaymentCurrency: number;
  paymentCurrencyCode: string;
  /** Payment expressed in book currency when different from payment currency (e.g. ZWL equivalent of ZAR received). */
  paymentEquivalentInBookCurrency?: number;
  /** Obligation in payment currency at payment-date cross (USD→ZAR path). */
  obligationInPaymentCurrency?: number;
  /** Snapshot rate: local (ZWL/ZWG) per 1 invoice unit at creation, when set on invoice. */
  exchangeRateAtCreation?: number;
}

export interface PaymentSettlementRealizedFx {
  forexGainLossId: string;
  gainLossType: "GAIN" | "LOSS";
  /** Magnitude in book/functional currency (matches `ForexGainLoss.gainLossAmount` semantics). */
  amountInBookCurrency: number;
  bookCurrencyCode: string;
  /** Optional: absolute ZAR difference between cash received and AR clearance (USD→ZAR path). */
  amountInPaymentCurrency?: number;
  paymentCurrencyCode?: string;
  paymentJournalEntryId?: string;
}

export interface PaymentSettlementSummary {
  path: PaymentSettlementPath;
  convertedAmounts: PaymentSettlementConvertedAmounts;
  realizedGainLoss?: PaymentSettlementRealizedFx | null;
  /** Short note for non–forex paths (legacy conversion). */
  note?: string;
  /** Same-currency partial payment (open-item); full settlement omits this. */
  partialPayment?: {
    amountPaidThisCall: number;
    outstandingAfter: number;
    invoiceTotal: number;
  };
}

export interface InvoiceWithRelations extends Invoice {
  customer: Customer;
  currency: Currency;
  paymentCurrency?: Currency | null;
  journalEntry?: {
    id: string;
    referenceNumber: string;
    status: string;
  } | null;
  /** Total in the paired currency at creation-time USD/ZWG snapshot (USD ↔ ZWL/ZWG only). */
  equivalentAtCreation?: InvoiceEquivalentAtCreation | null;
  /** Populated when mark-as-paid used a cross-currency path (e.g. USD invoice settled in ZAR). */
  crossCurrencyPayment?: Record<string, unknown>;
  /** Populated on mark-as-paid: stable fields for conversions + realized gain/loss. */
  paymentSettlement?: PaymentSettlementSummary;
  /** Related forex rows when included (list/detail). */
  forexGainLoss?: unknown[];
}

export class InvoiceService {
  private static async getUsdLocalCurrencyLookup(): Promise<{
    usd: { id: string; code: string; name: string; symbol: string } | null;
    local: { id: string; code: string; name: string; symbol: string } | null;
  }> {
    const rows = await prisma.currency.findMany({
      where: { isActive: true, code: { in: ["USD", "ZWL", "ZWG", "ZIG"] } },
      select: { id: true, code: true, name: true, symbol: true }
    });
    const usd = rows.find((r) => r.code.toUpperCase() === "USD") ?? null;
    const local =
      rows.find((r) => r.code.toUpperCase() === "ZWG") ??
      rows.find((r) => r.code.toUpperCase() === "ZWL") ??
      rows.find((r) => r.code.toUpperCase() === "ZIG") ??
      null;
    return { usd, local };
  }

  /** Include graph for invoice API (list, detail, mark-as-paid response). */
  private static invoiceApiInclude() {
    return {
      customer: true,
      vendor: true,
      currency: true,
      paymentCurrency: true,
      forexGainLoss: {
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          transactionDate: true,
          gainLossType: true,
          gainLossAmount: true,
          originalAmount: true,
          convertedAmount: true,
          exchangeRate: true,
          journalEntryId: true,
          description: true,
          createdAt: true,
          fromCurrency: { select: { id: true, code: true, symbol: true } },
          toCurrency: { select: { id: true, code: true, symbol: true } }
        }
      },
      journalEntry: {
        select: {
          id: true,
          referenceNumber: true,
          status: true,
          ...prismaJournalEntryRateSelect
        }
      }
    };
  }

  private static paymentSnapshotsForDb(
    paymentSettlement: PaymentSettlementSummary | null | undefined,
    crossCurrencyPayment: Record<string, unknown> | null | undefined
  ) {
    return {
      paymentSettlementSnapshot:
        paymentSettlement == null ? null : JSON.parse(JSON.stringify(paymentSettlement)),
      crossCurrencyPaymentSnapshot:
        crossCurrencyPayment == null ? null : JSON.parse(JSON.stringify(crossCurrencyPayment))
    };
  }

  /** Map DB JSON columns to API fields `paymentSettlement` / `crossCurrencyPayment`. */
  private static applyPaymentSnapshotFields(inv: Record<string, unknown> | null) {
    if (!inv) return null;
    const o = { ...inv };
    if (o.paymentSettlementSnapshot != null && typeof o.paymentSettlementSnapshot === "object") {
      o.paymentSettlement = o.paymentSettlementSnapshot;
    }
    if (o.crossCurrencyPaymentSnapshot != null && typeof o.crossCurrencyPaymentSnapshot === "object") {
      o.crossCurrencyPayment = o.crossCurrencyPaymentSnapshot;
    }
    delete o.paymentSettlementSnapshot;
    delete o.crossCurrencyPaymentSnapshot;
    return o;
  }

  private static async attachEquivalent<T extends InvoiceWithRelations>(
    invoice: T | null
  ): Promise<(T & { equivalentAtCreation: InvoiceEquivalentAtCreation | null }) | null> {
    if (!invoice) return null;
    const lookup = await this.getUsdLocalCurrencyLookup();
    const merged = {
      ...invoice,
      equivalentAtCreation: buildInvoiceEquivalentAtCreation(invoice, lookup)
    };
    return this.applyPaymentSnapshotFields(merged) as any;
  }

  private static async attachEquivalentMany<T extends InvoiceWithRelations>(
    invoices: T[]
  ): Promise<Array<T & { equivalentAtCreation: InvoiceEquivalentAtCreation | null }>> {
    if (!invoices.length) return [];
    const lookup = await this.getUsdLocalCurrencyLookup();
    return invoices.map((inv) =>
      this.applyPaymentSnapshotFields({
        ...inv,
        equivalentAtCreation: buildInvoiceEquivalentAtCreation(inv, lookup)
      }) as any
    );
  }

  /**
   * Create a new DRAFT invoice with automatic VAT calculation. A draft has no ledger impact: no journal entry is
   * created here. The sale journal is built when the invoice is submitted (see sendInvoice).
   */
  static async createInvoice(params: CreateInvoiceParams): Promise<InvoiceWithRelations> {
    try {
      // Use the same active VAT rate shown by the invoice form, rather than the
      // service's initial/stale fallback value.
      await VATService.refreshActiveVatRate();
      const {
        customerId,
        amount,
        currencyId,
        transactionDate,
        description,
        items,
        invoiceNumber,
        isTaxable,
        createdById
      } = params;

      // Validate input parameters
      if (!amount || amount <= 0) {
        throw new Error("Amount must be greater than zero");
      }
      if (!description || description.trim().length === 0) {
        throw new Error("Description is required");
      }
      
      const { CustomerApprovalService } = await import("./CustomerApprovalService");
      await CustomerApprovalService.assertUsable(customerId);
      // Validate that customer and currency exist
      await this.validateInvoiceData(customerId, currencyId);

      let lineItems = Array.isArray(items) ? items : [];
      if (lineItems.length === 0 && Number(amount) > 0) {
        lineItems = [{ quantity: 1, unitPrice: Number(amount), description: "Line" }];
      }
      this.validateInvoiceLineItems(lineItems, amount);

      // VAT per line (each line's own code, else the active rate); invoice VAT is the sum.
      const lineVat = await this.applyLineVat(lineItems, !!isTaxable && Number(amount) > 0, currencyId, params.vatRate);
      lineItems = lineVat.items;
      const vatAmount: number = lineVat.vatAmount;
      const totalAmount: number = Number(amount) + Number(vatAmount);

      // Omit exchangeRateAtCreation unless client supplied a finite number; otherwise middleware fills from Zimrate/DB snapshot.
      // Otherwise use the stored rate in force on the invoice date (not today's rate).
      // latest rate on or before the invoice date (UAT: a 27 Nov invoice took the 13 Nov ask row and skipped the 25/26 Nov feed rates)
      const datedRate = await readLatestUsdZwgOnOrBefore(prisma as any, transactionDate).catch(() => null);
      const datedRateDec = datedRate != null && datedRate > 0 ? new Decimal(datedRate) : undefined;
      const manualExRate =
        params.exchangeRateAtCreation != null && Number.isFinite(Number(params.exchangeRateAtCreation))
          ? new Decimal(params.exchangeRateAtCreation)
          : datedRateDec;
      const manualUsdZwgSnap =
        params.usdZwgRateSnapshot != null && Number.isFinite(Number(params.usdZwgRateSnapshot))
          ? new Decimal(params.usdZwgRateSnapshot)
          : datedRateDec;

      await PeriodLockService.assertModuleDateOpen({
        moduleCode: "AR",
        accountingDate: transactionDate,
        userId: createdById,
        source: "API",
        actionType: "CREATE_INVOICE",
      });

      const { updatedInvoice } = await prisma.$transaction(
        async (tx) => {
          const finalInvoiceNumber =
            invoiceNumber ||
            (await nextUnifiedInvoiceNumber(tx, new Date(transactionDate)));

          const invoice = await tx.invoice.create({
            data: {
              customerId,
              amount: new Decimal(amount),
              vatAmount: new Decimal(vatAmount),
              totalAmount: new Decimal(totalAmount),
              currencyId,
              transactionDate,
              dueDate: await (async () => {
                if (params.dueDate && !Number.isNaN(new Date(params.dueDate).getTime())) return new Date(params.dueDate);
                const c = await tx.customer.findUnique({ where: { id: customerId }, select: { paymentTerms: true } }).catch(() => null);
                const m = String(c?.paymentTerms ?? '').match(/\d+/); // terms are text ("30", "Net 30")
                const days = m && Number(m[0]) > 0 ? Number(m[0]) : 30;
                return new Date(new Date(transactionDate).getTime() + days * 86400000);
              })(),
              description,
              items: lineItems,
              invoiceNumber: finalInvoiceNumber,
              isTaxable,
              status: "DRAFT",
              createdById,
              ...(manualExRate != null ? { exchangeRateAtCreation: manualExRate } : {}),
              ...(manualUsdZwgSnap != null ? { usdZwgRateSnapshot: manualUsdZwgSnap } : {}),
              outstandingAmount: new Decimal(totalAmount)
            },
            include: this.invoiceApiInclude()
          });

          return { updatedInvoice: invoice };
        },
        {
          maxWait: 10000,
          timeout: 30000,
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        }
      );

      await AuditService.log({
        userId: createdById,
        action: "CREATE",
        entityType: "Invoice",
        entityId: updatedInvoice.id,
        newValues: updatedInvoice
      });

      return (await this.attachEquivalent(updatedInvoice)) as InvoiceWithRelations;
    } catch (error: any) {
      if (error && typeof error.status === 'number' && error.status < 500) { error.statusCode = error.status; throw error; }
      throw new Error(`Failed to create invoice: ${error.message}`);
    }
  }

  /**
   * Per-line VAT. Each line may carry a `vatRateId` (a code from vat_rates, for example a 15% code or an exempt 0%
   * code); a line without one uses the active rate. Returns the lines with their rate and VAT stored, and the
   * invoice VAT as the sum of the per-line VAT (each line rounded to cents). Not taxable: all lines carry 0.
   */
  private static async applyLineVat(items: any[], isTaxable: boolean, currencyId?: string | null, docRate?: number): Promise<{ items: any[]; vatAmount: number }> {
    const rates = await prisma.vatRate.findMany({ where: { isActive: true } });
    const byId = new Map(rates.map((r) => [r.id, Number(r.rateDecimal)]));
    // a line without its own VAT code takes the invoice currency's rate (Settings > VAT rates)
    const defaultRate = docRate != null && Number.isFinite(docRate) ? docRate : await VATService.rateForCurrency(currencyId);
    let vatAmount = 0;
    const out = items.map((row: any, i: number) => {
      const net = Math.round(Number(row.quantity) * Number(row.unitPrice) * 100) / 100;
      let rate = 0;
      if (isTaxable) {
        if (row.vatRateId) {
          if (!byId.has(row.vatRateId)) throw new Error(`Invoice line ${i + 1}: VAT code is not active`);
          rate = byId.get(row.vatRateId) as number;
        } else {
          rate = defaultRate;
        }
      }
      const lineVat = Number(new Decimal(String(net)).times(String(rate)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
      vatAmount += lineVat;
      return { ...row, vatRate: rate, vatAmount: lineVat };
    });
    return { items: out, vatAmount: Math.round(vatAmount * 100) / 100 };
  }

  /**
   * Fail fast before any DB write: lines must be valid and sum to the header net amount.
   */
  private static validateInvoiceLineItems(items: unknown, netAmount: number): void {
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error("At least one invoice line item is required");
    }
    let sum = 0;
    for (let i = 0; i < items.length; i++) {
      const row = items[i];
      if (row == null || typeof row !== "object") {
        throw new Error(`Invoice line ${i + 1} is invalid`);
      }
      const q = Number(row.quantity);
      const u = Number(row.unitPrice);
      if (!Number.isFinite(q) || q <= 0) {
        throw new Error(`Invoice line ${i + 1}: quantity must be a positive number`);
      }
      if (!Number.isFinite(u) || u < 0) {
        throw new Error(`Invoice line ${i + 1}: unitPrice must be a non-negative number`);
      }
      sum += q * u;
    }
    const net = Number(netAmount);
    if (Math.abs(sum - net) > 0.02) {
      throw new Error(
        `Line item totals (${sum.toFixed(2)}) do not match invoice net amount (${net.toFixed(2)})`
      );
    }
  }

  /**
   * Validate that customer, category, and currency exist
   */
  private static async validateInvoiceData(customerId: string, currencyId: string): Promise<void> {
    const [customer, currency] = await Promise.all([
      prisma.customer.findUnique({ where: { id: customerId } }),
      prisma.currency.findUnique({ where: { id: currencyId } })
    ]);

    if (!customer) {
      throw new Error("Customer not found");
    }
    if (!currency) {
      throw new Error("Currency not found");
    }
  }

  /**
   * Get invoice by ID with relations
   */
  static async getInvoiceById(id: string): Promise<InvoiceWithRelations | null> {
    try {
      const invoice = await prisma.invoice.findUnique({
        where: { id },
        include: this.invoiceApiInclude()
      });
      return (await this.attachEquivalent(invoice)) as InvoiceWithRelations | null;
    } catch (error: any) {
      throw new Error(`Failed to get invoice: ${error.message}`);
    }
  }

  /**
   * Get invoices with filtering and pagination
   */
  static async getInvoices(params: {
    page?: number;
    limit?: number;
    customerId?: string;
    currencyId?: string;
    startDate?: Date;
    endDate?: Date;
    status?: string;
    search?: string;
  }): Promise<{
    invoices: InvoiceWithRelations[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    try {
      const {
        page = 1,
        limit = 10,
        customerId,
        currencyId,
        startDate,
        endDate,
        status,
        search
      } = params;

      const skip = (page - 1) * limit;

      // Build where clause
      const where: any = { isActive: true };

      if (customerId) where.customerId = customerId;
      if (search?.trim()) where.OR = [
        { invoiceNumber: { contains: search.trim() } },
        { description: { contains: search.trim() } },
        { customer: { name: { contains: search.trim() } } },
      ];
      if (currencyId) where.currencyId = currencyId;
      if (status) {
        const s = String(status).toUpperCase();
        if (s === "OPEN") {
          where.status = { in: ["SENT", "PARTIALLY_PAID"] };
          where.outstandingAmount = { gt: 0 };
        } else {
          where.status = status;
        }
      } else {
        // a voided invoice stays reachable by asking for status VOID, but is not part of the default list
        where.status = { not: "VOID" };
      }
      if (startDate || endDate) {
        where.transactionDate = {};
        if (startDate) where.transactionDate.gte = startDate;
        if (endDate) where.transactionDate.lte = endDate;
      }

      const [invoices, total] = await Promise.all([
        prisma.invoice.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: this.invoiceApiInclude()
        }),
        prisma.invoice.count({ where })
      ]);

      const withEquiv = await this.attachEquivalentMany(invoices);

      return {
        invoices: withEquiv as InvoiceWithRelations[],
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      };
    } catch (error: any) {
      throw new Error(`Failed to get invoices: ${error.message}`);
    }
  }

  /**
   * Update an invoice with proper double-entry bookkeeping
   */
  /**
   * Sales invoice edit lock. Only a DRAFT that has not been sent for approval may be edited; anything awaiting approval,
   * submitted, posted, part-paid, paid or void is locked. Throws an error carrying statusCode 409.
   */
  static async assertInvoiceEditable(id: string): Promise<void> {
    const inv = await prisma.invoice.findUnique({
      where: { id },
      select: { invoiceNumber: true, status: true, approvalRequestedAt: true, journalEntry: { select: { status: true } } },
    });
    if (!inv) return; // the update itself reports "Invoice not found"
    const status = String(inv.status);
    const posted = inv.journalEntry?.status === "POSTED";
    const awaiting = !!inv.approvalRequestedAt;
    if (status === "DRAFT" && !posted && !awaiting) return;
    const label = status === "DRAFT" ? (awaiting ? "awaiting approval" : "posted") : status === "PARTIALLY_PAID" ? "partially paid" : status === "SENT" ? "submitted" : status.toLowerCase();
    const err: any = new Error(`Invoice ${inv.invoiceNumber || id} is ${label} and can no longer be edited. Void it or issue a credit note instead.`);
    err.statusCode = 409;
    throw err;
  }

  static async updateInvoice(id: string, updateData: Partial<CreateInvoiceParams>): Promise<InvoiceWithRelations> {
    await this.assertInvoiceEditable(id);
    if (updateData?.customerId) {
      const { CustomerApprovalService } = await import("./CustomerApprovalService");
      await CustomerApprovalService.assertUsable(updateData.customerId);
    }
    try {
      // Get the current invoice
      const currentInvoice = await this.getInvoiceById(id);
      if (!currentInvoice) {
        throw new Error("Invoice not found");
      }

      // Check if this is a financial update (amount, VAT, taxable status)
      const isFinancialUpdate = updateData.amount !== undefined || 
                               updateData.isTaxable !== undefined ||
                               updateData.vatAmount !== undefined;

      // If invoice is POSTED and this is a financial update, we need to create reversals
      if (
        (currentInvoice.status === "SENT" || currentInvoice.status === "PARTIALLY_PAID") &&
        isFinancialUpdate
      ) {
        // Create reversal journal entry for the current invoice
        await JournalEntryService.createReversalInvoiceJournalEntry({
          customerId: currentInvoice.customerId,
          amount: Number(currentInvoice.amount),
          vatAmount: Number(currentInvoice.vatAmount),
          totalAmount: Number(currentInvoice.totalAmount),
          currencyId: currentInvoice.currencyId,
          transactionDate: currentInvoice.transactionDate,
          description: currentInvoice.description,
          invoiceNumber: currentInvoice.invoiceNumber || "",
          isTaxable: currentInvoice.isTaxable,
          createdById: currentInvoice.createdById
        });
      }

      // Calculate new amounts if amount or taxable status changed
      let newAmount = Number(currentInvoice.amount);
      let newVatAmount = Number(currentInvoice.vatAmount);
      let newTotalAmount = Number(currentInvoice.totalAmount);
      let newIsTaxable = currentInvoice.isTaxable;

      if (updateData.amount !== undefined) {
        newAmount = updateData.amount;
      }
      if (updateData.isTaxable !== undefined) {
        newIsTaxable = updateData.isTaxable;
      }

      // Recalculate VAT and total if needed
      let updatedLineItems: any[] | undefined;
      if (updateData.amount !== undefined || updateData.isTaxable !== undefined) {
        if (Array.isArray((updateData as any).items) && (updateData as any).items.length > 0) {
          this.validateInvoiceLineItems((updateData as any).items, newAmount);
          const lv = await this.applyLineVat((updateData as any).items, VATService.isVATEligible(newAmount, newIsTaxable), currentInvoice.currencyId);
          updatedLineItems = lv.items;
          newVatAmount = lv.vatAmount;
        } else {
          newVatAmount = VATService.isVATEligible(newAmount, newIsTaxable)
            ? VATService.calculateVAT(newAmount, currentInvoice.currencyId)
            : 0;
        }
        newTotalAmount = Math.round((newAmount + newVatAmount) * 100) / 100;
      }

      // Build Prisma-safe update payload — strip fields that aren't direct scalar columns
      const {
        customerId: newCustomerId,
        currencyId: newCurrencyId,
        items: _items,
        invoiceDate: _invoiceDate,
        createdById: _createdById,
        invoiceNumber: _invoiceNumber,
        exchangeRateAtCreation: _rateAtCreation,
        usdZwgRateSnapshot: _rateSnapshot,
        ...safeUpdateFields
      } = updateData as Record<string, any>;

      const prismaData: Record<string, any> = {
        ...safeUpdateFields,
        amount: new Decimal(newAmount),
        vatAmount: new Decimal(newVatAmount),
        totalAmount: new Decimal(newTotalAmount),
        isTaxable: newIsTaxable,
        ...(updatedLineItems ? { items: updatedLineItems } : {}),
        // A draft has no receipts yet: what is owed follows the edited total (otherwise it keeps the old amount).
        ...(currentInvoice.status === "DRAFT" ? { outstandingAmount: new Decimal(Math.max(0, newTotalAmount - Number((currentInvoice as any).paidAmount || 0))) } : {}),
      };

      if (newCustomerId && newCustomerId !== currentInvoice.customerId) {
        prismaData.customer = { connect: { id: newCustomerId } };
      }
      if (newCurrencyId && newCurrencyId !== currentInvoice.currencyId) {
        prismaData.currency = { connect: { id: newCurrencyId } };
      }

      const before = currentInvoice;
      const updatedInvoice = await prisma.invoice.update({
        where: { id },
        data: prismaData,
        include: this.invoiceApiInclude()
      });

      // If this was a financial update on a POSTED invoice, create new journal entry
      if (
        (currentInvoice.status === "SENT" || currentInvoice.status === "PARTIALLY_PAID") &&
        isFinancialUpdate
      ) {
        const journalEntryResult = await JournalEntryService.createInvoiceJournalEntry({
          customerId: updatedInvoice.customerId,
          
          amount: newAmount,
          vatAmount: newVatAmount,
          totalAmount: newTotalAmount,
          currencyId: updatedInvoice.currencyId,
          transactionDate: updatedInvoice.transactionDate,
          description: updatedInvoice.description,
          invoiceNumber: updatedInvoice.invoiceNumber || "",
          isTaxable: newIsTaxable,
          createdById: updatedInvoice.createdById
        });

        // Update invoice with new journal entry reference
        const finalUpdatedInvoice = await prisma.invoice.update({
          where: { id },
          data: { journalEntryId: journalEntryResult.journalEntry.id },
          include: this.invoiceApiInclude()
        });

        // Audit: UPDATE invoice (SENT with financial changes)
        await AuditService.log({
          userId: finalUpdatedInvoice.createdById,
          action: "UPDATE",
          entityType: "Invoice",
          entityId: id,
          oldValues: currentInvoice,
          newValues: finalUpdatedInvoice,
        });

        return (await this.attachEquivalent(finalUpdatedInvoice)) as InvoiceWithRelations;
      }

      // Audit: UPDATE invoice (no financial changes)
      await AuditService.log({
        userId: updatedInvoice.createdById,
        action: "UPDATE",
        entityType: "Invoice",
        entityId: id,
        oldValues: before,
        newValues: updatedInvoice,
      });

      return (await this.attachEquivalent(updatedInvoice)) as InvoiceWithRelations;
    } catch (error: any) {
      throw new Error(`Failed to update invoice: ${error.message}`);
    }
  }

  /**
   * Delete an invoice with proper journal entry handling
   */
  static async deleteInvoice(id: string): Promise<void> {
    try {
      const invoice = await this.getInvoiceById(id);
      if (!invoice) {
        throw new Error("Invoice not found");
      }

      // If invoice is POSTED, create reversal journal entry
      if (
        (invoice.status === "SENT" || invoice.status === "PARTIALLY_PAID") &&
        invoice.journalEntry
      ) {
        await JournalEntryService.createReversalInvoiceJournalEntry({
          customerId: invoice.customerId,
          
          amount: Number(invoice.amount),
          vatAmount: Number(invoice.vatAmount),
          totalAmount: Number(invoice.totalAmount),
          currencyId: invoice.currencyId,
          transactionDate: invoice.transactionDate,
          description: invoice.description,
          invoiceNumber: invoice.invoiceNumber || "",
          isTaxable: invoice.isTaxable,
          createdById: invoice.createdById
        });
      }

      // Soft delete the invoice
      const before = invoice;
      const deleted = await prisma.invoice.update({
        where: { id },
        data: { isActive: false }
      });

      // Audit: DELETE invoice (soft)
      await AuditService.log({
        userId: invoice.createdById,
        action: "DELETE",
        entityType: "Invoice",
        entityId: id,
        oldValues: before,
        newValues: deleted,
      });
    } catch (error: any) {
      throw new Error(`Failed to delete invoice: ${error.message}`);
    }
  }

  /**
   * Get invoice summary statistics
   */
  static async getInvoiceSummary(params: {
    startDate?: Date;
    endDate?: Date;
    currencyId?: string;
  }): Promise<{
    totalInvoices: number;
    totalVAT: number;
    averageInvoice: number;
    invoiceCount: number;
    byCategory: Array<{
      categoryName: string;
      total: number;
      count: number;
    }>;
    byCustomer: Array<{
      customerName: string;
      total: number;
      count: number;
    }>;
  }> {
    try {
      const { startDate, endDate, currencyId } = params;

      // Build where clause
      const whereClause: any = {
        isActive: true,
        status: { not: "VOID" }
      };

      if (startDate || endDate) {
        whereClause.transactionDate = {};
        if (startDate) whereClause.transactionDate.gte = startDate;
        if (endDate) whereClause.transactionDate.lte = endDate;
      }

      if (currencyId) {
        whereClause.currencyId = currencyId;
      }

      // Get basic statistics
      const invoices = await prisma.invoice.findMany({
        where: whereClause,
        include: {
          customer: true,
          currency: true
        }
      });

      const totalInvoices = invoices.length;
      const totalAmount = invoices.reduce((sum, inv) => sum + Number(inv.totalAmount), 0);
      const totalVAT = invoices.reduce((sum, inv) => sum + Number(inv.vatAmount), 0);
      const averageInvoice = totalInvoices > 0 ? totalAmount / totalInvoices : 0;

      // Group by category (from items)
      const categoryTotals: { [key: string]: { total: number; count: number } } = {};
      invoices.forEach(invoice => {
        if (invoice.items && Array.isArray(invoice.items)) {
          invoice.items.forEach((item: any) => {
            const category = item.category || 'Unknown';
            if (!categoryTotals[category]) {
              categoryTotals[category] = { total: 0, count: 0 };
            }
            categoryTotals[category].total += Number(item.amount || 0);
            categoryTotals[category].count += 1;
          });
        }
      });

      const byCategory = Object.entries(categoryTotals).map(([categoryName, data]) => ({
        categoryName,
        total: data.total,
        count: data.count
      }));

      // Group by customer
      const customerTotals: { [key: string]: { total: number; count: number; name: string } } = {};
      invoices.forEach(invoice => {
        const customerId = invoice.customerId;
        const customerName = invoice.customer.name;
        if (!customerTotals[customerId]) {
          customerTotals[customerId] = { total: 0, count: 0, name: customerName };
        }
        customerTotals[customerId].total += Number(invoice.totalAmount);
        customerTotals[customerId].count += 1;
      });

      const byCustomer = Object.values(customerTotals).map(data => ({
        customerName: data.name,
        total: data.total,
        count: data.count
      }));

      return {
        totalInvoices,
        totalVAT,
        averageInvoice,
        invoiceCount: totalInvoices,
        byCategory,
        byCustomer
      };
    } catch (error: any) {
      throw new Error(`Failed to get invoice summary: ${error.message}`);
    }
  }

  /**
   * Send invoice to customer (DRAFT -> SENT)
   * No accounting impact - just status change
   * @param options.usdZwgSnapshotForSend When set, skips Zimrate/DB resolver (use pre-fetched USD/ZWG avg).
   */
  static async sendInvoice(
    id: string,
    options?: { usdZwgSnapshotForSend?: number; user?: unknown; performedById?: string }
  ): Promise<InvoiceWithRelations> {
    try {
      const invoice = await prisma.invoice.findUnique({
        where: { id },
        include: this.invoiceApiInclude()
      });

      if (!invoice) {
        throw new Error("Invoice not found");
      }

      if (invoice.status !== "DRAFT") {
        throw Object.assign(new Error(`Cannot send invoice with status: ${invoice.status}. Only DRAFT invoices can be sent.`), { statusCode: 409 });
      }

      // Validate linked stock lines before posting. Perpetual inventory uses the average
      // cost at the time the sale is posted; service/non-stock lines are unchanged.
      const stockLines = (Array.isArray(invoice.items) ? invoice.items : [])
        .filter((line: any) => typeof line?.itemId === "string" && line.itemId.trim())
        .map((line: any) => ({
          itemId: String(line.itemId),
          quantity: Number(line.quantity),
          unitPrice: Number(line.unitPrice),
        }));
      if (stockLines.length) {
        const { InventoryService } = await import("./InventoryService");
        const settings = await InventoryService.getInventorySettings();
        const shortages = await InventoryService.computeStockShortagesForDemand(stockLines);
        const [cogsAccount, baseCurrencyId] = await Promise.all([
          prisma.chartOfAccounts.findFirst({
            where: { OR: [{ accountName: { contains: "Cost of Sales" } }, { accountName: { contains: "Cost of Goods Sold" } }], accountType: "Expense", isActive: true },
            select: { id: true },
          }),
          (await import("./InventoryLedgerService")).InventoryLedgerService.baseCurrencyId(),
        ]);
        if (!cogsAccount || !baseCurrencyId) {
          throw Object.assign(new Error("Configure an active Cost of Sales account and base currency before sending an invoice with stock items."), { statusCode: 409 });
        }
        if (shortages.length && !settings.allowNegativeStock) {
          const detail = shortages.map((s) => `${s.itemName} (SKU ${s.skuNumber}): ${s.quantityOnHand} on hand, ${s.quantityRequested} requested, short by ${Math.round((Number(s.quantityRequested) - Number(s.quantityOnHand)) * 10000) / 10000}`).join("; ");
          throw Object.assign(new Error(`Insufficient inventory to send this invoice. ${detail}`), { statusCode: 409 });
        }
        if (shortages.length && settings.allowNegativeStock) {
          throw Object.assign(new Error("This sale would create negative inventory. Confirm it through the Inventory sales workflow first."), { statusCode: 409 });
        }
      }

      const before = invoice;
      const preSend = options?.usdZwgSnapshotForSend;
      const rateAtSend =
        preSend != null && Number.isFinite(preSend) && preSend > 0
          ? preSend
          : (Number(invoice.exchangeRateAtCreation) > 0
              ? Number(invoice.exchangeRateAtCreation)
              : await resolveUsdZwgAskForAccounting(prisma));
      const rateDecSend =
        rateAtSend != null && Number.isFinite(rateAtSend) && rateAtSend > 0
          ? new Decimal(rateAtSend)
          : null;

      // Claim the draft atomically: of two identical requests racing each other (a retry after a timeout, a double
      // submit) only one moves DRAFT -> SENT and builds the journal; the other is refused like any later repeat.
      // Prisma's updateMany on MySQL selects matching ids and then updates by id, so the status guard is not re-checked
      // at write time (two requests both pass). A single raw UPDATE ... WHERE status = 'DRAFT' is the real atomic claim.
      const claimedRows: number = rateDecSend != null
        ? await prisma.$executeRaw`UPDATE invoices SET status = 'SENT', exchange_rate_at_sent = ${rateDecSend.toString()}, usd_zwg_rate_snapshot_sent = ${rateDecSend.toString()}, updatedAt = NOW(3) WHERE id = ${id} AND status = 'DRAFT'`
        : await prisma.$executeRaw`UPDATE invoices SET status = 'SENT', updatedAt = NOW(3) WHERE id = ${id} AND status = 'DRAFT'`;
      const claimed = { count: Number(claimedRows) };
      if (claimed.count === 0) {
        throw Object.assign(new Error(`${invoice.invoiceNumber || "This invoice"} has already been submitted by another request. Refresh to see its current status.`), { statusCode: 409 });
      }
      const updatedInvoice = await prisma.invoice.findUniqueOrThrow({
        where: { id },
        include: this.invoiceApiInclude()
      });

      // A draft carries no journal. Build the sale journal now from the invoice as it stands, then post it so GL
      // Debtors Control (e.g. 1200) moves with the same amount as customer open balance. A stale PENDING journal
      // left on the draft by older code is withdrawn first and rebuilt from the current lines.
      {
        let linkedJe = updatedInvoice.journalEntryId
          ? await prisma.journalEntry.findUnique({ where: { id: updatedInvoice.journalEntryId } })
          : null;
        if (linkedJe?.status === "PENDING") {
          await prisma.journalEntry.update({ where: { id: linkedJe.id }, data: { status: "VOID" } });
          await prisma.invoice.update({ where: { id }, data: { journalEntryId: null } });
          linkedJe = null;
        }
        let je: any = linkedJe;
        if (!je) {
          const snap = (invoice as any).usdZwgRateSnapshot;
          const built = await JournalEntryService.createInvoiceJournalEntry({
            customerId: invoice.customerId,
            amount: Number(invoice.amount),
            vatAmount: Number(invoice.vatAmount),
            totalAmount: Number(invoice.totalAmount),
            currencyId: invoice.currencyId,
            transactionDate: invoice.transactionDate,
            description: invoice.description,
            invoiceNumber: invoice.invoiceNumber || "",
            isTaxable: invoice.isTaxable,
            createdById: options?.performedById || invoice.createdById,
            ...(snap != null && Number.isFinite(Number(snap)) ? { usdZwgRateSnapshot: Number(snap) } : {}),
            // a line may name its revenue account (integrations such as management fees); otherwise the default income account
            ...((Array.isArray(invoice.items) ? invoice.items : []).find((l: any) => typeof l?.revenueAccountId === "string" && l.revenueAccountId)?.revenueAccountId
              ? { incomeAccountId: (invoice.items as any[]).find((l: any) => typeof l?.revenueAccountId === "string" && l.revenueAccountId).revenueAccountId }
              : {}),
          });
          je = built.journalEntry;
          await prisma.invoice.update({ where: { id }, data: { journalEntryId: je.id } });
          updatedInvoice.journalEntryId = je.id;
        }
        if (je?.status === "PENDING") {
          try {
            // Pass the acting user (not only createdById): postJournalEntry requires options.user for
            // manage_ledger. Invoice create already made this PENDING JE; allowCreatorPost lets the
            // same finance user complete send without a second maker-checker hop.
            const posterId = options?.performedById || updatedInvoice.createdById;
            await JournalEntryService.postJournalEntry(je.id, posterId, {
              user: options?.user,
              allowCreatorPost: true,
            });
          } catch (postErr: any) {
            // the invoice goes back to a journal-free draft: withdraw the journal built a moment ago
            await prisma.journalEntry.update({ where: { id: je.id }, data: { status: "VOID" } }).catch(() => undefined);
            await prisma.invoice.update({
              where: { id },
              data: {
                journalEntryId: null,
                status: "DRAFT",
                ...(rateDecSend != null
                  ? {
                      exchangeRateAtSent: null,
                      usdZwgRateSnapshotSent: null
                    }
                  : {})
              }
            });
            // a refusal for lack of authority is a 403 with a plain message, not a 500 about the ledger
            if (/do not have authority to post/i.test(String(postErr?.message || ""))) {
              throw Object.assign(
                new Error("Only an approver can send an invoice. Submit it for approval and a Finance Manager will send it."),
                { statusCode: 403 }
              );
            }
            throw new Error(
              `Failed to post invoice to the ledger (Debtors Control must match customer balance): ${postErr?.message || postErr}`
            );
          }
        }
      }

      // Move stock only after the invoice journal has passed its posting checks. The
      // stock service writes the movement and the matching Dr COGS / Cr Inventory entry.
      if (stockLines.length) {
        const { InventoryService } = await import("./InventoryService");
        try {
          await InventoryService.processSalesInvoice(id, stockLines, options?.performedById || updatedInvoice.createdById);
        } catch (stockError: any) {
          // The stock operation is atomic. If it fails after the AR/income journal posted,
          // reverse that posting and close the invoice so the customer ledger cannot claim
          // a sale whose stock/COGS side was not recorded.
          if (updatedInvoice.journalEntryId) {
            await JournalEntryService.voidJournalEntry(updatedInvoice.journalEntryId, options?.performedById || updatedInvoice.createdById, {
              reason: `Stock posting failed for invoice ${updatedInvoice.invoiceNumber || id}: ${stockError?.message || stockError}`,
            });
          }
          const failedInvoice = await prisma.invoice.update({
            where: { id },
            data: { status: "VOID", outstandingAmount: new Decimal(0) },
          });
          await AuditService.log({ userId: options?.performedById || failedInvoice.createdById, action: "VOID", entityType: "Invoice", entityId: id, oldValues: updatedInvoice, newValues: failedInvoice });
          throw Object.assign(new Error(`Inventory could not be posted. The invoice was voided and its ledger posting reversed. ${stockError?.message || stockError}`), { statusCode: 409 });
        }
      }

      // Audit: SEND invoice (status change)
      const afterSend = await prisma.invoice.findUnique({
        where: { id },
        include: this.invoiceApiInclude()
      });
      // Record where the rate used at send came from, and whether it is a fallback (no rate recorded for the invoice date).
      let rateSourceNote: string | undefined;
      try {
        const code = String((afterSend as any)?.currency?.code || (updatedInvoice as any)?.currency?.code || "").toUpperCase();
        if (code === "USD" && rateDecSend != null) {
          const { readStoredAccountingAskDetail } = await import("./UsdZwgRateResolver");
          const detail = await readStoredAccountingAskDetail(prisma as any, invoice.transactionDate);
          const day = (d: Date) => d.toISOString().slice(0, 10);
          if (detail) {
            const exact = day(detail.rateDate) === day(new Date(invoice.transactionDate));
            rateSourceNote = `${detail.source || "stored"} ${day(detail.rateDate)}${exact ? "" : ` FALLBACK for ${day(new Date(invoice.transactionDate))}`}`;
          } else {
            rateSourceNote = "live resolver rate (no stored rate)";
          }
        }
      } catch {
        rateSourceNote = undefined;
      }
      await AuditService.log({
        userId: options?.performedById || updatedInvoice.createdById,
        action: "SEND",
        entityType: "Invoice",
        entityId: id,
        oldValues: before,
        newValues: { ...((afterSend ?? updatedInvoice) as any), ...(rateSourceNote ? { exchangeRateSource: rateSourceNote } : {}) },
      });

      // Best-effort: email the customer a branded PDF copy. Failures here must NOT roll back the SEND.
      try {
        const inv = afterSend ?? updatedInvoice;
        const customerEmail = String(inv?.customer?.email || "").trim();
        const vendorEmail = String(inv?.vendor?.email || "").trim();
        if (customerEmail || vendorEmail) {
          const [{ loadCapitalCallAccountingLetterhead }, { buildInvoicePdfBuffer, safeInvoicePdfFileBaseName }, { EmailNotificationService }] =
            await Promise.all([
              import("../utils/capitalCallAccountingLetterhead"),
              import("../utils/invoicePdf"),
              import("./EmailNotificationService"),
            ]);
          const letterhead = await loadCapitalCallAccountingLetterhead().catch(() => null);
          const pdf = await buildInvoicePdfBuffer({
            invoiceNumber: inv.invoiceNumber || inv.id,
            transactionDate: inv.transactionDate,
            dueDate: inv.dueDate ?? null,
            description: inv.description ?? null,
            status: inv.status,
            currencyCode: inv.currency?.code || "",
            amount: Number(inv.amount ?? 0),
            vatAmount: Number(inv.vatAmount ?? 0),
            totalAmount: Number(inv.totalAmount ?? 0),
            paidAmount: Number(inv.paidAmount ?? 0),
            outstandingAmount: Number(inv.outstandingAmount ?? 0),
            customer: {
              name: inv.customer?.name || "Customer",
              email: inv.customer?.email ?? null,
              phone: inv.customer?.phone ?? null,
              address: inv.customer?.address ?? null,
            },
            items: Array.isArray(inv.items) ? (inv.items as any[]) : null,
            letterhead,
          });
          const fileBase = safeInvoicePdfFileBaseName(inv.invoiceNumber || inv.id);
          if (customerEmail) {
            await EmailNotificationService.sendInvoiceToCustomer({
              customerName: inv.customer?.name || "Customer",
              customerEmail,
              invoiceNumber: inv.invoiceNumber || inv.id,
              invoiceDate: inv.transactionDate,
              totalAmount: Number(inv.totalAmount ?? 0),
              currencyCode: inv.currency?.code || "",
              dueDate: inv.dueDate ?? null,
              description: inv.description ?? null,
              pdfAttachment: { filename: `Invoice-${fileBase}.pdf`, content: pdf },
            });
          } else if (vendorEmail) {
            await EmailNotificationService.sendProcurementInvoiceToVendor({
              vendorName: inv.vendor?.name || "Vendor",
              vendorEmail,
              invoiceNumber: inv.invoiceNumber || inv.id,
              invoiceDate: inv.transactionDate,
              totalAmount: Number(inv.totalAmount ?? 0),
              currencyCode: inv.currency?.code || "",
              dueDate: inv.dueDate ?? null,
              poNumber: null,
              pdfAttachment: { filename: `Invoice-${fileBase}.pdf`, content: pdf },
            });
          }
        } else {
          console.warn(
            `[InvoiceService.sendInvoice] Skipping invoice email — invoice ${id} has no customer or vendor email on file`
          );
        }
      } catch (mailErr: any) {
        console.warn(`[InvoiceService.sendInvoice] Best-effort customer email failed for invoice ${id}:`, mailErr?.message || mailErr);
      }

      return (await this.attachEquivalent(afterSend ?? updatedInvoice)) as InvoiceWithRelations;
    } catch (error: any) {
      throw Object.assign(new Error(error?.statusCode && error.statusCode < 500 ? error.message : `Failed to send invoice: ${error.message}`), {
        statusCode: error?.statusCode || 500,
      });
    }
  }

  /**
   * Mark invoice as paid (SENT -> PAID)
   * Creates payment journal entry: Dr Cash/Bank, Cr Accounts Receivable
   * Supports multi-currency payments with conversion
   */
  static async markAsPaid(id: string, params: MarkAsPaidParams = {}): Promise<InvoiceWithRelations> {
    const { paymentMethod = "BANK", paymentCurrencyId, paymentAmount, bankId, paymentExchangeRate } = params;
    try {
      const invoice = await prisma.invoice.findUnique({
        where: { id },
        include: this.invoiceApiInclude()
      });

      if (!invoice) {
        throw new Error("Invoice not found");
      }

      if (invoice.status !== "SENT" && invoice.status !== "PARTIALLY_PAID") {
        throw new Error(
          `Cannot record payment for invoice with status: ${invoice.status}. Only SENT or PARTIALLY_PAID invoices accept payments.`
        );
      }

      const outstandingDec = new Decimal(invoice.outstandingAmount ?? invoice.totalAmount);
      if (outstandingDec.lte(0)) {
        throw new Error("Invoice has no outstanding balance to pay.");
      }

      const invCur = invoice.currency.code.toUpperCase();
      let paymentCurCode: string | null = null;
      if (paymentCurrencyId) {
        const pc = await prisma.currency.findUnique({ where: { id: paymentCurrencyId } });
        paymentCurCode = pc?.code?.toUpperCase() ?? null;
      }

      const rateAtPaid = await resolveUsdZwgAskForAccounting(prisma);
      const rateDecPaid =
        rateAtPaid != null && Number.isFinite(rateAtPaid) && rateAtPaid > 0
          ? new Decimal(rateAtPaid)
          : null;

      const before = invoice;
      let crossCurrencyPayment: Record<string, unknown> | undefined;

      const { local: localCurrency } = await this.getUsdLocalCurrencyLookup();
      const bookCurrencyCodeDefault = localCurrency?.code?.toUpperCase() ?? "ZWL";

      // --- USD invoice settled in ZAR via ZAR bank: USD → ZWL (creation) → ZAR (payment cross) ---
      if (
        paymentCurrencyId &&
        paymentCurrencyId !== invoice.currencyId &&
        invCur === "USD" &&
        paymentCurCode === "ZAR"
      ) {
        if (paymentAmount == null || !Number.isFinite(Number(paymentAmount)) || Number(paymentAmount) <= 0) {
          throw new Error("paymentAmount (ZAR received) is required when paying a USD invoice in ZAR");
        }
        if (!bankId) {
          throw new Error("bankId is required for ZAR settlement (must be a ZAR cashbook bank)");
        }
        if (!invoice.exchangeRateAtCreation) {
          throw new Error("Invoice is missing exchangeRateAtCreation; cannot value ZWL leg at creation");
        }

        const zarResult = await MultiCurrencyService.processUsdInvoicePaidWithZarBank({
          invoiceId: id,
          paymentAmountZar: Number(paymentAmount),
          bankId,
          createdById: invoice.createdById
        });
        crossCurrencyPayment = {
          path: "USD_ZWL_ZAR",
          ...zarResult.breakdown,
          forexGainLossId: zarResult.forexGainLoss?.id,
          paymentJournalEntryId: zarResult.journalEntryId
        };

        const b = zarResult.breakdown;
        const payZarNum = Number(b.paymentZar);
        const zarObNum = Number(b.zarObligationAtPayment);
        const glType: "GAIN" | "LOSS" = b.gainLossType === "LOSS" ? "LOSS" : "GAIN";
        const paymentSettlement: PaymentSettlementSummary = {
          path: "USD_ZWL_ZAR",
          convertedAmounts: {
            invoiceTotalInInvoiceCurrency: Number(b.invoiceTotalUsd),
            invoiceCurrencyCode: invCur,
            bookValueAtInvoiceCreation: Number(b.originalZwlAtCreation),
            bookCurrencyCode: bookCurrencyCodeDefault,
            paymentAmountInPaymentCurrency: payZarNum,
            paymentCurrencyCode: paymentCurCode!,
            paymentEquivalentInBookCurrency: Number(b.paymentZwlEquivalent),
            obligationInPaymentCurrency: zarObNum,
            exchangeRateAtCreation: Number(b.usdZwlAtCreation)
          },
          realizedGainLoss: zarResult.forexGainLoss
            ? {
                forexGainLossId: zarResult.forexGainLoss.id,
                gainLossType: glType,
                amountInBookCurrency: Math.abs(Number(b.gainLossZwl)),
                bookCurrencyCode: bookCurrencyCodeDefault,
                amountInPaymentCurrency: Math.abs(payZarNum - zarObNum),
                paymentCurrencyCode: paymentCurCode!,
                paymentJournalEntryId: zarResult.journalEntryId
              }
            : null
        };

        const updatedInvoice = await prisma.invoice.update({
          where: { id },
          data: {
            status: "PAID",
            paidAmount: new Decimal(invoice.totalAmount),
            outstandingAmount: new Decimal(0),
            paymentMethod,
            paymentCurrencyId,
            amountInPaymentCurrency: new Decimal(Number(paymentAmount)),
            paymentDate: new Date(),
            ...(rateDecPaid != null
              ? {
                  exchangeRateAtPaid: rateDecPaid,
                  usdZwgRateSnapshotPaid: rateDecPaid
                }
              : {}),
            ...this.paymentSnapshotsForDb(paymentSettlement, crossCurrencyPayment)
          },
          include: this.invoiceApiInclude()
        });

        await AuditService.log({
          userId: updatedInvoice.createdById,
          action: "MARK_AS_PAID",
          entityType: "Invoice",
          entityId: id,
          oldValues: before,
          newValues: updatedInvoice
        });

        return (await this.attachEquivalent(updatedInvoice)) as InvoiceWithRelations;
      }

      // --- USD invoice paid in ZWL/ZWG/ZIG (local): existing forex + journal path ---
      if (
        paymentCurrencyId &&
        paymentCurrencyId !== invoice.currencyId &&
        invCur === "USD" &&
        (paymentCurCode === "ZWL" || paymentCurCode === "ZWG" || paymentCurCode === "ZIG")
      ) {
        if (!invoice.exchangeRateAtCreation) {
          throw new Error("Exchange rate at creation is required for currency conversion");
        }
        const payZwl =
          paymentAmount != null && Number.isFinite(Number(paymentAmount)) && Number(paymentAmount) > 0
            ? Number(paymentAmount)
            : Number(invoice.totalAmount) * Number(invoice.exchangeRateAtCreation);
        // Prefer an explicitly entered actual settlement rate; otherwise use the ask rate already
        // resolved for this payment. Do not fall back to an unclassified legacy table quote.
        const paymentRateForRecord =
          paymentExchangeRate != null && Number.isFinite(Number(paymentExchangeRate)) && Number(paymentExchangeRate) > 0
            ? Number(paymentExchangeRate)
            : rateDecPaid?.toNumber();
        if (paymentRateForRecord == null || !Number.isFinite(paymentRateForRecord) || paymentRateForRecord <= 0) {
          throw new Error("An actual payment rate or the official USD/ZiG ask rate is required to record this cross-currency payment.");
        }

        // A foreign-currency payment may not settle more than the invoice balance: the excess would otherwise be booked as a forex gain.
        const outstandingUsd = Number((invoice as any).outstandingAmount ?? invoice.totalAmount);
        const settledUsd = payZwl / paymentRateForRecord;
        if (paymentAmount != null && Number(paymentAmount) > 0 && Number.isFinite(outstandingUsd) && settledUsd > outstandingUsd + 0.01) {
          throw new Error(
            `At the ${paymentRateForRecord} rate this payment settles ${settledUsd.toFixed(2)}, which exceeds the invoice balance of ${outstandingUsd.toFixed(2)}.`
          );
        }

        const mc = await MultiCurrencyService.processMultiCurrencyPayment({
          invoiceId: id,
          paymentCurrencyId,
          paymentAmount: payZwl,
          exchangeRate: paymentRateForRecord,
          createdById: invoice.createdById
        });

        crossCurrencyPayment = {
          path: "USD_ZWL",
          paymentZwlAmount: payZwl,
          forexGainLossId: mc.forexGainLoss?.id,
          paymentJournalEntryId: mc.journalEntryId
        };

        const originalZwlBook =
          Number(invoice.totalAmount) * Number(invoice.exchangeRateAtCreation);
        const fxGlType: "GAIN" | "LOSS" =
          mc.forexGainLoss?.gainLossType === "LOSS" ? "LOSS" : "GAIN";
        const paymentSettlement: PaymentSettlementSummary = {
          path: "USD_ZWL",
          convertedAmounts: {
            invoiceTotalInInvoiceCurrency: Number(invoice.totalAmount),
            invoiceCurrencyCode: invCur,
            bookValueAtInvoiceCreation: originalZwlBook,
            bookCurrencyCode: paymentCurCode!,
            paymentAmountInPaymentCurrency: payZwl,
            paymentCurrencyCode: paymentCurCode!,
            exchangeRateAtCreation: Number(invoice.exchangeRateAtCreation)
          },
          realizedGainLoss:
            mc.forexGainLoss != null
              ? {
                  forexGainLossId: mc.forexGainLoss.id,
                  gainLossType: fxGlType,
                  amountInBookCurrency: Number(mc.forexGainLoss.gainLossAmount),
                  bookCurrencyCode: paymentCurCode!,
                  paymentJournalEntryId: mc.journalEntryId
                }
              : null
        };

        const updatedInvoice = await prisma.invoice.update({
          where: { id },
          data: {
            status: "PAID",
            paidAmount: new Decimal(invoice.totalAmount),
            outstandingAmount: new Decimal(0),
            paymentMethod,
            paymentCurrencyId,
            amountInPaymentCurrency: new Decimal(payZwl),
            paymentDate: new Date(),
            ...(rateDecPaid != null
              ? {
                  exchangeRateAtPaid: rateDecPaid,
                  usdZwgRateSnapshotPaid: rateDecPaid
                }
              : {}),
            ...this.paymentSnapshotsForDb(paymentSettlement, crossCurrencyPayment)
          },
          include: this.invoiceApiInclude()
        });

        await AuditService.log({
          userId: updatedInvoice.createdById,
          action: "MARK_AS_PAID",
          entityType: "Invoice",
          entityId: id,
          oldValues: before,
          newValues: updatedInvoice
        });

        return (await this.attachEquivalent(updatedInvoice)) as InvoiceWithRelations;
      }

      // --- Same currency or legacy single-step conversion (non-ZAR) ---
      let amountInPaymentCurrency = Number(invoice.amount);
      let vatAmountInPaymentCurrency = Number(invoice.vatAmount);
      let totalAmountInPaymentCurrency = Number(invoice.totalAmount);
      let finalCurrencyId = invoice.currencyId;

      if (paymentCurrencyId && paymentCurrencyId !== invoice.currencyId) {
        if (!invoice.exchangeRateAtCreation) {
          throw new Error("Exchange rate at creation is required for currency conversion");
        }
        const exchangeRate = Number(invoice.exchangeRateAtCreation);
        amountInPaymentCurrency = Number(invoice.amount) * exchangeRate;
        vatAmountInPaymentCurrency = Number(invoice.vatAmount) * exchangeRate;
        totalAmountInPaymentCurrency = Number(invoice.totalAmount) * exchangeRate;
        finalCurrencyId = paymentCurrencyId;
      }

      const payCode = paymentCurCode ?? invCur;
      const crossLegacy = !!(paymentCurrencyId && paymentCurrencyId !== invoice.currencyId);

      const invTotalDec = new Decimal(invoice.totalAmount);
      const paidSoFarDec = new Decimal(invoice.paidAmount ?? 0);
      let paymentSettlementLegacy: PaymentSettlementSummary;

      if (!crossLegacy) {
        // Money received in the invoice's own currency is a cashbook receipt allocated to the invoice: this path posted a
        // second, unlinked "Dr bank / Cr receivables" journal with no cashbook line (receivables credited twice when a
        // receipt was also recorded, and the bank never reconcilable). Cross-currency settlements keep their own paths.
        throw Object.assign(new Error("Record the money received in the cashbook (a customer receipt) and allocate it to this invoice."), { statusCode: 409 });
        const outstandingNow = Decimal.min(outstandingDec, invTotalDec.minus(paidSoFarDec));
        if (outstandingNow.lte(0)) {
          throw new Error("Invoice has no outstanding balance to pay.");
        }
        let payTotalDec: Decimal;
        if (
          paymentAmount != null &&
          Number.isFinite(Number(paymentAmount)) &&
          Number(paymentAmount) > 0
        ) {
          payTotalDec = Decimal.min(new Decimal(paymentAmount), outstandingNow);
        } else {
          payTotalDec = outstandingNow;
        }
        if (payTotalDec.lte(0)) {
          throw new Error("Payment amount must be greater than zero.");
        }

        const ratio =
          invTotalDec.gt(0) ? payTotalDec.div(invTotalDec) : new Decimal(1);
        amountInPaymentCurrency = new Decimal(invoice.amount)
          .mul(ratio)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toNumber();
        vatAmountInPaymentCurrency = new Decimal(invoice.vatAmount)
          .mul(ratio)
          .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
          .toNumber();
        totalAmountInPaymentCurrency = payTotalDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();

        const newOutstanding = outstandingNow.minus(payTotalDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        const newPaid = paidSoFarDec.plus(payTotalDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        const fullySettled = newOutstanding.lte(new Decimal(0.005));

        paymentSettlementLegacy = {
          path: "SAME_CURRENCY",
          convertedAmounts: {
            invoiceTotalInInvoiceCurrency: Number(invoice.totalAmount),
            invoiceCurrencyCode: invCur,
            paymentAmountInPaymentCurrency: totalAmountInPaymentCurrency,
            paymentCurrencyCode: payCode
          },
          realizedGainLoss: null,
          ...(fullySettled
            ? {}
            : {
                partialPayment: {
                  amountPaidThisCall: totalAmountInPaymentCurrency,
                  outstandingAfter: Math.max(0, newOutstanding.toNumber()),
                  invoiceTotal: Number(invoice.totalAmount)
                },
                note: "Partial payment; invoice remains open until outstanding is cleared."
              })
        };

        await JournalEntryService.createInvoicePaymentJournalEntry({
          invoiceId: id,
          amount: amountInPaymentCurrency,
          vatAmount: vatAmountInPaymentCurrency,
          totalAmount: totalAmountInPaymentCurrency,
          currencyId: finalCurrencyId,
          transactionDate: new Date(),
          description: `Payment for invoice: ${invoice.invoiceNumber}`,
          paymentMethod,
          createdById: invoice.createdById,
          paymentBankId: bankId,
        });

        const updatedInvoice = await prisma.invoice.update({
          where: { id },
          data: {
            status: fullySettled ? "PAID" : "PARTIALLY_PAID",
            paidAmount: newPaid,
            outstandingAmount: fullySettled
              ? new Decimal(0)
              : Decimal.max(new Decimal(0), newOutstanding),
            paymentMethod,
            paymentCurrencyId: paymentCurrencyId || invoice.currencyId,
            amountInPaymentCurrency: null,
            paymentDate: new Date(),
            ...(rateDecPaid != null
              ? {
                  exchangeRateAtPaid: rateDecPaid,
                  usdZwgRateSnapshotPaid: rateDecPaid
                }
              : {}),
            ...this.paymentSnapshotsForDb(paymentSettlementLegacy, null)
          },
          include: this.invoiceApiInclude()
        });

        await AuditService.log({
          userId: updatedInvoice.createdById,
          action: "MARK_AS_PAID",
          entityType: "Invoice",
          entityId: id,
          oldValues: before,
          newValues: updatedInvoice
        });

        return (await this.attachEquivalent(updatedInvoice)) as InvoiceWithRelations;
      }

      paymentSettlementLegacy = {
        path: "LEGACY_INVOICE_RATE",
        convertedAmounts: {
          invoiceTotalInInvoiceCurrency: Number(invoice.totalAmount),
          invoiceCurrencyCode: invCur,
          paymentAmountInPaymentCurrency: totalAmountInPaymentCurrency,
          paymentCurrencyCode: payCode,
          ...(invoice.exchangeRateAtCreation != null
            ? { exchangeRateAtCreation: Number(invoice.exchangeRateAtCreation) }
            : {})
        },
        realizedGainLoss: null,
        note:
          "Converted using invoice exchangeRateAtCreation only; no separate forex gain/loss record for this path."
      };

      await JournalEntryService.createInvoicePaymentJournalEntry({
        invoiceId: id,
        amount: amountInPaymentCurrency,
        vatAmount: vatAmountInPaymentCurrency,
        totalAmount: totalAmountInPaymentCurrency,
        currencyId: finalCurrencyId,
        transactionDate: new Date(),
        description: `Payment for invoice: ${invoice.invoiceNumber}`,
        paymentMethod,
        createdById: invoice.createdById,
        paymentBankId: bankId,
      });

      const updatedInvoice = await prisma.invoice.update({
        where: { id },
        data: {
          status: "PAID",
          paidAmount: invTotalDec,
          outstandingAmount: new Decimal(0),
          paymentMethod,
          paymentCurrencyId: paymentCurrencyId || null,
          amountInPaymentCurrency:
            paymentCurrencyId && paymentCurrencyId !== invoice.currencyId
              ? new Decimal(amountInPaymentCurrency)
              : null,
          paymentDate: new Date(),
          ...(rateDecPaid != null
            ? {
                exchangeRateAtPaid: rateDecPaid,
                usdZwgRateSnapshotPaid: rateDecPaid
              }
            : {}),
          ...this.paymentSnapshotsForDb(paymentSettlementLegacy, null)
        },
        include: this.invoiceApiInclude()
      });

      await AuditService.log({
        userId: updatedInvoice.createdById,
        action: "MARK_AS_PAID",
        entityType: "Invoice",
        entityId: id,
        oldValues: before,
        newValues: updatedInvoice
      });

      return (await this.attachEquivalent(updatedInvoice)) as InvoiceWithRelations;
    } catch (error: any) {
      console.error("Error marking invoice as paid:", error);
      throw error; // Return the actual error instead of wrapping it
    }
  }

  /**
   * Void invoice (any status -> VOID)
   * Creates reversal journal entry to cancel the original invoice entry
   */
  static async voidInvoice(id: string, reason?: string, actorId?: string): Promise<InvoiceWithRelations> {
    try {
      const invoice = await prisma.invoice.findUnique({
        where: { id },
        include: this.invoiceApiInclude()
      });

      const voidFail = (msg: string, statusCode: number): never => { throw Object.assign(new Error(msg), { statusCode }); };
      if (!invoice) {
        throw Object.assign(new Error("Invoice not found"), { statusCode: 404 });
      }

      if (invoice.status === "VOID") {
        voidFail("Invoice is already voided", 409);
      }
      // a credit note against this invoice (draft, posted or applied) would be orphaned by the void
      const liveCredit = await prisma.creditNote.findFirst({
        where: { invoiceId: id, isActive: true, voidedAt: null, status: { notIn: ["VOID", "VOIDED", "CANCELLED"] } },
        select: { creditNoteNumber: true, status: true }
      });
      if (liveCredit) {
        voidFail(`Credit note ${liveCredit.creditNoteNumber} (${String(liveCredit.status).toLowerCase().replace(/_/g, " ")}) is raised against this invoice; void that credit note before voiding the invoice.`, 409);
      }
      if (invoice.status === "PAID" || invoice.status === "PARTIALLY_PAID" || Number(invoice.paidAmount || 0) > 0.005) {
        voidFail("Receipts are allocated to this invoice; undo those allocations before voiding it.", 409);
      }
      const saleLines = await prisma.salesInvoiceItem.count({ where: { invoiceId: id } });
      if (saleLines > 0 && invoice.status !== "DRAFT") {
        const { InventoryService } = await import("./InventoryService");
        await InventoryService.reverseSalesInvoice(id, actorId || invoice.createdById);
      }
      // its own journal is what gets undone: a draft's (never posted) is withdrawn, a sent one's is reversed — dated in
      // an open period (JournalEntryService.voidJournalEntry checks the lock)
      if (invoice.journalEntryId) {
        const je = await prisma.journalEntry.findUnique({ where: { id: invoice.journalEntryId }, select: { status: true } });
        if (je && je.status !== "VOID") await JournalEntryService.voidJournalEntry(invoice.journalEntryId, actorId || invoice.createdById, { reason: reason || "Invoice voided" });
        const updatedInvoice = await prisma.invoice.update({ where: { id }, data: { status: "VOID", outstandingAmount: new Decimal(0) }, include: this.invoiceApiInclude() });
        await AuditService.log({ userId: actorId || updatedInvoice.createdById, action: "VOID", entityType: "Invoice", entityId: id, oldValues: invoice, newValues: { ...updatedInvoice, voidReason: reason || null } });
        return (await this.attachEquivalent(updatedInvoice)) as InvoiceWithRelations;
      }
      // a draft never posted anything: voiding it just retires the document (no journal to reverse)
      if (invoice.status === "DRAFT") {
        const updatedDraft = await prisma.invoice.update({ where: { id }, data: { status: "VOID", outstandingAmount: new Decimal(0) }, include: this.invoiceApiInclude() });
        await AuditService.log({ userId: actorId || updatedDraft.createdById, action: "VOID", entityType: "Invoice", entityId: id, oldValues: invoice, newValues: { ...updatedDraft, voidReason: reason || null } });
        return (await this.attachEquivalent(updatedDraft)) as InvoiceWithRelations;
      }

      // Create reversal journal entry
      const reversalJournalEntry = await JournalEntryService.createReversalInvoiceJournalEntry({
        customerId: invoice.customerId,
        amount: Number(invoice.amount),
        vatAmount: Number(invoice.vatAmount),
        totalAmount: Number(invoice.totalAmount),
        currencyId: invoice.currencyId,
        transactionDate: new Date(),
        description: `VOID: ${invoice.description}${reason ? ` - Reason: ${reason}` : ''}`,
        invoiceNumber: invoice.invoiceNumber,
        isTaxable: invoice.isTaxable,
        createdById: invoice.createdById
      });

      // Update invoice status to VOID
      const updatedInvoice = await prisma.invoice.update({
        where: { id },
        data: { 
          status: "VOID",
          // Note: We don't link the reversal journal entry to the invoice
          // as it's a separate transaction
        },
        include: this.invoiceApiInclude()
      });

      // Audit: VOID invoice
      await AuditService.log({
        userId: updatedInvoice.createdById,
        action: "VOID",
        entityType: "Invoice",
        entityId: id,
        oldValues: invoice,
        newValues: updatedInvoice,
      });

      return (await this.attachEquivalent(updatedInvoice)) as InvoiceWithRelations;
    } catch (error: any) {
      throw Object.assign(new Error(`Failed to void invoice: ${error.message}`), { statusCode: error.statusCode });
    }
  }
}
