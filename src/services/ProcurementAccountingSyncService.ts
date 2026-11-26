// @ts-nocheck
/**
 * Procurement -> Accounting integration (MAC-INT-004 / MAC-INT-008).
 *
 * An APPROVED procurement invoice is the source event. This service turns it into ONE linked Accounting purchase
 * invoice (AP bill) and its journal (Dr Expense [+ VAT input] / Cr Accounts Payable), idempotently:
 *   - external bill ID  = the procurement invoice number (unique); event ID = `procurement.invoice.approved:<invoiceId>`
 *   - the bill carries vendorInvoiceReference = external bill ID and a `[PROC-SRC:<invoiceId>]` marker in its notes
 *   - a resend of the same event creates nothing, returns duplicate:true and logs INTEGRATION_DEDUP
 *   - a bill left DRAFT by an interrupted first attempt is resumed (submitted), never duplicated
 * procurementInvoice.journalEntryId is set to the bill's journal so the later payment skips its own expense entry
 * (payProcurementInvoice treats it as "expense already recognized"), and settleLinkedBill() marks the bill paid.
 *
 * The integration log is the audit trail (eventType INTEGRATION, entityType ProcurementInvoice):
 *   INTEGRATION_SYNC_OK | INTEGRATION_DEDUP | INTEGRATION_SYNC_FAILED | INTEGRATION_ACK_LOST
 */
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { PurchaseInvoiceService } from "./PurchaseInvoiceService";

const ENTITY = "ProcurementInvoice";
const EXPENSE_CATEGORY = "PROCUREMENT";
export const INTEGRATION_ACTIONS = ["INTEGRATION_SYNC_OK", "INTEGRATION_DEDUP", "INTEGRATION_SYNC_FAILED", "INTEGRATION_ACK_LOST", "INTEGRATION_SETTLEMENT_FAILED"];

const markerFor = (invoiceId: string) => `[PROC-SRC:${invoiceId}]`;
export const eventIdFor = (invoiceId: string) => `procurement.invoice.approved:${invoiceId}`;

function fail(message: string, statusCode = 400, code?: string) {
  return Object.assign(new Error(message), { statusCode, code });
}

export class ProcurementAccountingSyncService {
  /** The bill this procurement invoice produced, if any (by the source marker; never by guesswork). */
  static async findLinkedBill(invoiceId: string) {
    return prisma.purchaseInvoice.findFirst({
      where: { notes: { contains: markerFor(invoiceId) } },
      include: {
        vendor: { select: { id: true, name: true } },
        currency: { select: { id: true, code: true } },
        journalEntry: { select: { id: true, referenceNumber: true, status: true } },
        paymentJournalEntry: { select: { id: true, referenceNumber: true, status: true } },
      },
      orderBy: { createdAt: "asc" },
    });
  }

  private static async log(userId: string | null, action: string, invoiceId: string, values: Record<string, any>) {
    try {
      await AuditService.log({
        userId,
        action,
        entityType: ENTITY,
        entityId: invoiceId,
        newValues: { eventId: eventIdFor(invoiceId), at: new Date().toISOString(), ...values },
        eventType: "INTEGRATION",
      });
    } catch (e: any) {
      console.error(`[accounting-sync] could not write ${action} for ${invoiceId}:`, e?.message || e);
    }
  }

  /** Payment posted to cash but the linked AP bill could not be settled: traceable, retryable via settleLinkedBill (idempotent per cashbook entry). */
  static async recordSettlementFailed(invoiceId: string, actorId: string | null, errorText: string, cashbookEntryId?: string | null) {
    await this.log(actorId, "INTEGRATION_SETTLEMENT_FAILED", invoiceId, { status: "RETRYABLE", cashbookEntryId: cashbookEntryId ?? null, error: errorText });
  }

  /** Record that the approval committed but the caller never got its acknowledgement (retryable, traceable). */
  static async recordAckLost(invoiceId: string, actorId: string | null, errorText: string) {
    const inv = await prisma.procurementInvoice.findUnique({ where: { id: invoiceId }, select: { invoiceNumber: true } });
    await this.log(actorId, "INTEGRATION_ACK_LOST", invoiceId, {
      externalBillId: inv?.invoiceNumber ?? null,
      status: "RETRYABLE",
      error: errorText,
    });
  }

