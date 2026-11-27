// @ts-nocheck
import { ProjectService } from './ProjectService';
import { PrismaClient, Decimal } from '@prisma/client';
import { prisma } from '../utils/database';
import { createJournalEntryWithAuditSequence } from './AuditTrailSequenceService';
import CashbookService from './CashbookService';
import { remoteUploadService } from './RemoteUploadService';
import { configuredChartOfAccountsNumber, COA_KEYS } from '../config/chartOfAccountsMapping';
import { parseAndValidate, TEMPLATE_COLUMNS } from './CashbookBatchValidator';
import AuditService from './AuditService';

export interface CSVTransaction {
  bankName: string;
  bankId?: string; // Resolved during validation
  transactionDate: string;
  description: string;
  amount: number;
  reference: string;
  counterpartyType: 'CUSTOMER' | 'SUPPLIER' | 'GL';
  customerName?: string;
  customerId?: string; // Resolved during validation
  vendorName?: string;
  vendorId?: string; // Resolved during validation
  glAccountNo?: string;
  glAccountId?: string; // Resolved during validation
  vatCode?: string;
  projectCode?: string;
  discount?: number;
}

export interface BatchImportResult {
  batchId: string;
  totalTransactions: number;
  validTransactions: number;
  invalidTransactions: number;
  errors: string[];
  fileUrl: string;
}

export class CashbookBatchImportService {
  
