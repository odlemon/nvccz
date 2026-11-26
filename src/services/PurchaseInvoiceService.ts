// @ts-nocheck
import { PrismaClient, PurchaseInvoice, Vendor, Currency } from "@prisma/client";
import { VendorGateService } from "./VendorGateService";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import { prismaJournalEntryRateSelect } from "../config/accountingSnapshotResponseSelect";
import VATService from "./VATService";
import JournalEntryService from "./JournalEntryService";
import { CashbookService } from "./CashbookService";
import AuditService from "./AuditService";
import { assignNextAuditIdAndCreateJournal, createJournalEntryWithAuditSequence } from "./AuditTrailSequenceService";
import { parseDate } from "../utils/dateHelper";
import { assertPurchaseInvoicePaymentAllowedForSuite06 } from "../utils/suite06PaymentGuard";
import PeriodLockService from "./PeriodLockService";
import {
  isUnifiedInvoiceNumberInUse,
  nextUnifiedInvoiceNumber,
} from "../utils/accountingDocumentNumbers";
import { userHasEffectivePermission } from "../config/cfoModulePermissions";
import { configuredChartOfAccountsNumber, COA_KEYS } from "../config/chartOfAccountsMapping";
import { VendorPaymentReceiptService } from "./VendorPaymentReceiptService";
import { SettlementDiscountPolicyService, computeSettlementDiscount } from "./SettlementDiscountPolicyService";

const ACCOUNTS_PAYABLE_NO = configuredChartOfAccountsNumber(COA_KEYS.ACCOUNTS_PAYABLE, "2000");

/** Accounts Payable control: the configured account number wins; a name match is only a fallback, ordered so the pick is deterministic. */
export async function findAccountsPayableAccount() {
  const exact = await prisma.chartOfAccounts.findFirst({ where: { accountNo: ACCOUNTS_PAYABLE_NO, isActive: true } });
  if (exact) return exact;
  return prisma.chartOfAccounts.findFirst({
    where: { accountName: { contains: "Accounts Payable" }, isActive: true },
    orderBy: { accountNo: "asc" },
  });
}
const VAT_INPUT_NO = configuredChartOfAccountsNumber(COA_KEYS.VAT_INPUT, "2110");

/** User-facing duplicate vendor bill reference (vendor invoice number) message. */
export const DUPLICATE_VENDOR_BILL_REFERENCE_MESSAGE =
  "A bill with this reference already exists for this vendor";

/** Three-way match: bill must not exceed linked PO total by more than this ratio without override. */
export const PO_VARIANCE_MAX_RATIO = 1.2;

export const PO_VARIANCE_WARNING_MESSAGE =
  "Variance Warning: vendor bill exceeds the linked purchase order by more than 20%. Manager override is required to post.";

export type POVarianceWarningDetails = {
  poNumber: string;
  purchaseOrderId: string;
  poTotal: number;
  billTotal: number;
  maxAllowedWithoutOverride: number;
  overPoPercent: number;
};

export class POVarianceWarningError extends Error {
  readonly code = "PO_VARIANCE_WARNING" as const;
  readonly details: POVarianceWarningDetails;
  constructor(details: POVarianceWarningDetails) {
    super(PO_VARIANCE_WARNING_MESSAGE);
    this.name = "POVarianceWarningError";
    this.details = details;
  }
}

export class POVarianceOverrideForbiddenError extends Error {
  readonly code = "PO_VARIANCE_OVERRIDE_FORBIDDEN" as const;
  constructor() {
    super(
      "Manager override denied: your role cannot post a vendor bill more than 20% above the linked PO (requires admin or manage_accounting / manage_ledger)."
    );
    this.name = "POVarianceOverrideForbiddenError";
  }
}

export interface CreatePurchaseInvoiceParams {
  /** Document-level VAT rate (decimal) chosen on the bill; overrides the currency default from Settings > VAT rates. */
  vatRate?: number;
  vendorId: string;
  invoiceDate: Date;
  dueDate?: Date;
  currencyId: string;
  description?: string;
  items: {
    itemName: string;
    description?: string;
    quantity: number;
    unitPrice: number;
    unit?: string;
    vatRate?: number;
  }[];
  isTaxable?: boolean;
  /** Supplier / vendor invoice number; must be unique per vendor when provided. */
  vendorInvoiceReference?: string | null;
  notes?: string;
  createdById: string;
  /** Links AP vendor bill to PO for variance check on submit (three-way match). */
  sourcePurchaseOrderId?: string | null;
  /** Suite 06: GRN for PO vs GRN vs bill line match. */
  sourceGoodsReceivedNoteId?: string | null;
  /** Phase 2 — attachment ids to link after bill create */
  attachmentIds?: string[];
  recurringScheduleId?: string | null;
  recurrenceDate?: Date | null;
  /** Suggested expense GL copied from a recurring schedule; final choice remains editable at submit. */
  expenseAccountId?: string | null;
}

export interface PurchaseInvoiceWithRelations extends PurchaseInvoice {
  vendor: Vendor;
  currency: Currency;
  journalEntry?: {
    id: string;
    referenceNumber: string;
    status: string;
  } | null;
  paymentJournalEntry?: {
    id: string;
    referenceNumber: string;
    status: string;
  } | null;
  items: any[];
}

export class PurchaseInvoiceService {
  /**
   * Internal vendor bill number: unified `INV_YYYYMMDD_NNNN` (same sequence as AR and procurement invoices).
   */
  private static async generateInvoiceNumber(invoiceDate: Date): Promise<string> {
    return nextUnifiedInvoiceNumber(prisma, invoiceDate);
  }

  /**
   * Validate vendor and currency exist
   */
  private static async validateInvoiceData(vendorId: string, currencyId: string): Promise<void> {
    const vendor = await prisma.vendor.findUnique({
      where: { id: vendorId }
    });
    if (!vendor) {
      throw new Error("Vendor not found");
    }
    await VendorGateService.assertTransactable(vendor, "INVOICE");

    const currency = await prisma.currency.findUnique({
      where: { id: currencyId }
    });
    if (!currency) {
      throw new Error("Currency not found");
    }
  }

  private static normalizeVendorInvoiceReference(
    ref: string | null | undefined
  ): string | null {
    if (ref == null) return null;
    const t = String(ref).trim();
    return t.length ? t : null;
  }

  /**
   * Blocks save when the same vendor already has a bill with this reference (new column or legacy
   * rows that stored the supplier number in `invoiceNumber`).
   */
  private static async assertUniqueVendorBillReference(
    vendorId: string,
    reference: string | null,
    excludeInvoiceId?: string
  ): Promise<void> {
    if (!reference) return;
    const existing = await prisma.purchaseInvoice.findFirst({
      where: {
        vendorId,
        id: excludeInvoiceId ? { not: excludeInvoiceId } : undefined,
        OR: [
          { vendorInvoiceReference: reference },
          { invoiceNumber: reference }
        ]
      }
    });
    if (existing) {
      // Names the earlier bill so the user can find it; callers recognise the message by its prefix.
      throw new Error(`${DUPLICATE_VENDOR_BILL_REFERENCE_MESSAGE} (${existing.invoiceNumber}, ${String(existing.status).toLowerCase()}, ${existing.vendorInvoiceReference || reference})`);
    }
  }

  private static isVendorRefUniqueConstraintError(error: any): boolean {
    if (error?.code !== "P2002") return false;
    const t = error.meta?.target;
    const fields = Array.isArray(t) ? t : t != null ? [t] : [];
    return fields.some(
      (x: string) =>
        x === "vendor_invoice_reference" || x === "vendorInvoiceReference"
    );
  }

  private static isInvoiceNumberUniqueConstraintError(error: any): boolean {
    if (error?.code !== "P2002") return false;
    const t = error.meta?.target;
    const fields = Array.isArray(t) ? t : t != null ? [t] : [];
    return fields.some(
      (x: string) =>
        x === "invoice_number" || x === "invoiceNumber" || String(x).includes("invoice_number")
    );
  }

