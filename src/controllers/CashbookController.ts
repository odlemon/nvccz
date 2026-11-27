// @ts-nocheck
import { computePercentDiscount, parseDiscountPercent } from "../utils/percentDiscount";
import { ProjectService } from "../services/ProjectService";
// Comprehensive Cashbook Controller
// API endpoints for complete cashbook functionality

import { Request, Response } from "express";
import { ResponseHelper } from "../utils/responseHelper";
import CashbookService from "../services/CashbookService";
import { cashbookOverdraftWarning, withWarnings } from "../utils/cashbookOverdraftWarning";
import { prisma } from "../utils/database";
import AuditService from "../services/AuditService";
import { createJournalEntryWithAuditSequence } from "../services/AuditTrailSequenceService";
import { parseDate } from "../utils/dateHelper";

/** True when the date falls on a later calendar day than today in the tenant's time zone. */
async function isAfterToday(d: Date | null | undefined): Promise<boolean> {
  if (!d || Number.isNaN(new Date(d).getTime())) return false;
  const { default: FiscalCalendarService } = await import("../services/FiscalCalendarService");
  const tz = await FiscalCalendarService.getFiscalTimezone().catch(() => "Africa/Harare");
  const key = (x: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(x);
  return key(new Date(d)) > key(new Date());
}

interface AuthRequest extends Request {
  user?: {
    id: string;
    email: string;
    roleId: string;
  };
}

async function auditBank(req: any, action: string, id: string, oldValues: any, newValues: any) {
  const { default: AuditService } = await import('../services/AuditService');
  const pick = (b: any) => b && ({ name: b.name, accountNumber: b.accountNumber, currency: b.currency?.code ?? b.currencyId, glAccount: b.glAccount ? `${b.glAccount.accountNo} ${b.glAccount.accountName}` : b.glAccountId, branchCode: b.branchCode, swiftCode: b.swiftCode, isActive: b.isActive });
  await AuditService.log({ userId: req.user?.id, action, entityType: 'Bank', entityId: id, oldValues: pick(oldValues), newValues: pick(newValues) }).catch(() => null);
}

export default class CashbookController {
  /** Standard cashbook entry forms use customer receipts and vendor payments. */
  private static entryInputError(body: any, receipt: boolean): string | null {
    const allowed = receipt ? ['CUSTOMER', 'GL'] : ['SUPPLIER', 'GL'];
    if (!allowed.includes(body.counterpartyType)) return receipt
      ? 'A receipt must be from a customer or a GL account.'
      : 'A payment must be to a vendor or a GL account.';
    if (!['number', 'string'].includes(typeof body.amount) || !Number.isFinite(Number(body.amount)) || Number(body.amount) <= 0) return 'Amount must be a positive number.';
    if (Math.abs(Number(body.amount) * 100 - Math.round(Number(body.amount) * 100)) > 1e-6) return 'Amount must have no more than two decimal places.';
    if (typeof body.description !== 'string' || !body.description.trim()) return 'Description is required.';
    if (typeof body.transactionDate !== 'string' || !body.transactionDate.trim() || Number.isNaN(new Date(body.transactionDate).getTime())) return 'A valid transaction date is required.';
    const key = body.counterpartyType === 'GL' ? 'glAccountId' : receipt ? 'customerId' : 'vendorId';
    if (typeof body[key] !== 'string' || !body[key].trim()) return 'Select a customer, vendor or GL account from the available records.';
    if (['glAccountId', 'customerId', 'vendorId'].some((id) => id !== key && !!body[id])) return 'Only provide the selected counterparty details.';
    return null;
  }

  private static async entrySelectionError(body: any, bankId: string): Promise<string | null> {
    const bank = await prisma.bank.findUnique({ where: { id: bankId }, select: { isActive: true, glAccountId: true } });
    if (!bank?.isActive || !bank.glAccountId) return 'Select an active bank account linked to the ledger.';
    if (body.counterpartyType === 'GL') {
      const account = await prisma.chartOfAccounts.findUnique({ where: { id: body.glAccountId }, select: { isActive: true } });
      if (!account?.isActive) return 'Select an active GL account from the available records.';
      const bankAccount = await prisma.bank.findFirst({ where: { glAccountId: body.glAccountId }, select: { id: true } });
      if (bankAccount) return 'Use a cashbook transfer to move money between bank accounts.';
    } else {
      const person = body.counterpartyType === 'CUSTOMER'
        ? await prisma.customer.findUnique({ where: { id: body.customerId }, select: { isActive: true } })
        : await prisma.vendor.findUnique({ where: { id: body.vendorId }, select: { isActive: true } });
      if (!person?.isActive) return 'Select an active customer or vendor from the available records.';
    }
    return null;
  }
  /**
   * Magic bankId values: resolve or create the operating ZiG bank (same as CashbookService.ensureZigCashbookBank).
   * Use these instead of a separate flag — it's still just `bankId`.
   */
  private static readonly ZIG_BANK_SHORTCUTS = new Set([
    'AUTO_ZIG',
    'AUTO:ZIG',
    '@ZIG',
    '_ZIG',
  ]);

  private static bankIdRequestsZiGAutoProvision(bankId: unknown): boolean {
    if (bankId == null || typeof bankId !== 'string') {
      return false;
    }
    const key = bankId.trim().toUpperCase();
    return CashbookController.ZIG_BANK_SHORTCUTS.has(key);
  }

  /** Resolves real `banks.id`, including ZiG aliases (`@ZIG`, `AUTO_ZIG`, …). */
  private static async resolveCashbookBankId(bankId: unknown): Promise<string | undefined> {
    let resolved: string | undefined =
      typeof bankId === 'string' && bankId.trim() !== '' ? bankId.trim() : undefined;
    if (CashbookController.bankIdRequestsZiGAutoProvision(resolved)) {
      const ensured = await CashbookService.ensureZigCashbookBank();
      return ensured.bank.id;
    }
    return resolved;
  }

  /**
   * Create Cash Receipt
   * POST /api/cashbook/receipts
   */
  static async createReceipt(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }

      const {
        bankId,
        transactionDate,
        description,
        amount,
        reference,
        counterpartyType,
        glAccountId,
        customerId,
        vendorId,
        vatCode,
        projectCode,
        discount
      } = req.body;

      // Discount is a percentage (0-100, 2 decimals); the amount is always computed here from `amount`, never taken from the client.
      let discountPct: ReturnType<typeof parseDiscountPercent> = null;
      try { discountPct = parseDiscountPercent(req.body?.discountPercent); } catch (e: any) { return ResponseHelper.badRequest(res, e.message); }
      const discountCalc = discountPct !== null && Number(amount) > 0 ? computePercentDiscount({ settleAmount: Number(amount), percent: discountPct }) : null;

      const inputError = CashbookController.entryInputError(req.body, true);
      if (inputError) return ResponseHelper.badRequest(res, inputError);
      const projectCheck = await ProjectService.resolveCode(req.body?.projectCode);
      if (projectCheck.error) return ResponseHelper.badRequest(res, projectCheck.error);
      const resolvedProjectCode = projectCheck.code || undefined;
      const resolvedBankId = await CashbookController.resolveCashbookBankId(bankId);
      if (resolvedBankId) {
        const selectionError = await CashbookController.entrySelectionError(req.body, resolvedBankId);
        if (selectionError) return ResponseHelper.badRequest(res, selectionError);
      }

      // Validate required fields
      if (!resolvedBankId || !transactionDate || !description || !amount || !counterpartyType) {
        return ResponseHelper.badRequest(
          res,
          'Missing required fields: bankId (use AUTO_ZIG / @ZIG / _ZIG to auto-pick ZiG bank), transactionDate, description, amount, counterpartyType'
        );
      }

      // Validate counterparty type specific fields
      if (counterpartyType === 'GL' && !glAccountId) {
        return ResponseHelper.badRequest(res, 'glAccountId required for GL transactions');
      }
      if (counterpartyType === 'CUSTOMER' && !customerId) {
        return ResponseHelper.badRequest(res, 'customerId required for customer transactions');
      }
      if (counterpartyType === 'SUPPLIER' && !vendorId) {
        return ResponseHelper.badRequest(res, 'vendorId required for supplier transactions');
      }

      // money that has not moved yet is not in the cashbook: no entry dated after today (tenant time)
      if (await isAfterToday(parseDate(transactionDate))) {
        return ResponseHelper.badRequest(res, 'A cashbook entry cannot be dated after today.');
      }

      const { canPostLedger: canPost, CashbookApprovalService, findDuplicateReference } = await import('../services/CashbookApprovalService');
      const duplicate = await findDuplicateReference(reference, resolvedBankId);
      if (duplicate) return ResponseHelper.badRequest(res, `Reference "${String(reference).trim()}" is already used by another entry on this bank account (dated ${new Date(duplicate.transactionDate).toISOString().slice(0, 10)}). Use a different reference.`);
      const result = await CashbookService.createCashReceipt({
        requestApproval: !canPost((req as any).user),
        bankId: resolvedBankId,
        transactionDate: parseDate(transactionDate),
        description,
        amount: Number(amount),
        reference,
        counterpartyType,
        glAccountId,
        customerId,
        vendorId,
        // VAT is charged on the invoice, not on the money that settles it: a customer or supplier receipt/payment carries none,
        // and an entry against an account carries VAT only when a VAT code is given
        vatCode: counterpartyType === 'CUSTOMER' || counterpartyType === 'SUPPLIER' ? 'EXEMPT' : (vatCode || 'EXEMPT'),
        projectCode: resolvedProjectCode,
        discount: discountCalc ? discountCalc.discountAmount : (discount ? parseFloat(discount) : undefined),
        createdById: userId
      });

      if (result.success && (result as any).pendingApproval) {
        await CashbookApprovalService.announce('entry', result.transaction.id, String(reference || description), (req as any).user).catch(() => undefined);
        return ResponseHelper.success(res, result.message, result);
      }
      if (result.success) {
      return ResponseHelper.success(res, 'Cash receipt created successfully', result);
      } else {
        return ResponseHelper.badRequest(res, result.message);
      }

    } catch (error: any) {
      console.error('Error in CashbookController.createReceipt:', error);
      return ResponseHelper.error(res, 'Failed to create cash receipt', error.message);
    }
  }

  /**
   * Create a customer cashbook receipt and allocate the full receipt to one invoice.
   * The service performs both operations atomically so invoice collection cannot
   * leave behind a posted but unallocated receipt.
   * POST /api/cashbook/receipts/allocate
   */
  static async createAndAllocateCustomerReceipt(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      if (!userId) return ResponseHelper.unauthorized(res, 'User not authenticated.');

      const { bankId, transactionDate, description, amount, reference, counterpartyType, customerId, invoiceId } = req.body || {};
      const inputError = CashbookController.entryInputError({ ...req.body, counterpartyType: 'CUSTOMER' }, true);
      if (inputError) return ResponseHelper.badRequest(res, inputError);
      if (!invoiceId || typeof invoiceId !== 'string') return ResponseHelper.badRequest(res, 'Select the invoice this receipt will settle.');
      if (typeof reference !== 'string' || !reference.trim()) return ResponseHelper.badRequest(res, 'Receipt reference is required.');

      const resolvedBankId = await CashbookController.resolveCashbookBankId(bankId);
      if (!resolvedBankId) return ResponseHelper.badRequest(res, 'Select an active bank account.');
      const selectionError = await CashbookController.entrySelectionError({ ...req.body, counterpartyType: 'CUSTOMER' }, resolvedBankId);
      if (selectionError) return ResponseHelper.badRequest(res, selectionError);
      if (await isAfterToday(parseDate(transactionDate))) return ResponseHelper.badRequest(res, 'A cashbook entry cannot be dated after today.');

      const { canPostLedger: canPostReceipt } = await import('../services/CashbookApprovalService');
      const result = await CashbookService.createCustomerReceiptAndAllocate({
        requestApproval: !canPostReceipt((req as any).user),
        bankId: resolvedBankId,
        customerId,
        invoiceId,
        transactionDate: parseDate(transactionDate),
        amount: Number(amount),
        description: String(description).trim(),
        reference: reference.trim(),
        createdById: userId,
      });

      return ResponseHelper.success(res, result?.pendingApproval ? result.message : 'Customer receipt recorded and allocated to the invoice.', result, 201);
    } catch (error: any) {
      console.error('Error in CashbookController.createAndAllocateCustomerReceipt:', error);
      const message = error?.message || 'Failed to record and allocate customer receipt.';
      const isValidationError = error?.code === 'CASHBOOK_RECEIPT_VALIDATION';
      if (isValidationError && error?.statusCode === 403) return res.status(403).json({ success: false, message });
      return isValidationError
        ? ResponseHelper.badRequest(res, message)
        : ResponseHelper.error(res, 'Failed to record and allocate customer receipt.', message);
    }
  }

  /**
   * Create Cash Payment
   * POST /api/cashbook/payments
   */
  static async createPayment(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      // "Vendor" is how the business names this party; the cashbook ledger stores the same party as SUPPLIER.
      if (req.body?.counterpartyType === 'VENDOR') req.body.counterpartyType = 'SUPPLIER';
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }

      const {
        bankId,
        transactionDate,
        description,
        amount,
        reference,
        counterpartyType,
        glAccountId,
        customerId,
        vendorId,
        vatCode,
        projectCode,
        discount
      } = req.body;

      // Discount is a percentage (0-100, 2 decimals); the amount is always computed here from `amount`, never taken from the client.
      let discountPct: ReturnType<typeof parseDiscountPercent> = null;
      try { discountPct = parseDiscountPercent(req.body?.discountPercent); } catch (e: any) { return ResponseHelper.badRequest(res, e.message); }
      const discountCalc = discountPct !== null && Number(amount) > 0 ? computePercentDiscount({ settleAmount: Number(amount), percent: discountPct }) : null;

      const inputError = CashbookController.entryInputError(req.body, false);
      if (inputError) return ResponseHelper.badRequest(res, inputError);
      const projectCheck = await ProjectService.resolveCode(req.body?.projectCode);
      if (projectCheck.error) return ResponseHelper.badRequest(res, projectCheck.error);
      const resolvedProjectCode = projectCheck.code || undefined;
      const resolvedBankId = await CashbookController.resolveCashbookBankId(bankId);
      if (resolvedBankId) {
        const selectionError = await CashbookController.entrySelectionError(req.body, resolvedBankId);
        if (selectionError) return ResponseHelper.badRequest(res, selectionError);
      }

      // Validate required fields
      if (!resolvedBankId || !transactionDate || !description || !amount || !counterpartyType) {
        return ResponseHelper.badRequest(
          res,
          'Missing required fields: bankId (use AUTO_ZIG / @ZIG / _ZIG for ZiG bank), transactionDate, description, amount, counterpartyType'
        );
      }

      // Validate counterparty type specific fields
      if (counterpartyType === 'GL' && !glAccountId) {
        return ResponseHelper.badRequest(res, 'glAccountId required for GL transactions');
      }
      if (counterpartyType === 'CUSTOMER' && !customerId) {
        return ResponseHelper.badRequest(res, 'customerId required for customer transactions');
      }
      if (counterpartyType === 'SUPPLIER' && !vendorId) {
        return ResponseHelper.badRequest(res, 'vendorId required for supplier transactions');
      }

      // money that has not moved yet is not in the cashbook: no entry dated after today (tenant time)
      if (await isAfterToday(parseDate(transactionDate))) {
        return ResponseHelper.badRequest(res, 'A cashbook entry cannot be dated after today.');
      }

      const { canPostLedger: canPost, CashbookApprovalService, findDuplicateReference } = await import('../services/CashbookApprovalService');
      const duplicate = await findDuplicateReference(reference, resolvedBankId);
      if (duplicate) return ResponseHelper.badRequest(res, `Reference "${String(reference).trim()}" is already used by another entry on this bank account (dated ${new Date(duplicate.transactionDate).toISOString().slice(0, 10)}). Use a different reference.`);
      // allowed, but warned: computed before the payment so the balance it starts from excludes it
      const overdraft = await cashbookOverdraftWarning(resolvedBankId, Number(amount)).catch(() => null);
      const result = await CashbookService.createCashPayment({
        requestApproval: !canPost((req as any).user),
        bankId: resolvedBankId,
        transactionDate: parseDate(transactionDate),
        description,
        amount: Number(amount),
        reference,
        counterpartyType,
        glAccountId,
        customerId,
        vendorId,
        // VAT is charged on the invoice, not on the money that settles it: a customer or supplier receipt/payment carries none,
        // and an entry against an account carries VAT only when a VAT code is given
        vatCode: counterpartyType === 'CUSTOMER' || counterpartyType === 'SUPPLIER' ? 'EXEMPT' : (vatCode || 'EXEMPT'),
        projectCode: resolvedProjectCode,
        discount: discountCalc ? discountCalc.discountAmount : (discount ? parseFloat(discount) : undefined),
        createdById: userId
      });

      if (result.success && (result as any).pendingApproval) {
        await CashbookApprovalService.announce('entry', result.transaction.id, String(reference || description), (req as any).user).catch(() => undefined);
        return ResponseHelper.success(res, result.message, withWarnings(result, overdraft));
      }
      if (result.success) {
      return ResponseHelper.success(res, overdraft ? `Cash payment created successfully. ${overdraft.message}.` : 'Cash payment created successfully', withWarnings(result, overdraft));
      } else {
        return ResponseHelper.badRequest(res, result.message);
      }

    } catch (error: any) {
      console.error('Error in CashbookController.createPayment:', error);
      return ResponseHelper.error(res, 'Failed to create cash payment', error.message);
    }
  }

  /**
   * Split payment / receipt: ONE bank movement for the header total allocated across several lines.
   * POST /api/cashbook/splits  { bankId, type: RECEIPT|PAYMENT, transactionDate, reference, description, headerTotal, lines: [...] }
   */
  static async createSplit(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      if (!userId) return ResponseHelper.unauthorized(res, 'User not authenticated.');
      const { bankId, type, transactionDate, reference, description, headerTotal, lines } = req.body || {};
      const kind = String(type || '').toUpperCase();
      if (!['RECEIPT', 'PAYMENT'].includes(kind)) return ResponseHelper.badRequest(res, 'Choose whether the split is a receipt or a payment.');
      if (typeof transactionDate !== 'string' || !transactionDate.trim() || Number.isNaN(new Date(transactionDate).getTime())) return ResponseHelper.badRequest(res, 'A valid transaction date is required.');
      if (await isAfterToday(parseDate(transactionDate))) return ResponseHelper.badRequest(res, 'A cashbook entry cannot be dated after today.');
      const resolvedBankId = await CashbookController.resolveCashbookBankId(bankId);
      if (!resolvedBankId) return ResponseHelper.badRequest(res, 'Select the bank account.');
      if (!String(reference || '').trim()) return ResponseHelper.badRequest(res, 'Reference is required.');
      const { canPostLedger: canPost, CashbookApprovalService, findDuplicateReference } = await import('../services/CashbookApprovalService');
      const duplicate = await findDuplicateReference(reference, resolvedBankId);
      if (duplicate) return ResponseHelper.badRequest(res, `Reference "${String(reference).trim()}" is already used by another entry on this bank account (dated ${new Date(duplicate.transactionDate).toISOString().slice(0, 10)}). Use a different reference.`);
      const { CashbookSplitService } = await import('../services/CashbookSplitService');
      const result: any = await CashbookSplitService.create({
        userId, requestApproval: !canPost((req as any).user), bankId: resolvedBankId, type: kind as any,
        transactionDate: parseDate(transactionDate), reference: String(reference).trim(), description: String(description || ''), headerTotal, lines,
      });
      if (result.pendingApproval) await CashbookApprovalService.announce('entry', result.transaction.id, String(reference || description), (req as any).user).catch(() => undefined);
      return ResponseHelper.success(res, result.message, result);
    } catch (error: any) {
      if (error?.statusCode && error.statusCode < 500) return ResponseHelper.badRequest(res, error.message);
      console.error('Error in CashbookController.createSplit:', error);
      return ResponseHelper.error(res, 'Failed to save split entry', error.message);
    }
  }

  /**
   * Post Transaction to GL
   * POST /api/cashbook/transactions/:id/post
   */
  static async postTransaction(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      const { id } = req.params;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      const result = await CashbookService.postTransaction(id, userId);
      
      if (result.success) {
        return ResponseHelper.success(res, 'Transaction posted successfully', result);
      } else {
        return ResponseHelper.badRequest(res, result.message);
      }
      
    } catch (error: any) {
      console.error('Error in CashbookController.postTransaction:', error);
      return ResponseHelper.error(res, 'Failed to post transaction', error.message);
    }
  }
  
  /**
   * Create Batch
   * POST /api/cashbook/batches
   */
  static async createBatch(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      const { batchName, batchType = 'NORMAL' } = req.body;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      if (!batchName) {
        return ResponseHelper.badRequest(res, 'Batch name is required');
      }
      if (batchType !== 'NORMAL') {
        return ResponseHelper.badRequest(res, 'Only NORMAL batches can be created directly; RECURRING batches come from a schedule.');
      }
      
      const batchId = await CashbookService.createBatch(batchName, userId, batchType);
      
      return ResponseHelper.success(res, 'Batch created successfully', { batchId });
      
    } catch (error: any) {
      console.error('Error in CashbookController.createBatch:', error);
      return ResponseHelper.error(res, 'Failed to create batch', error.message);
    }
  }
  
  /**
   * Add Transaction to Batch
   * POST /api/cashbook/batches/:batchId/transactions/:transactionId
   */
  static async addTransactionToBatch(req: Request, res: Response) {
    try {
      const { batchId, transactionId } = req.params;
      
      await CashbookService.addTransactionToBatch(transactionId, batchId);
      
      return ResponseHelper.success(res, 'Transaction added to batch successfully');
      
    } catch (error: any) {
      console.error('Error in CashbookController.addTransactionToBatch:', error);
      return ResponseHelper.error(res, 'Failed to add transaction to batch', error.message);
    }
  }
  
  /**
   * Post Batch to GL
   * POST /api/cashbook/batches/:id/post
   */
  static async postBatch(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      const { id } = req.params;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      const { canPostLedger, CashbookApprovalService } = await import('../services/CashbookApprovalService');
      if (!canPostLedger((req as any).user)) {
        const batch = await CashbookApprovalService.requestBatchPost(id, (req as any).user);
        return ResponseHelper.success(res, 'Batch sent for approval. Nothing is posted until an approver approves it.', { batchId: id, status: batch.status, pendingApproval: true });
      }
      const result = await CashbookService.postBatch(id, userId);
      
      if (result.success) {
        return ResponseHelper.success(res, 'Batch posted successfully', result);
      } else {
        if (result.code === 'BANK_PERIOD_RECONCILED') return res.status(409).json({ success: false, message: result.message, code: result.code });
        return ResponseHelper.badRequest(res, result.message);
      }
      
    } catch (error: any) {
      console.error('Error in CashbookController.postBatch:', error);
      return ResponseHelper.error(res, 'Failed to post batch', error.message);
    }
  }
  
  /**
   * Get Cash Position
   * GET /api/cashbook/cash-position
   */
  static async getCashPosition(req: Request, res: Response) {
    try {
      const cashPosition = await CashbookService.getCashPosition();
      
      return ResponseHelper.success(res, 'Cash position retrieved successfully', cashPosition);

    } catch (error: any) {
      console.error('Error in CashbookController.getCashPosition:', error);
      return ResponseHelper.error(res, 'Failed to get cash position', error.message);
    }
  }

  /**
   * Get Cashbook Entries
   * GET /api/cashbook/entries
   */
  static async getCashbookEntries(req: Request, res: Response) {
    try {
      const {
        bankId,
        currencyId,
        transactionType,
        type,
        status,
        dateFrom,
        dateTo,
        startDate,
        endDate,
        search,
        projectCode,
        limit,
        offset,
        page,
      } = req.query;

      const filters: any = {};

      if (bankId) filters.bankId = bankId as string;
      if (currencyId) filters.currencyId = currencyId as string;
      if (transactionType || type) filters.transactionType = (transactionType || type) as string;
      if (status) filters.status = String(status).toUpperCase();
      // whole calendar days, inclusive at both ends (an entry stored at noon on the end date is still in range)
      const { toRangeBound } = await import('../utils/dateHelper');
      if (dateFrom || startDate) {
        const b = toRangeBound((dateFrom || startDate) as string, 'start');
        if (!b) return ResponseHelper.badRequest(res, 'The "from" date is not a valid date. Use YYYY-MM-DD.');
        filters.dateFrom = b;
      }
      if (dateTo || endDate) {
        const b = toRangeBound((dateTo || endDate) as string, 'end');
        if (!b) return ResponseHelper.badRequest(res, 'The "to" date is not a valid date. Use YYYY-MM-DD.');
        filters.dateTo = b;
      }
      if (filters.dateFrom && filters.dateTo && filters.dateFrom > filters.dateTo) return ResponseHelper.badRequest(res, 'The "from" date is after the "to" date.');
      if (status && !['PENDING', 'POSTED', 'VOIDED'].includes(String(status).toUpperCase())) return ResponseHelper.badRequest(res, 'Status must be PENDING, POSTED or VOIDED.');
      if (search) filters.search = String(search).slice(0, 160);
      if (projectCode) filters.projectCode = String(projectCode).slice(0, 32);
      const pageNumber = Math.max(1, Number.parseInt(String(page || '1'), 10) || 1);
      const pageLimit = Math.min(100, Math.max(1, Number.parseInt(String(limit || '9'), 10) || 9));
      filters.limit = pageLimit;
      filters.offset = offset != null ? Math.max(0, Number.parseInt(String(offset), 10) || 0) : (pageNumber - 1) * pageLimit;

      const result = await CashbookService.getCashbookEntriesPage(filters);

      return ResponseHelper.success(res, 'Cashbook entries retrieved successfully', {
        entries: result.entries,
        summary: result.summary || null,
        pagination: { page: pageNumber, limit: pageLimit, total: result.total, pages: Math.max(1, Math.ceil(result.total / pageLimit)) },
      });

    } catch (error: any) {
      console.error('Error in CashbookController.getCashbookEntries:', error);
      return ResponseHelper.error(res, 'Failed to get cashbook entries', error.message);
    }
  }

  /**
   * Get Transaction Details
   * GET /api/cashbook/transactions/:id
   */
  static async getTransaction(req: Request, res: Response) {
    try {
      const { id } = req.params;

      const transaction = await prisma.cashbookTransaction.findUnique({
        where: { id },
        include: {
          bank: {
            include: { currency: true }
          },
          journalEntry: {
            include: {
              journalEntryLines: {
                include: {
                  chartOfAccounts: true
                }
              }
            }
          },
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });
      
      if (!transaction) {
        return ResponseHelper.notFound(res, 'Transaction not found');
      }
      
      return ResponseHelper.success(res, 'Transaction retrieved successfully', transaction);

    } catch (error: any) {
      console.error('Error in CashbookController.getTransaction:', error);
      return ResponseHelper.error(res, 'Failed to get transaction', error.message);
    }
  }

  /**
   * Get Batch Details
   * GET /api/cashbook/batches/:id
   */
  static async getBatch(req: Request, res: Response) {
    try {
      const { id } = req.params;
      
      const batch = await prisma.cashbookBatch.findUnique({
        where: { id },
        include: {
          transactions: {
            include: {
              bank: {
                include: { currency: true }
              }
            }
          },
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        }
      });
      
      if (!batch) {
        return ResponseHelper.notFound(res, 'Batch not found');
      }
      
      return ResponseHelper.success(res, 'Batch retrieved successfully', batch);
      
    } catch (error: any) {
      console.error('Error in CashbookController.getBatch:', error);
      return ResponseHelper.error(res, 'Failed to get batch', error.message);
    }
  }
  
  /**
   * List Batches
   * GET /api/cashbook/batches
   */
  static async listBatches(req: Request, res: Response) {
    try {
      const { status, limit, offset, currencyId } = req.query;
      
      const where: any = {};
      if (status) where.status = status;
      if (currencyId) {
        where.transactions = { some: { bank: { currencyId: currencyId as string } } };
      }
      
      const batches = await prisma.cashbookBatch.findMany({
        where,
        include: {
          transactions: {
            select: {
              id: true,
              type: true,
              amount: true,
              status: true,
              receiptAttachmentUrl: true,
              receiptAttachmentPath: true,
              receiptAttachmentFileName: true,
              receiptAttachmentMimeType: true
            }
          },
          createdBy: {
            select: { firstName: true, lastName: true, email: true }
          }
        },
        orderBy: { createdAt: 'desc' },
        take: limit ? parseInt(limit as string) : 20,
        skip: offset ? parseInt(offset as string) : 0
      });
      
      return ResponseHelper.success(res, 'Batches retrieved successfully', batches);

    } catch (error: any) {
      console.error('Error in CashbookController.listBatches:', error);
      return ResponseHelper.error(res, 'Failed to list batches', error.message);
    }
  }

  /**
   * Void Transaction
   * POST /api/cashbook/transactions/:id/void
   */
  static async voidTransaction(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      if (!userId) return ResponseHelper.unauthorized(res, 'User not authenticated.');
      const reason = String(req.body?.reason || '').trim();
      if (!reason) return ResponseHelper.badRequest(res, 'Void reason is required');
      const { CashbookVoidService } = await import('../services/CashbookVoidService');
      const result = await CashbookVoidService.voidEntry({ entryId: req.params.id, reason, userId });
      return ResponseHelper.success(res, result.message, result);
    } catch (error: any) {
      const status = Number(error?.statusCode) || 500;
      if (status >= 400 && status < 500) return res.status(status).json({ success: false, message: error.message });
      console.error('Error in CashbookController.voidTransaction:', error);
      return ResponseHelper.error(res, 'Failed to void transaction', error.message);
    }
  }

  /**
   * Get Bank Accounts (dynamic from DB)
   * GET /api/cashbook/banks
   * Query: includeInactive=true to include inactive banks (e.g. for admin/settings).
   */
  static async getBanks(req: Request, res: Response) {
    try {
      const includeInactive = req.query.includeInactive === 'true';
      const where: { isActive?: boolean } = {};
      if (!includeInactive) {
        where.isActive = true;
      }
      const banks = await prisma.bank.findMany({
        where,
        include: {
          currency: true,
          glAccount: true,
          // an account with entries keeps its currency and ledger account
          _count: { select: { cashbookEntries: true } }
        },
        orderBy: { name: 'asc' }
      });

      return ResponseHelper.success(res, 'Banks retrieved successfully', banks);
    } catch (error: any) {
      console.error('Error in CashbookController.getBanks:', error);
      return ResponseHelper.error(res, 'Failed to get banks', error.message);
    }
  }

  /**
   * Get single bank by ID
   * GET /api/cashbook/banks/:id
   */
  static async getBankById(req: Request, res: Response) {
    try {
      const { id } = req.params;
      const bank = await prisma.bank.findUnique({
        where: { id },
        include: {
          currency: true,
          glAccount: true
        }
      });
      if (!bank) {
        return ResponseHelper.notFound(res, 'Bank account not found');
      }
      return ResponseHelper.success(res, 'Bank retrieved successfully', bank);
    } catch (error: any) {
      console.error('Error in CashbookController.getBankById:', error);
      return ResponseHelper.error(res, 'Failed to get bank', error.message);
    }
  }
  
  /**
   * Create Bank Account
   * POST /api/cashbook/banks
   */
  static async createBank(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      const {
        name,
        accountNumber,
        currencyId,
        glAccountId,
        bankCode,
        branchCode,
        swiftCode,
        isActive = true
      } = req.body;
      
      // Validate required fields
      if (!name || !accountNumber || !currencyId) {
        return ResponseHelper.badRequest(res, 'Missing required fields: name, accountNumber, currencyId');
      }

      const bank = await CashbookService.createBank({
        name,
        accountNumber,
        currencyId,
        glAccountId,
        bankCode,
        branchCode,
        swiftCode,
        isActive
      });
      
      await auditBank(req, 'CREATE', bank.id, null, bank);
      return ResponseHelper.success(res, 'Bank account created successfully', bank);
    } catch (error: any) {
      console.error('Error in CashbookController.createBank:', error);
      
      // Handle specific Prisma constraint errors
      if (error.message.includes('Unique constraint failed')) {
        if (error.message.includes('accountNumber')) {
          return ResponseHelper.badRequest(res, 'A bank account with this account number already exists.');
        }
      }
      
      // Handle validation errors from service
      if (error.message.includes('already associated') || 
          error.message.includes('already exists') ||
          error.message.includes('already linked') ||
          error.message.includes('not found')) {
        return ResponseHelper.badRequest(res, error.message);
      }

      return ResponseHelper.error(res, 'Failed to create bank account', error.message);
    }
  }

  /**
   * Update Bank Account
   * PUT /api/cashbook/banks/:id
   */
  static async updateBank(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      const { id } = req.params;
      const { name, accountNumber, currencyId, glAccountId, branchCode, swiftCode, isActive } = req.body;
      const before = await prisma.bank.findUnique({ where: { id }, include: { currency: true, glAccount: true } });

      const bank = await CashbookService.updateBank(id, {
        name,
        accountNumber,
        currencyId,
        glAccountId,
        branchCode,
        swiftCode,
        isActive
      });
      await auditBank(req, 'UPDATE', id, before, bank);
      return ResponseHelper.success(res, 'Bank account updated successfully', bank);
    } catch (error: any) {
      console.error('Error in CashbookController.updateBank:', error);
      if (error.statusCode === 409) return ResponseHelper.error(res, error.message, undefined, 409);
      if (error.message?.includes('not found')) {
        return ResponseHelper.notFound(res, error.message);
      }
      if (error.message?.includes('already exists') || error.message?.includes('already associated')) {
        return ResponseHelper.badRequest(res, error.message);
      }
      return ResponseHelper.error(res, 'Failed to update bank account', error.message);
    }
  }

  /**
   * Soft delete bank account (sets isActive: false)
   * DELETE /api/cashbook/banks/:id
   */
  static async deleteBank(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      const { id } = req.params;
      const before = await prisma.bank.findUnique({ where: { id }, include: { currency: true, glAccount: true } });
      const bank = await CashbookService.softDeleteBank(id);
      await auditBank(req, 'UPDATE', id, before, bank);
      return ResponseHelper.success(res, 'Bank account deactivated (soft delete) successfully', bank);
    } catch (error: any) {
      console.error('Error in CashbookController.deleteBank:', error);
      if (error.statusCode === 409) return ResponseHelper.error(res, error.message, undefined, 409);
      if (error.message?.includes('not found')) {
        return ResponseHelper.notFound(res, error.message);
      }
      return ResponseHelper.error(res, 'Failed to delete bank account', error.message);
    }
  }

  /**
   * Get Chart of Accounts for Cashbook
   * GET /api/cashbook/accounts
   */
  static async getAccounts(req: Request, res: Response) {
    try {
      const { type, availableForBank } = req.query;
      
      const where: any = { isActive: true };
      if (type) {
        where.accountType = type;
      }
      
      // If requesting accounts available for bank creation, exclude those already used
      if (availableForBank === 'true') {
        where.accountType = { in: ['Current Asset', 'Fixed Asset'] };
        // Each bank must have its own GL account — exclude GL accounts already linked to an active bank.
        const used = await prisma.bank.findMany({
          where: { isActive: true, glAccountId: { not: null } },
          select: { glAccountId: true }
        });
        where.id = { notIn: used.map((u) => u.glAccountId).filter(Boolean) };
      }
      
      const accounts = await prisma.chartOfAccounts.findMany({
        where,
        select: {
          id: true,
          accountNo: true,
          accountName: true,
          accountType: true,
          financialStatement: true
        },
        orderBy: { accountNo: 'asc' }
      });
      
      return ResponseHelper.success(res, 'Accounts retrieved successfully', accounts);

    } catch (error: any) {
      console.error('Error in CashbookController.getAccounts:', error);
      return ResponseHelper.error(res, 'Failed to get accounts', error.message);
    }
  }
}
