//@ts-nocheck
import crypto from "crypto";
import { prisma } from "../utils/database";
import { logger } from "../utils/logger";

/** Invoices still awaiting a decision; a flag on an approved, paid or rejected invoice alerts nobody. */
const OPEN_STATUSES = ["DRAFT", "PENDING", "PENDING_APPROVAL"];
/** Who reviews a flagged invoice: those who capture and those who approve supplier invoices. */
const NOTIFICATION_TYPE = "PROCUREMENT_INVOICE_FLAGGED";

/**
 * SRD §3 and §6.6: when an invoice is flagged — the three-way match finds a price or quantity over the order or the
 * receipts, a line not on the order, a possible duplicate, or the supplier's own document disagrees with the capture —
 * the procurement officers who review invoices are told, in the app and by email. Until now the flags were stored and
 * nobody was notified.
 *
 * An alert names the reasons. The same set of reasons is not sent twice to the same person (a fingerprint of the
 * reasons is kept on the notification), so re-running the match after every receipt does not repeat it; a new or
 * changed reason alerts again.
 */
export class ProcurementInvoiceAlertService {
  static async alertQuietly(invoiceId: string) {
    try {
      return await this.alert(invoiceId);
    } catch (e: any) {
      logger.error("Flagged invoice alert failed", { invoiceId, error: String(e?.message || e) });
      return null;
    }
  }

  /**
   * SRD §7 Invoice Processing Screen, "Flag for Review": a person marks an open invoice for review and says why. It joins
   * Invoices to review with that reason, and the invoice reviewers are alerted as for any other flag.
   */
  static async flagForReview(invoiceId: string, userId: string, note: string) {
    const text = String(note ?? "").trim();
    const fail = (message: string, status: number) => Object.assign(new Error(message), { status });
    if (!text) throw fail("Say why the invoice needs review.", 400);
    if (text.length > 1000) throw fail("Keep the reason under 1,000 characters.", 400);
    const invoice = await prisma.procurementInvoice.findUnique({
      where: { id: invoiceId },
      select: { id: true, status: true, invoiceNumber: true },
    });
    if (!invoice) throw fail("Invoice not found", 404);
    if (!OPEN_STATUSES.includes(String(invoice.status).toUpperCase())) {
      throw fail(`${invoice.invoiceNumber} is already ${String(invoice.status).toLowerCase()}, so there is nothing left to review.`, 400);
    }
    const updated = await prisma.procurementInvoice.update({
      where: { id: invoiceId },
      data: { reviewNote: text, reviewFlaggedAt: new Date(), reviewFlaggedById: userId },
    });
    const { default: AuditService } = await import("./AuditService");
    await AuditService.log({
      userId,
      action: "FLAG_FOR_REVIEW",
      entityType: "ProcurementInvoice",
      entityId: invoiceId,
      newValues: { reviewNote: text },
    });
    await this.alertQuietly(invoiceId);
    return updated;
  }

  /** Each reason the invoice needs a person's eyes, in words a reviewer can act on. */
  static reasonsFor(invoice: any): { code: string; message: string }[] {
    const money = (v: any) => Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const out = [];
    // A person flagged it for review on the invoice processing screen (SRD §7), with why.
    if (invoice?.reviewNote) out.push({ code: "FLAGGED_FOR_REVIEW", message: `Flagged for review: ${invoice.reviewNote}` });
    for (const f of invoice?.aiDiscrepancies?.flags || []) {
      switch (f?.type) {
        case "LINE_NOT_ON_PO":
          out.push({ code: f.type, message: `Line ${f.line}: "${f.itemName}" is not on the purchase order` });
          break;
        case "PRICE_OVER_PO":
          out.push({ code: f.type, message: `Line ${f.line}: "${f.itemName}" is invoiced at ${money(f.invoiceUnitPrice)}; the order says ${money(f.poUnitPrice)} (+${f.variancePct}%)` });
          break;
        case "QTY_OVER_ORDERED":
          out.push({ code: f.type, message: `Line ${f.line}: "${f.itemName}" invoices ${f.invoicedQty}; the order has ${f.orderedQty}` });
          break;
        case "QTY_OVER_RECEIVED":
          out.push({ code: f.type, message: `Line ${f.line}: "${f.itemName}" invoices ${f.invoicedQty}; receipts accepted ${f.acceptedQty}` });
          break;
        case "POSSIBLE_DUPLICATE":
          out.push({ code: f.type, message: f.message || `Possible duplicate of ${f.otherInvoiceNumber}: ${f.reason}` });
          break;
        default:
          // The §24 exceptions (missing PO or receipt, quantity, value, tax, excess, duplicate) carry their own wording.
          if (f?.message) out.push({ code: String(f.type), message: f.message });
      }
    }
    const reading = invoice?.ocrData;
    if (reading?.status === "READ" && reading.comparison && reading.comparison.agrees === false) {
      for (const d of reading.comparison.differences || []) {
        out.push({ code: `DOCUMENT_${String(d?.field || "difference").toUpperCase()}`, message: `Supplier's document: ${d?.message}` });
      }
    }
    return out;
  }