  /**
   * Create a new purchase invoice
   */
  static async createPurchaseInvoice(params: CreatePurchaseInvoiceParams): Promise<PurchaseInvoiceWithRelations> {
    try {
      await VATService.refreshActiveVatRate().catch(() => undefined);
      const {
        vendorId,
        invoiceDate,
        dueDate,
        currencyId,
        description,
        items,
        isTaxable = false,
        vendorInvoiceReference,
        notes,
        createdById,
        sourcePurchaseOrderId,
        sourceGoodsReceivedNoteId,
        attachmentIds,
        recurringScheduleId,
        recurrenceDate,
        expenseAccountId,
      } = params;

      // Validate input
      if (!items || items.length === 0) {
        throw new Error("At least one item is required");
      }

      // Validate vendor and currency
      await this.validateInvoiceData(vendorId, currencyId);

      // Capture the active VAT rate before deriving invoice totals. The browser
      // may send a stale or zero line rate, so the server owns this calculation.
      // Default is the bill currency's rate (Settings > VAT rates); a rate chosen on the bill itself overrides it.
      const docVatRate = Number(params.vatRate);
      const configuredVatRate = isTaxable
        ? new Decimal(params.vatRate != null && Number.isFinite(docVatRate) && docVatRate >= 0 && docVatRate <= 1 ? docVatRate : await VATService.rateForCurrency(currencyId))
        : new Decimal(0);

      if (sourcePurchaseOrderId) {
        const srcPo = await prisma.purchaseOrder.findUnique({
          where: { id: sourcePurchaseOrderId },
          select: { id: true, vendorId: true }
        });
        if (!srcPo) {
          throw new Error("Source purchase order not found");
        }
        if (srcPo.vendorId !== vendorId) {
          throw new Error("Vendor must match the linked purchase order");
        }
      }

      if (sourceGoodsReceivedNoteId) {
        const grn = await prisma.goodsReceivedNote.findUnique({
          where: { id: sourceGoodsReceivedNoteId },
          include: { purchaseOrder: { select: { id: true, vendorId: true } } },
        });
        if (!grn) {
          throw new Error("Source goods received note not found");
        }
        if (grn.purchaseOrder.vendorId !== vendorId) {
          throw new Error("Vendor must match the GRN purchase order");
        }
        if (sourcePurchaseOrderId && grn.purchaseOrderId !== sourcePurchaseOrderId) {
          throw new Error("GRN must belong to the linked purchase order");
        }
      }

      const normalizedVendorRef =
        this.normalizeVendorInvoiceReference(vendorInvoiceReference);
      await this.assertUniqueVendorBillReference(vendorId, normalizedVendorRef);

      // Calculate totals from items
      let subtotal = new Decimal(0);
      let totalVAT = new Decimal(0);

      // Create items and calculate totals
      const invoiceItems = items.map(item => {
        const quantity = new Decimal(item.quantity);
        const unitPrice = new Decimal(item.unitPrice);
        const itemTotal = quantity.times(unitPrice);
        const vatRate = configuredVatRate;

        subtotal = subtotal.add(itemTotal);

        return {
          itemName: item.itemName,
          description: item.description || null,
          quantity: quantity,
          unitPrice: unitPrice,
          totalPrice: itemTotal,
          unit: item.unit || null,
          vatRate
        };
      });

      // Match the form preview: calculate invoice VAT on the aggregate subtotal,
      // then round once to the currency's two decimal places.
      totalVAT = subtotal.times(configuredVatRate).toDecimalPlaces(2);

      const totalAmount = subtotal.add(totalVAT);

      // Internal document number (`INV_YYYYMMDD_NNNN`); always generated here — supplier reference is `vendorInvoiceReference`.
      let finalInvoiceNumber: string | null = null;
      let invoice = null;
      let attempts = 0;
      const maxAttempts = 5;

      while (!invoice && attempts < maxAttempts) {
        try {
          finalInvoiceNumber = await this.generateInvoiceNumber(invoiceDate);

          if (await isUnifiedInvoiceNumberInUse(prisma, finalInvoiceNumber)) {
            attempts++;
            await new Promise((resolve) => setTimeout(resolve, 10 * attempts));
            continue;
          }

          // Create the invoice
          invoice = await prisma.purchaseInvoice.create({
            data: {
              invoiceNumber: finalInvoiceNumber,
              vendorInvoiceReference: normalizedVendorRef,
              vendorId,
              invoiceDate,
              dueDate: dueDate || null,
              subtotal: subtotal,
              vatAmount: totalVAT,
              totalAmount: totalAmount,
              currencyId,
              description: description || null,
              status: "DRAFT",
              paymentStatus: "PENDING",
              isTaxable,
              outstandingAmount: totalAmount,
              paidAmount: new Decimal(0),
              notes: notes || null,
              createdById,
              sourcePurchaseOrderId: sourcePurchaseOrderId || null,
              sourceGoodsReceivedNoteId: sourceGoodsReceivedNoteId || null,
              recurringScheduleId: recurringScheduleId || null,
              recurrenceDate: recurrenceDate || null,
              expenseAccountId: expenseAccountId || null,
              items: {
                create: invoiceItems.map(item => ({
                  itemName: item.itemName,
                  description: item.description,
                  quantity: item.quantity,
                  unitPrice: item.unitPrice,
                  totalPrice: item.totalPrice,
                  unit: item.unit,
                  vatRate: item.vatRate
                }))
              }
            },
            include: {
              vendor: true,
              currency: true,
              journalEntry: {
                select: {
                  id: true,
                  referenceNumber: true,
                  status: true,
                  ...prismaJournalEntryRateSelect
                }
              },
              paymentJournalEntry: {
                select: {
                  id: true,
                  referenceNumber: true,
                  status: true,
                  ...prismaJournalEntryRateSelect
                }
              },
              items: true
            }
          });
        } catch (error: any) {
          if (this.isVendorRefUniqueConstraintError(error)) {
            throw new Error(DUPLICATE_VENDOR_BILL_REFERENCE_MESSAGE);
          }
          if (this.isInvoiceNumberUniqueConstraintError(error)) {
            attempts++;
            await new Promise(resolve => setTimeout(resolve, 10 * attempts));
            continue;
          }
          throw error;
        }
      }

      if (!invoice) {
        throw new Error("Failed to generate unique invoice number after multiple attempts");
      }

      if (attachmentIds?.length) {
        const { VendorDocumentAttachmentService } = await import(
          "./VendorDocumentAttachmentService"
        );
        await VendorDocumentAttachmentService.linkStagedAttachments({
          attachmentIds,
          entityType: "PURCHASE_INVOICE",
          entityId: invoice.id,
          vendorId,
          actorUserId: createdById
        });
      }

      // Audit log
      await AuditService.log({
        userId: createdById,
        action: "CREATE",
        entityType: "PurchaseInvoice",
        entityId: invoice.id,
        oldValues: null,
        newValues: invoice
      });

      return invoice;
    } catch (error: any) {
      if (String(error?.message || "").startsWith(DUPLICATE_VENDOR_BILL_REFERENCE_MESSAGE)) {
        throw error;
      }
      throw new Error(`Failed to create purchase invoice: ${error.message}`);
    }
  }

  /**
   * PO to Bill Conversion: create a Vendor Bill (Purchase Invoice) from an approved Purchase Order.
   * Items, quantities, and prices carry over; only supplier invoice number is required.
   */
  static async createVendorBillFromPurchaseOrder(params: {
    purchaseOrderId: string;
    supplierInvoiceNumber: string;
    createdById: string;
    dueDate?: Date;
  }): Promise<PurchaseInvoiceWithRelations> {
    const { purchaseOrderId, supplierInvoiceNumber, createdById, dueDate } = params;

    if (!supplierInvoiceNumber?.trim()) {
      throw new Error("Supplier Invoice Number is required");
    }

    const po = await prisma.purchaseOrder.findUnique({
      where: { id: purchaseOrderId },
      include: {
        items: true,
        vendor: true,
        currency: true,
      },
    });

    if (!po) {
      throw new Error("Purchase order not found");
    }

    if (po.status === "BILLED") {
      throw new Error(
        "Purchase order already converted to a vendor bill (status BILLED)"
      );
    }

    const { canConvertPoToVendorBill } = await import("../constants/purchaseOrderStatus");
    const convertible = canConvertPoToVendorBill(po.status) || po.approvedById != null;
    if (!convertible) {
      throw new Error(
        `Purchase order cannot be converted to a vendor bill (status: ${po.status}). Send the PO to the vendor (SENT) or mark it APPROVED first.`
      );
    }

    if (!po.items || po.items.length === 0) {
      throw new Error("Purchase order has no line items; cannot create vendor bill");
    }

    let currencyId = po.currencyId;
    if (!currencyId) {
      const defaultCurrency = await prisma.currency.findFirst({
        where: { code: "ZIG" },
      }) || await prisma.currency.findFirst({ where: { isActive: true } });
      if (!defaultCurrency) {
        throw new Error("Purchase order has no currency and no default currency is configured");
      }
      currencyId = defaultCurrency.id;
    }

    const poHadVat = Number(po.taxAmount) > 0;
    const items = po.items.map((item) => ({
      itemName: item.itemName,
      description: item.description ?? undefined,
      quantity: Number(item.quantity),
      unitPrice: Number(item.unitPrice),
      unit: item.unit ?? undefined,
    }));

    const invoice = await this.createPurchaseInvoice({
      vendorId: po.vendorId,
      invoiceDate: po.orderDate,
      dueDate: dueDate ?? po.expectedDeliveryDate ?? undefined,
      currencyId,
      description: `From PO ${po.poNumber}`,
      items,
      isTaxable: poHadVat,
      vendorInvoiceReference: supplierInvoiceNumber.trim(),
      notes: `Converted from Purchase Order ${po.poNumber}`,
      createdById,
      sourcePurchaseOrderId: purchaseOrderId,
    });

    await prisma.purchaseOrder.update({
      where: { id: purchaseOrderId },
      data: { status: "BILLED" },
    });

    return invoice;
  }

