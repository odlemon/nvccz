// @ts-nocheck
/**
 * Cashbook maker-checker. A preparer (manage_accounting without manage_ledger, e.g. a Finance Assistant) never posts:
 * what they create (a receipt, a payment, a batch to post, a transfer) stays PENDING with NO journal and is flagged
 * (approvalRequestedAt) into the Approval Queue (/api/accounting/me/queue, kinds cashbook_entry | cashbook_batch |
 * cashbook_transfer). An approver (manage_ledger, never the requester) approves it, which builds and posts the journal at
 * that moment, or returns it to the requester with a reason (clears the flag, entry stays editable and can be re-submitted),
 * or rejects it (the pending record is voided; nothing was posted). A manager's own entries post directly.
 */
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { userHasEffectivePermission, isModulePrivilegedUser } from "../config/cfoModulePermissions";

const fail = (message: string, statusCode = 400): never => { throw Object.assign(new Error(message), { statusCode }); };
// Finance Manager / CFO only: manage_ledger is an approver key (cfoModulePermissions ACCOUNTING_APPROVER_KEYS); no admin bypass.
export const canPostLedger = (user: any) => !!user && userHasEffectivePermission(user, "manage_ledger");
const nameOf = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "A colleague";
const r2 = (n: any) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

async function notify(userIds: string[], title: string, message: string, type: string, entity: string, entityId: string, link: string) {
  try {
    if (!userIds.length) return;
    const { dispatchProcurementNotification } = await import("./ProcurementNotificationService");
    await dispatchProcurementNotification({ userIds, title, message, type, relatedEntity: entity, relatedEntityId: entityId, data: { link } });
  } catch (e: any) {
    console.error("[Cashbook] approval notification failed:", e?.message || e);
  }
}
async function approvers(excludeUserId?: string | null) {
  const { CustomerApprovalService } = await import("./CustomerApprovalService");
  return (await CustomerApprovalService.approvers(excludeUserId)).map((u: any) => u.id);
}

/** Reference already carried by a live (not voided) entry on the same bank. Returns the clashing entry or null. */
export async function findDuplicateReference(reference: any, bankId: string, excludeIds: string[] = []) {
  const ref = String(reference ?? "").trim();
  if (!ref) return null;
  const rows = await prisma.cashbookEntry.findMany({ where: { bankId, reference: ref, status: { not: "VOIDED" }, ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}) }, select: { id: true, reference: true, transactionDate: true, status: true, amount: true }, take: 1 });
  return rows[0] || null;
}

export class CashbookApprovalService {
  // ------------------------------------------------------------ single entries
  static async approveEntry(id: string, user: any) {
    if (!user?.id) fail("User not authenticated.", 401);
    if (!canPostLedger(user)) fail("Approving a cashbook entry needs a finance manager (manage_ledger).", 403);
    const entry: any = await prisma.cashbookEntry.findUnique({ where: { id }, include: { bank: { include: { currency: true } } } });
    if (!entry) fail("Cashbook entry not found.", 404);
    if (entry.status !== "PENDING" || !entry.approvalRequestedAt) fail("This entry is not awaiting approval.", 409);
    if (entry.approvalRequestedById && entry.approvalRequestedById === user.id) fail("You cannot approve an entry you asked to be approved.", 403);
    // Atomic claim: Prisma's updateMany on MySQL selects ids then updates by id, so its status guard is not re-checked at write time
    // (two simultaneous approvals both pass). One raw UPDATE ... WHERE is the real compare-and-set (UAT-D-301 family).
    const claimedRows = Number(await prisma.$executeRaw`UPDATE cashbook_entries SET approvalRequestedAt = NULL, updatedAt = NOW(3) WHERE id = ${id} AND status = 'PENDING' AND approvalRequestedAt IS NOT NULL`);
    if (!claimedRows) fail("This entry was already handled.", 409);
    const { default: CashbookService } = await import("./CashbookService");
    const result: any = await CashbookService.postTransaction(id, user.id);
    if (!result.success) {
      await prisma.cashbookEntry.update({ where: { id }, data: { approvalRequestedAt: entry.approvalRequestedAt } }).catch(() => undefined);
      fail(result.message || "The entry could not be posted.", 409);
    }
    await prisma.cashbookEntry.update({ where: { id }, data: { approvalRejectedNote: null } });
    await AuditService.log({ userId: user.id, action: "POST", entityType: "CashbookEntry", entityId: id, oldValues: { status: "PENDING", requestedById: entry.approvalRequestedById }, newValues: { status: "POSTED", approvedBy: user.id, journalEntryId: result.transaction?.journalEntryId } }).catch(() => undefined);
    if (entry.approvalRequestedById && entry.approvalRequestedById !== user.id) {
      await notify([entry.approvalRequestedById], "Cashbook entry approved", `${nameOf(user)} approved and posted ${entry.type.toLowerCase()} ${entry.reference || entry.description} (${entry.bank?.currency?.code || ""} ${r2(entry.amount).toFixed(2)}).`, "CASHBOOK_APPROVED", "CashbookEntry", id, "/accounting/cash-book");
    }
    return result;
  }

