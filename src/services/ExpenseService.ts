// @ts-nocheck
import { PrismaClient, Expense, Vendor, ExpenseCategory, Currency } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";
import { prisma } from "../utils/database";
import { prismaJournalEntryRateSelect } from "../config/accountingSnapshotResponseSelect";
import VATService from "./VATService";
import JournalEntryService, { CreateExpenseJournalEntryParams } from "./JournalEntryService";
import AuditService from "./AuditService";
import { VendorGateService } from "./VendorGateService";
import { VcCacSyncService } from "./VcCacSyncService";

export interface CreateExpenseParams {
  /** Expense-level VAT rate (decimal); overrides the currency default from Settings > VAT rates. */
  vatRate?: number;
  vendorId: string;
  category: string; // Changed from categoryId to category (name)
  categoryId?: string;
  amount: number;
  currencyId: string;
  transactionDate: Date;
  description: string;
  receiptNumber?: string;
  isTaxable: boolean;
  paymentMethod?: "CASH" | "BANK" | "CREDIT";
  createdById: string;
  recurringScheduleId?: string;
  recurrenceDate?: Date;
}

export interface ExpenseWithRelations extends Expense {
  vendor: Vendor;
  category: ExpenseCategory;
  currency: Currency;
  journalEntry?: {
    id: string;
    referenceNumber: string;
    status: string;
  } | null;
}

export class ExpenseService {
  /**
   * Create a new expense with automatic VAT calculation and journal entry creation
   */
  static async createExpense(params: CreateExpenseParams): Promise<ExpenseWithRelations> {
    try {
      const {
        vendorId,
        category,
        amount,
        currencyId,
        transactionDate,
        description,
        receiptNumber,
        isTaxable,
        paymentMethod = "BANK",
        createdById
      } = params;

      // Validate input parameters
      if (!amount || amount <= 0) {
        throw new Error("Amount must be greater than zero");
      }
      if (!description || description.trim().length === 0) {
        throw new Error("Description is required");
      }
      // Categories and their GL mappings are configured by Accounting. Do not silently
      // create an unmapped category or let the journal writer choose an arbitrary account.
      const expenseCategory = await prisma.expenseCategory.findUnique({
        where: params.categoryId ? { id: params.categoryId } : { name: category },
        include: { glAccount: true }
      });
      if (!expenseCategory || !expenseCategory.isActive) {
        throw new Error(`Expense category "${category}" is not configured. Ask an Accounting administrator to configure it in Settings > Expense Categories.`);
      }
      if (!expenseCategory.glAccountId || !expenseCategory.glAccount || !expenseCategory.glAccount.isActive || !/expense/i.test(String(expenseCategory.glAccount.accountType || ""))) {
        throw new Error(`Expense category "${category}" has no active expense GL account. Configure its account in Settings > Expense Categories before submitting the expense.`);
      }

      // Validate that vendor and currency exist
      await this.validateExpenseData(vendorId, expenseCategory.id, currencyId);

      // Calculate VAT if taxable (as number), at the document currency's rate (Settings > VAT rates)
      await VATService.refreshActiveVatRate().catch(() => undefined);
      const vatAmount: number = VATService.isVATEligible(amount, isTaxable)
        ? (params.vatRate != null ? Number(new Decimal(String(amount)).times(String(params.vatRate)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)) : VATService.calculateVAT(amount, currencyId))
        : 0;
      const totalAmount: number = Math.round((Number(amount) + Number(vatAmount)) * 100) / 100;

      // Create the expense record (convert to Decimal at DB write)
      const expense = await prisma.expense.create({
        data: {
          vendorId,
          categoryId: expenseCategory.id,
          amount: new Decimal(amount),
          vatAmount: new Decimal(vatAmount),
          totalAmount: new Decimal(totalAmount),
          currencyId,
          transactionDate,
          description,
          receiptNumber,
          isTaxable,
          paymentMethod,
          ...(params.recurringScheduleId && params.recurrenceDate ? {
            recurringScheduleId: params.recurringScheduleId,
            recurrenceDate: params.recurrenceDate,
          } : {}),
          status: "DRAFT",
          createdById
        },
        include: {
          vendor: true,
          category: true,
          currency: true,
          journalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          }
        }
      });

      // Create journal entry for double-entry bookkeeping
      const journalEntryParams: CreateExpenseJournalEntryParams = {
        vendorId,
        categoryName: expenseCategory.name,
        expenseAccountId: expenseCategory.glAccountId,
        amount,
        vatAmount,
        totalAmount,
        currencyId,
        transactionDate,
        description,
        receiptNumber,
        isTaxable,
        paymentMethod,
        createdById,
        bankId: (params as any).bankId,
      };
      const journalEntryResult = await JournalEntryService.createExpenseJournalEntry(journalEntryParams);

      // Update the expense with the journal entry reference. Its journal is a draft until an approver posts it, so the
      // expense is submitted, not posted (it becomes APPROVED when the journal is posted, REJECTED if it is voided).
      const updatedExpense = await prisma.expense.update({
        where: { id: expense.id },
        data: {
          journalEntryId: journalEntryResult.journalEntry.id,
          status: "SUBMITTED"
        },
        include: {
          vendor: true,
          category: true,
          currency: true,
          journalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          }
        }
      });