  /**
   * Get purchase invoice by ID
   */
  static async getPurchaseInvoiceById(invoiceId: string): Promise<PurchaseInvoiceWithRelations | null> {
    try {
      const invoice = await prisma.purchaseInvoice.findUnique({
        where: { id: invoiceId },
        include: {
          vendor: true,
          currency: true,
          journalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          },
          paymentJournalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          },
          items: true,
          vendorBillPayments: {
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              amount: true,
              paymentDate: true,
              paymentReference: true,
              cashbookEntryId: true,
              createdAt: true,
            },
          },
        },
      });

      if (!invoice) return invoice;
      const { attachPendingPaymentRequests } = await import("./PurchaseInvoicePaymentRequestService");
      const [withPending] = await attachPendingPaymentRequests([invoice]);
      return withPending as any;
    } catch (error: any) {
      throw new Error(`Failed to get purchase invoice: ${error.message}`);
    }
  }

  /**
   * Get all purchase invoices
   */
  static async getAllPurchaseInvoices(
    page: number = 1,
    limit: number = 10,
    status?: string,
    paymentStatus?: string,
    currencyId?: string,
    filters: { vendorId?: string; search?: string; startDate?: Date; endDate?: Date } = {}
  ): Promise<{ invoices: PurchaseInvoiceWithRelations[]; total: number; page: number; totalPages: number }> {
    try {
      const skip = (page - 1) * limit;
      const where: any = {};

      if (status) {
        where.status = status;
      } else {
        // a voided bill stays reachable by asking for status VOID, but is not part of the default list
        where.status = { not: "VOID" };
      }
      if (paymentStatus) {
        where.paymentStatus = paymentStatus;
      }
      if (currencyId) {
        where.currencyId = currencyId;
      }
      if (filters.vendorId) where.vendorId = filters.vendorId;
      const term = filters.search?.trim();
      if (term) {
        where.OR = [
          { invoiceNumber: { contains: term } },
          { vendorInvoiceReference: { contains: term } },
          { description: { contains: term } },
          { vendor: { name: { contains: term } } },
        ];
      }
      if (filters.startDate || filters.endDate) {
        where.invoiceDate = {};
        if (filters.startDate) where.invoiceDate.gte = filters.startDate;
        if (filters.endDate) where.invoiceDate.lte = filters.endDate;
      }

      const [invoices, total] = await Promise.all([
        prisma.purchaseInvoice.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            vendor: true,
            currency: true,
            journalEntry: {
              select: {
                id: true,
                referenceNumber: true,
                status: true,
                ...prismaJournalEntryRateSelect
              }
            },
            paymentJournalEntry: {
              select: {
                id: true,
                referenceNumber: true,
                status: true,
                ...prismaJournalEntryRateSelect
              }
            },
            items: true
          }
        }),
        prisma.purchaseInvoice.count({ where })
      ]);

      const { attachPendingPaymentRequests } = await import("./PurchaseInvoicePaymentRequestService");
      return {
        invoices: (await attachPendingPaymentRequests(invoices)) as any,
        total,
        page,
        totalPages: Math.ceil(total / limit)
      };
    } catch (error: any) {
      throw new Error(`Failed to get purchase invoices: ${error.message}`);
    }
  }

  /**
   * Purchase invoice edit lock. Only a DRAFT with no open payment request may be edited; anything submitted, posted,
   * part-paid, paid or void has hit the general ledger. Throws an error carrying statusCode 409.
   */
  static async assertPurchaseInvoiceEditable(invoiceId: string): Promise<void> {
    const inv = await prisma.purchaseInvoice.findUnique({
      where: { id: invoiceId },
      select: { invoiceNumber: true, status: true, paymentRequests: { where: { status: "PENDING" }, select: { id: true }, take: 1 } },
    });
    if (!inv) return; // the update itself reports "not found"
    const status = String(inv.status);
    const pending = inv.paymentRequests.length > 0;
    if (status === "DRAFT" && !pending) return;
    const label = status === "DRAFT" ? "awaiting payment approval" : status === "POSTED" ? "posted" : status === "SUBMITTED" ? "submitted" : status.toLowerCase().replace(/_/g, " ");
    const err: any = new Error(`Invoice ${inv.invoiceNumber || invoiceId} is ${label} and can no longer be edited. Void it or record a debit note instead.`);
    err.statusCode = 409;
    throw err;
  }

  /**
   * Update purchase invoice
   */
  static async updatePurchaseInvoice(
    invoiceId: string,
    params: Partial<CreatePurchaseInvoiceParams>,
    updatedById: string
  ): Promise<PurchaseInvoiceWithRelations> {
    await this.assertPurchaseInvoiceEditable(invoiceId);
    try {
      await VATService.refreshActiveVatRate().catch(() => undefined);
      const existingInvoice = await prisma.purchaseInvoice.findUnique({
        where: { id: invoiceId },
        include: { items: true }
      });

      if (!existingInvoice) {
        throw new Error("Purchase invoice not found");
      }

      if (existingInvoice.status !== "DRAFT") {
        throw new Error("Only DRAFT invoices can be updated. Invoice is already submitted.");
      }

      // Prevent currency changes
      if (params.currencyId && params.currencyId !== existingInvoice.currencyId) {
        throw new Error("Currency cannot be changed after invoice creation");
      }

      // If items are being updated, recalculate totals
      let updateData: any = {};
      
      if (params.items && params.items.length > 0) {
        let subtotal = new Decimal(0);
        let totalVAT = new Decimal(0);

        const isTaxable = params.isTaxable !== undefined ? params.isTaxable : existingInvoice.isTaxable;

        const invoiceItems = params.items.map(item => {
          const quantity = new Decimal(item.quantity);
          const unitPrice = new Decimal(item.unitPrice);
          const itemTotal = quantity.times(unitPrice);
          const vatRate = item.vatRate ?? params.vatRate ?? (isTaxable ? VATService.getDecimalRateForCurrency(existingInvoice.currencyId) : 0);
          // each line's VAT to cents, so the bill total and its journal stay at 2 dp
          const itemVAT = itemTotal.times(new Decimal(vatRate)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

          subtotal = subtotal.add(itemTotal);
          totalVAT = totalVAT.add(itemVAT);

          return {
            itemName: item.itemName,
            description: item.description || null,
            quantity: quantity,
            unitPrice: unitPrice,
            totalPrice: itemTotal,
            unit: item.unit || null,
            vatRate: new Decimal(vatRate)
          };
        });

        const totalAmount = subtotal.add(totalVAT);
        updateData.subtotal = subtotal;
        updateData.vatAmount = totalVAT;
        updateData.totalAmount = totalAmount;
        updateData.outstandingAmount = totalAmount;
        updateData.isTaxable = isTaxable;
      }

      // Update other fields (currency is excluded - cannot be changed)
      if (params.vendorId) {
        // Moving a bill to a different vendor: the new vendor must be approved and usable (pending/rejected/inactive are refused).
        if (params.vendorId !== existingInvoice.vendorId) await VendorGateService.assertApprovedForUse(params.vendorId);
        updateData.vendorId = params.vendorId;
      }
      if (params.invoiceDate) updateData.invoiceDate = params.invoiceDate;
      if (params.dueDate !== undefined) updateData.dueDate = params.dueDate;
      // currencyId is explicitly excluded - cannot be changed
      if (params.description !== undefined) updateData.description = params.description;
      if (params.notes !== undefined) updateData.notes = params.notes;

      const nextVendorId = params.vendorId ?? existingInvoice.vendorId;
      let nextVendorRef: string | null;
      if (params.vendorInvoiceReference !== undefined) {
        nextVendorRef = this.normalizeVendorInvoiceReference(
          params.vendorInvoiceReference
        );
      } else {
        nextVendorRef = this.normalizeVendorInvoiceReference(
          existingInvoice.vendorInvoiceReference
        );
      }
      await this.assertUniqueVendorBillReference(
        nextVendorId,
        nextVendorRef,
        invoiceId
      );

      if (params.vendorInvoiceReference !== undefined) {
        updateData.vendorInvoiceReference = nextVendorRef;
      }

      if (params.sourcePurchaseOrderId !== undefined) {
        if (params.sourcePurchaseOrderId === null || params.sourcePurchaseOrderId === "") {
          updateData.sourcePurchaseOrderId = null;
        } else {
          const srcPo = await prisma.purchaseOrder.findUnique({
            where: { id: params.sourcePurchaseOrderId },
            select: { id: true, vendorId: true },
          });
          if (!srcPo) throw new Error("Source purchase order not found");
          if (srcPo.vendorId !== nextVendorId) {
            throw new Error("Vendor must match the linked purchase order");
          }
          updateData.sourcePurchaseOrderId = params.sourcePurchaseOrderId;
        }
      }

      if (params.sourceGoodsReceivedNoteId !== undefined) {
        if (params.sourceGoodsReceivedNoteId === null || params.sourceGoodsReceivedNoteId === "") {
          updateData.sourceGoodsReceivedNoteId = null;
        } else {
          const grn = await prisma.goodsReceivedNote.findUnique({
            where: { id: params.sourceGoodsReceivedNoteId },
            include: { purchaseOrder: { select: { id: true, vendorId: true } } },
          });
          if (!grn) throw new Error("Source goods received note not found");
          if (grn.purchaseOrder.vendorId !== nextVendorId) {
            throw new Error("Vendor must match the GRN purchase order");
          }
          const poId =
            params.sourcePurchaseOrderId !== undefined && params.sourcePurchaseOrderId
              ? params.sourcePurchaseOrderId
              : existingInvoice.sourcePurchaseOrderId;
          if (poId && grn.purchaseOrderId !== poId) {
            throw new Error("GRN must belong to the linked purchase order");
          }
          updateData.sourceGoodsReceivedNoteId = params.sourceGoodsReceivedNoteId;
        }
      }

      // Update invoice
      const updatedInvoice = await prisma.$transaction(async (tx) => {
        // Delete existing items
        await tx.purchaseInvoiceItem.deleteMany({
          where: { invoiceId }
        });

        // Update invoice
        const invoice = await tx.purchaseInvoice.update({
          where: { id: invoiceId },
          data: {
            ...updateData,
            items: params.items ? {
              create: params.items.map(item => ({
                itemName: item.itemName,
                description: item.description || null,
                quantity: new Decimal(item.quantity),
                unitPrice: new Decimal(item.unitPrice),
                totalPrice: new Decimal(item.quantity * item.unitPrice),
                unit: item.unit || null,
                vatRate: new Decimal(item.vatRate ?? params.vatRate ?? (params.isTaxable ? VATService.getDecimalRateForCurrency(params.currencyId) : 0))
              }))
            } : undefined
          },
          include: {
            vendor: true,
            currency: true,
            journalEntry: {
              select: {
                id: true,
                referenceNumber: true,
                status: true,
                ...prismaJournalEntryRateSelect
              }
            },
            paymentJournalEntry: {
              select: {
                id: true,
                referenceNumber: true,
                status: true,
                ...prismaJournalEntryRateSelect
              }
            },
            items: true
          }
        });

        return invoice;
      });

      // Audit log
      await AuditService.log({
        userId: updatedById,
        action: "UPDATE",
        entityType: "PurchaseInvoice",
        entityId: invoiceId,
        oldValues: existingInvoice,
        newValues: updatedInvoice
      });

      return updatedInvoice;
    } catch (error: any) {
      if (error?.message === DUPLICATE_VENDOR_BILL_REFERENCE_MESSAGE) {
        throw error;
      }
      if (
        error?.code === "P2002" &&
        this.isVendorRefUniqueConstraintError(error)
      ) {
        throw new Error(DUPLICATE_VENDOR_BILL_REFERENCE_MESSAGE);
      }
      throw new Error(`Failed to update purchase invoice: ${error.message}`);
    }
  }

  /**
   * Delete purchase invoice
   */
  static async deletePurchaseInvoice(invoiceId: string, deletedById: string): Promise<void> {
    try {
      const invoice = await prisma.purchaseInvoice.findUnique({
        where: { id: invoiceId }
      });

      if (!invoice) {
        throw new Error("Purchase invoice not found");
      }

      if (invoice.status !== "DRAFT") {
        throw new Error("Only DRAFT invoices can be deleted");
      }

      await prisma.purchaseInvoice.delete({
        where: { id: invoiceId }
      });

      // Audit log
      await AuditService.log({
        userId: deletedById,
        action: "DELETE",
        entityType: "PurchaseInvoice",
        entityId: invoiceId,
        oldValues: invoice,
        newValues: null
      });
    } catch (error: any) {
      throw new Error(`Failed to delete purchase invoice: ${error.message}`);
    }
  }

  /**
   * Void a purchase invoice. A DRAFT never posted anything, so it is simply retired; a posted, unpaid bill has its
   * journal voided (a POSTED reversing journal VR-... is written) and its open payment requests cancelled. A bill with
   * any payment is refused: the payment is reversed first (cashbook void) so cash and the payable stay in step.
   */
  static async voidPurchaseInvoice(invoiceId: string, reason: string | undefined, actorId: string): Promise<any> {
    const fail = (msg: string, statusCode: number): never => { throw Object.assign(new Error(msg), { statusCode }); };
    const invoice = await prisma.purchaseInvoice.findUnique({
      where: { id: invoiceId },
      include: { vendorBillPayments: { select: { id: true } } }
    }) as any;
    if (!invoice) return fail("Purchase invoice not found", 404);
    if (invoice.status === "VOID") return fail("Purchase invoice is already voided", 409);
    const paid = Number(invoice.paidAmount || 0) > 0.005 || ["PAID", "PARTIALLY_PAID"].includes(String(invoice.paymentStatus)) ||
      !!invoice.cashbookEntryId || !!invoice.paymentJournalEntryId || (invoice.vendorBillPayments || []).length > 0;
    if (paid) {
      return fail(`Invoice ${invoice.invoiceNumber} has payments recorded against it; reverse those payments (void the cashbook entries) before voiding the bill.`, 409);
    }
    await PeriodLockService.assertModuleDateOpen({
      moduleCode: "AP", accountingDate: invoice.invoiceDate, userId: actorId, source: "API", actionType: "VOID_PURCHASE_INVOICE",
    });

    if (invoice.journalEntryId) {
      const je = await prisma.journalEntry.findUnique({ where: { id: invoice.journalEntryId }, select: { status: true } });
      if (je && je.status !== "VOID") {
        await JournalEntryService.voidJournalEntry(invoice.journalEntryId, actorId, { reason: reason || "Purchase invoice voided" });
      }
    }
    await prisma.purchaseInvoicePaymentRequest.updateMany({
      where: { invoiceId, status: "PENDING" },
      data: { status: "CANCELLED", decidedById: actorId, decidedAt: new Date(), openInvoiceKey: null, decisionNote: "Invoice voided" }
    });
    const updated = await prisma.purchaseInvoice.update({
      where: { id: invoiceId },
      data: {
        status: "VOID", paymentStatus: "VOID", outstandingAmount: new Decimal(0),
        notes: [invoice.notes, `VOIDED: ${reason || "no reason given"}`].filter(Boolean).join(" | ")
      },
      include: { vendor: true, currency: true, journalEntry: true, items: true }
    });
    await AuditService.log({
      userId: actorId, action: "VOID", entityType: "PurchaseInvoice", entityId: invoiceId,
      oldValues: invoice, newValues: { status: "VOID", voidReason: reason || null }
    });
    return updated;
  }

  private static userCanOverridePoVariance(user: {
    role?: { name?: string | null; permissions?: unknown } | null;
    roleCode?: string | null;
  } | null): boolean {
    if (!user?.role) return false;
    const rn = (user.role.name || "").toLowerCase();
    if (rn === "admin") return true;
    return (
      userHasEffectivePermission(user, "manage_accounting") ||
      userHasEffectivePermission(user, "manage_ledger") ||
      userHasEffectivePermission(user, "manage_financial_reports")
    );
  }

  /**
   * Three-way match: if bill is linked to a PO and total > PO * 120%, block post unless manager override.
   */
  private static async assertPoVarianceAllowsSubmit(
    invoice: {
      sourcePurchaseOrderId: string | null;
      totalAmount: Decimal;
    },
    submitData: { acknowledgePoVarianceOverride?: boolean },
    processedById: string
  ): Promise<void> {
    if (!invoice.sourcePurchaseOrderId) return;

    const po = await prisma.purchaseOrder.findUnique({
      where: { id: invoice.sourcePurchaseOrderId },
      select: { poNumber: true, totalAmount: true }
    });
    if (!po) return;

    const poTotal = Number(po.totalAmount);
    const billTotal = Number(invoice.totalAmount);
    if (poTotal <= 0) return;

    const maxAllowed = poTotal * PO_VARIANCE_MAX_RATIO + 1e-9;
    if (billTotal <= maxAllowed) return;

    const overPct = ((billTotal - poTotal) / poTotal) * 100;

    if (!submitData.acknowledgePoVarianceOverride) {
      throw new POVarianceWarningError({
        poNumber: po.poNumber,
        purchaseOrderId: invoice.sourcePurchaseOrderId,
        poTotal,
        billTotal,
        maxAllowedWithoutOverride: maxAllowed,
        overPoPercent: Math.round(overPct * 100) / 100
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: processedById },
      include: { role: true }
    });
    if (!this.userCanOverridePoVariance(user)) {
      throw new POVarianceOverrideForbiddenError();
    }
  }

  /**
   * Submit invoice - creates journal entries based on payment method
   * For BANK/CASH: Dr Expense, Dr VAT Input, Cr Bank/Cash
   * For CREDIT: Dr Expense, Dr VAT Input, Cr Accounts Payable
   */
  static async submitInvoice(
    invoiceId: string,
    submitData: {
      paymentMethod: "BANK" | "CASH" | "CREDIT";
      expenseAccountId: string;
      bankId?: string; // Required for BANK payment method
      /** Required when bill total exceeds linked PO by >20% (three-way match). */
      acknowledgePoVarianceOverride?: boolean;
      /**
       * Bank/cash payment value date (YYYY-MM-DD or ISO). When set for BANK/CASH, cashbook + linked journal use this;
       * otherwise they use `invoice.invoiceDate` (legacy behaviour).
       */
      paymentDate?: string;
      /**
       * Optional partial payment (invoice currency) for BANK/CASH. Must satisfy 0 < amountPaid < total.
       * Remainder is credited to Accounts Payable and the invoice becomes PARTIALLY_PAID.
       */
      amountPaid?: number;
    },
    processedById: string
  ): Promise<PurchaseInvoiceWithRelations> {
    try {
      const invoice = await prisma.purchaseInvoice.findUnique({
        where: { id: invoiceId },
        include: {
          vendor: true,
          currency: true,
          items: true
        }
      });

      if (!invoice) {
        throw new Error("Purchase invoice not found");
      }

      if (invoice.status !== "DRAFT") {
        throw new Error("Only DRAFT invoices can be submitted");
      }

      if (invoice.journalEntryId) {
        throw new Error("Invoice already has a journal entry");
      }

      await this.assertPoVarianceAllowsSubmit(
        {
          sourcePurchaseOrderId: invoice.sourcePurchaseOrderId ?? null,
          totalAmount: invoice.totalAmount
        },
        submitData,
        processedById
      );

      await assertPurchaseInvoicePaymentAllowedForSuite06(invoiceId);

      // Validate payment method
      if (!["BANK", "CASH", "CREDIT"].includes(submitData.paymentMethod)) {
        throw new Error("Payment method must be BANK, CASH, or CREDIT");
      }

      // Validate bankId for BANK payment method
      if (submitData.paymentMethod === "BANK" && !submitData.bankId) {
        throw new Error("Bank ID is required for BANK payment method");
      }

      // Partial payment (BANK/CASH only): 0 < amountPaid < total
      let partialPaid: Decimal | null = null;
      if (submitData.amountPaid !== undefined && submitData.amountPaid !== null) {
        const partialErr = (msg: string) => Object.assign(new Error(msg), { code: "PARTIAL_PAYMENT_INVALID" });
        if (submitData.paymentMethod === "CREDIT") {
          throw partialErr("amountPaid cannot be provided with On Credit; use Bank Transfer or Cash for a partial payment");
        }
        const ap = new Decimal(submitData.amountPaid).toDecimalPlaces(2);
        if (!ap.isFinite() || ap.lte(0)) {
          throw partialErr("amountPaid must be greater than zero");
        }
        if (ap.gte(invoice.totalAmount)) {
          throw partialErr(
            `amountPaid (${ap.toFixed(2)}) must be less than the invoice total (${new Decimal(invoice.totalAmount).toFixed(2)}); omit amountPaid to pay in full`
          );
        }
        partialPaid = ap;
      }

      // Get expense account
      const expenseAccount = await prisma.chartOfAccounts.findUnique({
        where: { id: submitData.expenseAccountId }
      });

      if (!expenseAccount) {
        throw new Error("Expense account not found");
      }

      // Guardrail: Purchase invoices are vendor procurement spend, not payroll.
      // Prevent mis-posting vendor payments into payroll expense accounts (5010/5030),
      // which corrupts payroll reporting and KPI rollups.
      const expenseNo = String(expenseAccount.accountNo || "").trim();
      // Charts number these differently (5010 is Office Supplies in some, payroll in others), so judge by name as well as number.
      const expenseName = String(expenseAccount.accountName || "");
      const isPayrollName = /salar|wage|payroll|paye|nssa|pension/i.test(expenseName);
      if (isPayrollName || (expenseNo === "5030" && !/supplies|stationery|office/i.test(expenseName)) || (expenseNo === "5010" && isPayrollName)) {
        throw new Error(
          `Invalid expense account for purchase invoice payment: ${expenseAccount.accountNo} (${expenseAccount.accountName}). ` +
            "Payroll expense accounts are reserved for payroll journals; choose the correct procurement expense GL."
        );
      }

      // Get the configured VAT Input account.
      const vatInputAccount = await prisma.chartOfAccounts.findFirst({
        where: {
          OR: [
            { accountNo: VAT_INPUT_NO },
            { accountName: { contains: "VAT Input" } }
          ],
          isActive: true
        }
      });
      if (invoice.vatAmount.gt(0) && !vatInputAccount) {
        throw new Error(`VAT Input account (${VAT_INPUT_NO}) is required for a taxable purchase invoice`);
      }

      let journalEntry: any = null;
      let cashbookEntry: any = null;

      /** Value date for BANK/CASH payment; null for CREDIT (no payment yet). */
      let bankCashPaymentDate: Date | null =
        submitData.paymentMethod === "CREDIT"
          ? null
          : submitData.paymentDate != null && String(submitData.paymentDate).trim() !== ""
            ? parseDate(String(submitData.paymentDate).trim())
            : invoice.invoiceDate;

      await PeriodLockService.assertModuleDateOpen({
        moduleCode: "AP",
        accountingDate: invoice.invoiceDate,
        userId: processedById,
        source: "API",
        actionType: "SUBMIT_PURCHASE_INVOICE",
      });
      if (bankCashPaymentDate) {
        await PeriodLockService.assertModuleDateOpen({
          moduleCode: "BANK",
          accountingDate: bankCashPaymentDate,
          userId: processedById,
          source: "API",
          actionType: "SUBMIT_PURCHASE_INVOICE_BANK",
        });
      }

      if (submitData.paymentMethod === "CREDIT") {
        // CREDIT: Create journal entry directly (no cashbook needed)
        const accountsPayableAccount = await findAccountsPayableAccount();

        if (!accountsPayableAccount) {
          throw new Error(`Accounts Payable account (${ACCOUNTS_PAYABLE_NO}) not found in chart of accounts`);
        }

        // Create journal entry lines
        const journalEntryLines: any[] = [
          // Debit Expense Account
          {
            chartOfAccountId: submitData.expenseAccountId,
            debitAmount: invoice.subtotal,
            creditAmount: new Decimal(0),
            description: `Expense - ${invoice.description || invoice.invoiceNumber}`
          }
        ];

        // Debit VAT Input (if applicable)
        if (invoice.vatAmount.gt(0)) {
          const vatAccountId = vatInputAccount!.id;
          journalEntryLines.push({
            chartOfAccountId: vatAccountId,
            debitAmount: invoice.vatAmount,
            creditAmount: new Decimal(0),
            description: `VAT Input - ${invoice.invoiceNumber}`
          });
        }

        // Credit Accounts Payable
        journalEntryLines.push({
          chartOfAccountId: accountsPayableAccount.id,
          debitAmount: new Decimal(0),
          creditAmount: invoice.totalAmount,
          description: `Accounts Payable - ${invoice.vendor.name} - ${invoice.invoiceNumber}`
        });

        // Create journal entry
        journalEntry = await createJournalEntryWithAuditSequence({
          transactionDate: invoice.invoiceDate,
          referenceNumber: `AP-CREDIT-${invoice.invoiceNumber}`,
          description: `Purchase Invoice - ${invoice.vendor.name} - ${invoice.invoiceNumber}`,
          totalAmount: invoice.totalAmount,
          currencyId: invoice.currencyId,
          status: "POSTED",
          createdById: processedById,
          journalEntryLines: {
            create: journalEntryLines,
          },
        });
      } else {
        // BANK or CASH: Use cashbook to record payment, then create journal entry
        let bankId: string;
        let bankName: string;
        let cashBankGlAccountId: string | null = null;

        if (submitData.paymentMethod === "BANK") {
          const bank = await prisma.bank.findUnique({
            where: { id: submitData.bankId! },
            include: { glAccount: true }
          });

          if (!bank) {
            throw new Error("Bank account not found");
          }

          if (!bank.glAccount) {
            throw new Error("Bank account does not have a GL account configured");
          }

          bankId = bank.id;
          bankName = bank.name;
        } else {
          // CASH does not ask the user to select a bank. Resolve the configured
          // petty-cash book for this currency; never silently route cash through
          // an arbitrary operating bank account.
          const pettyCashAccount = await prisma.chartOfAccounts.findFirst({
            where: {
              isActive: true,
              OR: [
                { accountNo: "1030" },
                { accountName: { contains: "Petty Cash" } }
              ]
            }
          });
          if (!pettyCashAccount) {
            throw new Error("Petty Cash account (1030) is not configured");
          }
          const cashBank = await prisma.bank.findFirst({
            where: {
              isActive: true,
              currencyId: invoice.currencyId,
              OR: [
                { name: { contains: "Cash" } },
                { glAccountId: pettyCashAccount.id }
              ]
            },
            include: { glAccount: true }
          });

          if (!cashBank) {
            throw new Error(`No petty-cash account is configured for ${invoice.currency.code}; link an active cashbook account to Petty Cash (1030)`);
          }
          bankId = cashBank.id;
          bankName = cashBank.name;
          cashBankGlAccountId = cashBank.glAccount?.id ?? null;
        }

        // Create cashbook payment entry
        // Note: We use the expense account as glAccountId, but we'll create custom journal entry lines
        const vatCode = invoice.vatAmount.gt(0) ? '15%' : '0%';
        const cashbookResult = await CashbookService.createCashPayment({
          bankId: bankId,
          transactionDate: bankCashPaymentDate!,
          description: `Purchase Invoice Payment - ${invoice.vendor.name} - ${invoice.invoiceNumber}`,
          amount: Number(partialPaid ?? invoice.totalAmount),
          reference: `AP-PAY-${submitData.paymentMethod}-${invoice.invoiceNumber}`,
          counterpartyType: 'GL',
          glAccountId: submitData.expenseAccountId, // This will be used but we'll override journal entry lines
          vatCode: vatCode,
          createdById: processedById
        });

        if (!cashbookResult.success || !cashbookResult.transaction) {
          throw new Error(cashbookResult.message || "Failed to create cashbook payment");
        }

        cashbookEntry = cashbookResult.transaction;

        // Get the journal entry created by cashbook
        if (cashbookEntry.journalEntryId) {
          // Delete the default journal entry lines created by cashbook
          await prisma.journalEntryLine.deleteMany({
            where: { journalEntryId: cashbookEntry.journalEntryId }
          });

          // Create correct journal entry lines: Dr Expense (subtotal), Dr VAT Input, Cr Bank/Cash
          const journalEntryLines: any[] = [
            // Debit Expense Account (subtotal, not net)
            {
              journalEntryId: cashbookEntry.journalEntryId,
              chartOfAccountId: submitData.expenseAccountId,
              debitAmount: invoice.subtotal,
              creditAmount: new Decimal(0),
              description: `Expense - ${invoice.description || invoice.invoiceNumber}`
            }
          ];

          // Debit VAT Input (if applicable)
          if (invoice.vatAmount.gt(0)) {
            const vatAccountId = vatInputAccount!.id;
            journalEntryLines.push({
              journalEntryId: cashbookEntry.journalEntryId,
              chartOfAccountId: vatAccountId,
              debitAmount: invoice.vatAmount,
              creditAmount: new Decimal(0),
              description: `VAT Input - ${invoice.invoiceNumber}`
            });
          }

          // Credit Bank/Cash Account
          let creditAccountId: string;
          let creditAccountName: string;

          if (submitData.paymentMethod === "BANK") {
            // For BANK: Credit the bank's GL account
            const bank = await prisma.bank.findUnique({
              where: { id: bankId },
              include: { glAccount: true }
            });

            if (!bank || !bank.glAccount) {
              throw new Error("Bank GL account not found");
            }

            creditAccountId = bank.glAccount.id;
            creditAccountName = bank.glAccount.accountName;
          } else {
            // For CASH: Credit Petty Cash GL account (1030)
            const cashAccount = cashBankGlAccountId
              ? await prisma.chartOfAccounts.findUnique({ where: { id: cashBankGlAccountId } })
              : await prisma.chartOfAccounts.findFirst({
                  where: {
                    OR: [
                      { accountNo: "1030" },
                      { accountName: { contains: "Petty Cash" } }
                    ],
                    isActive: true
                  }
                });

            if (!cashAccount) {
              throw new Error("Petty Cash account (1030) not found in chart of accounts");
            }

            creditAccountId = cashAccount.id;
            creditAccountName = cashAccount.accountName;
          }

          journalEntryLines.push({
            journalEntryId: cashbookEntry.journalEntryId,
            chartOfAccountId: creditAccountId,
            debitAmount: new Decimal(0),
            creditAmount: partialPaid ?? invoice.totalAmount,
            description: `${creditAccountName} - ${invoice.vendor.name} - ${invoice.invoiceNumber}`
          });

          if (partialPaid) {
            // Remainder owed to the vendor goes to Accounts Payable
            const apAccount = await findAccountsPayableAccount();
            if (!apAccount) {
              throw new Error(`Accounts Payable account (${ACCOUNTS_PAYABLE_NO}) not found in chart of accounts`);
            }
            journalEntryLines.push({
              journalEntryId: cashbookEntry.journalEntryId,
              chartOfAccountId: apAccount.id,
              debitAmount: new Decimal(0),
              creditAmount: new Decimal(invoice.totalAmount).minus(partialPaid),
              description: `Accounts Payable - ${invoice.vendor.name} - ${invoice.invoiceNumber}`
            });
          }

          // Create the journal entry lines
          await prisma.journalEntryLine.createMany({
            data: journalEntryLines
          });

          if (partialPaid) {
            // Cashbook created the journal for the cash leg only; journal covers the full invoice.
            await prisma.journalEntry.update({
              where: { id: cashbookEntry.journalEntryId },
              data: { totalAmount: invoice.totalAmount }
            });
          }

          journalEntry = await prisma.journalEntry.findUnique({
            where: { id: cashbookEntry.journalEntryId }
          });
        } else {
          throw new Error("Cashbook entry did not create journal entry");
        }
      }

      // Update invoice
      const paidNow: Decimal =
        submitData.paymentMethod === "CREDIT" ? new Decimal(0) : (partialPaid ?? new Decimal(invoice.totalAmount));
      const outstandingNow: Decimal = new Decimal(invoice.totalAmount).minus(paidNow);
      if (partialPaid && cashbookEntry?.id) {
        await prisma.purchaseInvoicePayment.create({
          data: {
            purchaseInvoiceId: invoice.id,
            cashbookEntryId: cashbookEntry.id,
            amount: partialPaid,
            paymentDate: bankCashPaymentDate!,
            paymentReference: cashbookEntry.reference || null,
            notes: "Partial payment at submission",
            createdById: processedById,
          },
        });
      }
      const updatedInvoice = await prisma.purchaseInvoice.update({
        where: { id: invoiceId },
        data: {
          status: submitData.paymentMethod === "CREDIT" ? "SUBMITTED" : partialPaid ? "POSTED" : "PAID",
          paymentMethod: submitData.paymentMethod,
          paymentStatus:
            submitData.paymentMethod === "CREDIT" ? "PENDING" : partialPaid ? "PARTIALLY_PAID" : "PAID",
          paidAmount: paidNow,
          outstandingAmount: outstandingNow,
          paymentDate: bankCashPaymentDate,
          journalEntryId: journalEntry.id,
          cashbookEntryId: cashbookEntry?.id || null
        },
        include: {
          vendor: true,
          currency: true,
          journalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          },
          paymentJournalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          },
          items: true
        }
      });

      // Audit log
      await AuditService.log({
        userId: processedById,
        action: "UPDATE",
        entityType: "PurchaseInvoice",
        entityId: invoiceId,
        oldValues: invoice,
        newValues: updatedInvoice
      });

      // Bank/Cash payment at submit (full or partial) moves money, so the vendor gets a receipt.
      // On Credit moves none and sends nothing. Best-effort + idempotent: never fails the submit.
      if (submitData.paymentMethod !== "CREDIT" && cashbookEntry?.id) {
        try {
          await VendorPaymentReceiptService.sendForAllocation({
            deliveryKey: `purchase-invoice:${invoiceId}:cashbook:${cashbookEntry.id}`,
            vendorId: updatedInvoice.vendorId,
            vendorName: updatedInvoice.vendor?.name || "Supplier",
            vendorEmail: updatedInvoice.vendor?.email,
            invoiceId: updatedInvoice.id,
            invoiceNumber: updatedInvoice.invoiceNumber,
            cashbookEntryId: cashbookEntry.id,
            receiptNumber: `RCP-${updatedInvoice.invoiceNumber}-${cashbookEntry.id.slice(-8).toUpperCase()}`,
            currencyCode: updatedInvoice.currency?.code || "USD",
            amountAllocated: Number(paidNow),
            remainingBalance: Number(outstandingNow),
            paymentDate: bankCashPaymentDate || new Date(),
            paymentMethod: submitData.paymentMethod,
            paymentReference: cashbookEntry.reference || null,
            journalReference: updatedInvoice.journalEntry?.referenceNumber || null,
          });
        } catch (receiptError: any) {
          console.error("Vendor payment receipt hook failed at submit; invoice remains submitted", {
            invoice: updatedInvoice.invoiceNumber,
            message: receiptError?.message,
          });
        }
      }

      return updatedInvoice;
    } catch (error: any) {
      if (
        error instanceof POVarianceWarningError ||
        error instanceof POVarianceOverrideForbiddenError ||
        error?.code === "PARTIAL_PAYMENT_INVALID"
      ) {
        throw error;
      }
      throw new Error(`Failed to submit invoice: ${error.message}`);
    }
  }

  /**
   * Pay invoice - creates cashbook payment entry (only for CREDIT invoices)
   * Dr. Accounts Payable, Cr. Bank/Cash Account
   */
  static async payInvoice(
    invoiceId: string,
    paymentData: {
      paymentMethod: "BANK" | "CASH";
      amount: number | string;
      bankId?: string; // Required for BANK payment method
      paymentDate: Date;
      paymentReference?: string;
      notes?: string;
      /** Settlement discount received from the supplier on this payment (Dr 2000 / Cr Discount Received). `amount` stays the cash paid. */
      discountAmount?: number | string;
      /**
       * Apply the early-payment (settlement) discount policy. `amount` is then the part of the bill being settled
       * (before discount); the discount is computed from the policy and the payment date, and the cash paid is
       * amount minus discount. Outside the window the whole amount is paid in cash and no discount is booked.
       */
      applySettlementPolicy?: boolean;
      /** Replaying the same key returns the first payment instead of paying again. */
      idempotencyKey?: string;
    },
    processedById: string
  ): Promise<PurchaseInvoiceWithRelations> {
    try {
      const invoice = await prisma.purchaseInvoice.findUnique({
        where: { id: invoiceId },
        include: {
          vendor: true,
          currency: true,
          journalEntry: true
        }
      });

      if (!invoice) {
        throw new Error("Purchase invoice not found");
      }

      {
        const { ProcurementAccountingSyncService } = await import("./ProcurementAccountingSyncService");
        await ProcurementAccountingSyncService.assertHandoffAcceptedForPayment([invoiceId]);
      }

      const idempotencyKey = paymentData.idempotencyKey ? String(paymentData.idempotencyKey).slice(0, 120) : null;
      if (idempotencyKey) {
        const prior = await prisma.purchaseInvoicePayment.findUnique({ where: { idempotencyKey } });
        if (prior) {
          if (prior.purchaseInvoiceId !== invoiceId) throw new Error("Idempotency key was already used for a different bill");
          return (await prisma.purchaseInvoice.findUnique({
            where: { id: invoiceId },
            include: { vendor: true, currency: true, journalEntry: true, paymentJournalEntry: true, items: true },
          })) as any;
        }
      }

      if (invoice.paymentStatus === "PAID") {
        throw new Error("Invoice is already paid");
      }

      if (invoice.status !== "SUBMITTED" && invoice.status !== "POSTED") {
        throw new Error("Invoice must be submitted before payment");
      }

      if (invoice.paymentMethod !== "CREDIT" && invoice.paymentStatus !== "PARTIALLY_PAID") {
        throw new Error("Only CREDIT invoices can be paid. Invoice was submitted with payment method: " + invoice.paymentMethod);
      }

      if (!invoice.journalEntryId) {
        throw new Error("Invoice must be submitted before payment");
      }

      await assertPurchaseInvoicePaymentAllowedForSuite06(invoiceId);

      // Validate payment method
      if (!["BANK", "CASH"].includes(paymentData.paymentMethod)) {
        throw new Error("Payment method must be BANK or CASH");
      }

      // Validate bankId for BANK payment method
      if (paymentData.paymentMethod === "BANK" && !paymentData.bankId) {
        throw new Error("Bank ID is required for BANK payment method");
      }

      const outstandingAmount = new Decimal(invoice.outstandingAmount ?? invoice.totalAmount).toDecimalPlaces(2);
      let paymentAmount = new Decimal(paymentData.amount).toDecimalPlaces(2);
      if (!paymentAmount.isFinite() || paymentAmount.lte(0)) {
        throw new Error("Payment amount must be greater than zero");
      }
      // Policy mode: `amount` is the part of the bill settled; the discount and the cash paid come from the policy.
      let policyQuote: any = null;
      let policyRow: any = null;
      if (paymentData.applySettlementPolicy) {
        if (new Decimal(paymentData.discountAmount ?? 0).gt(0)) {
          throw new Error("Choose either the settlement policy or a typed discount, not both");
        }
        if (paymentAmount.gt(outstandingAmount)) throw new Error("Payment amount cannot exceed the outstanding balance");
        policyRow = await SettlementDiscountPolicyService.getRaw();
        policyQuote = computeSettlementDiscount({
          policy: policyRow,
          invoiceDate: invoice.invoiceDate,
          paymentDate: paymentData.paymentDate,
          settleAmount: paymentAmount,
          totalAmount: invoice.totalAmount,
          vatAmount: invoice.vatAmount,
        });
        paymentAmount = new Decimal(policyQuote.cashPayable);
        if (paymentAmount.lte(0)) throw new Error("Payment amount must be greater than zero");
      }
      const discountAmount = new Decimal(policyQuote ? policyQuote.discountAmount : (paymentData.discountAmount ?? 0)).toDecimalPlaces(2);
      if (!discountAmount.isFinite() || discountAmount.lt(0)) {
        throw new Error("Settlement discount cannot be negative");
      }
      /** Cash paid plus discount taken: what this payment settles of the bill. */
      const settledAmount = paymentAmount.add(discountAmount).toDecimalPlaces(2);
      if (settledAmount.gt(outstandingAmount)) {
        throw new Error(
          discountAmount.gt(0)
            ? "Payment plus settlement discount cannot exceed the outstanding balance"
            : "Payment amount cannot exceed the outstanding balance"
        );
      }
      let discountAccount: any = null;
      let vatInputForDiscount: any = null;
      const discountVat = new Decimal(policyQuote ? policyQuote.vatPortion : 0).toDecimalPlaces(2);
      if (discountAmount.gt(0)) {
        discountAccount = policyRow?.discountAccountId
          ? await prisma.chartOfAccounts.findFirst({ where: { id: policyRow.discountAccountId, isActive: true } })
          : await prisma.chartOfAccounts.findFirst({
              where: { isActive: true, OR: [{ accountNo: process.env.DISCOUNT_RECEIVED_ACCOUNT_NO || "4140" }, { accountName: "Discount Received" }] },
            });
        if (!discountAccount) throw new Error(policyRow ? "The settlement discount account is not configured or inactive; set it in Accounting settings" : "Discount Received account (4140) is not configured; add it to the chart of accounts before taking a settlement discount");
        if (discountVat.gt(0)) {
          vatInputForDiscount = await prisma.chartOfAccounts.findFirst({
            where: { isActive: true, OR: [{ accountNo: VAT_INPUT_NO }, { accountName: { contains: "VAT Input" } }] },
          });
          if (!vatInputForDiscount) throw new Error(`VAT Input account (${VAT_INPUT_NO}) is required to book the VAT share of a settlement discount`);
        }
        await PeriodLockService.assertModuleDateOpen({
          moduleCode: "AP",
          accountingDate: paymentData.paymentDate,
          userId: processedById,
          source: "API",
          actionType: "PURCHASE_INVOICE_SETTLEMENT_DISCOUNT",
        });
      }

      // Get the configured Accounts Payable account for the debit.
      const accountsPayableAccount = await findAccountsPayableAccount();

      if (!accountsPayableAccount) {
        throw new Error(`Accounts Payable account (${ACCOUNTS_PAYABLE_NO}) not found`);
      }

      let bankId: string;

      if (paymentData.paymentMethod === "BANK") {
        // Get bank account
        const bank = await prisma.bank.findUnique({
          where: { id: paymentData.bankId! },
          include: { glAccount: true }
        });

        if (!bank) {
          throw new Error("Bank account not found");
        }
        if (!bank.glAccount) {
          throw new Error("Bank account does not have a GL account configured");
        }

        bankId = bank.id;
      } else {
        // CASH uses only the configured petty-cash account for the invoice currency.
        const pettyCashAccount = await prisma.chartOfAccounts.findFirst({
          where: {
            isActive: true,
            OR: [{ accountNo: "1030" }, { accountName: { contains: "Petty Cash" } }],
          },
        });
        if (!pettyCashAccount) throw new Error("Petty Cash account (1030) is not configured");
        const cashBank = await prisma.bank.findFirst({
          where: {
            isActive: true,
            currencyId: invoice.currencyId,
            OR: [
              { name: { contains: "Cash" } },
              { glAccountId: pettyCashAccount.id },
            ],
          },
          include: { glAccount: true }
        });

        if (!cashBank) {
          throw new Error(`No petty-cash account is configured for ${invoice.currency.code}`);
        }
        if (!cashBank.glAccount) throw new Error("Petty-cash account does not have a GL account configured");
        bankId = cashBank.id;
      }

      // Create cashbook payment entry
      const cashbookResult = await CashbookService.createCashPayment({
        bankId: bankId,
        transactionDate: paymentData.paymentDate,
        description: `Payment for Purchase Invoice ${invoice.invoiceNumber} - ${invoice.vendor.name}`,
        amount: Number(paymentAmount),
        reference: paymentData.paymentReference || `PAY-${invoice.invoiceNumber}`,
        counterpartyType: 'GL',
        glAccountId: accountsPayableAccount.id, // Debit Accounts Payable
        createdById: processedById
      });

      if (!cashbookResult.success || !cashbookResult.transaction) {
        throw new Error(cashbookResult.message || "Failed to create cashbook payment");
      }

      const paymentJeId = cashbookResult.transaction.journalEntryId ?? null;

      // Update invoice payment status
      const newOutstandingAmount = outstandingAmount.minus(settledAmount).toDecimalPlaces(2);
      const paidFully = newOutstandingAmount.lte(0);
      const updatedInvoice = await prisma.$transaction(async (tx) => {
        if (discountAmount.gt(0)) {
          // The discount is its own journal (never bank cash): Dr Accounts Payable / Cr Discount Received, POSTED with the payment.
          const discountJe = await assignNextAuditIdAndCreateJournal(tx, {
            transactionDate: paymentData.paymentDate,
            referenceNumber: `DISC-${invoice.invoiceNumber}-${cashbookResult.transaction.id.slice(-6).toUpperCase()}`,
            description: `Settlement discount received - ${invoice.vendor.name} - ${invoice.invoiceNumber}`.slice(0, 250),
            totalAmount: discountAmount,
            currencyId: invoice.currencyId,
            status: "POSTED",
            createdById: processedById,
          }, { source: "API" });
          await tx.journalEntryLine.createMany({
            data: [
              { journalEntryId: discountJe.id, chartOfAccountId: accountsPayableAccount.id, debitAmount: discountAmount, creditAmount: new Decimal(0), description: `Accounts Payable - settlement discount - ${invoice.vendor.name} - ${invoice.invoiceNumber}` },
              { journalEntryId: discountJe.id, chartOfAccountId: discountAccount.id, debitAmount: new Decimal(0), creditAmount: discountAmount.minus(discountVat), description: `Discount received - ${invoice.invoiceNumber}` },
              ...(discountVat.gt(0)
                ? [{ journalEntryId: discountJe.id, chartOfAccountId: vatInputForDiscount.id, debitAmount: new Decimal(0), creditAmount: discountVat, description: `Input VAT reversed on settlement discount - ${invoice.invoiceNumber}` }]
                : []),
            ],
          });
          await tx.purchaseInvoiceSettlementDiscount.create({
            data: {
              purchaseInvoiceId: invoice.id,
              cashbookEntryId: cashbookResult.transaction.id,
              journalEntryId: discountJe.id,
              amount: discountAmount,
              cashPaid: paymentAmount,
              paymentDate: paymentData.paymentDate,
              notes: paymentData.notes || null,
              createdById: processedById,
              source: policyQuote ? "POLICY" : "MANUAL",
              vatAmount: discountVat,
              termsLabel: policyQuote ? policyQuote.termsLabel : null,
            },
          });
        }
        await tx.purchaseInvoicePayment.create({
          data: {
            purchaseInvoiceId: invoice.id,
            cashbookEntryId: cashbookResult.transaction.id,
            idempotencyKey,
            amount: paymentAmount,
            paymentDate: paymentData.paymentDate,
            paymentReference: paymentData.paymentReference || cashbookResult.transaction.reference || null,
            notes: paymentData.notes || null,
            createdById: processedById,
          },
        });
        return tx.purchaseInvoice.update({
          where: { id: invoiceId },
          data: {
            status: paidFully ? "PAID" : "POSTED",
            paymentStatus: paidFully ? "PAID" : "PARTIALLY_PAID",
            paidAmount: invoice.paidAmount.add(settledAmount),
            outstandingAmount: paidFully ? new Decimal(0) : newOutstandingAmount,
            paymentDate: paymentData.paymentDate,
            paymentReference: paymentData.paymentReference || null,
            cashbookEntryId: cashbookResult.transaction.id,
            ...(paymentJeId ? { paymentJournalEntryId: paymentJeId } : {}),
            notes: paymentData.notes || invoice.notes
          },
          include: {
            vendor: true,
            currency: true,
            journalEntry: {
              select: {
                id: true,
                referenceNumber: true,
                status: true,
                ...prismaJournalEntryRateSelect
              }
            },
            paymentJournalEntry: {
              select: {
                id: true,
                referenceNumber: true,
                status: true,
                ...prismaJournalEntryRateSelect
              }
            },
            items: true
          }
        });
      });

      // A bill that came from a Procurement invoice marks that invoice Paid (no posting, idempotent).
      try {
        const { ProcurementAccountingSyncService } = await import("./ProcurementAccountingSyncService");
        await ProcurementAccountingSyncService.markProcurementInvoicePaidFromBill(invoiceId, processedById);
      } catch { /* best-effort */ }

      // Audit log
      await AuditService.log({
        userId: processedById,
        action: "UPDATE",
        entityType: "PurchaseInvoice",
        entityId: invoiceId,
        oldValues: invoice,
        newValues: discountAmount.gt(0) ? { ...updatedInvoice, settlementDiscount: Number(discountAmount), cashPaid: Number(paymentAmount) } : updatedInvoice
      });

      // The cashbook helper has posted the payment journal and the invoice update is
      // committed. Email is best-effort and idempotent; it cannot roll back the payment.
      await VendorPaymentReceiptService.sendForAllocation({
        deliveryKey: `purchase-invoice:${invoiceId}:cashbook:${cashbookResult.transaction.id}`,
        vendorId: updatedInvoice.vendorId,
        vendorName: updatedInvoice.vendor?.name || "Supplier",
        vendorEmail: updatedInvoice.vendor?.email,
        invoiceId: updatedInvoice.id,
        invoiceNumber: updatedInvoice.invoiceNumber,
        cashbookEntryId: cashbookResult.transaction.id,
        receiptNumber: `RCP-${updatedInvoice.invoiceNumber}-${cashbookResult.transaction.id.slice(-8).toUpperCase()}`,
        currencyCode: updatedInvoice.currency?.code || "USD",
        amountAllocated: Number(paymentAmount),
        remainingBalance: Number(updatedInvoice.outstandingAmount || 0),
        paymentDate: paymentData.paymentDate,
        paymentMethod: paymentData.paymentMethod,
        paymentReference: paymentData.paymentReference || cashbookResult.transaction.reference || null,
        journalReference: updatedInvoice.paymentJournalEntry?.referenceNumber || cashbookResult.journalEntry?.referenceNumber || null,
      });

      return updatedInvoice;
    } catch (error: any) {
      throw new Error(`Failed to pay invoice: ${error.message}`);
    }
  }

  /**
   * Pay multiple CREDIT vendor bills in one bank/cashbook movement.
   * Creates one POSTED cashbook payment + journal (Dr AP, Cr Bank) and one `PurchaseInvoicePayment` row per bill.
   */
  static async payInvoicesBatch(
    invoiceIds: string[],
    paymentData: {
      paymentMethod: "BANK" | "CASH";
      bankId?: string;
      paymentDate: Date;
      paymentReference?: string;
      notes?: string;
      /** Optional partial allocation: invoiceId -> amount to settle (0 < amount <= outstanding). Omitted = pay each bill in full. */
      allocations?: Record<string, number>;
      /**
       * Apply the early-payment policy to EACH bill on its own bill date, VAT split and window: the allocation (or the
       * outstanding balance) is the part of the bill settled, the discount comes off it, and only the cash leaves the bank.
       */
      applySettlementPolicy?: boolean;
      /** Same key twice posts nothing the second time. Stored per bill as key:invoiceId. */
      idempotencyKey?: string;
    },
    processedById: string
  ): Promise<{
    cashbookEntryId: string;
    journalEntryId: string;
    batchReference: string;
    totalAmount: string;
    invoices: PurchaseInvoiceWithRelations[];
  }> {
    const ids = [...new Set((invoiceIds || []).filter(Boolean))];
    if (ids.length < 1) {
      throw new Error("At least one invoice is required");
    }
    if (ids.length > 100) {
      throw new Error("Maximum 100 invoices per batch");
    }
    const batchKey = paymentData.idempotencyKey ? String(paymentData.idempotencyKey).slice(0, 100) : null;
    if (batchKey) {
      const prior = await prisma.purchaseInvoicePayment.findMany({ where: { idempotencyKey: { in: ids.map((i) => `${batchKey}:${i}`) } } });
      if (prior.length) {
        if (prior.length !== ids.length) throw new Error("Idempotency key was already used for a different batch");
        const entryId = prior[0].cashbookEntryId;
        const entry = await prisma.cashbookEntry.findUnique({ where: { id: entryId }, select: { id: true, journalEntryId: true, reference: true, amount: true } });
        const invs = await prisma.purchaseInvoice.findMany({ where: { id: { in: ids } }, include: { vendor: true, currency: true, journalEntry: true, items: true } });
        return { cashbookEntryId: entryId, journalEntryId: entry?.journalEntryId as any, batchReference: entry?.reference as any, totalAmount: new Decimal(entry?.amount ?? 0).toFixed(2), invoices: invs as any, alreadyProcessed: true } as any;
      }
    }

    if (!["BANK", "CASH"].includes(paymentData.paymentMethod)) {
      throw new Error("Payment method must be BANK or CASH");
    }
    if (paymentData.paymentMethod === "BANK" && !paymentData.bankId) {
      throw new Error("Bank ID is required for BANK payment method");
    }

    const invoices = await prisma.purchaseInvoice.findMany({
      where: { id: { in: ids } },
      include: {
        vendor: true,
        currency: true,
        journalEntry: true,
        items: true,
      },
    });

    if (invoices.length !== ids.length) {
      throw new Error("One or more purchase invoices were not found");
    }
    {
      const { ProcurementAccountingSyncService } = await import("./ProcurementAccountingSyncService");
      await ProcurementAccountingSyncService.assertHandoffAcceptedForPayment(ids);
    }

    const currencyId = invoices[0].currencyId;
    for (const inv of invoices) {
      if (inv.paymentStatus === "PAID") {
        throw new Error(`Invoice ${inv.invoiceNumber} is already paid`);
      }
      if (inv.status !== "POSTED" && inv.status !== "SUBMITTED") {
        throw new Error(`Invoice ${inv.invoiceNumber} must be submitted before payment`);
      }
      if (inv.paymentMethod !== "CREDIT") {
        throw new Error(
          `Only CREDIT invoices can be batch-paid (${inv.invoiceNumber} is ${inv.paymentMethod})`
        );
      }
      if (!inv.journalEntryId) {
        throw new Error(`Invoice ${inv.invoiceNumber} must be submitted before payment`);
      }
      const out = Number(inv.outstandingAmount);
      if (!Number.isFinite(out) || out <= 0) {
        throw new Error(`Invoice ${inv.invoiceNumber} has nothing to pay`);
      }
      if (inv.cashbookEntryId) {
        throw new Error(
          `Invoice ${inv.invoiceNumber} already has a single-invoice cashbook link; pay the remainder individually or reverse that payment first`
        );
      }
      if (inv.currencyId !== currencyId) {
        throw new Error("All invoices in a batch must use the same currency");
      }
      await assertPurchaseInvoicePaymentAllowedForSuite06(inv.id);
    }

    const accountsPayableAccount = await findAccountsPayableAccount();
    if (!accountsPayableAccount) {
      throw new Error("Accounts Payable account (2000) not found");
    }

    let bankId: string;
    if (paymentData.paymentMethod === "BANK") {
      const bank = await prisma.bank.findUnique({
        where: { id: paymentData.bankId! },
        include: { glAccount: true, currency: true },
      });
      if (!bank) {
        throw new Error("Bank account not found");
      }
      if (!bank.glAccountId) {
        throw new Error("Bank account has no GL account linked");
      }
      if (bank.currencyId !== currencyId) {
        throw new Error("Bank account currency must match invoice currency");
      }
      bankId = bank.id;
    } else {
      const cashBank = await prisma.bank.findFirst({
        where: { name: { contains: "Cash" } },
        include: { glAccount: true, currency: true },
      });
      const pick = cashBank
        ? cashBank
        : await prisma.bank.findFirst({ include: { glAccount: true, currency: true } });
      if (!pick || !pick.glAccountId) {
        throw new Error("No bank account found for cash payment");
      }
      if (pick.currencyId !== currencyId) {
        throw new Error("Cash/petty bank account currency must match invoice currency");
      }
      bankId = pick.id;
    }

    const bank = await prisma.bank.findUnique({
      where: { id: bankId },
      include: { glAccount: true, currency: true },
    });
    if (!bank?.glAccountId) {
      throw new Error("Bank account not found or has no GL account");
    }

    const allocFor = (inv: any): Decimal => {
      const asked = paymentData.allocations?.[inv.id];
      if (asked === undefined || asked === null) return new Decimal(inv.outstandingAmount);
      const amt = new Decimal(Number(asked).toFixed(2));
      if (!(amt.gt(0))) throw new Error(`Allocation for ${inv.invoiceNumber} must be greater than zero`);
      if (amt.gt(new Decimal(inv.outstandingAmount).add(0.005))) {
        throw new Error(`Allocation for ${inv.invoiceNumber} (${amt.toFixed(2)}) exceeds its outstanding amount (${new Decimal(inv.outstandingAmount).toFixed(2)})`);
      }
      return amt;
    };
    if (paymentData.allocations) {
      const unknown = Object.keys(paymentData.allocations).filter((k) => !ids.includes(k));
      if (unknown.length) throw new Error("Allocations reference invoices that are not part of this payment");
    }
    let total = new Decimal(0);
    for (const inv of invoices) {
      total = total.add(allocFor(inv));
    }
    // Policy mode: each bill's discount is computed on its own bill date/VAT; settleOf is what each bill settles, cashOf what leaves the bank.
    const quoteById = new Map<string, any>();
    let batchPolicyRow: any = null;
    let batchDiscountAccount: any = null;
    let batchVatInput: any = null;
    if (paymentData.applySettlementPolicy) {
      batchPolicyRow = await SettlementDiscountPolicyService.getRaw();
      for (const inv of invoices) {
        const q = computeSettlementDiscount({
          policy: batchPolicyRow,
          invoiceDate: inv.invoiceDate,
          paymentDate: paymentData.paymentDate,
          settleAmount: allocFor(inv),
          totalAmount: inv.totalAmount,
          vatAmount: inv.vatAmount,
        });
        if (new Decimal(q.cashPayable).lte(0)) throw new Error(`Payment amount for ${inv.invoiceNumber} must be greater than zero`);
        quoteById.set(inv.id, q);
      }
      const anyDiscount = [...quoteById.values()].some((q) => q.discountAmount > 0);
      if (anyDiscount) {
        batchDiscountAccount = batchPolicyRow?.discountAccountId ? await prisma.chartOfAccounts.findFirst({ where: { id: batchPolicyRow.discountAccountId, isActive: true } }) : null;
        if (!batchDiscountAccount) throw new Error("The settlement discount account is not configured or inactive; set it in Accounting settings");
        if ([...quoteById.values()].some((q) => q.vatPortion > 0)) {
          batchVatInput = await prisma.chartOfAccounts.findFirst({ where: { isActive: true, OR: [{ accountNo: VAT_INPUT_NO }, { accountName: { contains: "VAT Input" } }] } });
          if (!batchVatInput) throw new Error(`VAT Input account (${VAT_INPUT_NO}) is required to book the VAT share of a settlement discount`);
        }
        await PeriodLockService.assertModuleDateOpen({ moduleCode: "AP", accountingDate: paymentData.paymentDate, userId: processedById, source: "API", actionType: "PURCHASE_INVOICE_SETTLEMENT_DISCOUNT" });
      }
    }
    const cashOf = (inv: any): Decimal => (quoteById.has(inv.id) ? new Decimal(quoteById.get(inv.id).cashPayable) : allocFor(inv)).toDecimalPlaces(2);
    const settleOf = (inv: any): Decimal => allocFor(inv).toDecimalPlaces(2);
    const totalDec = invoices.reduce((t, inv) => t.add(cashOf(inv)), new Decimal(0)).toDecimalPlaces(2);

    const batchRef =
      paymentData.paymentReference || `BATCH-PAY-${Date.now()}`;
    const invNums = invoices.map((i) => i.invoiceNumber).join(", ");
    const description = `Batch vendor payment (${invoices.length} bills): ${invNums}`.slice(0, 65000);
    /** Journal header/lines use a short description — DB column is limited (e.g. VARCHAR 191). Detail stays on cashbook. */
    const journalDescription = `Bank Payment: Batch ${invoices.length} bills ${batchRef}`.slice(0, 190);

    const auditSnapshots = new Map(
      invoices.map((inv) => [
        inv.id,
        {
          paymentStatus: inv.paymentStatus,
          paidAmount: inv.paidAmount.toString(),
          outstandingAmount: inv.outstandingAmount.toString(),
        },
      ])
    );

    const result = await prisma.$transaction(
      async (tx) => {
        const cashbookRow = await tx.cashbookEntry.create({
          data: {
            bankId,
            transactionDate: paymentData.paymentDate,
            type: "PAYMENT",
            amount: totalDec,
            reference: batchRef,
            description,
            status: "PENDING",
            counterpartyType: "GL",
            glAccountId: accountsPayableAccount.id,
            createdById: processedById,
          },
        });

        const refNo = `CB-${cashbookRow.id.slice(-8).toUpperCase()}`;
        const je = await assignNextAuditIdAndCreateJournal(tx, {
          transactionDate: paymentData.paymentDate,
          referenceNumber: refNo,
          description: journalDescription,
          totalAmount: totalDec,
          currencyId: bank.currencyId,
          status: "POSTED",
          createdById: processedById,
        });

        await tx.journalEntryLine.create({
          data: {
            journalEntryId: je.id,
            chartOfAccountId: accountsPayableAccount.id,
            debitAmount: totalDec,
            creditAmount: new Decimal(0),
            description: `Batch AP: ${journalDescription}`.slice(0, 500),
          },
        });
        await tx.journalEntryLine.create({
          data: {
            journalEntryId: je.id,
            chartOfAccountId: bank.glAccountId,
            debitAmount: new Decimal(0),
            creditAmount: totalDec,
            description: `Bank: ${journalDescription}`.slice(0, 500),
          },
        });

        await tx.cashbookEntry.update({
          where: { id: cashbookRow.id },
          data: { journalEntryId: je.id, status: "POSTED" },
        });

        const updatedInvoices: PurchaseInvoiceWithRelations[] = [];
        for (const inv of invoices) {
          const settleAmt = settleOf(inv);
          const payAmt = cashOf(inv);
          const q = quoteById.get(inv.id);
          if (q && q.discountAmount > 0) {
            const dAmt = new Decimal(q.discountAmount);
            const dVat = new Decimal(q.vatPortion);
            const dje = await assignNextAuditIdAndCreateJournal(tx, {
              transactionDate: paymentData.paymentDate,
              referenceNumber: `DISC-${inv.invoiceNumber}-${cashbookRow.id.slice(-6).toUpperCase()}`,
              description: `Settlement discount received - ${inv.vendor.name} - ${inv.invoiceNumber}`.slice(0, 250),
              totalAmount: dAmt,
              currencyId: inv.currencyId,
              status: "POSTED",
              createdById: processedById,
            }, { source: "API" });
            await tx.journalEntryLine.createMany({
              data: [
                { journalEntryId: dje.id, chartOfAccountId: accountsPayableAccount.id, debitAmount: dAmt, creditAmount: new Decimal(0), description: `Accounts Payable - settlement discount - ${inv.vendor.name} - ${inv.invoiceNumber}`.slice(0, 500) },
                { journalEntryId: dje.id, chartOfAccountId: batchDiscountAccount.id, debitAmount: new Decimal(0), creditAmount: dAmt.minus(dVat), description: `Discount received - ${inv.invoiceNumber}` },
                ...(dVat.gt(0) ? [{ journalEntryId: dje.id, chartOfAccountId: batchVatInput.id, debitAmount: new Decimal(0), creditAmount: dVat, description: `Input VAT reversed on settlement discount - ${inv.invoiceNumber}` }] : []),
              ],
            });
            await tx.purchaseInvoiceSettlementDiscount.create({
              data: {
                purchaseInvoiceId: inv.id,
                cashbookEntryId: cashbookRow.id,
                journalEntryId: dje.id,
                amount: dAmt,
                cashPaid: payAmt,
                paymentDate: paymentData.paymentDate,
                notes: paymentData.notes ?? null,
                createdById: processedById,
                source: "POLICY",
                vatAmount: dVat,
                termsLabel: q.termsLabel,
              },
            });
          }
          await tx.purchaseInvoicePayment.create({
            data: {
              purchaseInvoiceId: inv.id,
              cashbookEntryId: cashbookRow.id,
              idempotencyKey: batchKey ? `${batchKey}:${inv.id}` : null,
              amount: payAmt,
              paymentDate: paymentData.paymentDate,
              paymentReference: batchRef,
              notes: paymentData.notes ?? null,
              createdById: processedById,
            },
          });
          const newPaid = inv.paidAmount.add(settleAmt);
          const newOutstanding = inv.outstandingAmount.minus(settleAmt);
          const paidFully = newOutstanding.abs().lt(0.005) || newOutstanding.lte(0);
          const updated = await tx.purchaseInvoice.update({
            where: { id: inv.id },
            data: {
              ...(paidFully ? { status: "PAID" } : {}),
              paymentStatus: paidFully ? "PAID" : "PARTIALLY_PAID",
              paidAmount: newPaid,
              outstandingAmount: paidFully ? new Decimal(0) : newOutstanding,
              paymentDate: paymentData.paymentDate,
              paymentReference: batchRef,
              paymentJournalEntryId: je.id,
              notes: paymentData.notes || inv.notes,
            },
            include: {
              vendor: true,
              currency: true,
              journalEntry: {
                select: {
                  id: true,
                  referenceNumber: true,
                  status: true,
                  ...prismaJournalEntryRateSelect,
                },
              },
              paymentJournalEntry: {
                select: {
                  id: true,
                  referenceNumber: true,
                  status: true,
                  ...prismaJournalEntryRateSelect,
                },
              },
              items: true,
            },
          });
          updatedInvoices.push(updated as PurchaseInvoiceWithRelations);
        }

        return {
          cashbookEntryId: cashbookRow.id,
          journalEntryId: je.id,
          batchReference: batchRef,
          invoices: updatedInvoices,
        };
      },
      { maxWait: 60000, timeout: 120000 }
    );

    for (const inv of result.invoices) {
      try {
        const { ProcurementAccountingSyncService } = await import("./ProcurementAccountingSyncService");
        await ProcurementAccountingSyncService.markProcurementInvoicePaidFromBill(inv.id, processedById);
      } catch { /* best-effort */ }
      await AuditService.log({
        userId: processedById,
        action: "UPDATE",
        entityType: "PurchaseInvoice",
        entityId: inv.id,
        oldValues: auditSnapshots.get(inv.id),
        newValues: {
          paymentStatus: inv.paymentStatus,
          paidAmount: inv.paidAmount?.toString?.() ?? inv.paidAmount,
          outstandingAmount: inv.outstandingAmount?.toString?.() ?? inv.outstandingAmount,
          batchPayCashbookEntryId: result.cashbookEntryId,
          batchReference: result.batchReference,
        },
      });
    }

    // A batch has one posted bank movement but one invoice allocation/receipt per bill.
    // Read the committed allocation rows so the email amount and idempotency key are exact.
    const allocations = await prisma.purchaseInvoicePayment.findMany({
      where: { cashbookEntryId: result.cashbookEntryId },
      include: {
        purchaseInvoice: { include: { vendor: true, currency: true } },
        cashbookEntry: { include: { journalEntry: { select: { referenceNumber: true, status: true } } } },
      },
      orderBy: { createdAt: "asc" },
    });
    for (const allocation of allocations) {
      const inv = allocation.purchaseInvoice;
      await VendorPaymentReceiptService.sendForAllocation({
        deliveryKey: `purchase-invoice-allocation:${allocation.id}`,
        vendorId: inv.vendorId,
        vendorName: inv.vendor?.name || "Supplier",
        vendorEmail: inv.vendor?.email,
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        cashbookEntryId: allocation.cashbookEntryId,
        receiptNumber: `RCP-${inv.invoiceNumber}-${allocation.id.slice(-8).toUpperCase()}`,
        currencyCode: inv.currency?.code || "USD",
        amountAllocated: Number(allocation.amount),
        remainingBalance: Number(inv.outstandingAmount || 0),
        paymentDate: allocation.paymentDate,
        paymentMethod: paymentData.paymentMethod,
        paymentReference: allocation.paymentReference || result.batchReference,
        journalReference: allocation.cashbookEntry?.journalEntry?.referenceNumber || result.journalEntryId,
      });
    }

    return {
      cashbookEntryId: result.cashbookEntryId,
      journalEntryId: result.journalEntryId,
      batchReference: result.batchReference,
      totalAmount: totalDec.toFixed(2),
      invoices: result.invoices,
    };
  }

  /**
   * Get all expense accounts from chart of accounts
   */
  static async getExpenseAccounts(options: { includeFixedAssets?: boolean } = {}): Promise<any[]> {
    try {
      const expenseAccounts = await prisma.chartOfAccounts.findMany({
        where: {
          // a bill can also buy a fixed asset: its cost account is a Fixed Asset account (the caller sets the contra accumulated depreciation account aside)
          ...(options.includeFixedAssets
            ? { OR: [{ accountType: "Expense" }, { accountType: "Fixed Asset" }] }
            : { accountType: "Expense" }),
          isActive: true
        },
        orderBy: [
          { accountNo: 'asc' }
        ],
        select: {
          id: true,
          accountNo: true,
          accountName: true,
          accountType: true,
          financialStatement: true,
          notes: true,
          isActive: true
        }
      });

      return expenseAccounts;
    } catch (error: any) {
      throw new Error(`Failed to get expense accounts: ${error.message}`);
    }
  }

  /**
   * Get all active bank accounts
   */
  static async getBanks(): Promise<any[]> {
    try {
      const banks = await prisma.bank.findMany({
        where: {
          isActive: true
        },
        include: {
          currency: {
            select: {
              id: true,
              code: true,
              symbol: true,
              name: true
            }
          },
          glAccount: {
            select: {
              id: true,
              accountNo: true,
              accountName: true
            }
          }
        },
        orderBy: [
          { name: 'asc' }
        ]
      });

      return banks.map(bank => ({
        id: bank.id,
        name: bank.name,
        accountNumber: bank.accountNumber,
        branchCode: bank.branchCode,
        swiftCode: bank.swiftCode,
        currency: bank.currency,
        glAccount: bank.glAccount,
        isActive: bank.isActive
      }));
    } catch (error: any) {
      throw new Error(`Failed to get banks: ${error.message}`);
    }
  }
}