  static async returnEntry(id: string, note: any, user: any) {
    if (!user?.id) fail("User not authenticated.", 401);
    if (!canPostLedger(user)) fail("Returning a cashbook entry needs a finance manager (manage_ledger).", 403);
    const reason = String(note ?? "").trim().slice(0, 2000);
    if (!reason) fail("A reason is required to return an entry to its requester.");
    const entry: any = await prisma.cashbookEntry.findUnique({ where: { id } });
    if (!entry) fail("Cashbook entry not found.", 404);
    if (entry.status !== "PENDING" || !entry.approvalRequestedAt) fail("This entry is not awaiting approval.", 409);
    await prisma.cashbookEntry.update({ where: { id }, data: { approvalRequestedAt: null, approvalRequestedById: null, approvalRejectedNote: reason } });
    await AuditService.log({ userId: user.id, action: "CASHBOOK_APPROVAL_RETURNED", entityType: "CashbookEntry", entityId: id, newValues: { reason } }).catch(() => undefined);
    const to = entry.approvalRequestedById || entry.createdById;
    if (to && to !== user.id) await notify([to], "Cashbook entry returned", `${nameOf(user)} returned ${entry.reference || entry.description} to you: ${reason}`, "CASHBOOK_RETURNED", "CashbookEntry", id, "/accounting/cash-book");
    return prisma.cashbookEntry.findUnique({ where: { id } });
  }

  static async rejectEntry(id: string, reason: any, user: any) {
    if (!user?.id) fail("User not authenticated.", 401);
    if (!canPostLedger(user)) fail("Rejecting a cashbook entry needs a finance manager (manage_ledger).", 403);
    const text = String(reason ?? "").trim();
    if (!text) fail("A reason is required to reject an entry.");
    const entry: any = await prisma.cashbookEntry.findUnique({ where: { id } });
    if (!entry) fail("Cashbook entry not found.", 404);
    if (entry.status !== "PENDING" || !entry.approvalRequestedAt) fail("This entry is not awaiting approval.", 409);
    const { CashbookVoidService } = await import("./CashbookVoidService");
    await CashbookVoidService.voidEntry({ entryId: id, reason: `Rejected: ${text}`, userId: user.id });
    await prisma.cashbookEntry.update({ where: { id }, data: { approvalRejectedNote: text } });
    const to = entry.approvalRequestedById || entry.createdById;
    if (to && to !== user.id) await notify([to], "Cashbook entry rejected", `${nameOf(user)} rejected ${entry.reference || entry.description}: ${text}`, "CASHBOOK_REJECTED", "CashbookEntry", id, "/accounting/cash-book");
    return prisma.cashbookEntry.findUnique({ where: { id } });
  }

