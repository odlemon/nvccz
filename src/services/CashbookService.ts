// @ts-nocheck
// Comprehensive Cashbook Service
// Implements Sage Pastel-style cashbook functionality with two-stage processing

import { PrismaClient, Decimal } from '@prisma/client';
import { prisma } from '../utils/database';
import ControlAccountIntegrationService from './ControlAccountIntegrationService';
import VATService from './VATService';
import { assignNextAuditIdAndCreateJournal, createJournalEntryWithAuditSequence } from './AuditTrailSequenceService';
import PeriodLockService from './PeriodLockService';
import { vatInputAccount as resolveVatInput, vatOutputAccount as resolveVatOutput } from '../utils/vatAccounts';
import { configuredChartOfAccountsNumber, COA_KEYS, reportingBucketAccountNo } from '../config/chartOfAccountsMapping';

const CASHBOOK_AR_NO = configuredChartOfAccountsNumber(COA_KEYS.ACCOUNTS_RECEIVABLE, '1200');
const CASHBOOK_AP_NO = configuredChartOfAccountsNumber(COA_KEYS.ACCOUNTS_PAYABLE, '2000');
const CASHBOOK_REVENUE_NO = configuredChartOfAccountsNumber(COA_KEYS.SALES_REVENUE, '4000');

export interface CreateCashReceiptParams {
  bankId: string;
  transactionDate: Date;
  description: string;
  amount: number;
  reference?: string;
  counterpartyType: 'GL' | 'CUSTOMER' | 'SUPPLIER';
  glAccountId?: string;      // For GL transactions
  customerId?: string;       // For Customer transactions
  vendorId?: string;        // For Vendor transactions
  vatCode?: string;         // 15% / 15.5% (standard 15.5%), 0%, EXEMPT
  projectCode?: string;
  discount?: number;
  createdById: string;
}

export interface CreateCashPaymentParams {
  bankId: string;
  transactionDate: Date;
  description: string;
  amount: number;
  reference?: string;
  counterpartyType: 'GL' | 'CUSTOMER' | 'SUPPLIER';
  glAccountId?: string;      // For GL transactions
  customerId?: string;       // For Customer transactions
  vendorId?: string;        // For Vendor transactions
  vatCode?: string;         // 15% / 15.5% (standard 15.5%), 0%, EXEMPT
  projectCode?: string;
  discount?: number;
  createdById: string;
  /** Skip VATService.refreshActiveVatRate (e.g. fund disbursement GL payment, no VAT). */
  skipVatRateRefresh?: boolean;
  /** Row from prisma.bank.findUnique/include — skips duplicate bank load. */
  preloadedBank?: {
    id: string;
    glAccountId?: string | null;
    glAccount?: { id: string } | null;
    currency: { id: string };
  } | null;
  /** Journal header description; avoids a second prisma.journalEntry.update after post. */
  journalHeaderDescription?: string;
}

export interface CashbookResult {
  transaction: any;
  journalEntry?: any;
  controlAccountResult?: any;
  success: boolean;
  message: string;
}

export interface BatchPostResult {
  batchId: string;
  postedTransactions: number;
  journalEntries: number;
  success: boolean;
  message: string;
}

export class CashbookService {
  /** Supplier settlements debit the AP control account and credit the selected bank in full.
   * Allocation to individual bills is a separate operation and can occur after posting. */
  private static async postSupplierPaymentInTransaction(tx: any, entry: any, bank: any, userId: string, journalHeaderDescription?: string | null) {
    const bankGlId = bank?.glAccountId ?? bank?.glAccount?.id;
    const currencyId = bank?.currency?.id;
    if (!bankGlId || !currencyId) throw new Error('Bank account must have a ledger account and currency.');
    const payable = await tx.chartOfAccounts.findFirst({ where: { accountNo: CASHBOOK_AP_NO, isActive: true } });
    if (!payable) throw new Error(`Accounts Payable account (${CASHBOOK_AP_NO}) not found. Please configure the payable account.`);
    if (payable.id === bankGlId) throw new Error('Bank and Accounts Payable must use different ledger accounts.');

    const journalEntry = await assignNextAuditIdAndCreateJournal(tx, {
      transactionDate: entry.transactionDate,
      referenceNumber: `CB-${entry.id.substring(entry.id.length - 8).toUpperCase()}`,
      description: journalHeaderDescription?.trim() || `Bank Payment: ${entry.description}`,
      totalAmount: entry.amount,
      currencyId,
      status: 'POSTED',
      createdById: userId,
    }, { source: 'API' });
    await tx.journalEntryLine.createMany({ data: [
      { journalEntryId: journalEntry.id, chartOfAccountId: payable.id, debitAmount: entry.amount, creditAmount: new Decimal(0), description: `Payment to: ${entry.description}` },
      { journalEntryId: journalEntry.id, chartOfAccountId: bankGlId, debitAmount: new Decimal(0), creditAmount: entry.amount, description: `Bank payment: ${entry.description}` },
    ] });
    const transaction = await tx.cashbookEntry.update({ where: { id: entry.id }, data: { status: 'POSTED', journalEntryId: journalEntry.id } });
    return { transaction, journalEntry };
  }
  
