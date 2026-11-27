// @ts-nocheck
/**
 * Sales invoice submit / receive-payment flow (mirror of the purchase-invoice submit + pay flow).
 *
 *  - A DRAFT has no journal. submitInvoice by someone with manage_ledger builds and posts the sale journal
 *    (Dr Accounts Receivable / Cr Revenue / Cr Output VAT) through InvoiceService.sendInvoice. Someone without it
 *    (Finance Assistant) only records an approval request on the draft: it stays DRAFT, locked, and waits in the
 *    Approval Queue until a manager submits it or returns it to the requester (returnToRequester).
 *  - submitInvoice: DRAFT -> SENT (posts Dr Accounts Receivable / Cr Revenue / Cr Output VAT through InvoiceService.sendInvoice)
 *    and, for Bank Transfer or Cash, records the money received as a posted cashbook RECEIPT allocated to the invoice
 *    (Dr bank or petty cash 1030 / Cr Accounts Receivable). "On Credit" posts the sale only.
 *  - recordReceipt: a later receipt (full or partial) for the outstanding balance of a SENT / PARTIALLY_PAID invoice.
 *
 * Receipts are always created POSTED by CashbookService.createCustomerReceiptAndAllocate (journal + cashbook entry +
 * allocation in one transaction), so nothing is left PENDING.
 */
import { prisma } from "../utils/database";
import { InvoiceService } from "./InvoiceService";
import { userHasEffectivePermission, isModulePrivilegedUser } from "../config/cfoModulePermissions";
import AuditService from "./AuditService";
import { ACC } from "../config/accountingAccess";
import { computePercentDiscount, parseDiscountPercent } from "../utils/percentDiscount";
import { SettlementDiscountPolicyService, SALES_INVOICE_SCOPE, computeSettlementDiscount } from "./SettlementDiscountPolicyService";
import { Decimal } from "decimal.js";

export type ReceiptMethod = "BANK" | "CASH" | "CREDIT";

export interface SubmitInvoiceParams {
  paymentMethod?: string;
  bankId?: string;
  /** Partial receipt at submit (BANK/CASH only): 0 < amount < invoice total. Omit to receive the full total. */
  amountReceived?: number | string | null;
  receiptDate?: string | Date | null;
  reference?: string | null;
}

export interface RecordReceiptParams {
  paymentMethod?: string;
  bankId?: string;
  amount?: number | string | null;
  receiptDate?: string | Date | null;
  reference?: string | null;
  notes?: string | null;
  /** Apply the early-settlement discount policy (sales): `amount` is then the part of the invoice settled, cash received = amount - discount. */
  applySettlementPolicy?: boolean;
  /** Typed percentage discount (0-100, 2 decimals) of the amount settled; `amount` is then the part of the invoice settled and the server computes discount and cash. Approver only; not with applySettlementPolicy. */
  discountPercent?: number | string | null;
  idempotencyKey?: string | null;
}

const personName = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "A colleague";

const fail = (message: string, statusCode = 400): never => {
  throw Object.assign(new Error(message), { statusCode });
};

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const isPettyCashBank = (bank: any) => {
  const label = `${bank?.name || ""} ${bank?.glAccount?.accountName || ""}`.toLowerCase();
  return label.includes("petty cash") || String(bank?.glAccount?.accountNo || "") === "1030";
};

/** True when the date is on a later calendar day than today in the tenant's time zone. */
async function isAfterToday(d: Date): Promise<boolean> {
  const { default: FiscalCalendarService } = await import("./FiscalCalendarService");
  const tz = await FiscalCalendarService.getFiscalTimezone().catch(() => "Africa/Harare");
  const key = (x: Date) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(x);
  return key(d) > key(new Date());
}

