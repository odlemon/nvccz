// @ts-nocheck
import { Request, Response } from "express";
import { AuthRequest } from "../middleware/authenticate";
import ExpenseService, { CreateExpenseParams } from "../services/ExpenseService";
import { parseDate } from "../utils/dateHelper";
import { prisma } from "../utils/database";
import { ExpenseBulkImportService } from "../services/ExpenseBulkImportService";

export class ExpenseController {
  async returnExpenseForCorrection(req: AuthRequest, res: Response) {
    try {
      const { userHasEffectivePermission } = await import("../config/cfoModulePermissions");
      if (!userHasEffectivePermission(req.user, "manage_ledger")) {
        return res.status(403).json({ success: false, message: "You do not have permission to review expenses." });
      }
      const expense = await ExpenseService.returnExpenseForCorrection(
        req.params.id,
        req.user!.id,
        String(req.body?.reason || ""),
      );
      return res.status(200).json({ success: true, message: "Expense returned for correction.", data: expense });
    } catch (error: any) {
      const message = error?.message || "Could not return the expense for correction.";
      const status = message === "Expense not found" ? 404 : 400;
      return res.status(status).json({ success: false, message });
    }
  }

  async previewBulkImport(req: AuthRequest, res: Response) {
    try {
      if (!req.file?.buffer) return res.status(400).json({ success: false, message: "Choose an expense CSV or Excel file." });
      const result = await ExpenseBulkImportService.preview(req.file.buffer, req.file.originalname);
      return res.status(200).json({ success: true, data: result });
    } catch (error: any) {
      return res.status(error?.statusCode || 400).json({ success: false, message: error?.message || "Could not validate the expense file." });
    }
  }

  async bulkImport(req: AuthRequest, res: Response) {
    try {
      if (!req.file?.buffer) return res.status(400).json({ success: false, message: "Choose an expense CSV or Excel file." });
      const result = await ExpenseBulkImportService.import(req.file.buffer, req.file.originalname, req.user!.id);
      return res.status(result.failed ? 207 : 201).json({ success: true, message: `${result.imported} expense(s) submitted for approval.`, data: result });
    } catch (error: any) {
      return res.status(error?.statusCode || 500).json({ success: false, message: error?.message || "Could not import expenses.", details: error?.details });
    }
  }

  /**
   * Create a new expense
   */
  async createExpense(req: AuthRequest, res: Response) {
    try {
      const {
        vendorId,
        category,
        categoryId,
        amount,
        currencyId,
        transactionDate,
        description,
        receiptNumber,
        isTaxable,
        paymentMethod
      } = req.body;

      let resolvedCategoryName: string | null = null;
      let selectedExpenseCategory: any = null;
      const requestedCategoryId = String(categoryId ?? "").trim();
      const requestedCategoryName = String(category ?? "").trim();
      if (requestedCategoryId) {
        selectedExpenseCategory = await prisma.expenseCategory.findFirst({
          where: { id: requestedCategoryId, isActive: true },
          include: { glAccount: true },
        });
      } else if (requestedCategoryName) {
        selectedExpenseCategory = await prisma.expenseCategory.findFirst({
          where: { name: requestedCategoryName, isActive: true },
          include: { glAccount: true },
        });
      }
      if (!selectedExpenseCategory) {
        const configuredCategories = await prisma.expenseCategory.findMany({
          where: { isActive: true },
          orderBy: { name: "asc" },
          select: { name: true },
        });
        const categoryNames = configuredCategories.map((item: any) => item.name);
        return res.status(400).json({
          success: false,
          message: categoryNames.length
            ? `Invalid category. Must be one of the active configured categories: ${categoryNames.join(", ")}`
            : "No active expense categories are configured. Ask an Accounting administrator to configure one in Settings > Expense Categories.",
        });
      }
      if (
        !selectedExpenseCategory.glAccountId ||
        !selectedExpenseCategory.glAccount?.isActive ||
        !/expense/i.test(String(selectedExpenseCategory.glAccount?.accountType || ""))
      ) {
        return res.status(400).json({
          success: false,
          message: `Expense category "${selectedExpenseCategory.name}" must be mapped to an active expense ledger account before it can be used.`,
        });
      }
      resolvedCategoryName = selectedExpenseCategory.name;

      if (
        !vendorId ||
        !resolvedCategoryName ||
        amount == null ||
        amount === "" ||
        !currencyId ||
        !transactionDate ||
        !description
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Missing required fields: vendorId, category or categoryId, amount, currencyId, transactionDate, description",
        });
      }

      const expenseParams: CreateExpenseParams = {
        vendorId,
        category: resolvedCategoryName,
        amount: parseFloat(amount),
        currencyId,
        transactionDate: parseDate(transactionDate),
        description,
        receiptNumber,
        isTaxable: Boolean(isTaxable),
        paymentMethod,
        createdById: req.user!.id,
        // paid from this bank account (its ledger account is credited, and the payment is a cashbook line)
        ...(req.body?.bankId ? { bankId: String(req.body.bankId) } : {}),
        // a VAT rate chosen on the expense overrides the currency default (Settings > VAT rates)
        vatRate: req.body?.vatRate != null && req.body.vatRate !== "" && Number(req.body.vatRate) >= 0 && Number(req.body.vatRate) <= 1 ? Number(req.body.vatRate) : undefined,
      } as any;