  private static async expenseAccountId(): Promise<string> {
    const cat = await prisma.expenseCategory.findUnique({
      where: { name: EXPENSE_CATEGORY },
      select: { isActive: true, glAccountId: true },
    });
    if (!cat || !cat.isActive || !cat.glAccountId) {
      throw fail(`Expense category "${EXPENSE_CATEGORY}" has no active GL mapping. Configure it in Settings > Expense Categories.`, 422, "EXPENSE_MAPPING_MISSING");
    }
    return cat.glAccountId;
  }

  private static describeResult(bill: any, extra: Record<string, any>) {
    return {
      externalBillId: extra.externalBillId,
      eventId: extra.eventId,
      purchaseInvoiceId: bill.id,
      billNumber: bill.invoiceNumber,
      billStatus: bill.status,
      journalEntryId: bill.journalEntry?.id ?? bill.journalEntryId ?? null,
      journalReference: bill.journalEntry?.referenceNumber ?? null,
      amount: Number(bill.totalAmount),
      currency: bill.currency?.code ?? null,
      ...extra,
    };
  }

  /**
   * Idempotent: create the AP bill for an approved procurement invoice, or confirm it already exists.
   * Returns { created | duplicate, ... }. Throws (after logging INTEGRATION_SYNC_FAILED) when the write fails; the invoice
   * stays APPROVED and the same call can simply be repeated.
   */
  static async syncApprovedInvoice(invoiceId: string, actorId: string | null, opts: { trigger?: string } = {}) {
    const startedAt = new Date();
    const trigger = opts.trigger || "MANUAL";
    const invoice = await prisma.procurementInvoice.findUnique({
      where: { id: invoiceId },
      include: { vendor: true, currency: true, items: true },
    });
    if (!invoice) throw fail("Invoice not found", 404, "NOT_FOUND");
    const externalBillId = invoice.invoiceNumber;
    const eventId = eventIdFor(invoiceId);
    if (invoice.status !== "APPROVED") {
      throw fail(`Only an approved invoice is sent to Accounting (this one is ${String(invoice.status).toLowerCase()}).`, 409, "NOT_APPROVED");
    }

    const base = { externalBillId, eventId, trigger };
    try {
      let bill = await this.findLinkedBill(invoiceId);
      let created = false;

      if (!bill) {
        const expenseAccountId = await this.expenseAccountId();
        const currencyId =
          invoice.currencyId || (await prisma.currency.findFirst({ where: { isDefault: true }, select: { id: true } }))?.id;
        if (!currencyId) throw fail("No currency is available for the bill.", 422);
        const createdById = actorId || invoice.approvedById || invoice.createdById;
        const taxable = Number(invoice.taxAmount) > 0;
        const items = (invoice.items || []).length
          ? invoice.items.map((it: any) => ({
              itemName: it.itemName,
              description: it.description || undefined,
              quantity: Number(it.quantity),
              unitPrice: Number(it.unitPrice),
              unit: it.unit || undefined,
            }))
          : [{ itemName: `Procurement invoice ${externalBillId}`, quantity: 1, unitPrice: Number(invoice.subtotal) }];
        try {
          const draft = await PurchaseInvoiceService.createPurchaseInvoice({
            vendorId: invoice.vendorId,
            invoiceDate: invoice.invoiceDate,
            dueDate: invoice.dueDate || undefined,
            currencyId,
            description: `Procurement invoice ${externalBillId} - ${invoice.vendor?.name || "supplier"}`,
            items,
            isTaxable: taxable,
            vendorInvoiceReference: externalBillId,
            notes: `${markerFor(invoiceId)} Procurement invoice ${externalBillId}; event ${eventId}`,
            createdById,
            expenseAccountId,
          });
          // The bill must carry the approved procurement figures exactly (VAT may have been stated by the supplier).
          if (
            !new Decimal(draft.totalAmount).equals(new Decimal(invoice.totalAmount)) ||
            !new Decimal(draft.vatAmount).equals(new Decimal(invoice.taxAmount))
          ) {
            await prisma.purchaseInvoice.update({
              where: { id: draft.id },
              data: {
                subtotal: new Decimal(invoice.subtotal),
                vatAmount: new Decimal(invoice.taxAmount),
                totalAmount: new Decimal(invoice.totalAmount),
                outstandingAmount: new Decimal(invoice.totalAmount),
              },
            });
          }
          bill = await this.findLinkedBill(invoiceId);
        } catch (e: any) {
          // A concurrent resend created it first: the unique supplier reference refused the second write.
          const raced = await this.findLinkedBill(invoiceId);
          if (!raced) throw e;
          bill = raced;
        }
        created = true;
      }

      // A bill left DRAFT by an interrupted first attempt is resumed, not duplicated.
      if (bill.status === "DRAFT" && !bill.journalEntryId) {
        const expenseAccountId = await this.expenseAccountId();
        await PurchaseInvoiceService.submitInvoice(bill.id, { paymentMethod: "CREDIT", expenseAccountId }, actorId || bill.createdById);
        bill = await this.findLinkedBill(invoiceId);
        created = true;
      }

      // Link the source to the journal so the later payment does not recognize the expense a second time.
      if (bill.journalEntryId && invoice.journalEntryId !== bill.journalEntryId) {
        await prisma.procurementInvoice.update({ where: { id: invoiceId }, data: { journalEntryId: bill.journalEntryId } });
      }
      if (created && bill.journalEntry?.id) {
        try {
          await prisma.journalEntry.update({
            where: { id: bill.journalEntry.id },
            data: { description: `Procurement invoice ${externalBillId} - ${invoice.vendor?.name || "supplier"} (AP bill ${bill.invoiceNumber})` },
          });
        } catch (_e) {
          /* the description is a convenience; the posting stands */
        }
        bill = await this.findLinkedBill(invoiceId);
      }

      const finishedAt = new Date();
      const result = this.describeResult(bill, { ...base, duplicate: !created, created, startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString() });
      await this.log(actorId, created ? "INTEGRATION_SYNC_OK" : "INTEGRATION_DEDUP", invoiceId, {
        ...result,
        message: created
          ? "AP bill created and posted"
          : "Event already processed: no second bill or liability created",
      });
      return result;
    } catch (e: any) {
      await this.log(actorId, "INTEGRATION_SYNC_FAILED", invoiceId, {
        ...base,
        status: "RETRYABLE_FAILED",
        error: String(e?.message || e).slice(0, 500),
        startedAt: startedAt.toISOString(),
      });
      throw e;
    }
  }