  /** The preparer withdraws their own entry that has not been posted (awaiting approval or returned): it is voided with
   *  the reason and never reaches the ledger. Approvers use reject/withdraw from the approval queue or the entry drawer. */
  static async withdrawEntry(id: string, note: any, user: any) {
    if (!user?.id) fail("User not authenticated.", 401);
    const reason = String(note ?? "").trim().slice(0, 2000);
    if (!reason) fail("Give the reason for withdrawing this entry.");
    const entry: any = await prisma.cashbookEntry.findUnique({ where: { id } });
    if (!entry) fail("Cashbook entry not found.", 404);
    if (entry.status !== "PENDING" || entry.journalEntryId) fail("Only an entry that has not been posted can be withdrawn.", 409);
    if (entry.batchId) fail("This entry belongs to a batch; delete or return the batch instead.", 409);
    const own = entry.createdById === user.id || (entry.approvalRequestedById && entry.approvalRequestedById === user.id);
    if (!own && !canPostLedger(user)) fail("Only the person who prepared this entry, or an approver, can withdraw it.", 403);
    const { CashbookVoidService } = await import("./CashbookVoidService");
    await CashbookVoidService.voidEntry({ entryId: id, reason: `Withdrawn: ${reason}`, userId: user.id });
    await prisma.cashbookEntry.update({ where: { id }, data: { approvalRequestedAt: null } });
    await AuditService.log({ userId: user.id, action: "CASHBOOK_ENTRY_WITHDRAWN", entityType: "CashbookEntry", entityId: id, oldValues: { status: "PENDING" }, newValues: { status: "VOIDED", reason } }).catch(() => undefined);
    return prisma.cashbookEntry.findUnique({ where: { id } });
  }

  /** The requester sends a returned entry back for approval. */
  static async resubmitEntry(id: string, user: any) {
    const entry: any = await prisma.cashbookEntry.findUnique({ where: { id } });
    if (!entry) fail("Cashbook entry not found.", 404);
    if (entry.status !== "PENDING") fail("Only a pending entry can be sent for approval.", 409);
    if (entry.approvalRequestedAt) fail("This entry is already awaiting approval.", 409);
    if (canPostLedger(user)) fail("Post the entry instead; approvers do not need an approval.", 409);
    await prisma.cashbookEntry.update({ where: { id }, data: { approvalRequestedAt: new Date(), approvalRequestedById: user.id, approvalRejectedNote: null } });
    await notify(await approvers(user.id), "Cashbook entry awaiting approval", `${nameOf(user)} asked for approval of ${entry.reference || entry.description}.`, "CASHBOOK_APPROVAL_REQUESTED", "CashbookEntry", id, "/accounting/approvals");
    return prisma.cashbookEntry.findUnique({ where: { id } });
  }

  /** After a preparer saved an entry/batch/transfer with requestApproval: tell the approvers. */
  static async announce(kind: "entry" | "batch" | "transfer", id: string, label: string, user: any) {
    await notify(await approvers(user.id), "Cashbook awaiting approval", `${nameOf(user)} asked for approval of ${kind === "entry" ? "cashbook entry" : "cashbook " + kind} ${label}.`, "CASHBOOK_APPROVAL_REQUESTED", kind === "entry" ? "CashbookEntry" : kind === "batch" ? "CashbookBatch" : "CashbookTransfer", id, "/accounting/approvals");
  }

  // ------------------------------------------------------------ batches
  /** A preparer asks for a draft batch to be posted: it is flagged, nothing is posted. */
  static async requestBatchPost(batchId: string, user: any) {
    const batch: any = await prisma.cashbookBatch.findUnique({ where: { id: batchId }, include: { transactions: true } });
    if (!batch) fail("Batch not found.", 404);
    if (batch.status !== "DRAFT") fail(`Only a draft batch can be sent for approval; this one is ${String(batch.status).toLowerCase()}.`, 409);
    if (!batch.transactions.length) fail("This batch has no entries to post.", 409);
    if (batch.approvalRequestedAt) fail("This batch is already awaiting approval.", 409);
    await prisma.cashbookBatch.update({ where: { id: batchId }, data: { approvalRequestedAt: new Date(), approvalRequestedById: user.id, approvalRejectedNote: null } });
    await this.announce("batch", batchId, batch.name, user);
    return prisma.cashbookBatch.findUnique({ where: { id: batchId } });
  }