  /**
   * Create Cash Receipt (Money In)
   * Implements: Dr. Bank, Cr. Contra Account, Cr. VAT Output (if applicable)
   */
  static async createCashReceipt(params: CreateCashReceiptParams): Promise<CashbookResult> {
    try {
      console.log(`💰 Creating Cash Receipt: ${params.description} - $${params.amount}`);

      const [, bank] = await Promise.all([
        VATService.refreshActiveVatRate().catch(() => undefined),
        prisma.bank.findUnique({
          where: { id: params.bankId },
          include: { glAccount: true, currency: true },
        }),
      ]);

      if (!bank) {
        throw new Error(`Bank account not found: ${params.bankId}`);
      }

      const counterparty = await this.validateCounterparty(params);

      const lockCtx = {
        accountingDate: params.transactionDate,
        userId: params.createdById,
        source: 'API' as const,
      };
      await PeriodLockService.assertModuleDateOpen({
        moduleCode: 'BANK',
        ...lockCtx,
        actionType: 'CREATE_CASH_RECEIPT',
      });
      await PeriodLockService.assertModuleDateOpen({
        moduleCode: 'GL',
        ...lockCtx,
        actionType: 'CREATE_CASH_RECEIPT',
      });
      
      // 3. Calculate VAT (standard code 15% / 15.5% → 15.5%)
      const vatRate = VATService.standardRateFromVatCode(params.vatCode);
      const vatAmount = params.amount * vatRate;
      const netAmount = params.amount - vatAmount;
      
      // 4. Create cashbook entry
      const transaction = await prisma.cashbookEntry.create({
        data: {
          bankId: params.bankId,
          transactionDate: params.transactionDate,
          type: 'RECEIPT',
          amount: new Decimal(params.amount),
          reference: params.reference,
          description: params.description,
          status: 'PENDING',
          counterpartyType: params.counterpartyType,
          glAccountId: params.glAccountId,
          customerId: params.customerId,
          vendorId: params.vendorId,
          createdById: params.createdById
        }
      });
      
      console.log(`✅ Cash Receipt created: ${transaction.id}`);
      
      // 5. Create journal entry for double-entry accounting
      // Pass VAT information to createJournalEntry
      const journalEntry = await this.createJournalEntry(
        transaction,
        params.createdById,
        {
          vatCode: params.vatCode,
          vatAmount: vatAmount,
          netAmount: netAmount,
        },
        bank
      );
      
      // 6. Update transaction with journal entry reference
      const updatedTransaction = await prisma.cashbookEntry.update({
        where: { id: transaction.id },
        data: { 
          journalEntryId: journalEntry.id,
          status: 'POSTED'
        }
      });
      
      // 7. Apply Control Account Integration for customer payments
      let controlAccountResult = null;
      if (params.counterpartyType === 'CUSTOMER' && params.customerId) {
        try {
          controlAccountResult = await ControlAccountIntegrationService.applyCustomerPayment(
            updatedTransaction.id,
            params.customerId,
            params.amount,
            params.createdById,
            false // Set to true for auto-allocation
          );
          console.log(`📊 Control Account Integration: ${controlAccountResult.message}`);
        } catch (error: any) {
          console.warn(`⚠️ Control Account Integration failed (non-critical): ${error.message}`);
          // Don't fail the transaction if control account integration fails
        }
      }
      
      return {
        transaction: updatedTransaction,
        journalEntry,
        controlAccountResult,
        success: true,
        message:
          'Cash receipt created; journal entry posted to the general ledger (Dr bank, Cr contra per counterparty).',
      };
      
    } catch (error: any) {
      console.error('❌ Error creating cash receipt:', error.message);
      return {
        transaction: null,
        success: false,
        message: error.message
      };
    }
  }
  
  /**
   * Create Cash Payment (Money Out)
   * Implements: Dr. Contra Account, Dr. VAT Input (if applicable), Cr. Bank
   */
  static async createCashPayment(params: CreateCashPaymentParams): Promise<CashbookResult> {
    try {
      console.log(`💸 Creating Cash Payment: ${params.description} - $${params.amount}`);

      const refreshVat = params.skipVatRateRefresh
        ? Promise.resolve(undefined)
        : VATService.refreshActiveVatRate().catch(() => undefined);

      const loadBank = params.preloadedBank
        ? Promise.resolve(params.preloadedBank)
        : prisma.bank.findUnique({
            where: { id: params.bankId },
            include: { glAccount: true, currency: true },
          });

      const [, bank] = await Promise.all([refreshVat, loadBank]);

      if (!bank) {
        throw new Error(`Bank account not found: ${params.bankId}`);
      }

      const bankGlId = bank.glAccountId ?? bank.glAccount?.id;
      if (!bankGlId) {
        throw new Error(`Bank has no GL account linked: ${params.bankId}`);
      }

      const counterparty = await this.validateCounterparty(params);

      const lockCtx = {
        accountingDate: params.transactionDate,
        userId: params.createdById,
        source: 'API' as const,
        actionType: 'CREATE_CASH_PAYMENT',
      };
      await PeriodLockService.assertBankAndGlOpenForCashbookPayment(lockCtx);

      if (params.counterpartyType === 'SUPPLIER' && params.vendorId) {
        const posted = await prisma.$transaction(async (tx) => {
          const entry = await tx.cashbookEntry.create({ data: {
            bankId: params.bankId, transactionDate: params.transactionDate, type: 'PAYMENT',
            amount: new Decimal(params.amount), reference: params.reference, description: params.description,
            status: 'PENDING', counterpartyType: 'SUPPLIER', vendorId: params.vendorId, createdById: params.createdById,
          } });
          return CashbookService.postSupplierPaymentInTransaction(tx, entry, bank, params.createdById, params.journalHeaderDescription);
        }, { maxWait: 10000, timeout: 30000 });
        const controlAccountResult = await ControlAccountIntegrationService.applySupplierPayment(
          posted.transaction.id, params.vendorId, params.amount, params.createdById, false
        ).catch(() => null);
        return { ...posted, controlAccountResult, success: true, message: 'Cash payment created and posted to the general ledger. Allocate it to bills when ready.' };
      }
      
      // 3. Calculate VAT (standard code 15% / 15.5% → 15.5%)
      const vatRate = VATService.standardRateFromVatCode(params.vatCode);
      const vatAmount = params.amount * vatRate;
      const netAmount = params.amount - vatAmount;
      
      // 4. Create cashbook entry
      const transaction = await prisma.cashbookEntry.create({
        data: {
          bankId: params.bankId,
          transactionDate: params.transactionDate,
          type: 'PAYMENT',
          amount: new Decimal(params.amount),
          reference: params.reference,
          description: params.description,
          status: 'PENDING',
          counterpartyType: params.counterpartyType,
          glAccountId: params.glAccountId,
          customerId: params.customerId,
          vendorId: params.vendorId,
          createdById: params.createdById
        }
      });
      
      console.log(`✅ Cash Payment created: ${transaction.id}`);
      
      // Customer refunds keep the existing allocation workflow; standard GL payments post here.
      let updatedTransaction;
      let postedJournalFromCreate: any = null;
      if (params.counterpartyType === 'CUSTOMER') {
        // Keep payment as PENDING - user must allocate and post manually
        updatedTransaction = transaction;
        console.log(`ℹ️  Payment kept as PENDING - allocate to invoices before posting`);
      } else {
        // For GL payments, auto-post as before
        // Pass VAT information to createJournalEntry
        const vatRate = VATService.standardRateFromVatCode(params.vatCode);
        const vatAmount = params.amount * vatRate;
        const netAmount = params.amount - vatAmount;
        const journalEntry = await this.createJournalEntry(
          transaction,
          params.createdById,
          {
            vatCode: params.vatCode,
            vatAmount: vatAmount,
            netAmount: netAmount,
          },
          { ...bank, glAccountId: bankGlId },
          params.journalHeaderDescription
        );
        postedJournalFromCreate = journalEntry;
        updatedTransaction = await prisma.cashbookEntry.update({
          where: { id: transaction.id },
          data: { 
            journalEntryId: journalEntry.id,
            status: 'POSTED'
          }
        });
      }
      
      const controlAccountResult = null;
      
      return {
        transaction: updatedTransaction,
        journalEntry: postedJournalFromCreate,
        controlAccountResult,
        success: true,
        message:
          updatedTransaction.status === 'POSTED'
            ? 'Cash payment created; journal entry posted to the general ledger (Dr expense/AP, Cr bank).'
            : 'Cash payment created — allocate to invoices and post when ready (journal on post).',
      };
      
    } catch (error: any) {
      console.error('❌ Error creating cash payment:', error.message);
      return {
        transaction: null,
        success: false,
        message: error.message
      };
    }
  }
  