  /** Sync status plus the integration log for one procurement invoice. */
  static async getSyncStatus(invoiceId: string) {
    const invoice = await prisma.procurementInvoice.findUnique({
      where: { id: invoiceId },
      select: { id: true, invoiceNumber: true, status: true, journalEntryId: true, paymentStatus: true },
    });
    if (!invoice) throw fail("Invoice not found", 404, "NOT_FOUND");
    const [bill, logs] = await Promise.all([
      this.findLinkedBill(invoiceId),
      prisma.auditLog.findMany({
        where: { entityType: ENTITY, entityId: invoiceId, action: { in: INTEGRATION_ACTIONS } },
        orderBy: { createdAt: "asc" },
        include: { user: { select: { firstName: true, lastName: true } } },
      }),
    ]);
    const entries = logs.map((l: any) => {
      const v: any = l.newValues || {};
      return {
        id: l.id,
        action: l.action,
        at: l.createdAt,
        by: l.user ? `${l.user.firstName} ${l.user.lastName}`.trim() : null,
        eventId: v.eventId ?? eventIdFor(invoiceId),
        trigger: v.trigger ?? null,
        error: v.error ?? null,
        message: v.message ?? null,
        purchaseInvoiceId: v.purchaseInvoiceId ?? null,
        billNumber: v.billNumber ?? null,
        journalReference: v.journalReference ?? null,
      };
    });
    const last = entries[entries.length - 1];
    let status = "NOT_SYNCED";
    if (last && (last.action === "INTEGRATION_SYNC_FAILED" || last.action === "INTEGRATION_ACK_LOST")) status = "RETRYABLE_FAILED";
    else if (bill && bill.journalEntryId) status = "SYNCED";
    const lastError = [...entries].reverse().find((e) => e.error);
    return {
      invoiceId,
      invoiceNumber: invoice.invoiceNumber,
      invoiceStatus: invoice.status,
      status,
      retryable: invoice.status === "APPROVED" && status !== "SYNCED",
      canSync: invoice.status === "APPROVED",
      externalBillId: invoice.invoiceNumber,
      eventId: eventIdFor(invoiceId),
      error: status === "RETRYABLE_FAILED" ? lastError?.error ?? null : null,
      errorAt: status === "RETRYABLE_FAILED" ? last?.at ?? null : null,
      lastAttemptAt: last?.at ?? null,
      bill: bill
        ? {
            id: bill.id,
            billNumber: bill.invoiceNumber,
            status: bill.status,
            paymentStatus: bill.paymentStatus,
            totalAmount: Number(bill.totalAmount),
            paidAmount: Number(bill.paidAmount),
            outstandingAmount: Number(bill.outstandingAmount),
            currency: bill.currency?.code ?? null,
            vendor: bill.vendor?.name ?? null,
            journalEntryId: bill.journalEntry?.id ?? null,
            journalReference: bill.journalEntry?.referenceNumber ?? null,
          }
        : null,
      dedupCount: entries.filter((e) => e.action === "INTEGRATION_DEDUP").length,
      log: entries,
    };
  }