  /**
   * Import CSV file and create batch
   * POST /api/cashbook/batches/import
   */
  static async importCSV(file: Buffer, fileName: string, userId: string, opts: { dryRun?: boolean; defaultBank?: string; source?: string } = {}): Promise<BatchImportResult & { dryRun?: boolean }> {
    // The whole file is parsed and validated before anything is written; one problem and nothing is created.
    const rows = await parseAndValidate(file, fileName, userId, { defaultBank: opts.defaultBank });
    const total = rows.reduce((sum, r) => sum + r.amount, 0);
    if (opts.dryRun) {
      // the checked rows (first 50) and the signed totals, so the maker can review exactly what an import would create
      const preview = rows.slice(0, 50).map((r: any) => ({ row: r.row, date: r.transactionDate, type: r.transactionType || (r.amount < 0 ? 'PAYMENT' : 'RECEIPT'), account: r.glAccountNo || r.customerName || r.vendorName || '', reference: r.reference, description: r.description, amount: r.amount }));
      return { batchId: '', totalTransactions: rows.length, validTransactions: rows.length, invalidTransactions: 0, errors: [], fileUrl: '', dryRun: true, preview, totalAmount: Number(total.toFixed(2)) } as any;
    }

    // Archive the file only after it is known to be valid.
    let fileUrl: string | null = null;
    try {
      // The archive copy is best effort: never hold the import for more than a few seconds waiting on file storage.
      const uploadResult: any = await Promise.race([
        remoteUploadService.uploadSingleFile({ buffer: file, originalname: fileName, mimetype: /\.xlsx?$/i.test(fileName) ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv' }, 'cashbook-imports'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('file archive timed out')), 8000))
      ]);
      fileUrl = uploadResult.downloadURL;
    } catch (uploadError: any) {
      console.warn(`Cashbook import file archive unavailable: ${uploadError?.message || 'upload failed'}`);
    }

    // Batch ID the maker can quote: BATCH-YYYYMMDD-NNN. NNN continues after the highest number already used that day,
    // including batches since deleted (their name stays in the audit log), so an ID is never issued twice.
    const dayStr = new Date().toISOString().split('T')[0].replace(/-/g, '');
    const dayPrefix = `BATCH-${dayStr}-`;
    const usedNames: string[] = (await prisma.cashbookBatch.findMany({ where: { name: { startsWith: dayPrefix } }, select: { name: true } })).map((b: any) => String(b.name));
    const deletedLogs = await prisma.auditLog.findMany({ where: { entityType: 'CashbookBatch', action: 'DELETE', createdAt: { gte: new Date(`${new Date().toISOString().split('T')[0]}T00:00:00.000Z`) } }, select: { oldValues: true } });
    for (const log of deletedLogs) { const n = (log.oldValues as any)?.name; if (typeof n === 'string' && n.startsWith(dayPrefix)) usedNames.push(n); }
    const highest = usedNames.reduce((max, n) => Math.max(max, parseInt(n.slice(dayPrefix.length), 10) || 0), 0);
    const batchNo = `${dayPrefix}${String(highest + 1).padStart(3, '0')}`;
    const batch = await prisma.$transaction(async (tx) => {
      const createdBatch = await tx.cashbookBatch.create({ data: {
        name: batchNo,
        // Rows typed into the cashbook grid reach this endpoint as a generated batch-cashbook-<timestamp>.csv; only a file the
        // user actually uploaded is described as imported.
        description: (opts.source === 'grid' || /^batch-cashbook-\d+\.csv$/i.test(fileName)) ? 'Entered in the cashbook grid' : `Imported from ${fileName}`,
        status: 'DRAFT',
        totalAmount: new Decimal(total.toFixed(2)),
        createdById: userId,
        importFileUrl: fileUrl
      } });
      // Bulk insert in chunks: one statement per chunk keeps a 10,000-row file well inside the transaction time limit.
      const CHUNK = 500;
      for (let i = 0; i < rows.length; i += CHUNK) {
        await tx.cashbookEntry.createMany({
          data: rows.slice(i, i + CHUNK).map((r: any) => ({
            bankId: r.bankId!,
            transactionDate: new Date(`${r.transactionDate}T12:00:00.000Z`),
            type: r.type!,
            amount: new Decimal(r.amount.toFixed(2)),
            reference: r.reference,
            description: r.description,
            status: 'PENDING' as const,
            counterpartyType: r.counterpartyType as any,
            glAccountId: r.glAccountId,
            customerId: r.customerId,
            vendorId: r.vendorId,
            projectCode: r.projectCode,
            vatCode: r.counterpartyType === 'GL' ? (r.vatCode ? r.vatCode.toUpperCase() : 'EXEMPT') : 'EXEMPT',
            entryTypeId: r.entryTypeId,
            batchId: createdBatch.id,
            createdById: userId
          }))
        });
      }
      return createdBatch;
    }, { maxWait: 10000, timeout: 120000 });

    // the maker's act is on the record: who prepared which batch, from which file, with what total
    await AuditService.log({ userId, action: 'CREATE', entityType: 'CashbookBatch', entityId: batch.id, newValues: { name: (batch as any).name, status: (batch as any).status || 'DRAFT', entries: rows.length, totalAmount: String((batch as any).totalAmount ?? ''), sourceFile: fileName } }).catch(() => undefined);
    return { batchId: batch.id, batchName: batchNo, totalTransactions: rows.length, validTransactions: rows.length, invalidTransactions: 0, errors: [], fileUrl: fileUrl || '' } as any;
  }

  /**
   * Generate CSV template with actual data from database
   */
  static async generateTemplate(): Promise<string> {
    // A template must stay valid CSV. Reference lists and instructions belong in
    // the UI/help text, never after the CSV rows where an importer will parse them.
    return TEMPLATE_COLUMNS.join(',');
  }
  
  /**
   * Post batch to GL (SRD-compliant batch posting)
   */
  static async postBatch(batchId: string, userId: string): Promise<any> {
    const result = await CashbookService.postBatch(batchId, userId);
    if (!result.success) throw Object.assign(new Error(result.message), result.code ? { statusCode: 409, code: result.code } : {});
    return { batchId, totalTransactions: result.postedTransactions, status: 'POSTED' };
  }
  
  /**
   * Create journal entry for transaction
   */
  private static async createJournalEntry(transaction: any, userId: string): Promise<any> {
    const referenceNumber = `CB-${transaction.id.substring(transaction.id.length - 8).toUpperCase()}`;
    
    // Fetch bank details
    const bank = await prisma.bank.findUnique({
      where: { id: transaction.bankId },
      include: { currency: true }
    });
    
    if (!bank) {
      throw new Error('Bank account not found');
    }
    
    const journalEntry = await createJournalEntryWithAuditSequence({
      transactionDate: transaction.transactionDate,
      referenceNumber,
      description: `Cashbook ${transaction.type}: ${transaction.description}`,
      totalAmount: transaction.amount,
      currencyId: bank.currency.id,
      status: 'POSTED',
      createdById: userId,
    });
    
    // Create journal entry lines for double-entry accounting
    if (transaction.type === 'RECEIPT') {
      // Receipt: Dr. Bank, Cr. Customer/GL Account
      
      // 1. Debit Bank Account
      await prisma.journalEntryLine.create({
        data: {
          journalEntryId: journalEntry.id,
          chartOfAccountId: bank.glAccountId,
          debitAmount: transaction.amount,
          creditAmount: new Decimal(0),
          description: `Bank receipt: ${transaction.description}`
        }
      });
      
      // 2. Credit Customer/GL Account
      let contraAccountId: string;
      if (transaction.counterpartyType === 'CUSTOMER' && transaction.customerId) {
        // Use Accounts Receivable account for customer receipts
        const arAccount = await prisma.chartOfAccounts.findFirst({
          where: { 
            accountNo: configuredChartOfAccountsNumber(COA_KEYS.ACCOUNTS_RECEIVABLE, '1200'), // Accounts Receivable
            isActive: true 
          }
        });
        if (!arAccount) {
          throw new Error('Accounts Receivable account not found. Please create account code 1200.');
        }
        contraAccountId = arAccount.id;
      } else if (transaction.counterpartyType === 'GL' && transaction.glAccountId) {
        contraAccountId = transaction.glAccountId;
      } else {
        throw new Error('Invalid counterparty for receipt');
      }
      
      await prisma.journalEntryLine.create({
        data: {
          journalEntryId: journalEntry.id,
          chartOfAccountId: contraAccountId,
          debitAmount: new Decimal(0),
          creditAmount: transaction.amount,
          description: `Receipt from: ${transaction.description}`
        }
      });
      
    } else if (transaction.type === 'PAYMENT') {
      // Payment: Dr. Supplier/GL Account, Cr. Bank
      
      // 1. Debit Supplier/GL Account
      let contraAccountId: string;
      if (transaction.counterpartyType === 'SUPPLIER' && transaction.vendorId) {
        // Use Accounts Payable account for vendor payments
        const apAccount = await prisma.chartOfAccounts.findFirst({
          where: { 
            accountNo: configuredChartOfAccountsNumber(COA_KEYS.ACCOUNTS_PAYABLE, '2000'), // Accounts Payable
            isActive: true 
          }
        });
        if (!apAccount) {
          throw new Error('Accounts Payable account not found. Please create account code 2000.');
        }
        contraAccountId = apAccount.id;
      } else if (transaction.counterpartyType === 'GL' && transaction.glAccountId) {
        contraAccountId = transaction.glAccountId;
      } else {
        throw new Error('Invalid counterparty for payment');
      }
      
      await prisma.journalEntryLine.create({
        data: {
          journalEntryId: journalEntry.id,
          chartOfAccountId: contraAccountId,
          debitAmount: transaction.amount,
          creditAmount: new Decimal(0),
          description: `Payment to: ${transaction.description}`
        }
      });
      
      // 2. Credit Bank Account
      await prisma.journalEntryLine.create({
        data: {
          journalEntryId: journalEntry.id,
          chartOfAccountId: bank.glAccountId,
          debitAmount: new Decimal(0),
          creditAmount: transaction.amount,
          description: `Bank payment: ${transaction.description}`
        }
      });
    }
    
    return journalEntry;
  }
  
  /**
   * Get batch details with transactions
   */
  static async getBatchDetails(batchId: string): Promise<any> {
    const batch = await prisma.cashbookBatch.findUnique({
      where: { id: batchId },
      include: {
        transactions: {
          include: {
            bank: { include: { currency: true, glAccount: true } },
            customer: true,
            vendor: true,
            glAccount: true
          }
        },
        createdBy: { select: { id: true, email: true, firstName: true, lastName: true } }
      }
    });
    
    if (!batch) {
      throw new Error('Batch not found');
    }
    
    return batch;
  }
  
  /**
   * List all batches with pagination and filtering
   */
  static async listBatches(
    page: number = 1,
    limit: number = 10,
    status?: string,
    userId?: string,
    currencyId?: string,
    seeAll: boolean = false
  ): Promise<{
    batches: any[];
    totalCount: number;
    totalPages: number;
    currentPage: number;
  }> {
    try {
      const skip = (page - 1) * limit;
      
      const whereClause: any = {};
      if (status) {
        whereClause.status = status;
      }
      if (userId && !seeAll) {
        whereClause.createdById = userId;
      }
      if (currencyId) {
        whereClause.transactions = { some: { bank: { currencyId } } };
      }
      
      const [batches, totalCount] = await Promise.all([
        prisma.cashbookBatch.findMany({
          where: whereClause,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            transactions: {
              select: {
                id: true,
                type: true,
                amount: true,
                description: true,
                status: true,
                receiptAttachmentUrl: true,
                receiptAttachmentPath: true,
                receiptAttachmentFileName: true,
                receiptAttachmentMimeType: true
              }
            },
            createdBy: {
              select: {
                id: true,
                email: true,
                firstName: true,
                lastName: true
              }
            }
          }
        }),
        prisma.cashbookBatch.count({ where: whereClause })
      ]);
      
      const totalPages = Math.ceil(totalCount / limit);
      
      return {
        batches,
        totalCount,
        totalPages,
        currentPage: page
      };
      
    } catch (error: any) {
      console.error('❌ Error listing batches:', error.message);
      throw new Error(`Failed to list batches: ${error.message}`);
    }
  }
  
  /**
   * Update a draft batch: name/description and, optionally, each line's amount, description, reference and GL account.
   * Same rules as the import: positive amounts with at most two decimals, description and reference present
   * (reference at most 80 characters, not repeated on the same bank, not used by a live entry), GL lines on an active
   * non-bank account. Only the maker, or someone who can post the ledger, may edit; never once posted or sent for approval.
   * Every change is written to the audit log with the old and new values.
   */
  static async updateBatch(
    batchId: string,
    updateData: {
      name?: string;
      description?: string;
      lines?: Array<{ id: string; amount?: any; description?: string; reference?: string; glAccountId?: string }>;
      addLines?: Array<{ amount?: any; description?: string; reference?: string; glAccountId?: string }>;
    },
    userId: string,
    user?: any
  ): Promise<any> {
    const fail = (message: string, statusCode = 400, errors?: string[]): never => { throw Object.assign(new Error(message), { statusCode, errors }); };
    const { canPostLedger, findDuplicateReference } = await import('./CashbookApprovalService');
    const existingBatch: any = await prisma.cashbookBatch.findUnique({ where: { id: batchId }, include: { transactions: true } });
    if (!existingBatch) fail('Batch not found.', 404);
    if (existingBatch.createdById !== userId && !canPostLedger(user)) fail('Only the person who prepared this batch, or a finance manager, can edit it.', 403);
    if (existingBatch.status !== 'DRAFT') fail(`Only a draft batch can be edited; this one is ${String(existingBatch.status).toLowerCase()}.`, 409);
    if (existingBatch.approvalRequestedAt) fail('This batch has been sent for approval and is locked. Ask the approver to return it before editing.', 409);

    const errors: string[] = [];
    const data: any = {};
    if (updateData.name !== undefined) {
      const name = String(updateData.name).trim();
      if (!name) errors.push('Batch name is required.');
      else if (name.length > 191) errors.push('Batch name must be 191 characters or fewer.');
      else data.name = name;
    }
    if (updateData.description !== undefined) {
      const description = String(updateData.description ?? '').trim();
      if (description.length > 1000) errors.push('Batch description must be 1000 characters or fewer.');
      else data.description = description;
    }

    const byId = new Map<string, any>(existingBatch.transactions.map((t: any) => [t.id, t]));
    const lineChanges: Array<{ id: string; old: any; next: any; data: any }> = [];
    const lines = Array.isArray(updateData.lines) ? updateData.lines : [];
    const bankGl = new Set((await prisma.bank.findMany({ where: { glAccountId: { not: null } }, select: { glAccountId: true } })).map((b: any) => b.glAccountId));
    for (const [i, l] of lines.entries()) {
      const row = `Line ${i + 1}`;
      const t = byId.get(String(l?.id));
      if (!t) { errors.push(`${row}: this entry is not part of the batch.`); continue; }
      if (t.status !== 'PENDING') { errors.push(`${row}: entry is ${String(t.status).toLowerCase()} and cannot be edited.`); continue; }
      const patch: any = {};
      if (l.amount !== undefined) {
        const raw = String(l.amount).trim();
        if (!/^\d+(\.\d+)?$/.test(raw)) errors.push(`${row}: amount "${raw}" is not a valid positive number. Use digits and a decimal point, for example 1250.50.`);
        else if (Number(raw) <= 0) errors.push(`${row}: amount must be greater than zero.`);
        else if (Math.abs(Number(raw) * 100 - Math.round(Number(raw) * 100)) > 1e-6) errors.push(`${row}: amount ${raw} has more than two decimal places.`);
        else if (Number(raw) >= 1e15) errors.push(`${row}: amount is too large.`);
        else patch.amount = new Decimal((Math.round(Number(raw) * 100) / 100).toFixed(2));
      }
      if (l.description !== undefined) {
        const d = String(l.description).trim();
        if (!d) errors.push(`${row}: description is required.`); else patch.description = d;
      }
      if (l.reference !== undefined) {
        const r = String(l.reference).trim();
        if (!r) errors.push(`${row}: reference is required.`);
        else if (r.length > 80) errors.push(`${row}: reference is ${r.length} characters; the limit is 80.`);
        else patch.reference = r;
      }
      if (l.glAccountId !== undefined && l.glAccountId !== t.glAccountId) {
        if (t.counterpartyType !== 'GL') errors.push(`${row}: only lines posted straight to a GL account can change the GL account.`);
        else {
          const a: any = await prisma.chartOfAccounts.findUnique({ where: { id: String(l.glAccountId) }, select: { id: true, accountNo: true, accountName: true, isActive: true } });
          if (!a) errors.push(`${row}: GL account does not exist.`);
          else if (!a.isActive) errors.push(`${row}: GL account ${a.accountNo} ${a.accountName} is inactive.`);
          else if (bankGl.has(a.id)) errors.push(`${row}: ${a.accountNo} ${a.accountName} is a bank account; move money between banks with a cashbook transfer.`);
          else patch.glAccountId = a.id;
        }
      }
      if (Object.keys(patch).length) lineChanges.push({ id: t.id, old: t, next: { ...t, ...patch }, data: patch });
    }

    // new rows: a further row for a saved draft takes the bank, type, date and entry type of the batch's first row
    const newRows: any[] = [];
    const addLines = Array.isArray(updateData.addLines) ? updateData.addLines : [];
    if (addLines.length) {
      const tpl: any = existingBatch.transactions[0];
      if (!tpl) errors.push('This batch has no rows to copy the bank and date from; import a file instead.');
      for (const [i, l] of addLines.entries()) {
        if (!tpl) break;
        const row = `New line ${i + 1}`;
        const raw = String(l?.amount ?? '').trim();
        let amount: Decimal | null = null;
        if (!/^\d+(\.\d+)?$/.test(raw)) errors.push(`${row}: amount "${raw}" is not a valid positive number. Use digits and a decimal point, for example 1250.50.`);
        else if (Number(raw) <= 0) errors.push(`${row}: amount must be greater than zero.`);
        else if (Math.abs(Number(raw) * 100 - Math.round(Number(raw) * 100)) > 1e-6) errors.push(`${row}: amount ${raw} has more than two decimal places.`);
        else if (Number(raw) >= 1e15) errors.push(`${row}: amount is too large.`);
        else amount = new Decimal((Math.round(Number(raw) * 100) / 100).toFixed(2));
        const description = String(l?.description ?? '').trim();
        if (!description) errors.push(`${row}: description is required.`);
        const reference = String(l?.reference ?? '').trim();
        if (!reference) errors.push(`${row}: reference is required.`);
        else if (reference.length > 80) errors.push(`${row}: reference is ${reference.length} characters; the limit is 80.`);
        const a: any = l?.glAccountId ? await prisma.chartOfAccounts.findUnique({ where: { id: String(l.glAccountId) }, select: { id: true, accountNo: true, accountName: true, isActive: true } }) : null;
        if (!a) errors.push(`${row}: choose an existing GL account.`);
        else if (!a.isActive) errors.push(`${row}: GL account ${a.accountNo} ${a.accountName} is inactive.`);
        else if (bankGl.has(a.id)) errors.push(`${row}: ${a.accountNo} ${a.accountName} is a bank account; move money between banks with a cashbook transfer.`);
        if (amount && description && reference && a && a.isActive && !bankGl.has(a.id)) {
          newRows.push({ bankId: tpl.bankId, transactionDate: tpl.transactionDate, type: tpl.type, amount, reference, description, status: 'PENDING', counterpartyType: 'GL', glAccountId: a.id, projectCode: tpl.projectCode ?? null, vatCode: 'EXEMPT', entryTypeId: tpl.entryTypeId ?? null, batchId, createdById: userId });
        }
      }
      if (newRows.length) {
        const finalRows = [...existingBatch.transactions.map((t: any) => lineChanges.find((c) => c.id === t.id)?.next || t), ...newRows];
        const seenNew = new Map<string, number>();
        for (const t of finalRows) {
          const key = `${t.bankId}|${String(t.reference || '').trim().toLowerCase()}`;
          seenNew.set(key, (seenNew.get(key) || 0) + 1);
        }
        for (const r of newRows) if ((seenNew.get(`${r.bankId}|${r.reference.toLowerCase()}`) || 0) > 1) errors.push(`Reference "${r.reference}" is repeated in this batch for the same bank account.`);
        const batchIds = existingBatch.transactions.map((t: any) => t.id);
        for (const r of newRows) {
          const dup: any = await findDuplicateReference(r.reference, r.bankId, batchIds);
          if (dup) errors.push(`Reference "${r.reference}" is already used by an entry on this bank account dated ${new Date(dup.transactionDate).toISOString().slice(0, 10)}.`);
        }
      }
    }

    // references: unique per bank inside the batch, and not already used by a live entry elsewhere
    if (lineChanges.length) {
      const finalRows = existingBatch.transactions.map((t: any) => lineChanges.find((c) => c.id === t.id)?.next || t);
      const seen = new Map<string, string>();
      for (const t of finalRows) {
        const key = `${t.bankId}|${String(t.reference || '').trim().toLowerCase()}`;
        if (t.reference && seen.has(key)) errors.push(`Reference "${t.reference}" is repeated in this batch for the same bank account.`);
        else seen.set(key, t.id);
      }
      const batchIds = existingBatch.transactions.map((t: any) => t.id);
      for (const c of lineChanges) {
        if (c.data.reference === undefined || String(c.data.reference).toLowerCase() === String(c.old.reference || '').toLowerCase()) continue;
        const dup: any = await findDuplicateReference(c.data.reference, c.old.bankId, batchIds);
        if (dup) errors.push(`Reference "${c.data.reference}" is already used by an entry on this bank account dated ${new Date(dup.transactionDate).toISOString().slice(0, 10)}.`);
      }
    }
    if (errors.length) fail(errors.length === 1 ? errors[0] : `${errors.length} problems: ${errors.join(' ')}`, 400, errors);

    if (!lineChanges.length && !newRows.length && !Object.keys(data).length) return this.getBatchDetails(batchId);

    const updatedBatch = await prisma.$transaction(async (tx) => {
      const fresh: any = await tx.cashbookBatch.findUnique({ where: { id: batchId }, select: { status: true, approvalRequestedAt: true } });
      if (!fresh || fresh.status !== 'DRAFT' || fresh.approvalRequestedAt) throw Object.assign(new Error('This batch changed while you were editing; reload it and try again.'), { statusCode: 409 });
      for (const c of lineChanges) await tx.cashbookEntry.update({ where: { id: c.id }, data: c.data });
      if (newRows.length) await tx.cashbookEntry.createMany({ data: newRows });
      if (lineChanges.length || newRows.length) {
        const all = await tx.cashbookEntry.findMany({ where: { batchId }, select: { amount: true } });
        data.totalAmount = new Decimal(all.reduce((sum: number, e: any) => sum + Number(e.amount), 0).toFixed(2));
      }
      return tx.cashbookBatch.update({
        where: { id: batchId },
        data,
        include: { transactions: { include: { bank: { include: { currency: true } }, customer: true, vendor: true, glAccount: true } }, createdBy: { select: { id: true, email: true, firstName: true, lastName: true } } }
      });
    }, { maxWait: 10000, timeout: 60000 });

    const pick = (t: any) => ({ amount: t.amount === undefined ? undefined : Number(t.amount).toFixed(2), description: t.description, reference: t.reference, glAccountId: t.glAccountId });
    const diff = (o: any, n: any) => { const oo: any = {}, nn: any = {}; for (const k of Object.keys(n)) if (n[k] !== undefined && String(o[k] ?? '') !== String(n[k] ?? '')) { oo[k] = o[k] ?? null; nn[k] = n[k]; } return { oo, nn }; };
    const oldLines: any = {}, newLines: any = {};
    for (const c of lineChanges) {
      const { oo, nn } = diff(pick(c.old), pick({ ...c.old, ...c.data }));
      if (!Object.keys(nn).length) continue;
      oldLines[c.old.reference || c.id] = oo; newLines[c.old.reference || c.id] = nn;
      await AuditService.log({ userId, action: 'UPDATE', entityType: 'CashbookEntry', entityId: c.id, oldValues: { ...oo, batchId }, newValues: { ...nn, batchId } }).catch(() => undefined);
    }
    for (const r of newRows) await AuditService.log({ userId, action: 'CREATE', entityType: 'CashbookEntry', entityId: batchId, newValues: { batchId, reference: r.reference, amount: Number(r.amount).toFixed(2), description: r.description, glAccountId: r.glAccountId, addedToDraftBatch: true } }).catch(() => undefined);
    await AuditService.log({
      userId, action: 'UPDATE', entityType: 'CashbookBatch', entityId: batchId,
      oldValues: { name: existingBatch.name, description: existingBatch.description, status: existingBatch.status, totalAmount: Number(existingBatch.totalAmount).toFixed(2), lines: Object.keys(oldLines).length ? oldLines : undefined },
      newValues: { name: updatedBatch.name, description: updatedBatch.description, status: updatedBatch.status, totalAmount: Number(updatedBatch.totalAmount).toFixed(2), lines: Object.keys(newLines).length ? newLines : undefined }
    }).catch(() => undefined);
    return updatedBatch;
  }

  /**
   * Delete batch (only if not posted)
   */
  static async deleteBatch(batchId: string, userId: string, reason?: string, user?: any): Promise<any> {
    const fail = (message: string, status = 400): never => { const e: any = new Error(message); e.status = status; throw e; };
    const existingBatch = await prisma.cashbookBatch.findUnique({
      where: { id: batchId },
      include: { transactions: true }
    });
    if (!existingBatch) fail('Batch not found', 404);
    const batch: any = existingBatch;
    const { canPostLedger } = await import('./CashbookApprovalService');
    if (batch.createdById !== userId && !(user && canPostLedger(user))) fail('Only the person who prepared this batch, or a finance manager, can delete it.', 403);
    if (batch.status !== 'DRAFT') fail('Only an unposted draft batch can be deleted.', 409);
    if (batch.transactions.some((t: any) => t.status !== 'PENDING' || t.journalEntryId)) fail('This batch has posted entries and cannot be deleted.', 409);
    const why = (reason || '').trim();
    if (!why) fail('Enter the reason for deleting this batch.', 422);
    if (why.length > 500) fail('The reason must be 500 characters or fewer.', 422);
    // the audit row is written first so the deletion stays traceable even though the draft rows are removed
    await AuditService.log({
      userId, action: 'DELETE', entityType: 'CashbookBatch', entityId: batchId,
      oldValues: { name: batch.name, status: batch.status, totalAmount: String(batch.totalAmount ?? ''), entries: batch.transactions.map((t: any) => ({ reference: t.reference, amount: String(t.amount) })) },
      newValues: { deleted: true, reason: why },
    });
    await prisma.$transaction([
      prisma.cashbookEntry.deleteMany({ where: { batchId } }),
      prisma.cashbookBatch.delete({ where: { id: batchId } }),
    ]);
    return { success: true, message: 'Batch deleted successfully' };
  }

  /**
   * Export batch to CSV format
   */
  static async exportBatch(batchId: string, userId: string, allowAny = false): Promise<{ success: boolean; data?: any; message: string }> {
    try {
      const batch: any = await prisma.cashbookBatch.findUnique({
        where: { id: batchId },
        include: {
          transactions: {
            include: { bank: { include: { currency: true } }, customer: true, vendor: true, glAccount: true },
            orderBy: { createdAt: 'asc' }
          }
        }
      });
      if (!batch) return { success: false, message: 'Batch not found' };
      if (!allowAny && batch.createdById !== userId) {
        return { success: false, message: 'You can only export batches you created' };
      }

      // Same readable layout the import accepts, so an export can be re-imported as a backup or transfer file.
      const headers = ['bankName', 'transactionDate', 'description', 'amount', 'reference', 'counterpartyType', 'customerName', 'vendorName', 'glAccountNo', 'vatCode', 'projectCode', 'discount', 'transactionType', 'currency', 'entryType'];
      const rows = batch.transactions.map((t: any) => ({
        bankName: t.bank?.name || '',
        transactionDate: t.transactionDate.toISOString().split('T')[0],
        description: t.description || '',
        amount: Number(t.amount).toFixed(2),
        reference: t.reference || '',
        counterpartyType: t.counterpartyType,
        customerName: t.customer?.name || '',
        vendorName: t.vendor?.name || '',
        glAccountNo: t.glAccount?.accountNo || '',
        vatCode: t.vatCode || '',
        projectCode: t.projectCode || '',
        discount: t.discount ? Number(t.discount).toFixed(2) : '',
        transactionType: t.type,
        currency: t.bank?.currency?.code || '',
        entryType: ''
      }));
      const cell = (v: any) => {
        const x = String(v ?? '');
        return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x;
      };
      const csvContent = [headers.join(','), ...rows.map((r: any) => headers.map(h => cell(r[h])).join(','))].join('\n');
      const fileName = `${batch.name}-export.csv`;

      await AuditService.log({
        userId, action: 'EXPORT', entityType: 'CashbookBatch', entityId: batch.id,
        newValues: { name: batch.name, status: batch.status, entries: rows.length, fileName }
      }).catch(() => undefined);

      return {
        success: true,
        data: {
          batchId: batch.id,
          batchName: batch.name,
          totalTransactions: rows.length,
          headers,
          rows,
          fileName,
          exportedAt: new Date().toISOString(),
          csvContent
        },
        message: 'Batch exported successfully'
      };
    } catch (error: any) {
      console.error('Error exporting batch:', error.message);
      return { success: false, message: `Failed to export batch: ${error.message}` };
    }
  }

  /**
   * Export all batches for a user
   */
  static async exportAllBatches(userId: string): Promise<{ success: boolean; data?: any; message: string }> {
    try {
      
      // Get all batches for the user
      const batches = await prisma.cashbookBatch.findMany({
        where: { createdById: userId },
        include: {
          transactions: {
            include: {
              bank: true,
              customer: true,
              vendor: true,
              glAccount: true
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      });

      if (batches.length === 0) {
        return { success: false, message: 'No batches found to export' };
      }

      // Combine all transactions from all batches
      const allTransactions = batches.flatMap(batch => 
        batch.transactions.map(transaction => ({
          batchId: batch.id,
          batchName: batch.name,
          batchStatus: batch.status,
          batchCreatedAt: batch.createdAt.toISOString(),
          bankId: transaction.bankId,
          transactionDate: transaction.transactionDate.toISOString().split('T')[0],
          description: transaction.description || '',
          amount: transaction.amount.toString(),
          reference: transaction.reference || '',
          counterpartyType: transaction.counterpartyType,
          customerId: transaction.customerId || '',
          vendorId: transaction.vendorId || '',
          glAccountId: transaction.glAccountId || '',
          vatCode: transaction.vatCode || '',
          projectCode: transaction.projectCode || '',
          discount: transaction.discount?.toString() || '0',
          status: transaction.status,
          type: transaction.type
        }))
      );

      // Create CSV content
      const headers = [
        'batchId',
        'batchName',
        'batchStatus',
        'batchCreatedAt',
        'bankId',
        'transactionDate', 
        'description',
        'amount',
        'reference',
        'counterpartyType',
        'customerId',
        'vendorId',
        'glAccountId',
        'vatCode',
        'projectCode',
        'discount',
        'status',
        'type'
      ];

      const csvContent = [
        headers.join(','),
        ...allTransactions.map(row => 
          headers.map(header => {
            const value = row[header] || '';
            // Escape commas and quotes in CSV
            return typeof value === 'string' && (value.includes(',') || value.includes('"')) 
              ? `"${value.replace(/"/g, '""')}"` 
              : value;
          }).join(',')
        )
      ].join('\n');

      // Upload to remote server
      const fileName = `all-batches-export-${userId}-${Date.now()}.csv`;
      const csvBuffer = Buffer.from(csvContent, 'utf-8');
      
      const uploadResult = await remoteUploadService.uploadSingleFile(
        {
          buffer: csvBuffer,
          originalname: fileName,
          mimetype: 'text/csv',
        },
        'cashbook-imports' // Use same type as imports
      );
      const downloadUrl = uploadResult.downloadURL;

      console.log(`✅ All batches exported for user: ${userId}`);
      return {
        success: true,
        data: {
          totalBatches: batches.length,
          totalTransactions: allTransactions.length,
          exportUrl: downloadUrl,
          fileName: fileName,
          exportedAt: new Date().toISOString(),
          csvContent: csvContent // Include for immediate download
        },
        message: 'All batches exported successfully'
      };

    } catch (error: any) {
      console.error('❌ Error exporting all batches:', error.message);
      return { success: false, message: `Failed to export batches: ${error.message}` };
    }
  }
}