      // Audit: CREATE expense
      await AuditService.log({
        userId: createdById,
        action: "CREATE",
        entityType: "Expense",
        entityId: updatedExpense.id,
        newValues: updatedExpense,
      });

      await VcCacSyncService.recomputeAndPersist({ source: "expenses" }).catch((err: any) => {
        console.error("VcCacSyncService.recomputeAndPersist failed after expense create", err?.message ?? err);
      });

      return updatedExpense;
    } catch (error) {
      console.error("Error creating expense:", error);
      if (error instanceof Error) throw error;
      throw new Error("Failed to create expense. Please try again.");
    }
  }

  /**
   * Validate that vendor, category, and currency exist and are active
   */
  private static async validateExpenseData(vendorId: string, categoryId: string, currencyId: string): Promise<void> {
    const [vendor, category, currency] = await Promise.all([
      prisma.vendor.findUnique({ where: { id: vendorId } }),
      prisma.expenseCategory.findUnique({ where: { id: categoryId } }),
      prisma.currency.findUnique({ where: { id: currencyId } })
    ]);

    if (!vendor || !vendor.isActive) {
      throw new Error("Vendor not found or inactive");
    }
    await VendorGateService.assertApprovedForUse(vendorId);

    if (!category || !category.isActive) {
      throw new Error("Expense category not found or inactive");
    }

    if (!currency || !currency.isActive) {
      throw new Error("Currency not found or inactive");
    }
  }

  /**
   * Get expense by ID with all relations
   */
  static async getExpenseById(id: string): Promise<ExpenseWithRelations | null> {
    return await prisma.expense.findUnique({
      where: { 
        id,
        isActive: true // Only return active expenses
      },
      include: {
        vendor: true,
        category: true,
        currency: true,
        journalEntry: {
          select: {
            id: true,
            referenceNumber: true,
            status: true,
            journalEntryLines: {
              select: {
                debitAmount: true,
                creditAmount: true,
                description: true,
                chartOfAccount: { select: { accountNo: true, accountName: true } },
              },
            },
            ...prismaJournalEntryRateSelect
          }
        },
        attachments: { orderBy: { createdAt: "desc" } }
      }
    });
  }

  /**
   * Get all expenses with pagination and filtering
   */
  static async getExpenses(params: {
    page?: number;
    limit?: number;
    vendorId?: string;
    categoryId?: string;
    currencyId?: string;
    startDate?: Date;
    endDate?: Date;
    status?: string;
  }): Promise<{
    expenses: ExpenseWithRelations[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const {
      page = 1,
      limit = 10,
      vendorId,
      categoryId,
      currencyId,
      startDate,
      endDate,
      status
    } = params;

    const where: any = { isActive: true }; // Only show active expenses by default

    if (vendorId) where.vendorId = vendorId;
    if (categoryId) where.categoryId = categoryId;
    if (currencyId) where.currencyId = currencyId;
    if (status === "APPROVED") where.status = { in: ["APPROVED", "POSTED"] };
    else if (status === "VOIDED") where.status = { in: ["VOIDED", "VOID"] };
    else if (status) where.status = status;
    if (startDate || endDate) {
      where.transactionDate = {};
      if (startDate) where.transactionDate.gte = startDate;
      if (endDate) where.transactionDate.lte = endDate;
    }

    const [expenses, total] = await Promise.all([
      prisma.expense.findMany({
        where,
        include: {
          createdBy: { select: { id: true, firstName: true, lastName: true, email: true } },
          vendor: true,
          category: true,
          currency: true,
          journalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              journalEntryLines: {
                select: {
                  debitAmount: true,
                  creditAmount: true,
                  description: true,
                  chartOfAccount: { select: { accountNo: true, accountName: true } },
                },
              },
              ...prismaJournalEntryRateSelect
            }
          },
          attachments: { orderBy: { createdAt: "desc" } }
        },
        orderBy: {
          transactionDate: 'desc'
        },
        skip: (page - 1) * limit,
        take: limit
      }),
      prisma.expense.count({ where })
    ]);

    return {
      expenses,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit)
    };
  }

  /** Return a submitted expense to its preparer. The pending journal and cashbook line are
   * voided together by JournalEntryService, which also records the reviewer and reason. */
  static async returnExpenseForCorrection(id: string, actorId: string, reason: string): Promise<ExpenseWithRelations> {
    const note = String(reason || "").trim().slice(0, 500);
    if (!note) throw new Error("A reason is required when returning an expense for correction.");
    const expense = await prisma.expense.findFirst({
      where: { id, isActive: true },
      include: { journalEntry: true },
    });
    if (!expense) throw new Error("Expense not found");
    if (expense.status !== "SUBMITTED" || !expense.journalEntryId || expense.journalEntry?.status !== "PENDING") {
      throw new Error("Only an expense awaiting approval can be returned for correction.");
    }
    await JournalEntryService.voidJournalEntry(expense.journalEntryId, actorId, { reason: note });
    await AuditService.log({
      userId: actorId,
      action: "RETURN_FOR_CORRECTION",
      entityType: "Expense",
      entityId: id,
      oldValues: { status: "SUBMITTED" },
      newValues: { status: "REJECTED", reason: note, journalReference: expense.journalEntry?.referenceNumber },
    });
    const returned = await this.getExpenseById(id);
    if (!returned) throw new Error("Expense was returned but could not be reloaded.");
    return returned;
  }

  /**
   * Update an expense with proper double-entry bookkeeping
   * For DRAFT expenses: Direct update
   * For POSTED expenses: Create reversal entry, update expense, create new entry
   */
  static async updateExpense(id: string, updateData: Partial<CreateExpenseParams>, updatedById: string): Promise<ExpenseWithRelations> {
    const expense = await prisma.expense.findUnique({
      where: { id },
      include: { journalEntry: true }
    });

    if (!expense) {
      throw new Error("Expense not found");
    }

    // Remove journalEntryId from updateData to prevent direct manipulation
    delete updateData.journalEntryId;
    const requestedBankId = (updateData as any).bankId ? String((updateData as any).bankId) : undefined;
    delete (updateData as any).bankId;

    // A returned expense can be corrected by its preparer and resubmitted. The old
    // journal is retained as VOID audit history; every resubmission gets a new draft JE.
    if (expense.status === "REJECTED") {
      if (expense.journalEntry?.status !== "VOID") {
        throw new Error("This returned expense has no voided review journal. Ask an Accounting administrator to review it.");
      }
      const amount = Number(updateData.amount ?? expense.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw new Error("Amount must be greater than zero.");
      const isTaxable = updateData.isTaxable ?? expense.isTaxable;
      const vatAmount = VATService.isVATEligible(amount, isTaxable) ? VATService.calculateVAT(amount, (updateData as any).currencyId ?? expense.currencyId) : 0;
      const totalAmount = amount + vatAmount;
      const categoryId = String(updateData.categoryId ?? expense.categoryId);
      const category = await prisma.expenseCategory.findUnique({ where: { id: categoryId }, include: { glAccount: true } });
      if (!category || !category.isActive || !category.glAccountId || !category.glAccount?.isActive || !/expense/i.test(String(category.glAccount.accountType || ""))) {
        throw new Error("Choose an active expense category with an active expense ledger account before resubmitting.");
      }
      const currencyId = String(updateData.currencyId ?? expense.currencyId);
      const vendorId = String(updateData.vendorId ?? expense.vendorId);
      const paymentMethod = (updateData.paymentMethod ?? expense.paymentMethod) as "CASH" | "BANK" | "CREDIT";
      const bankId = requestedBankId;
      if (paymentMethod === "BANK" && !bankId) throw new Error("Choose the bank account used to pay this expense.");
      await this.validateExpenseData(vendorId, categoryId, currencyId);
      const transactionDate = updateData.transactionDate ?? expense.transactionDate;
      const description = String(updateData.description ?? expense.description).trim();
      if (!description) throw new Error("Description is required.");
      const journal = await JournalEntryService.createExpenseJournalEntry({
        vendorId,
        categoryName: category.name,
        expenseAccountId: category.glAccountId,
        amount,
        vatAmount,
        totalAmount,
        currencyId,
        transactionDate,
        description,
        receiptNumber: (updateData.receiptNumber ?? expense.receiptNumber) || undefined,
        isTaxable,
        paymentMethod,
        createdById: updatedById,
        bankId,
      });
      const updated = await prisma.expense.update({
        where: { id },
        data: {
          ...updateData,
          vendorId,
          categoryId,
          amount: new Decimal(amount),
          vatAmount: new Decimal(vatAmount),
          totalAmount: new Decimal(totalAmount),
          currencyId,
          transactionDate,
          description,
          receiptNumber: updateData.receiptNumber ?? expense.receiptNumber,
          isTaxable,
          paymentMethod,
          journalEntryId: journal.journalEntry.id,
          status: "SUBMITTED",
        },
        include: {
          vendor: true,
          category: true,
          currency: true,
          journalEntry: { select: { id: true, referenceNumber: true, status: true, ...prismaJournalEntryRateSelect } },
          attachments: { orderBy: { createdAt: "desc" } },
        },
      });
      await AuditService.log({ userId: updatedById, action: "RESUBMIT", entityType: "Expense", entityId: id, oldValues: { status: "REJECTED" }, newValues: updated });
      return updated;
    }

    // For DRAFT expenses, allow direct updates
    if (expense.status === "DRAFT") {
      // Recalculate VAT and total if amount or taxable status changed
      let vatAmount = Number(expense.vatAmount);
      let totalAmount = Number(expense.totalAmount);

      if (updateData.amount !== undefined || updateData.isTaxable !== undefined) {
        const newAmount = Number(updateData.amount ?? expense.amount);
        const newIsTaxable = updateData.isTaxable ?? expense.isTaxable;
        vatAmount = VATService.isVATEligible(newAmount, newIsTaxable)
          ? VATService.calculateVAT(newAmount, (updateData as any).currencyId ?? expense.currencyId)
          : 0;
        totalAmount = newAmount + vatAmount;
      }

      const before = expense;
      const updatedExpense = await prisma.expense.update({
        where: { id },
        data: {
          ...updateData,
          vatAmount: new Decimal(vatAmount),
          totalAmount: new Decimal(totalAmount)
        },
        include: {
          vendor: true,
          category: true,
          currency: true,
          journalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          }
        }
      });

      // Audit: UPDATE expense (DRAFT)
      await AuditService.log({
        userId: updatedExpense.createdById,
        action: "UPDATE",
        entityType: "Expense",
        entityId: id,
        oldValues: before,
        newValues: updatedExpense,
      });

      return updatedExpense;
    }

    // For POSTED expenses, implement double-entry bookkeeping workflow
    if (expense.status === "POSTED") {
      // Check if there are financial changes that require journal entry updates
      const hasFinancialChanges = 
        updateData.amount !== undefined || 
        updateData.isTaxable !== undefined || 
        updateData.categoryId !== undefined;

      // If no financial changes, just update non-financial fields directly
      if (!hasFinancialChanges) {
        const before = expense;
        const updatedExpense = await prisma.expense.update({
          where: { id },
          data: updateData,
          include: {
            vendor: true,
            category: true,
            currency: true,
            journalEntry: {
              select: {
                id: true,
                referenceNumber: true,
                status: true,
                ...prismaJournalEntryRateSelect
              }
            }
          }
        });

        // Audit: UPDATE expense (DRAFT)
        await AuditService.log({
          userId: updatedExpense.createdById,
          action: "UPDATE",
          entityType: "Expense",
          entityId: id,
          oldValues: before,
          newValues: updatedExpense,
        });

        return updatedExpense;
      }

      // For financial changes, implement the reversal workflow
      const newAmount = Number(updateData.amount ?? expense.amount);
      const newIsTaxable = updateData.isTaxable ?? expense.isTaxable;
      const newCategoryId = updateData.categoryId ?? expense.categoryId;
      
      // Calculate new VAT and total amounts
      const newVatAmount = VATService.isVATEligible(newAmount, newIsTaxable)
        ? VATService.calculateVAT(newAmount, (updateData as any).currencyId ?? expense.currencyId)
        : 0;
      const newTotalAmount = newAmount + newVatAmount;

      // Get the original category name for reversal
      const originalCategory = await prisma.expenseCategory.findUnique({
        where: { id: expense.categoryId },
        include: { glAccount: true }
      });

      if (!originalCategory) {
        throw new Error("Original expense category not found");
      }

      // Step 1: Create reversal journal entry using original expense data
      const reversalParams: CreateExpenseJournalEntryParams = {
        vendorId: expense.vendorId,
        categoryName: originalCategory.name,
        expenseAccountId: originalCategory.glAccountId || undefined,
        amount: Number(expense.amount),
        vatAmount: Number(expense.vatAmount),
        totalAmount: Number(expense.totalAmount),
        currencyId: expense.currencyId,
        transactionDate: expense.transactionDate,
        description: expense.description,
        receiptNumber: expense.receiptNumber || undefined,
        isTaxable: expense.isTaxable,
        paymentMethod: expense.paymentMethod,
        createdById: expense.createdById
      };

      const before = expense;
      const reversalResult = await JournalEntryService.createReversalJournalEntry(reversalParams);

      // Step 2: Update the expense with new amounts and temporarily link to reversal
      const updatedExpense = await prisma.expense.update({
        where: { id },
        data: {
          ...updateData,
          amount: new Decimal(newAmount),
          vatAmount: new Decimal(newVatAmount),
          totalAmount: new Decimal(newTotalAmount),
          journalEntryId: reversalResult.journalEntry.id // Temporarily link to reversal
        },
        include: {
          vendor: true,
          category: true,
          currency: true,
          journalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          }
        }
      });

      // Get the new category name (if category changed)
      const newCategory = await prisma.expenseCategory.findUnique({
        where: { id: newCategoryId },
        include: { glAccount: true }
      });

      if (!newCategory) {
        throw new Error("New expense category not found");
      }
      if (!newCategory.isActive || !newCategory.glAccountId || !newCategory.glAccount?.isActive || !/expense/i.test(String(newCategory.glAccount?.accountType || ""))) {
        throw new Error(`Expense category "${newCategory.name}" has no active expense GL account. Configure its account in Settings > Expense Categories before changing the expense.`);
      }

      // Step 3: Create new journal entry with updated amounts
      const newJournalEntryParams: CreateExpenseJournalEntryParams = {
        vendorId: updatedExpense.vendorId,
        categoryName: newCategory.name,
        expenseAccountId: newCategory.glAccountId,
        amount: newAmount,
        vatAmount: newVatAmount,
        totalAmount: newTotalAmount,
        currencyId: updatedExpense.currencyId,
        transactionDate: updatedExpense.transactionDate,
        description: updatedExpense.description,
        receiptNumber: updatedExpense.receiptNumber || undefined,
        isTaxable: newIsTaxable,
        paymentMethod: updatedExpense.paymentMethod,
        createdById: updatedExpense.createdById
      };

      const newJournalResult = await JournalEntryService.createExpenseJournalEntry(newJournalEntryParams);

      // Step 4: Update expense to link to the new journal entry
      const finalExpense = await prisma.expense.update({
        where: { id },
        data: {
          journalEntryId: newJournalResult.journalEntry.id
        },
        include: {
          vendor: true,
          category: true,
          currency: true,
          journalEntry: {
            select: {
              id: true,
              referenceNumber: true,
              status: true,
              ...prismaJournalEntryRateSelect
            }
          }
        }
      });

      // Audit: UPDATE expense (POSTED with reversal workflow)
      await AuditService.log({
        userId: finalExpense.createdById,
        action: "UPDATE",
        entityType: "Expense",
        entityId: id,
        oldValues: before,
        newValues: finalExpense,
      });

      await VcCacSyncService.recomputeAndPersist({ source: "expenses" }).catch((err: any) => {
        console.error("VcCacSyncService.recomputeAndPersist failed after expense update", err?.message ?? err);
      });

      return finalExpense;
    }

    throw new Error("Cannot update expense with current status");
  }

  /**
   * Delete an expense (soft delete)
   * For DRAFT expenses: Direct soft delete
   * For POSTED expenses: Create reversal entry, then soft delete
   */
  static async deleteExpense(id: string): Promise<void> {
    const expense = await prisma.expense.findUnique({
      where: { id },
      include: { journalEntry: true }
    });

    if (!expense) {
      throw new Error("Expense not found");
    }

    // For DRAFT expenses, just soft delete
    if (expense.status === "DRAFT") {
      const before = expense;
      await prisma.expense.update({
        where: { id },
        data: { isActive: false }
      });
      // Audit: DELETE (soft) expense (DRAFT)
      await AuditService.log({
        userId: before.createdById,
        action: "DELETE",
        entityType: "Expense",
        entityId: id,
        oldValues: before,
      });
      return;
    }

    // For POSTED expenses, create reversal entry before soft delete
    if (expense.status === "POSTED") {
      // Create reversal journal entry to cancel the original transaction
      const reversalParams: CreateExpenseJournalEntryParams = {
        vendorId: expense.vendorId,
        categoryId: expense.categoryId,
        amount: Number(expense.amount),
        vatAmount: Number(expense.vatAmount),
        totalAmount: Number(expense.totalAmount),
        currencyId: expense.currencyId,
        transactionDate: expense.transactionDate,
        description: expense.description,
        receiptNumber: expense.receiptNumber || undefined,
        isTaxable: expense.isTaxable,
        paymentMethod: expense.paymentMethod,
        createdById: expense.createdById
      };

      await JournalEntryService.createReversalJournalEntry(reversalParams);

      // Soft delete the expense
      const before = expense;
      await prisma.expense.update({
        where: { id },
        data: { isActive: false }
      });
      // Audit: DELETE (soft) expense (POSTED)
      await AuditService.log({
        userId: before.createdById,
        action: "DELETE",
        entityType: "Expense",
        entityId: id,
        oldValues: before,
      });

      await VcCacSyncService.recomputeAndPersist({ source: "expenses" }).catch((err: any) => {
        console.error("VcCacSyncService.recomputeAndPersist failed after expense delete", err?.message ?? err);
      });
      return;
    }

    throw new Error("Cannot delete expense with current status");
  }

  /**
   * Get expense summary statistics
   */
  static async getExpenseSummary(params: {
    startDate?: Date;
    endDate?: Date;
    currencyId?: string;
  }): Promise<{
    totalExpenses: number;
    totalVAT: number;
    averageExpense: number;
    expenseCount: number;
    byCategory: Array<{
      categoryName: string;
      total: number;
      count: number;
    }>;
    byVendor: Array<{
      vendorName: string;
      total: number;
      count: number;
    }>;
  }> {
    const { startDate, endDate, currencyId } = params;

    const where: any = { status: "POSTED", isActive: true };
    if (startDate || endDate) {
      where.transactionDate = {};
      if (startDate) where.transactionDate.gte = startDate;
      if (endDate) where.transactionDate.lte = endDate;
    }
    if (currencyId) where.currencyId = currencyId;

    const expenses = await prisma.expense.findMany({
      where,
      include: {
        category: true,
        vendor: true
      }
    });

    const totalExpenses = expenses.reduce((sum, exp) => sum + parseFloat(exp.totalAmount.toString()), 0);
    const totalVAT = expenses.reduce((sum, exp) => sum + parseFloat(exp.vatAmount.toString()), 0);
    const averageExpense = expenses.length > 0 ? totalExpenses / expenses.length : 0;

    // Group by category
    const byCategory = expenses.reduce((acc, exp) => {
      const categoryName = exp.category.name;
      const existing = acc.find(c => c.categoryName === categoryName);
      if (existing) {
        existing.total += parseFloat(exp.totalAmount.toString());
        existing.count += 1;
      } else {
        acc.push({
          categoryName,
          total: parseFloat(exp.totalAmount.toString()),
          count: 1
        });
      }
      return acc;
    }, [] as Array<{ categoryName: string; total: number; count: number }>);

    // Group by vendor
    const byVendor = expenses.reduce((acc, exp) => {
      const vendorName = exp.vendor.name;
      const existing = acc.find(v => v.vendorName === vendorName);
      if (existing) {
        existing.total += parseFloat(exp.totalAmount.toString());
        existing.count += 1;
      } else {
        acc.push({
          vendorName,
          total: parseFloat(exp.totalAmount.toString()),
          count: 1
        });
      }
      return acc;
    }, [] as Array<{ vendorName: string; total: number; count: number }>);

    return {
      totalExpenses,
      totalVAT,
      averageExpense,
      expenseCount: expenses.length,
      byCategory,
      byVendor
    };
  }
}

export default ExpenseService;