function parseReceiptDate(raw: unknown): Date {
  if (raw == null || raw === "") return new Date();
  const text = String(raw).slice(0, 10);
  const d = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T12:00:00.000Z`) : new Date(String(raw));
  if (Number.isNaN(d.getTime())) fail("Receipt date is not a valid date.");
  return d;
}

function normaliseMethod(raw: unknown, allowCredit: boolean): ReceiptMethod {
  const m = String(raw || "BANK").trim().toUpperCase();
  if (m === "BANK" || m === "CASH") return m;
  if (m === "CREDIT" && allowCredit) return "CREDIT";
  return fail(
    allowCredit
      ? "Payment method must be Bank Transfer, Cash or On Credit."
      : "Payment method must be Bank Transfer or Cash."
  );
}

export class InvoiceReceiptService {
  /**
   * The bank a receipt lands in: the chosen bank for a transfer (must be the invoice currency and not petty cash),
   * the petty-cash book for the invoice currency (GL 1030) for cash.
   */
  static async resolveReceiptBank(method: "BANK" | "CASH", bankId: string | undefined, invoice: any) {
    const code = invoice.currency?.code || "this currency";
    if (method === "BANK") {
      if (!bankId) fail("Bank account is required when the payment method is Bank Transfer.");
      const bank = await prisma.bank.findUnique({ where: { id: bankId }, include: { glAccount: true, currency: true } });
      if (!bank || !bank.isActive) fail("The selected bank account was not found or is inactive.");
      if (!bank.glAccountId) fail(`Bank account ${bank.name} is not linked to a ledger account.`);
      if (bank.currencyId !== invoice.currencyId) {
        // A USD invoice may also be settled into the ZIG base-currency account (realised FX is measured on the receipt).
        const baseBank = ["ZIG", "ZWG", "ZWL"].includes(String(bank.currency?.code || "").toUpperCase()) && String(invoice.currency?.code || "").toUpperCase() === "USD";
        if (!baseBank) {
          fail(`Bank account ${bank.name} is in ${bank.currency?.code || "another currency"}; this invoice is in ${code}. Choose a ${code} bank account.`);
        }
      }
      if (isPettyCashBank(bank)) fail("Petty Cash cannot be used for a bank transfer. Choose Cash as the payment method instead.");
      return bank;
    }
    // The petty-cash book for the invoice currency: the active bank whose ledger account is Petty Cash (1030 first).
    const candidates = await prisma.bank.findMany({
      where: {
        isActive: true,
        currencyId: invoice.currencyId,
        glAccountId: { not: null },
        OR: [{ glAccount: { accountNo: "1030" } }, { glAccount: { accountName: { contains: "Petty Cash" } } }, { name: { contains: "Petty Cash" } }],
      },
      include: { glAccount: true, currency: true },
    });
    const cashBank = candidates.find((b) => String(b.glAccount?.accountNo) === "1030") || candidates[0];
    if (!cashBank) fail(`No petty-cash account is configured for ${code}; link an active cashbook account to Petty Cash (1030).`, 409);
    return cashBank;
  }

  private static async receive(invoice: any, bank: any, amount: number, receiptDate: Date, reference: string, userId: string, note?: string, settlementDiscount?: any, requestApproval = false) {
    const { default: CashbookService } = await import("./CashbookService");
    if (await isAfterToday(receiptDate)) fail("Receipt date cannot be after today.");
    const label = isPettyCashBank(bank) ? "Cash receipt" : "Customer receipt";
    return CashbookService.createCustomerReceiptAndAllocate({
      bankId: bank.id,
      customerId: invoice.customerId,
      invoiceId: invoice.id,
      transactionDate: receiptDate,
      amount,
      description: `${label} for invoice ${invoice.invoiceNumber || invoice.id}${note ? ` - ${note}` : ""}`.slice(0, 250),
      reference: reference.slice(0, 80),
      createdById: userId,
      settlementDiscount,
      requestApproval,
    });
  }

  private static defaultReference(invoice: any, date: Date) {
    const ymd = date.toISOString().slice(0, 10).replace(/-/g, "");
    return `RCPT-${invoice.invoiceNumber || invoice.id}-${ymd}`;
  }

  static async submitInvoice(id: string, params: SubmitInvoiceParams, user: any) {
    const userId = user?.id;
    if (!userId) fail("User not authenticated.", 401);
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: { currency: true, customer: true, journalEntry: { select: { id: true, status: true } } },
    });
    if (!invoice || !invoice.isActive) fail("Invoice not found.", 404);
    if (invoice.status !== "DRAFT") fail(`Only draft invoices can be submitted. ${invoice.invoiceNumber} is ${invoice.status}.`, 409);

    const canPost = isModulePrivilegedUser(user) || userHasEffectivePermission(user, "manage_ledger");
    // Posting the sale is the approver half of maker-checker: a preparer only asks for approval, and no journal exists
    // until an approver submits the invoice.
    if (!canPost) return this.requestApproval(invoice, user);

    const method = normaliseMethod(params.paymentMethod, true);
    const total = round2(Number(invoice.totalAmount));
    let amountReceived: number | null = null;
    if (params.amountReceived != null && String(params.amountReceived).trim() !== "") {
      if (method === "CREDIT") fail("An On Credit invoice cannot have an amount received. Choose Bank Transfer or Cash to receive money now.");
      amountReceived = Number(params.amountReceived);
      if (!Number.isFinite(amountReceived) || amountReceived <= 0) fail("Amount received must be greater than zero.");
      amountReceived = round2(amountReceived);
      if (amountReceived >= total) fail(`Amount received must be less than the invoice total of ${invoice.currency?.code} ${total.toFixed(2)}. Leave the partial payment off to receive the full amount.`);
    }
    const receiptDate = parseReceiptDate(params.receiptDate);
    // Validate the receiving account before anything is posted, so a bad bank choice leaves the invoice a draft.
    const bank = method === "CREDIT" ? null : await this.resolveReceiptBank(method, params.bankId, invoice);

    await InvoiceService.sendInvoice(id, { user, performedById: userId });
    await prisma.invoice.update({ where: { id }, data: { paymentMethod: method, approvalRequestedAt: null, approvalRequestedById: null, approvalRejectedNote: null } });

    if (bank) {
      const amount = amountReceived ?? total;
      try {
        await this.receive(invoice, bank, amount, receiptDate, (params.reference || "").trim() || this.defaultReference(invoice, receiptDate), userId);
      } catch (error: any) {
        throw Object.assign(
          new Error(`Invoice ${invoice.invoiceNumber} was submitted, but the receipt was not recorded: ${error?.message || error}. Use Record Receipt to record it.`),
          { statusCode: error?.statusCode || 409, invoiceSubmitted: true }
        );
      }
    }
    return InvoiceService.getInvoiceById(id);
  }

  /** Staff who can approve a sales invoice (manage_ledger), excluding one person. */
  private static async approvers(excludeUserId?: string | null) {
    const { CustomerApprovalService } = await import("./CustomerApprovalService");
    return CustomerApprovalService.approvers(excludeUserId);
  }

  private static async notify(userIds: string[], title: string, message: string, type: string, invoice: any, link: string) {
    try {
      if (!userIds.length) return;
      const { dispatchProcurementNotification } = await import("./ProcurementNotificationService");
      await dispatchProcurementNotification({ userIds, title, message, type, relatedEntity: "Invoice", relatedEntityId: invoice.id, data: { invoiceId: invoice.id, link } });
    } catch (e: any) {
      console.error("[Invoice] approval notification failed:", e?.message || e);
    }
  }

  /** A preparer without manage_ledger asks for approval: the draft stays DRAFT (no journal), is locked, and is queued. */
  private static async requestApproval(invoice: any, user: any) {
    if (invoice.approvalRequestedAt) {
      fail(`Invoice ${invoice.invoiceNumber} is already awaiting approval.`, 409);
    }
    const { CustomerApprovalService } = await import("./CustomerApprovalService");
    await CustomerApprovalService.assertUsable(invoice.customerId);
    const updated = await prisma.invoice.update({
      where: { id: invoice.id },
      data: { approvalRequestedAt: new Date(), approvalRequestedById: user.id, approvalRejectedNote: null },
    });
    await AuditService.log({
      userId: user.id, action: "INVOICE_APPROVAL_REQUESTED", entityType: "Invoice", entityId: invoice.id,
      oldValues: { approvalRequestedAt: null }, newValues: { approvalRequestedAt: updated.approvalRequestedAt, status: invoice.status },
    }).catch(() => undefined);
    const approvers = await this.approvers(user.id);
    await this.notify(
      approvers.map((u: any) => u.id),
      "Customer invoice awaiting approval",
      `${personName(user)} asked for approval of invoice ${invoice.invoiceNumber} for ${invoice.customer?.name || "a customer"} (${invoice.currency?.code || ""} ${round2(Number(invoice.totalAmount)).toFixed(2)}).`,
      "SALES_INVOICE_APPROVAL_REQUESTED", invoice, "/accounting/approvals",
    );
    return { ...(await InvoiceService.getInvoiceById(invoice.id)), approvalRequested: true };
  }

  /** An approver sends a draft that is awaiting approval back to its requester, with a reason. The draft is editable again. */
  static async returnToRequester(id: string, note: any, user: any) {
    if (!user?.id) fail("User not authenticated.", 401);
    if (!(isModulePrivilegedUser(user) || userHasEffectivePermission(user, "manage_ledger"))) fail("You need the manage ledger permission (Finance Manager) to return an invoice to its requester.", 403);
    const reason = String(note ?? "").trim().slice(0, 2000);
    if (!reason) fail("A reason is required to return an invoice to its requester.", 400);
    const invoice = await prisma.invoice.findUnique({ where: { id }, include: { currency: true, customer: true } });
    if (!invoice || !invoice.isActive) fail("Invoice not found.", 404);
    if (invoice.status !== "DRAFT" || !invoice.approvalRequestedAt) fail(`Invoice ${invoice.invoiceNumber} is not awaiting approval.`, 409);
    const requesterId = invoice.approvalRequestedById || invoice.createdById;
    await prisma.invoice.update({ where: { id }, data: { approvalRequestedAt: null, approvalRequestedById: null, approvalRejectedNote: reason } });
    await AuditService.log({
      userId: user.id, action: "INVOICE_APPROVAL_RETURNED", entityType: "Invoice", entityId: id,
      oldValues: { approvalRequestedAt: invoice.approvalRequestedAt }, newValues: { approvalRequestedAt: null, reason },
    }).catch(() => undefined);
    if (requesterId && requesterId !== user.id) {
      await this.notify([requesterId], "Customer invoice returned", `${personName(user)} returned invoice ${invoice.invoiceNumber} to you: ${reason}`, "SALES_INVOICE_RETURNED", invoice, `/accounting/receivables?invoice=${encodeURIComponent(id)}`);
    }
    return InvoiceService.getInvoiceById(id);
  }

  static async recordReceipt(id: string, params: RecordReceiptParams, user: any) {
    const userId = user?.id;
    if (!userId) fail("User not authenticated.", 401);
    const invoice = await prisma.invoice.findUnique({ where: { id }, include: { currency: true, customer: true } });
    if (!invoice || !invoice.isActive) fail("Invoice not found.", 404);
    const idempotencyKey = params.idempotencyKey ? String(params.idempotencyKey).trim().slice(0, 120) : "";
    if (idempotencyKey) {
      // The same key twice is the same receipt: return the invoice as it stands, post nothing again.
      const prior = await prisma.invoiceSettlementDiscount.findUnique({ where: { idempotencyKey } });
      if (prior) {
        if (prior.invoiceId !== id) fail("Idempotency key was already used for a different invoice.", 409);
        return InvoiceService.getInvoiceById(id);
      }
    }
    if (!["SENT", "PARTIALLY_PAID"].includes(invoice.status)) {
      fail(`Only submitted invoices with an outstanding balance can receive a payment. ${invoice.invoiceNumber} is ${invoice.status}.`, 409);
    }
    const outstanding = round2(Number(invoice.outstandingAmount ?? invoice.totalAmount));
    if (outstanding <= 0) fail("This invoice has no outstanding balance.", 409);

    const method = normaliseMethod(params.paymentMethod, false);
    const amount = round2(Number(params.amount));
    if (!Number.isFinite(amount) || amount <= 0) fail("Receipt amount must be greater than zero.");
    const receiptDate = parseReceiptDate(params.receiptDate);
    const applyPolicy = params.applySettlementPolicy === true || String(params.applySettlementPolicy) === "true";
    let pctDiscount: any = null;
    try { pctDiscount = parseDiscountPercent(params.discountPercent); } catch (e: any) { fail(e.message); }
    if (pctDiscount && pctDiscount.gt(0) && applyPolicy) fail("Choose either the settlement policy or a typed discount, not both");
    const bank = await this.resolveReceiptBank(method, params.bankId, invoice);
    let cash = amount;
    let settlementDiscount: any = undefined;
    if (applyPolicy) {
      // Discount allowed to the customer writes to the ledger, so like a supplier discount it is approver authority.
      if (!userHasEffectivePermission(user, ACC.LEDGER_POST)) {
        fail("A settlement discount needs a finance manager (manage_ledger). Ask an approver to record this receipt with the discount.", 403);
      }
      if (bank.currencyId !== invoice.currencyId) fail("A settlement discount cannot be taken on a receipt into another currency's account.");
      if (amount > outstanding + 0.005) fail(`Amount to settle cannot exceed the outstanding balance of ${invoice.currency?.code} ${outstanding.toFixed(2)}.`);
      const policyRow = await SettlementDiscountPolicyService.getRaw(SALES_INVOICE_SCOPE);
      const quote = computeSettlementDiscount({
        policy: policyRow,
        invoiceDate: invoice.transactionDate ?? invoice.createdAt,
        paymentDate: receiptDate,
        settleAmount: amount,
        totalAmount: invoice.totalAmount,
        vatAmount: invoice.vatAmount,
      });
      cash = round2(quote.cashPayable);
      if (cash <= 0) fail("Receipt amount must be greater than zero.");
      let accountId: string | null = null;
      let vatAccountId: string | null = null;
      if (quote.discountAmount > 0) {
        const acct = await SettlementDiscountPolicyService.resolveDiscountAccount(policyRow, SALES_INVOICE_SCOPE);
        if (!acct) fail("The settlement discount allowed account is not configured or inactive; set it in Accounting settings.");
        accountId = acct.id;
        if (quote.vatPortion > 0) {
          const vat = await prisma.chartOfAccounts.findFirst({ where: { isActive: true, OR: [{ accountNo: process.env.VAT_OUTPUT_ACCOUNT_NO || "2100" }, { accountName: { contains: "VAT Output" } }] } });
          if (!vat) fail("The Output VAT account is required to book the VAT share of a settlement discount.");
          vatAccountId = vat.id;
        }
      }
      settlementDiscount = {
        amount: quote.discountAmount,
        vatAmount: quote.vatPortion,
        accountId,
        vatAccountId,
        termsLabel: quote.termsLabel,
        idempotencyKey: idempotencyKey || null,
        source: "POLICY",
      };
    } else if (pctDiscount && pctDiscount.gt(0)) {
      if (!userHasEffectivePermission(user, ACC.LEDGER_POST)) {
        fail("A settlement discount needs a finance manager (manage_ledger). Ask an approver to record this receipt with the discount.", 403);
      }
      if (bank.currencyId !== invoice.currencyId) fail("A settlement discount cannot be taken on a receipt into another currency's account.");
      if (amount > outstanding + 0.005) fail(`Amount to settle cannot exceed the outstanding balance of ${invoice.currency?.code} ${outstanding.toFixed(2)}.`);
      const policyRow = await SettlementDiscountPolicyService.getRaw(SALES_INVOICE_SCOPE);
      const q = computePercentDiscount({ settleAmount: amount, percent: pctDiscount, totalAmount: invoice.totalAmount, vatAmount: invoice.vatAmount, vatAdjust: policyRow?.vatAdjust });
      cash = round2(q.cashAmount);
      if (cash <= 0) fail("Receipt amount must be greater than zero.");
      let accountId: string | null = null;
      let vatAccountId: string | null = null;
      if (q.discountAmount > 0) {
        const acct = await SettlementDiscountPolicyService.resolveDiscountAccount(policyRow, SALES_INVOICE_SCOPE);
        if (!acct) fail("The settlement discount allowed account is not configured or inactive; set it in Accounting settings.");
        accountId = acct.id;
        if (q.vatPortion > 0) {
          const vat = await prisma.chartOfAccounts.findFirst({ where: { isActive: true, OR: [{ accountNo: process.env.VAT_OUTPUT_ACCOUNT_NO || "2100" }, { accountName: { contains: "VAT Output" } }] } });
          if (!vat) fail("The Output VAT account is required to book the VAT share of a settlement discount.");
          vatAccountId = vat.id;
        }
      }
      settlementDiscount = { amount: q.discountAmount, vatAmount: q.vatPortion, accountId, vatAccountId, termsLabel: `${pctDiscount.toString()}% typed`, idempotencyKey: idempotencyKey || null, source: "MANUAL" };
    } else if (idempotencyKey) {
      settlementDiscount = { amount: 0, vatAmount: 0, accountId: "", idempotencyKey, source: "NONE" };
    }
    // For a receipt into another currency's account the amount is in that currency; the receipt service converts it.
    if (bank.currencyId === invoice.currencyId && cash > outstanding + 0.005) fail(`Receipt amount cannot exceed the outstanding balance of ${invoice.currency?.code} ${outstanding.toFixed(2)}.`);
    const reference = (params.reference || "").trim() || this.defaultReference(invoice, receiptDate);
    // a preparer's receipt goes through maker-checker like every other cashbook receipt
    const canPostReceipt = isModulePrivilegedUser(user) || userHasEffectivePermission(user, "manage_ledger");
    await this.receive(invoice, bank, cash, receiptDate, reference, userId, (params.notes || "").trim() || undefined, settlementDiscount, !canPostReceipt);
    await prisma.invoice.update({ where: { id }, data: { paymentMethod: method } });
    return InvoiceService.getInvoiceById(id);
  }
}

export default InvoiceReceiptService;