  static async approveBatch(batchId: string, user: any) {
    if (!user?.id) fail("User not authenticated.", 401);
    if (!canPostLedger(user)) fail("Approving a cashbook batch needs a finance manager (manage_ledger).", 403);
    const batch: any = await prisma.cashbookBatch.findUnique({ where: { id: batchId } });
    if (!batch) fail("Batch not found.", 404);
    if (batch.status !== "DRAFT" || !batch.approvalRequestedAt) fail("This batch is not awaiting approval.", 409);
    if (batch.approvalRequestedById && batch.approvalRequestedById === user.id) fail("You cannot approve a batch you asked to be approved.", 403);
    const { default: CashbookService } = await import("./CashbookService");
    const result: any = await CashbookService.postBatch(batchId, user.id);
    if (!result.success) fail(result.message || "The batch could not be posted; nothing was posted.", 409);
    await prisma.cashbookBatch.update({ where: { id: batchId }, data: { approvalRequestedAt: null, approvalRejectedNote: null } });
    await AuditService.log({ userId: user.id, action: "POST", entityType: "CashbookBatch", entityId: batchId, newValues: { status: "POSTED", approvedBy: user.id, entries: result.postedTransactions } }).catch(() => undefined);
    if (batch.approvalRequestedById && batch.approvalRequestedById !== user.id) await notify([batch.approvalRequestedById], "Cashbook batch approved", `${nameOf(user)} approved and posted batch ${batch.name}.`, "CASHBOOK_APPROVED", "CashbookBatch", batchId, "/accounting/cash-book");
    return result;
  }

  static async returnBatch(batchId: string, note: any, user: any) {
    if (!canPostLedger(user)) fail("Returning a cashbook batch needs a finance manager (manage_ledger).", 403);
    const reason = String(note ?? "").trim().slice(0, 2000);
    if (!reason) fail("A reason is required to return a batch to its requester.");
    const batch: any = await prisma.cashbookBatch.findUnique({ where: { id: batchId } });
    if (!batch) fail("Batch not found.", 404);
    if (batch.status !== "DRAFT" || !batch.approvalRequestedAt) fail("This batch is not awaiting approval.", 409);
    await prisma.cashbookBatch.update({ where: { id: batchId }, data: { approvalRequestedAt: null, approvalRequestedById: null, approvalRejectedNote: reason } });
    const to = batch.approvalRequestedById || batch.createdById;
    if (to && to !== user.id) await notify([to], "Cashbook batch returned", `${nameOf(user)} returned batch ${batch.name} to you: ${reason}`, "CASHBOOK_RETURNED", "CashbookBatch", batchId, "/accounting/cash-book");
    return prisma.cashbookBatch.findUnique({ where: { id: batchId } });
  }

  static async rejectBatch(batchId: string, reason: any, user: any) {
    if (!canPostLedger(user)) fail("Rejecting a cashbook batch needs a finance manager (manage_ledger).", 403);
    const text = String(reason ?? "").trim();
    if (!text) fail("A reason is required to reject a batch.");
    const batch: any = await prisma.cashbookBatch.findUnique({ where: { id: batchId }, include: { transactions: true } });
    if (!batch) fail("Batch not found.", 404);
    if (batch.status !== "DRAFT" || !batch.approvalRequestedAt) fail("This batch is not awaiting approval.", 409);
    await prisma.$transaction(async (tx) => {
      await tx.cashbookEntry.updateMany({ where: { batchId, status: "PENDING" }, data: { status: "VOIDED", reversedAt: new Date(), reversedById: user.id, reversalReason: `Batch rejected: ${text}` } });
      await tx.cashbookBatch.update({ where: { id: batchId }, data: { status: "VOIDED", approvalRequestedAt: null, approvalRejectedNote: text } });
    });
    const to = batch.approvalRequestedById || batch.createdById;
    if (to && to !== user.id) await notify([to], "Cashbook batch rejected", `${nameOf(user)} rejected batch ${batch.name}: ${text}`, "CASHBOOK_REJECTED", "CashbookBatch", batchId, "/accounting/cash-book");
    return prisma.cashbookBatch.findUnique({ where: { id: batchId } });
  }