      const expense = await ExpenseService.createExpense(expenseParams);

      res.status(201).json({
        success: true,
        message: "Expense created successfully",
        data: expense
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: "Failed to create expense",
        error: error.message
      });
    }
  }

  /**
   * Get expense by ID
   */
  async getExpenseById(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params;

      const expense = await ExpenseService.getExpenseById(id);

      if (!expense) {
        return res.status(404).json({
          success: false,
          message: "Expense not found"
        });
      }

      res.status(200).json({
        success: true,
        data: expense
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: "Failed to get expense",
        error: error.message
      });
    }
  }

  /**
   * Get all expenses with filtering and pagination
   */
  async getExpenses(req: AuthRequest, res: Response) {
    try {
      const {
        page = 1,
        limit = 10,
        vendorId,
        categoryId,
        currencyId,
        startDate,
        endDate,
        status
      } = req.query;

      const params = {
        page: parseInt(page as string),
        limit: parseInt(limit as string),
        vendorId: vendorId as string,
        categoryId: categoryId as string,
        currencyId: currencyId as string,
        startDate: startDate ? parseDate(startDate as string) : undefined,
        endDate: endDate ? parseDate(endDate as string) : undefined,
        status: status as string
      };

      const result = await ExpenseService.getExpenses(params);

      res.status(200).json({
        success: true,
        data: result.expenses,
        pagination: {
          page: result.page,
          limit: result.limit,
          total: result.total,
          totalPages: result.totalPages
        }
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: "Failed to get expenses",
        error: error.message
      });
    }
  }

  /**
   * Update an expense
   * Now supports updating both DRAFT and POSTED expenses with proper double-entry bookkeeping
   */
  async updateExpense(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params;
      const updateData = req.body;

      // Remove fields that shouldn't be updated
      delete updateData.id;
      delete updateData.createdById;
      delete updateData.createdAt;
      delete updateData.updatedAt;
      delete updateData.journalEntryId; // Don't allow direct journal entry updates

      // Prevent category changes - category cannot be modified
      if (updateData.category) {
        return res.status(400).json({
          success: false,
          message: "Category cannot be changed after expense creation. Please create a new expense with the correct category."
        });
      }

      // Convert amount to number if provided
      if (updateData.amount) {
        updateData.amount = parseFloat(updateData.amount);
      }

      // Convert transactionDate to Date if provided
      if (updateData.transactionDate) {
        updateData.transactionDate = parseDate(updateData.transactionDate);
      }

      // Convert isTaxable to boolean if provided
      if (updateData.isTaxable !== undefined) {
        updateData.isTaxable = Boolean(updateData.isTaxable);
      }

      const updatedExpense = await ExpenseService.updateExpense(id, updateData, req.user!.id);

      res.status(200).json({
        success: true,
        message: "Expense updated successfully",
        data: updatedExpense
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: "Failed to update expense",
        error: error.message
      });
    }
  }

  /**
   * Delete an expense (soft delete)
   */
  async deleteExpense(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params;

      await ExpenseService.deleteExpense(id);

      res.status(200).json({
        success: true,
        message: "Expense deleted successfully"
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: "Failed to delete expense",
        error: error.message
      });
    }
  }

  /**
   * Get expense summary statistics
   */
  async getExpenseSummary(req: AuthRequest, res: Response) {
    try {
      const { startDate, endDate, currencyId } = req.query;

      const params = {
        startDate: startDate ? parseDate(startDate as string) : undefined,
        endDate: endDate ? parseDate(endDate as string) : undefined,
        currencyId: currencyId as string
      };

      const summary = await ExpenseService.getExpenseSummary(params);

      res.status(200).json({
        success: true,
        data: summary
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: "Failed to get expense summary",
        error: error.message
      });
    }
  }

  /**
   * Calculate VAT for a given amount (preview)
   */
  async calculateVAT(req: AuthRequest, res: Response) {
    try {
      const { amount, isTaxable } = req.body;

      if (!amount) {
        return res.status(400).json({
          success: false,
          message: "Amount is required"
        });
      }

      const numericAmount = parseFloat(amount);
      const taxable = Boolean(isTaxable);

      // Import VATService here to avoid circular dependency
      const { VATService } = await import("../services/VATService");
      await VATService.refreshActiveVatRate().catch(() => undefined);
      const vatCurrencyId = (req.body?.currencyId || req.query?.currencyId || null) as string | null;

      const vatAmount = VATService.isVATEligible(numericAmount, taxable) 
        ? VATService.calculateVAT(numericAmount, vatCurrencyId) 
        : 0;
      const totalAmount = numericAmount + vatAmount;

      res.status(200).json({
        success: true,
        data: {
          amount: numericAmount,
          baseAmount: numericAmount,
          vatAmount,
          totalAmount,
          vatRate: VATService.getVATRate(vatCurrencyId),
          isTaxable: taxable
        }
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        message: "Failed to calculate VAT",
        error: error.message
      });
    }
  }
}

export const expenseController = new ExpenseController();