  /**
   * Called by the procurement payment path after the cashbook payment posts: the linked AP bill is settled by that same
   * payment (Dr AP / Cr Bank was posted once, by procurement), so AP does not stay outstanding and nothing posts twice.
   */
  static async settleLinkedBill(invoiceId: string, payment: { amount: number; date: Date; reference?: string | null; cashbookEntryId?: string | null; paymentJournalEntryId?: string | null; actorId: string }) {
    const bill = await this.findLinkedBill(invoiceId);
    if (!bill) return null;
    const amount = new Decimal(payment.amount);
    const outstanding = new Decimal(bill.outstandingAmount);
    const applied = Decimal.min(amount, outstanding);
    const paidAmount = new Decimal(bill.paidAmount).add(applied);
    const newOutstanding = outstanding.minus(applied);
    const full = newOutstanding.lte(0);
    if (payment.cashbookEntryId) {
      await prisma.purchaseInvoicePayment.create({
        data: {
          purchaseInvoiceId: bill.id,
          cashbookEntryId: payment.cashbookEntryId,
          amount: applied,
          paymentDate: payment.date,
          paymentReference: payment.reference || null,
          notes: "Settled through Procurement payment",
          createdById: payment.actorId,
        },
      });
    }
    await prisma.purchaseInvoice.update({
      where: { id: bill.id },
      data: {
        status: full ? "PAID" : "POSTED",
        paymentStatus: full ? "PAID" : "PARTIALLY_PAID",
        paidAmount,
        outstandingAmount: full ? new Decimal(0) : newOutstanding,
        paymentDate: payment.date,
        paymentReference: payment.reference || null,
        ...(payment.paymentJournalEntryId ? { paymentJournalEntryId: payment.paymentJournalEntryId } : {}),
      },
    });
    await AuditService.log({
      userId: payment.actorId,
      action: "UPDATE",
      entityType: "PurchaseInvoice",
      entityId: bill.id,
      newValues: { settledBy: "PROCUREMENT_PAYMENT", procurementInvoiceId: invoiceId, paidAmount: Number(paidAmount), outstanding: Number(full ? 0 : newOutstanding) },
    }).catch(() => undefined);
    return { billId: bill.id, paymentStatus: full ? "PAID" : "PARTIALLY_PAID" };
  }