  // ------------------------------------------------------------ transfers
  static async approveTransfer(transferId: string, user: any) {
    if (!user?.id) fail("User not authenticated.", 401);
    if (!canPostLedger(user)) fail("Approving a cashbook transfer needs a finance manager (manage_ledger).", 403);
    const t: any = await prisma.cashbookTransfer.findUnique({ where: { id: transferId } });
    if (!t) fail("Transfer not found.", 404);
    if (t.status !== "PENDING" || !t.approvalRequestedAt) fail("This transfer is not awaiting approval.", 409);
    if (t.approvalRequestedById && t.approvalRequestedById === user.id) fail("You cannot approve a transfer you asked to be approved.", 403);
    const { CashbookTransferService } = await import("./CashbookTransferService");
    const result = await CashbookTransferService.postPendingTransfer(transferId, user.id);
    if (!result.success) fail(result.message, 409);
    await prisma.cashbookTransfer.update({ where: { id: transferId }, data: { approvalRejectedNote: null } });
    await AuditService.log({ userId: user.id, action: "POST", entityType: "CashbookTransfer", entityId: transferId, newValues: { status: "POSTED", approvedBy: user.id } }).catch(() => undefined);
    if (t.approvalRequestedById && t.approvalRequestedById !== user.id) await notify([t.approvalRequestedById], "Cashbook transfer approved", `${nameOf(user)} approved and posted transfer ${t.reference || t.description}.`, "CASHBOOK_APPROVED", "CashbookTransfer", transferId, "/accounting/cash-book");
    return result;
  }

  static async returnTransfer(transferId: string, note: any, user: any) {
    if (!canPostLedger(user)) fail("Returning a cashbook transfer needs a finance manager (manage_ledger).", 403);
    const reason = String(note ?? "").trim().slice(0, 2000);
    if (!reason) fail("A reason is required to return a transfer to its requester.");
    const t: any = await prisma.cashbookTransfer.findUnique({ where: { id: transferId } });
    if (!t) fail("Transfer not found.", 404);
    if (t.status !== "PENDING" || !t.approvalRequestedAt) fail("This transfer is not awaiting approval.", 409);
    await prisma.cashbookTransfer.update({ where: { id: transferId }, data: { approvalRequestedAt: null, approvalRequestedById: null, approvalRejectedNote: reason } });
    const to = t.approvalRequestedById || t.createdById;
    if (to && to !== user.id) await notify([to], "Cashbook transfer returned", `${nameOf(user)} returned transfer ${t.reference || t.description} to you: ${reason}`, "CASHBOOK_RETURNED", "CashbookTransfer", transferId, "/accounting/cash-book");
    return prisma.cashbookTransfer.findUnique({ where: { id: transferId } });
  }

  static async rejectTransfer(transferId: string, reason: any, user: any) {
    if (!canPostLedger(user)) fail("Rejecting a cashbook transfer needs a finance manager (manage_ledger).", 403);
    const text = String(reason ?? "").trim();
    if (!text) fail("A reason is required to reject a transfer.");
    const t: any = await prisma.cashbookTransfer.findUnique({ where: { id: transferId } });
    if (!t) fail("Transfer not found.", 404);
    if (t.status !== "PENDING" || !t.approvalRequestedAt) fail("This transfer is not awaiting approval.", 409);
    await prisma.cashbookTransfer.update({ where: { id: transferId }, data: { status: "VOIDED", approvalRequestedAt: null, approvalRejectedNote: text } });
    const to = t.approvalRequestedById || t.createdById;
    if (to && to !== user.id) await notify([to], "Cashbook transfer rejected", `${nameOf(user)} rejected transfer ${t.reference || t.description}: ${text}`, "CASHBOOK_REJECTED", "CashbookTransfer", transferId, "/accounting/cash-book");
    return prisma.cashbookTransfer.findUnique({ where: { id: transferId } });
  }
}

export default CashbookApprovalService;