  /**
   * The reviewers: business users who approve supplier invoices (the procurement grant, resolved through the procurement
   * role assignment like every API check), and whoever raised the purchase order. Platform administrators hold every
   * grant by right and are not told; the list is unique by user. It used to read the legacy role JSON for "approve OR
   * capture", which put every finance and AP account (and every admin) on each alert.
   */
  static async recipients(invoice: any) {
    const { businessUsersWithAll } = await import("./notifications/ProcurementNotifier");
    const ids = new Set<string>(await businessUsersWithAll("procurement.invoices.approve"));
    if (invoice?.purchaseOrder?.createdById) ids.add(invoice.purchaseOrder.createdById);
    if (!ids.size) return [];
    return prisma.user.findMany({
      where: { id: { in: [...ids] }, status: "ACTIVE" as any },
      select: { id: true, email: true, firstName: true, lastName: true },
    });
  }

  static async alert(invoiceId: string) {
    const invoice = await prisma.procurementInvoice.findUnique({
      where: { id: invoiceId },
      include: {
        vendor: { select: { name: true } },
        purchaseOrder: { select: { poNumber: true, createdById: true } },
        currency: { select: { code: true } },
      },
    });
    if (!invoice || !OPEN_STATUSES.includes(String(invoice.status).toUpperCase())) return null;
    const reasons = this.reasonsFor(invoice);
    if (!reasons.length) return null;

    const fingerprint = crypto.createHash("sha256").update(reasons.map((r) => r.message).sort().join("|")).digest("hex").slice(0, 24);
    const people = await this.recipients(invoice);
    const title = `Invoice ${invoice.invoiceNumber} needs review`.slice(0, 180);
    // The column holds a short line; every reason goes in the notification's data and the email.
    const message = `${invoice.vendor?.name ?? "A vendor"}: ${reasons.length} reason${reasons.length === 1 ? "" : "s"} to check${invoice.purchaseOrder?.poNumber ? ` against ${invoice.purchaseOrder.poNumber}` : ""}`.slice(0, 180);

    // one query for everyone's last notice about this invoice (not one per person)
    const lastNotices = people.length
      ? await prisma.notification.findMany({
          where: { userId: { in: people.map((u) => u.id) }, relatedEntityId: invoiceId, type: { in: [NOTIFICATION_TYPE, "PROCUREMENT_INVOICE_EXCEPTION"] } },
          orderBy: { createdAt: "desc" },
          select: { id: true, userId: true, data: true, isRead: true },
        })
      : [];
    const lastByUser = new Map<string, any>();
    for (const n of lastNotices) if (!lastByUser.has(n.userId)) lastByUser.set(n.userId, n);
    const changed = people.filter((u) => (lastByUser.get(u.id)?.data as any)?.fingerprint !== fingerprint);
    // One live alert per person per invoice: a person who has not read the last one gets it updated with the new
    // reasons instead of a second row (the match re-runs on capture, on reading the document and on every receipt).
    const unread = changed.map((u) => lastByUser.get(u.id)).filter((n) => n && n.isRead === false);
    const unreadIds = unread.map((n) => n.id);
    const reasonList = reasons.map((r) => r.message);
    const summary = reasonList.join("; ").slice(0, 900);
    for (const n of unread) {
      const prev = (n.data && typeof n.data === "object" ? n.data : {}) as any;
      await prisma.notification.update({
        where: { id: n.id },
        data: {
          message: `Invoice ${invoice.invoiceNumber} from ${invoice.vendor?.name ?? "Vendor"} cannot be approved as it stands: ${summary}`,
          data: { ...prev, reasons: reasonList, fingerprint, updatedForReasons: new Date().toISOString() },
        },
      }).catch(() => undefined);
    }
    const notified = changed.filter((u) => !(lastByUser.get(u.id) && lastByUser.get(u.id).isRead === false));

    if (notified.length) {
      // the one shared dispatcher: the rule, the in-app row, the branded email and the log
      const { notify } = await import("./notifications/ProcurementNotifier");
      await notify("INVOICE_EXCEPTION", {
        // the person who captured the invoice sees its exceptions on their own screen; they are not told again
        userIds: notified.map((u) => u.id), actorId: (invoice as any).createdById ?? null, entityType: "ProcurementInvoice", entityId: invoiceId,
        data: { path: "/procurement/invoices", invoiceId, invoiceNumber: invoice.invoiceNumber, poNumber: invoice.purchaseOrder?.poNumber ?? null, reasons: reasons.map((r) => r.message), fingerprint },
        vars: {
          ref: invoice.invoiceNumber, vendor: invoice.vendor?.name ?? "Vendor", po: invoice.purchaseOrder?.poNumber ?? "",
          amount: `${invoice.currency?.code ?? ""} ${Number(invoice.totalAmount).toFixed(2)}`.trim(), summary: reasons.map((r) => r.message).join("; ").slice(0, 900), reasons: reasons.map((r) => r.message),
        },
      });
    }
    logger.info("Flagged invoice alert", { invoiceId, reasons: reasons.length, notified: notified.length, updated: unreadIds.length });
    return { notified: notified.length, updated: unreadIds.length, reasons, fingerprint };
  }
}