  /**
   * Reverse direction: the AP bill was paid in Accounting (single or batch payment), so the procurement invoice it came
   * from is marked Paid (paymentStatus, paymentDate, finance hand-off PAID). Posts nothing; idempotent (a procurement
   * invoice already PAID is left alone). The bill is matched by the [PROC-SRC] marker, falling back to the external bill
   * id (vendorInvoiceReference = procurement invoice number) because a payment note can overwrite the bill's notes.
   */
  /**
   * Paying a bill that was handed over from Procurement waits for Finance to accept the hand-off. Only a bill carrying the
   * [PROC-SRC] marker is checked, and only while its procurement invoice sits at READY_FOR_FINANCE, SUBMITTED or REJECTED;
   * a bill with no procurement source, or one with no hand-off status (created before hand-offs), is not affected.
   */
  static async assertHandoffAcceptedForPayment(billIds: string[]) {
    for (const billId of billIds) {
      const bill: any = await prisma.purchaseInvoice.findUnique({ where: { id: billId }, select: { invoiceNumber: true, notes: true } });
      const m = bill ? /\[PROC-SRC:([^\]]+)\]/.exec(String(bill.notes || "")) : null;
      if (!m) continue;
      const inv: any = await prisma.procurementInvoice.findUnique({ where: { id: m[1] }, select: { invoiceNumber: true, financeHandoffStatus: true } });
      const status = String(inv?.financeHandoffStatus || "").toUpperCase();
      if (["READY_FOR_FINANCE", "SUBMITTED", "REJECTED"].includes(status)) {
        throw new Error(`Bill ${bill.invoiceNumber} comes from procurement invoice ${inv?.invoiceNumber ?? ""} and cannot be paid until Finance has accepted the hand-off (it is ${status.toLowerCase().replace(/_/g, " ")}). Accept it from Procurement, then pay.`.replace("  ", " "));
      }
    }
  }

  static async markProcurementInvoicePaidFromBill(billId: string, actorId: string | null = null) {
    try {
      const bill: any = await prisma.purchaseInvoice.findUnique({
        where: { id: billId },
        select: { id: true, vendorId: true, notes: true, vendorInvoiceReference: true, paymentStatus: true, paymentDate: true },
      });
      if (!bill) return null;
      const m = /\[PROC-SRC:([^\]]+)\]/.exec(String(bill.notes || ""));
      let inv: any = m ? await prisma.procurementInvoice.findUnique({ where: { id: m[1] }, select: { id: true, paymentStatus: true, financeHandoffStatus: true } }) : null;
      if (!inv && bill.vendorInvoiceReference) {
        inv = await prisma.procurementInvoice.findFirst({
          where: { invoiceNumber: bill.vendorInvoiceReference, vendorId: bill.vendorId },
          select: { id: true, paymentStatus: true, financeHandoffStatus: true },
        });
      }
      if (!inv) return null;
      const target = bill.paymentStatus === "PAID" ? "PAID" : bill.paymentStatus === "PARTIALLY_PAID" ? "PARTIALLY_PAID" : null;
      if (!target || inv.paymentStatus === target || inv.paymentStatus === "PAID") return { invoiceId: inv.id, changed: false };
      await prisma.procurementInvoice.update({
        where: { id: inv.id },
        data: { paymentStatus: target, paymentDate: bill.paymentDate ?? new Date() },
      });
      if (target === "PAID") {
        const { InvoiceControlService } = await import("./p2p/InvoiceControlService");
        await InvoiceControlService.markPaid(inv.id, actorId);
      }
      await AuditService.log({
        userId: actorId,
        action: "UPDATE",
        entityType: ENTITY,
        entityId: inv.id,
        newValues: { paymentStatus: target, settledBy: "ACCOUNTING_BILL_PAYMENT", purchaseInvoiceId: billId },
      }).catch(() => undefined);
      return { invoiceId: inv.id, changed: true, paymentStatus: target };
    } catch (e: any) {
      console.error("markProcurementInvoicePaidFromBill failed:", e?.message || e);
      return null;
    }
  }

  /** Refuse a procurement payment the AP side has already settled (it would pay the same liability twice). */
  static async assertBillNotAlreadySettled(invoiceId: string, paymentAmount: number) {
    const bill = await this.findLinkedBill(invoiceId);
    if (!bill) return;
    if (new Decimal(bill.outstandingAmount).lt(new Decimal(paymentAmount).toDecimalPlaces(2))) {
      throw fail(
        `The linked Accounts Payable bill ${bill.invoiceNumber} has only ${Number(bill.outstandingAmount).toFixed(2)} outstanding; paying ${Number(paymentAmount).toFixed(2)} here would pay the same liability twice.`,
        409,
        "AP_BILL_ALREADY_SETTLED",
      );
    }
  }
}

export default ProcurementAccountingSyncService;