  /**
   * Post Cashbook Transaction to General Ledger
   * Creates journal entries and updates GL balances
   */
  static async postTransaction(transactionId: string, userId: string): Promise<CashbookResult> {
    try {
      console.log(`📝 Posting transaction to GL: ${transactionId}`);
      
      // 1. Get transaction with related data and allocations
      const transaction = await prisma.cashbookEntry.findUnique({
        where: { id: transactionId },
        include: {
          bank: {
            include: { glAccount: true, currency: true },
          },
          glAccount: true,
          customer: true,
          vendor: true,
        },
      });
      
      // Fetch allocations separately (they're linked via PaymentAllocation model)
      const allocations = await prisma.paymentAllocation.findMany({
        where: { cashbookEntryId: transactionId }
      });
      
      if (!transaction) {
        throw new Error(`Transaction not found: ${transactionId}`);
      }
      (transaction as any).allocations = allocations;
      
      if (transaction.status !== 'PENDING') {
        throw new Error('Only a pending transaction can be posted');
      }

      const postLockCtx = {
        accountingDate: transaction.transactionDate,
        userId,
        source: 'API' as const,
      };
      await PeriodLockService.assertModuleDateOpen({
        moduleCode: 'BANK',
        ...postLockCtx,
        actionType: 'POST_CASHBOOK',
      });
      await PeriodLockService.assertModuleDateOpen({
        moduleCode: 'GL',
        ...postLockCtx,
        actionType: 'POST_CASHBOOK',
      });

      if (transaction.type === 'PAYMENT' && transaction.counterpartyType === 'SUPPLIER') {
        const posted = await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM cashbook_entries WHERE id = ${transactionId} FOR UPDATE`;
          const current = await tx.cashbookEntry.findUnique({ where: { id: transactionId }, include: { bank: { include: { glAccount: true, currency: true } } } });
          if (!current || current.status !== 'PENDING') throw new Error('Only a pending transaction can be posted');
          return CashbookService.postSupplierPaymentInTransaction(tx, current, current.bank, userId);
        }, { maxWait: 10000, timeout: 30000 });
        return { ...posted, success: true, message: 'Transaction posted successfully; allocation to bills can be completed separately.' };
      }
      
      // Customer refunds retain the existing allocation requirement.
      if (transaction.type === 'PAYMENT' && 
          transaction.counterpartyType === 'CUSTOMER') {
        
        const allocations = transaction.allocations || [];
        const totalAllocated = allocations.reduce((sum, alloc) => 
          sum + parseFloat(alloc.allocatedAmount.toString()), 0
        );
        const paymentAmount = parseFloat(transaction.amount.toString());
        const remainingToAllocate = paymentAmount - totalAllocated;
        
        // For supplier/customer payments, require full allocation (allow small rounding differences)
        if (Math.abs(remainingToAllocate) > 0.01) {
          const errorMessage = `Cannot post payment: Payment total is $${paymentAmount.toFixed(2)}, but allocated amount is $${totalAllocated.toFixed(2)}. Outstanding balance required: $${Math.abs(remainingToAllocate).toFixed(2)}. Please allocate the remaining amount before posting.`;
          console.error(`❌ Allocation validation failed: ${errorMessage}`);
          throw new Error(errorMessage);
        }
      }
      
      // 3. Create journal entry
      const journalEntry = await this.createJournalEntry(
        transaction,
        userId,
        undefined,
        transaction.bank ?? undefined
      );
      
      // 4. Update transaction status
      const postedTransaction = await prisma.cashbookEntry.update({
        where: { id: transactionId },
        data: {
          status: 'POSTED',
          journalEntryId: journalEntry.id
        }
      });
      
      console.log(`✅ Transaction posted: ${transactionId} -> ${journalEntry.id}`);
      
      return {
        transaction: postedTransaction,
        journalEntry,
        success: true,
        message: 'Transaction posted successfully'
      };
      
    } catch (error: any) {
      console.error('❌ Error posting transaction:', error.message);
      return {
        transaction: null,
        success: false,
        message: error.message
      };
    }
  }
  
  /**
   * Create Batch and Add Transactions
   */
  static async createBatch(batchName: string, userId: string): Promise<string> {
    try {
      console.log(`📦 Creating cashbook batch: ${batchName}`);
      
      const batch = await prisma.cashbookBatch.create({
        data: {
          batchName,
          batchDate: new Date(),
          totalAmount: new Decimal(0),
          totalVAT: new Decimal(0),
          status: 'DRAFT',
          createdById: userId
        }
      });
      
      console.log(`✅ Batch created: ${batch.id}`);
      return batch.id;
      
    } catch (error: any) {
      console.error('❌ Error creating batch:', error.message);
      throw error;
    }
  }
  
  /**
   * Add Transaction to Batch
   */
  static async addTransactionToBatch(transactionId: string, batchId: string): Promise<void> {
    try {
      console.log(`📦 Adding transaction to batch: ${transactionId} -> ${batchId}`);
      
      await prisma.cashbookEntry.update({
        where: { id: transactionId },
        data: { batchId }
      });
      
      // Update batch totals
      await this.updateBatchTotals(batchId);
      
      console.log(`✅ Transaction added to batch`);
      
    } catch (error: any) {
      console.error('❌ Error adding transaction to batch:', error.message);
      throw error;
    }
  }
  
  /**
   * Post Batch to General Ledger
   */
  static async postBatch(batchId: string, userId: string): Promise<BatchPostResult> {
    try {
      console.log(`📝 Posting batch to GL: ${batchId}`);
      
      // 1. Get batch with transactions
      const batch = await prisma.cashbookBatch.findUnique({
        where: { id: batchId },
        include: {
          transactions: {
            include: {
              bank: {
                include: { glAccount: true }
              },
              glAccount: true,
              customer: true,
              vendor: true
            }
          }
        }
      });
      
      if (!batch) {
        throw new Error(`Batch not found: ${batchId}`);
      }
      
      if (batch.status === 'POSTED') {
        throw new Error('Batch already posted');
      }
      
      // 2. Post each transaction
      let postedTransactions = 0;
      let journalEntries = 0;
      
      for (const transaction of batch.transactions) {
        if (transaction.status === 'PENDING') {
          const result = await this.postTransaction(transaction.id, userId);
          if (result.success) {
            postedTransactions++;
            if (result.journalEntry) {
              journalEntries++;
            }
          }
        }
      }
      
      // 3. Update batch status
      await prisma.cashbookBatch.update({
        where: { id: batchId },
        data: {
          status: 'POSTED'
        }
      });
      
      console.log(`✅ Batch posted: ${postedTransactions} transactions, ${journalEntries} journal entries`);
      
      return {
        batchId,
        postedTransactions,
        journalEntries,
        success: true,
        message: 'Batch posted successfully'
      };
      
    } catch (error: any) {
      console.error('❌ Error posting batch:', error.message);
      return {
        batchId,
        postedTransactions: 0,
        journalEntries: 0,
        success: false,
        message: error.message
      };
    }
  }
  
  /**
   * Get Cash Position (Bank Balances)
   */
  static async getCashPosition(): Promise<any[]> {
    try {
      console.log(`💰 Getting cash position...`);
      
      const banks = await prisma.bank.findMany({
        where: { isActive: true },
        include: {
          currency: true,
          glAccount: true,
          transactions: {
            where: { status: 'POSTED' },
            select: {
              transactionType: true,
              totalAmount: true
            }
          }
        }
      });
      
      const cashPosition = banks.map(bank => {
        const receipts = bank.transactions
          .filter(t => t.transactionType === 'RECEIPT')
          .reduce((sum, t) => sum + Number(t.totalAmount), 0);
        
        const payments = bank.transactions
          .filter(t => t.transactionType === 'PAYMENT')
          .reduce((sum, t) => sum + Number(t.totalAmount), 0);
        
        const balance = receipts - payments;
        
        return {
          bankId: bank.id,
          bankName: bank.name,
          accountNumber: bank.accountNumber,
          currency: bank.currency.code,
          receipts,
          payments,
          balance,
          glAccount: bank.glAccount?.accountNo
        };
      });
      
      console.log(`✅ Cash position calculated for ${banks.length} banks`);
      return cashPosition;
      
    } catch (error: any) {
      console.error('❌ Error getting cash position:', error.message);
      throw error;
    }
  }
  
  /**
   * Get Cashbook Entries with Filters
   */
  private static cashbookEntriesWhere(filters: {
    bankId?: string; currencyId?: string; transactionType?: string; status?: string;
    dateFrom?: Date; dateTo?: Date; search?: string;
  } = {}): any {
    const where: any = { originalTransactionId: null };
    if (filters.bankId) where.bankId = filters.bankId;
    if (filters.currencyId) where.bank = { currencyId: filters.currencyId };
    if (filters.transactionType) where.type = filters.transactionType;
    if (filters.status) where.status = filters.status;
    if (filters.dateFrom || filters.dateTo) {
      where.transactionDate = {};
      if (filters.dateFrom) where.transactionDate.gte = filters.dateFrom;
      if (filters.dateTo) where.transactionDate.lte = filters.dateTo;
    }
    const search = filters.search?.trim();
    if (search) where.OR = [
      { reference: { contains: search } }, { description: { contains: search } },
      { customer: { name: { contains: search } } }, { vendor: { name: { contains: search } } },
      { glAccount: { accountNo: { contains: search } } }, { glAccount: { accountName: { contains: search } } },
      { bank: { name: { contains: search } } },
    ];
    return where;
  }

  static async getCashbookEntriesPage(filters: {
    bankId?: string; currencyId?: string; transactionType?: string; status?: string;
    dateFrom?: Date; dateTo?: Date; search?: string; limit?: number; offset?: number;
  } = {}): Promise<{ entries: any[]; total: number }> {
    const where = CashbookService.cashbookEntriesWhere(filters);
    const [entries, total] = await Promise.all([
      prisma.cashbookEntry.findMany({
        where,
        include: {
          bank: { include: { currency: true } }, glAccount: true, customer: true, vendor: true,
          batch: true, createdBy: true, journalEntry: true, entryType: true, transfer: true,
          originalTransaction: true, reversalTransactions: true, reversedBy: true, postedBy: true,
        },
        orderBy: [{ transactionDate: 'desc' }, { createdAt: 'desc' }],
        take: filters.limit || 9, skip: filters.offset || 0,
      }),
      prisma.cashbookEntry.count({ where }),
    ]);
    return { entries, total };
  }

  static async getCashbookEntries(filters: {
    bankId?: string;
    currencyId?: string;
    transactionType?: string;
    status?: string;
    dateFrom?: Date;
    dateTo?: Date;
    search?: string;
    limit?: number;
    offset?: number;
  } = {}): Promise<any[]> {
    try {
      console.log(`📋 Getting cashbook entries with filters...`);
      
      const where = CashbookService.cashbookEntriesWhere(filters);
      
      const entries = await prisma.cashbookEntry.findMany({
        where,
        include: {
          bank: {
            include: { currency: true }
          },
          glAccount: true,
          customer: true,
          vendor: true,
          batch: true,
          createdBy: true,
          journalEntry: true,
          entryType: true,
          transfer: true,
          originalTransaction: true,
          reversalTransactions: true,
          reversedBy: true,
          postedBy: true
        },
        orderBy: { transactionDate: 'desc' },
        take: filters.limit || 50,
        skip: filters.offset || 0
      });
      
      console.log(`✅ Retrieved ${entries.length} cashbook entries`);
      return entries;
      
    } catch (error: any) {
      console.error('❌ Error getting cashbook entries:', error.message);
      throw error;
    }
  }

  /**
   * Ensure ZiG (or ZWG) currency exists and there is an active cashbook bank in that currency.
   * Ensures the bank has its own dedicated GL account (1000 is reporting-only).
   */
  static async ensureZigCashbookBank(): Promise<{
    bank: any;
    created: boolean;
    glAccountNo: string;
    currencyCode: string;
  }> {
    let zig =
      (await prisma.currency.findFirst({ where: { code: 'ZIG', isActive: true } })) ||
      (await prisma.currency.findFirst({ where: { code: 'ZWG', isActive: true } })) ||
      (await prisma.currency.findFirst({ where: { code: 'ZIG' } })) ||
      (await prisma.currency.findFirst({ where: { code: 'ZWG' } }));
    if (!zig) {
      zig = await prisma.currency.create({
        data: {
          code: 'ZIG',
          name: 'Zimbabwe Gold',
          symbol: 'ZIG',
          isActive: true,
          isDefault: false,
        },
      });
    } else if (!zig.isActive) {
      zig = await prisma.currency.update({
        where: { id: zig.id },
        data: { isActive: true },
      });
    }

    let bank = await prisma.bank.findFirst({
      where: { currencyId: zig.id, isActive: true },
      orderBy: { createdAt: 'asc' },
      include: { glAccount: true, currency: true },
    });

    if (bank) {
      return {
        bank,
        created: false,
        glAccountNo: bank.glAccount?.accountNo ?? '',
        currencyCode: zig.code,
      };
    }

    // Create a dedicated bank GL (reporting bucket 1000 is not a posting account).
    const bankGlNo = `11${String(Date.now()).slice(-4)}`;
    const createdGl = await prisma.chartOfAccounts.create({
      data: {
        accountNo: bankGlNo,
        accountName: `Bank - Operating Account - ${zig.code}`,
        accountType: 'Current Asset',
        naturalBalance: 'DEBIT',
        financialStatement: 'Balance Sheet',
        isActive: true,
        notes: `Auto-created bank GL account for ZiG/ZWG cashbook bank`,
      },
    });

    const accountNumber = `ZIG-CB-${Date.now()}`;
    bank = await prisma.bank.create({
      data: {
        name: 'Operating Account - ZiG',
        accountNumber,
        currencyId: zig.id,
        glAccountId: createdGl.id,
        isActive: true,
      },
      include: { glAccount: true, currency: true },
    });

    return {
      bank,
      created: true,
      glAccountNo: createdGl.accountNo,
      currencyCode: zig.code,
    };
  }

  /**
   * GL **4000** for revenue receipting (e.g. consulting). Creates account if missing.
   */
  static async ensureConsultingIncomeAccount4000(): Promise<any> {
    let coa = await prisma.chartOfAccounts.findFirst({
      where: { accountNo: CASHBOOK_REVENUE_NO, isActive: true },
    });
    if (!coa) {
      coa = await prisma.chartOfAccounts.create({
        data: {
          accountNo: CASHBOOK_REVENUE_NO,
          accountName: 'Consulting Services',
          accountType: 'Revenue',
          financialStatement: 'Income Statement',
          isActive: true,
        },
      });
    }
    return coa;
  }

  /**
   * GL **5200** for utilities / electricity expense payments from cashbook. Creates account if missing.
   */
  static async ensureElectricityExpenseAccount5200(): Promise<any> {
    let coa = await prisma.chartOfAccounts.findFirst({
      where: { accountNo: '5200', isActive: true },
    });
    if (!coa) {
      coa = await prisma.chartOfAccounts.create({
        data: {
          accountNo: '5200',
          accountName: 'Electricity',
          accountType: 'Expense',
          financialStatement: 'Income Statement',
          isActive: true,
        },
      });
    }
    return coa;
  }

  // Private helper methods

  private static async validateCounterparty(params: any): Promise<any> {
    let counterparty = null;
    
    switch (params.counterpartyType) {
      case 'GL':
        if (!params.glAccountId) {
          throw new Error('GL account ID required for GL transactions');
        }
        counterparty = await prisma.chartOfAccounts.findUnique({
          where: { id: params.glAccountId }
        });
        if (!counterparty) {
          throw new Error(`GL account not found: ${params.glAccountId}`);
        }
        if (counterparty.accountNo === reportingBucketAccountNo()) {
          throw new Error(
            `Cash and Cash Equivalents (${reportingBucketAccountNo()}) is a reporting bucket and cannot be used as a posting account. Select a specific bank/cash GL (or a revenue/expense account) instead.`
          );
        }
        break;
        
      case 'CUSTOMER':
        if (!params.customerId) {
          throw new Error('Customer ID required for customer transactions');
        }
        counterparty = await prisma.customer.findUnique({
          where: { id: params.customerId }
        });
        if (!counterparty) {
          throw new Error(`Customer not found: ${params.customerId}`);
        }
        break;
        
      case 'SUPPLIER':
        if (!params.vendorId) {
          throw new Error('Vendor ID required for supplier transactions');
        }
        counterparty = await prisma.vendor.findUnique({
          where: { id: params.vendorId }
        });
        if (!counterparty) {
          throw new Error(`Vendor not found: ${params.vendorId}`);
        }
        break;
    }
    
    return counterparty;
  }
  
  
  
  private static async createJournalEntry(
    transaction: any,
    userId: string,
    vatInfo?: { vatCode?: string; vatAmount: number; netAmount: number },
    preloadedBank?: { currency?: { id: string } | null; glAccountId?: string | null; glAccount?: { id: string } | null } | null,
    journalHeaderDescription?: string | null
  ): Promise<any> {
    const referenceNumber = `CB-${transaction.id.substring(transaction.id.length - 8).toUpperCase()}`;

    let bank = preloadedBank;
    if (!bank?.currency?.id) {
      bank = await prisma.bank.findUnique({
        where: { id: transaction.bankId },
        include: { currency: true, glAccount: true },
      });
    }

    if (!bank?.currency?.id) {
      throw new Error('Bank account not found');
    }

    const bankGlId = bank.glAccountId ?? bank.glAccount?.id;
    if (!bankGlId) {
      throw new Error('Bank GL account not configured');
    }
    
    const transactionTypeLabel = transaction.type === 'RECEIPT' ? 'Receipt' : 'Payment';
    const headerDesc =
      journalHeaderDescription?.trim() ||
      `Bank ${transactionTypeLabel}: ${transaction.description}`;
    const journalEntry = await createJournalEntryWithAuditSequence({
      transactionDate: transaction.transactionDate,
      referenceNumber,
      description: headerDesc,
      totalAmount: transaction.amount,
      currencyId: bank.currency.id,
      status: 'POSTED',
      createdById: userId
    });
    
    // Create journal entry lines for double-entry accounting
    if (transaction.type === 'RECEIPT') {
      // Receipt: Dr. Bank, Cr. Customer/GL Account, Cr. VAT Output (if applicable)
      
      // 1. Debit Bank Account (full amount including VAT)
      await prisma.journalEntryLine.create({
        data: {
          journalEntryId: journalEntry.id,
          chartOfAccountId: bankGlId,
          debitAmount: transaction.amount,
          creditAmount: new Decimal(0),
          description: `Bank receipt: ${transaction.description}`
        }
      });
      
      // 2. Credit Customer/GL Account (net amount if VAT, full amount if no VAT)
      let contraAccountId: string;
      if (transaction.counterpartyType === 'CUSTOMER' && transaction.customerId) {
        // Use Accounts Receivable account for customer receipts
        const arAccount = await prisma.chartOfAccounts.findFirst({
          where: { 
            accountNo: CASHBOOK_AR_NO, // Accounts Receivable
            isActive: true 
          }
        });
        if (!arAccount) {
          throw new Error(`Accounts Receivable account not found. Please configure account code ${CASHBOOK_AR_NO}.`);
        }
        contraAccountId = arAccount.id;
      } else if (transaction.counterpartyType === 'GL' && transaction.glAccountId) {
        // For GL receipts, use the provided GL account (should be Revenue account)
        contraAccountId = transaction.glAccountId;
      } else {
        throw new Error('Invalid counterparty for receipt');
      }
      
      // Calculate amounts: if VAT info provided, use net amount; otherwise use full amount
      const creditAmount = vatInfo && vatInfo.vatAmount > 0.01 
        ? new Decimal(vatInfo.netAmount) 
        : transaction.amount;
      
      await prisma.journalEntryLine.create({
        data: {
          journalEntryId: journalEntry.id,
          chartOfAccountId: contraAccountId,
          debitAmount: new Decimal(0),
          creditAmount: creditAmount,
          description: `Receipt from: ${transaction.description}`
        }
      });
      
      // 3. Credit VAT Output Account (if VAT applicable)
      if (vatInfo && vatInfo.vatAmount > 0.01) {
        const vatOutputAccount = await resolveVatOutput();
        
        if (vatOutputAccount) {
          await prisma.journalEntryLine.create({
            data: {
              journalEntryId: journalEntry.id,
              chartOfAccountId: vatOutputAccount.id,
              debitAmount: new Decimal(0),
              creditAmount: new Decimal(vatInfo.vatAmount),
              description: `VAT Output: ${transaction.description}`
            }
          });
        } else {
          console.warn('⚠️  VAT Output account not found - VAT amount will not be recorded separately');
        }
      }
      
    } else if (transaction.type === 'PAYMENT') {
      // Payment: For SUPPLIER/CUSTOMER with allocations, use Net + VAT breakdown
      // Otherwise, use Accounts Payable for supplier or GL account for GL payments
      
      // Supplier invoices already carry expense and VAT. Settlements debit AP in full below.
      if (transaction.counterpartyType === 'CUSTOMER' &&
          transaction.allocations && transaction.allocations.length > 0) {
        // UAT Requirement: DR entries (Net + VAT) totaling payment amount
        
        console.log(`📊 Creating Net + VAT breakdown for payment with ${transaction.allocations.length} allocations`);
        
        // Calculate Net and VAT from allocations based on invoice VAT rates
        let totalNet = new Decimal(0);
        let totalVAT = new Decimal(0);
        
        for (const allocation of transaction.allocations) {
          console.log(`   Processing allocation: ${allocation.invoiceId}, Amount: ${allocation.allocatedAmount}`);
          // Get invoice to determine VAT rate
          const invoice = await prisma.invoice.findUnique({
            where: { id: allocation.invoiceId }
          });
          
          if (invoice) {
            // Invoice has items stored in JSON field and VAT info
            const invoiceItems = invoice.items && typeof invoice.items === 'object' 
              ? (Array.isArray(invoice.items) ? invoice.items : [invoice.items])
              : [];
            
            if (invoiceItems.length > 0) {
              // Calculate invoice totals: Net and VAT separately from items
              let invoiceNet = new Decimal(0);
              let invoiceVAT = new Decimal(0);
              
              for (const item of invoiceItems) {
                const itemUnitPrice = typeof item.unitPrice === 'number' ? item.unitPrice : parseFloat(item.unitPrice || 0);
                const itemQuantity = typeof item.quantity === 'number' ? item.quantity : parseFloat(item.quantity || 1);
                const itemVATRate = typeof item.vatRate === 'number' ? item.vatRate : parseFloat(item.vatRate || 0);
                
                const itemNet = new Decimal(itemUnitPrice).times(itemQuantity);
                const itemVAT = itemNet.times(itemVATRate);
                
                invoiceNet = invoiceNet.add(itemNet);
                invoiceVAT = invoiceVAT.add(itemVAT);
              }
              
              const invoiceTotal = invoiceNet.add(invoiceVAT);
              
              // Prorate allocation amount based on invoice Net/VAT structure
              if (invoiceTotal.gt(0)) {
                const allocationAmount = new Decimal(allocation.allocatedAmount);
                // Calculate proportion: allocation / invoice total
                const proportion = allocationAmount.div(invoiceTotal);
                
                // Apply proportion to Net and VAT
                const netPortion = invoiceNet.times(proportion);
                const vatPortion = invoiceVAT.times(proportion);
                
                totalNet = totalNet.add(netPortion);
                totalVAT = totalVAT.add(vatPortion);
                
                console.log(`     Invoice: Net=${invoiceNet}, VAT=${invoiceVAT}, Total=${invoiceTotal}`);
                console.log(`     Allocation: Net=${netPortion}, VAT=${vatPortion}, Total=${allocationAmount}`);
              } else {
                // If invoice has no total, treat entire allocation as net
                console.log(`     Invoice has zero total, treating as net: ${allocation.allocatedAmount}`);
                totalNet = totalNet.add(new Decimal(allocation.allocatedAmount));
              }
            } else {
              // If invoice has no items, use invoice's stored VAT amount
              const invoiceVATAmount = invoice.vatAmount ? parseFloat(invoice.vatAmount.toString()) : 0;
              const invoiceNetAmount = invoice.amount ? parseFloat(invoice.amount.toString()) : 0;
              const invoiceTotalAmount = invoice.totalAmount ? parseFloat(invoice.totalAmount.toString()) : 0;
              
              if (invoiceTotalAmount > 0) {
                const allocationAmount = new Decimal(allocation.allocatedAmount);
                const proportion = allocationAmount.div(new Decimal(invoiceTotalAmount));
                
                const netPortion = new Decimal(invoiceNetAmount).times(proportion);
                const vatPortion = new Decimal(invoiceVATAmount).times(proportion);
                
                totalNet = totalNet.add(netPortion);
                totalVAT = totalVAT.add(vatPortion);
                
                console.log(`     Invoice (from totals): Net=${invoiceNetAmount}, VAT=${invoiceVATAmount}, Total=${invoiceTotalAmount}`);
                console.log(`     Allocation: Net=${netPortion}, VAT=${vatPortion}, Total=${allocationAmount}`);
              } else {
                console.log(`     Invoice has no total amount, treating as net: ${allocation.allocatedAmount}`);
                totalNet = totalNet.add(new Decimal(allocation.allocatedAmount));
              }
            }
          } else {
            // If invoice not found, treat as net (conservative)
            console.log(`     Invoice not found, treating as net: ${allocation.allocatedAmount}`);
            totalNet = totalNet.add(new Decimal(allocation.allocatedAmount));
          }
        }
        
        console.log(`   ✅ Total Net: $${totalNet.toString()}, Total VAT: $${totalVAT.toString()}`);
        
        // If we have VAT, create separate DR entries for Net and VAT Input
        const totalVATValue = parseFloat(totalVAT.toString());
        console.log(`   Checking if VAT > 0.01: ${totalVATValue} > 0.01 = ${totalVATValue > 0.01}`);
        
        if (totalVATValue > 0.01) {
          console.log(`   ✅ Creating Net + VAT breakdown: Net=$${totalNet.toString()}, VAT=$${totalVAT.toString()}`);
          // 1. Debit Expense/Net Account (use Accounts Payable as expense for supplier payments)
          const expenseAccount = await prisma.chartOfAccounts.findFirst({
            where: { 
              accountNo: CASHBOOK_AP_NO, // Accounts Payable
              isActive: true 
            }
          });
          if (!expenseAccount) {
            throw new Error(`Accounts Payable account (${CASHBOOK_AP_NO}) not found. Please configure the payable account.`);
          }
          
          await prisma.journalEntryLine.create({
            data: {
              journalEntryId: journalEntry.id,
              chartOfAccountId: expenseAccount.id,
              debitAmount: totalNet,
              creditAmount: new Decimal(0),
              description: `Payment Net: ${transaction.description}`
            }
          });
          
          // 2. Debit VAT Input Account
          const vatInputAccount = await resolveVatInput();
          
          if (!vatInputAccount) {
            // Fallback to Accounts Payable if VAT Input not found
            await prisma.journalEntryLine.create({
              data: {
                journalEntryId: journalEntry.id,
                chartOfAccountId: expenseAccount.id,
                debitAmount: totalVAT,
                creditAmount: new Decimal(0),
                description: `Payment VAT (no VAT Input account): ${transaction.description}`
              }
            });
          } else {
            await prisma.journalEntryLine.create({
              data: {
                journalEntryId: journalEntry.id,
                chartOfAccountId: vatInputAccount.id,
                debitAmount: totalVAT,
                creditAmount: new Decimal(0),
                description: `VAT Input: ${transaction.description}`
              }
            });
          }
        } else {
          // No VAT - single DR entry for Net
          const expenseAccount = await prisma.chartOfAccounts.findFirst({
            where: { 
              accountNo: CASHBOOK_AP_NO, // Accounts Payable
              isActive: true 
            }
          });
          if (!expenseAccount) {
            throw new Error(`Accounts Payable account (${CASHBOOK_AP_NO}) not found. Please configure the payable account.`);
          }
          
          await prisma.journalEntryLine.create({
            data: {
              journalEntryId: journalEntry.id,
              chartOfAccountId: expenseAccount.id,
              debitAmount: transaction.amount,
              creditAmount: new Decimal(0),
              description: `Payment: ${transaction.description}`
            }
          });
        }
        
        // 3. Credit Bank Account
        await prisma.journalEntryLine.create({
          data: {
            journalEntryId: journalEntry.id,
            chartOfAccountId: bankGlId,
            debitAmount: new Decimal(0),
            creditAmount: transaction.amount,
            description: `Bank payment: ${transaction.description}`
          }
        });
        
      } else {
        // For GL payments or payments without allocations, use simple structure
        let contraAccountId: string;
        if (transaction.counterpartyType === 'SUPPLIER' && transaction.vendorId) {
          // Use Accounts Payable account for vendor payments
          const apAccount = await prisma.chartOfAccounts.findFirst({
            where: { 
              accountNo: CASHBOOK_AP_NO, // Accounts Payable
              isActive: true 
            }
          });
          if (!apAccount) {
            throw new Error(`Accounts Payable account (${CASHBOOK_AP_NO}) not found. Please configure the payable account.`);
          }
          contraAccountId = apAccount.id;
        } else if (transaction.counterpartyType === 'GL' && transaction.glAccountId) {
          contraAccountId = transaction.glAccountId;
        } else {
          throw new Error('Invalid counterparty for payment');
        }
        
        // Calculate amounts: if VAT info provided, use net amount; otherwise use full amount
        const debitAmount = vatInfo && vatInfo.vatAmount > 0.01 
          ? new Decimal(vatInfo.netAmount) 
          : transaction.amount;

        const hasVatSplit = Boolean(vatInfo && vatInfo.vatAmount > 0.01);

        if (!hasVatSplit && transaction.counterpartyType === 'GL' && transaction.glAccountId) {
          await Promise.all([
            prisma.journalEntryLine.create({
              data: {
                journalEntryId: journalEntry.id,
                chartOfAccountId: contraAccountId,
                debitAmount,
                creditAmount: new Decimal(0),
                description: `Payment to: ${transaction.description}`
              }
            }),
            prisma.journalEntryLine.create({
              data: {
                journalEntryId: journalEntry.id,
                chartOfAccountId: bankGlId,
                debitAmount: new Decimal(0),
                creditAmount: transaction.amount,
                description: `Bank payment: ${transaction.description}`
              }
            })
          ]);
        } else {
          await prisma.journalEntryLine.create({
            data: {
              journalEntryId: journalEntry.id,
              chartOfAccountId: contraAccountId,
              debitAmount: debitAmount,
              creditAmount: new Decimal(0),
              description: `Payment to: ${transaction.description}`
            }
          });

          if (hasVatSplit) {
            const vatInputAccount = await resolveVatInput();

            if (vatInputAccount) {
              await prisma.journalEntryLine.create({
                data: {
                  journalEntryId: journalEntry.id,
                  chartOfAccountId: vatInputAccount.id,
                  debitAmount: new Decimal(vatInfo!.vatAmount),
                  creditAmount: new Decimal(0),
                  description: `VAT Input: ${transaction.description}`
                }
              });
            } else {
              console.warn('⚠️  VAT Input account not found - VAT amount will not be recorded separately');
            }
          }

          await prisma.journalEntryLine.create({
            data: {
              journalEntryId: journalEntry.id,
              chartOfAccountId: bankGlId,
              debitAmount: new Decimal(0),
              creditAmount: transaction.amount,
              description: `Bank payment: ${transaction.description}`
            }
          });
        }
      }
    }
    
    return journalEntry;
  }
  
  private static async updateBatchTotals(batchId: string): Promise<void> {
    const batch = await prisma.cashbookBatch.findUnique({
      where: { id: batchId },
      include: { transactions: true }
    });
    
    if (batch) {
      const totalAmount = batch.transactions.reduce((sum, t) => sum + Number(t.totalAmount), 0);
      const totalVAT = batch.transactions.reduce((sum, t) => {
        return sum + t.lineItems.reduce((lineSum, line) => lineSum + Number(line.vatAmount), 0);
      }, 0);
      
      await prisma.cashbookBatch.update({
        where: { id: batchId },
        data: {
          totalAmount: new Decimal(totalAmount),
          totalVAT: new Decimal(totalVAT)
        }
      });
    }
  }

  /**
   * Create Bank Account
   * Creates a new bank account for cashbook transactions
   */
  static async createBank(params: {
    name: string;
    accountNumber: string;
    currencyId: string;
    /** When omitted, uses configured Cash and Cash Equivalents CoA. */
    glAccountId?: string;
    bankCode?: string;
    branchCode?: string;
    swiftCode?: string;
    isActive?: boolean;
  }) {
    const {
      name,
      accountNumber,
      currencyId,
      bankCode,
      branchCode,
      swiftCode,
      isActive = true
    } = params;
    let { glAccountId } = params;
    // refused before anything is created (an auto-created ledger account was left behind on a duplicate number)
    if (await prisma.bank.findFirst({ where: { accountNumber }, select: { id: true } })) {
      throw new Error('Bank account with this account number already exists');
    }
    if (!(await prisma.currency.findUnique({ where: { id: currencyId }, select: { id: true } }))) {
      throw new Error('Currency not found');
    }
    if (!glAccountId) {
      // Default: create a dedicated bank GL account (Cash & Cash Equivalents is a reporting bucket), numbered after the
      // last one (it was the clock's last four digits, which could collide)
      const last: any[] = await prisma.$queryRawUnsafe("SELECT accountNo FROM chart_of_accounts WHERE accountNo REGEXP '^11[0-9]{4}$' ORDER BY accountNo DESC LIMIT 1");
      const bankGlNo = last.length ? String(Number(last[0].accountNo) + 1) : '110001';
      const created = await prisma.chartOfAccounts.create({
        data: {
          accountNo: bankGlNo,
          accountName: `Bank - ${name}`,
          accountType: 'Current Asset',
          naturalBalance: 'DEBIT',
          financialStatement: 'Balance Sheet',
          isActive: true,
          notes: `Auto-created bank GL account for bank ${accountNumber}`,
        },
      });
      glAccountId = created.id;
    }
    // Enforce uniqueness: a bank GL account should not be shared by multiple banks.
    const existingLink = await prisma.bank.findFirst({
      where: { glAccountId, isActive: true },
      select: { id: true, name: true },
    });
    if (existingLink) {
      throw new Error(`GL account is already linked to another bank (${existingLink.name}). Each bank must have its own GL account.`);
    }

    const glAccount = await prisma.chartOfAccounts.findUnique({
      where: { id: glAccountId }
    });

    if (!glAccount) {
      throw new Error('GL account not found');
    }

    if (!['Current Asset', 'Fixed Asset'].includes(glAccount.accountType)) {
      throw new Error('GL account must be an asset type for bank accounts');
    }

    const currency = await prisma.currency.findUnique({
      where: { id: currencyId }
    });

    if (!currency) {
      throw new Error('Currency not found');
    }

    const existingBank = await prisma.bank.findFirst({
      where: { accountNumber }
    });

    if (existingBank) {
      throw new Error('Bank account with this account number already exists');
    }

    const bank = await prisma.bank.create({
      data: {
        name,
        accountNumber,
        currencyId,
        glAccountId,
        branchCode: (branchCode ?? "").trim(),
        swiftCode: (swiftCode ?? "").trim(),
        isActive
      },
      include: {
        currency: true,
        glAccount: true
      }
    });

    return bank;
  }

  /**
   * Update Bank Account
   */
  static async updateBank(
    bankId: string,
    params: {
      name?: string;
      accountNumber?: string;
      currencyId?: string;
      glAccountId?: string;
      branchCode?: string | null;
      swiftCode?: string | null;
      isActive?: boolean;
    }
  ) {
    const existing = await prisma.bank.findUnique({
      where: { id: bankId },
      include: { glAccount: true, currency: true }
    });
    if (!existing) {
      throw new Error('Bank account not found');
    }

    const { name, accountNumber, currencyId, glAccountId, branchCode, swiftCode, isActive } =
      params;
    const changingCurrency = currencyId !== undefined && currencyId !== existing.currencyId;
    const changingGl = glAccountId !== undefined && glAccountId !== existing.glAccountId;
    if (changingCurrency || changingGl) {
      const entries = await prisma.cashbookEntry.count({ where: { bankId } });
      if (entries > 0) {
        throw Object.assign(new Error(`${entries} cashbook entr${entries === 1 ? 'y uses' : 'ies use'} this bank account: its ${changingCurrency ? 'currency' : 'ledger account'} cannot change. Open a new bank account instead.`), { statusCode: 409 });
      }
    }
    if (isActive === false && existing.isActive) await CashbookService.assertBankCanClose(bankId);

    if (accountNumber !== undefined) {
      const duplicate = await prisma.bank.findFirst({
        where: { accountNumber, id: { not: bankId } }
      });
      if (duplicate) {
        throw new Error('Bank account with this account number already exists');
      }
    }

    if (glAccountId !== undefined) {
      const existingLink = await prisma.bank.findFirst({
        where: { glAccountId, id: { not: bankId }, isActive: true },
        select: { id: true, name: true },
      });
      if (existingLink) {
        throw new Error(`GL account is already linked to another bank (${existingLink.name}). Each bank must have its own GL account.`);
      }
      const glAccount = await prisma.chartOfAccounts.findUnique({
        where: { id: glAccountId }
      });
      if (!glAccount) {
        throw new Error('GL account not found');
      }
      if (!['Current Asset', 'Fixed Asset'].includes(glAccount.accountType)) {
        throw new Error('GL account must be an asset type for bank accounts');
      }
    }

    if (currencyId !== undefined) {
      const currency = await prisma.currency.findUnique({
        where: { id: currencyId }
      });
      if (!currency) {
        throw new Error('Currency not found');
      }
    }

    const data: Record<string, unknown> = {};
    if (name !== undefined) data.name = name;
    if (accountNumber !== undefined) data.accountNumber = accountNumber;
    if (currencyId !== undefined) data.currencyId = currencyId;
    if (glAccountId !== undefined) data.glAccountId = glAccountId;
    if (isActive !== undefined) data.isActive = isActive;
    if (branchCode !== undefined) data.branchCode = String(branchCode).trim();
    if (swiftCode !== undefined) data.swiftCode = String(swiftCode).trim();

    const bank = await prisma.bank.update({
      where: { id: bankId },
      data,
      include: {
        currency: true,
        glAccount: true
      }
    });
    return bank;
  }

  /**
   * Soft delete bank account (sets isActive: false).
   * Keeps `glAccountId` (Cash and Cash Equivalents) so historical references and validation remain valid.
   */
  /** A bank account is switched off only when nothing is left in it: no balance, nothing waiting to be posted or
   *  reconciled, no reconciliation in progress and no active investment settling into it. */
  static async assertBankCanClose(bankId: string) {
    const [byType, pending, unrec, draftRec, sti] = await Promise.all([
      prisma.cashbookEntry.groupBy({ by: ['type'], where: { bankId, status: 'POSTED' }, _sum: { amount: true } }),
      prisma.cashbookEntry.count({ where: { bankId, status: 'PENDING' } }),
      prisma.cashbookEntry.count({ where: { bankId, status: 'POSTED', isReconciled: false } }),
      prisma.cashbookReconciliationSession.count({ where: { bankId, status: 'DRAFT' } }),
      prisma.shortTermInvestmentInstrument.count({ where: { settlementBankId: bankId, status: { in: ['ACTIVE', 'PENDING', 'PENDING_APPROVAL'] } } }).catch(() => 0),
    ]);
    const amt = (t: string) => Number(byType.find((g: any) => g.type === t)?._sum?.amount || 0);
    const balance = Math.round((amt('RECEIPT') - amt('PAYMENT')) * 100) / 100;
    const why: string[] = [];
    if (balance !== 0) why.push(`its cashbook balance is ${balance.toFixed(2)}`);
    if (pending) why.push(`${pending} entr${pending === 1 ? 'y is' : 'ies are'} waiting to be posted`);
    if (unrec) why.push(`${unrec} entr${unrec === 1 ? 'y is' : 'ies are'} not reconciled`);
    if (draftRec) why.push('a reconciliation is in progress');
    if (sti) why.push(`${sti} active investment${sti === 1 ? ' settles' : 's settle'} into it`);
    if (why.length) throw Object.assign(new Error(`This bank account cannot be switched off: ${why.join('; ')}.`), { statusCode: 409 });
  }

  static async softDeleteBank(bankId: string) {
    const existing = await prisma.bank.findUnique({
      where: { id: bankId }
    });
    if (!existing) {
      throw new Error('Bank account not found');
    }
    if (existing.isActive) await CashbookService.assertBankCanClose(bankId);
    const bank = await prisma.bank.update({
      where: { id: bankId },
      data: { isActive: false },
      include: {
        currency: true,
        glAccount: true
      }
    });
    return bank;
  }
}

export default CashbookService;
