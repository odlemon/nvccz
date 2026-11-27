// @ts-nocheck
import { Request, Response } from "express";
import { ResponseHelper } from "../utils/responseHelper";
import { CashbookBatchImportService } from "../services/CashbookBatchImportService";
import multer from 'multer';

interface AuthRequest extends Request {
  user?: {
    id: string;
    email: string;
    roleId: string;
  };
}

// Configure multer for file upload
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    if (/\.(csv|xlsx|xls)$/i.test(file.originalname) || file.mimetype === 'text/csv') {
      cb(null, true);
    } else {
      cb(new Error('Only CSV or Excel (.xlsx) files are allowed'));
    }
  }
});

/** What this user may do with a batch right now; the UI shows only these actions. */
function batchAccess(batch: any, user: any, canPostLedger: (u: any) => boolean) {
  const approver = canPostLedger(user);
  const draft = batch.status === 'DRAFT';
  const awaiting = !!batch.approvalRequestedAt;
  const mine = batch.createdById === user?.id;
  return {
    canEdit: draft && !awaiting && (mine || approver),
    canDelete: draft && (mine || approver),
    canExport: mine || approver,
    canPost: draft && approver,
    canSubmit: draft && !awaiting && !approver && mine,
    awaitingApproval: draft && awaiting,
    isApprover: approver,
  };
}

export default class CashbookBatchImportController {
  
  /**
   * Import CSV file and create batch
   * POST /api/cashbook/batches/import
   */
  static async importCSV(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      if (!req.file) {
        return ResponseHelper.badRequest(res, 'Choose a CSV or Excel file to upload.');
      }
      
      // An empty file is reported like any other problem, with the same shape
      if (req.file.size === 0) {
        return res.status(400).json({ success: false, message: 'The file is empty. Nothing was imported.', errors: ['Row 1, (file): The file is empty.'], rowErrors: [{ row: 1, column: '(file)', message: 'The file is empty.' }], totalRows: 0 });
      }
      
      const dryRun = String(req.query?.validateOnly || req.body?.validateOnly || '') === 'true';
      const result = await CashbookBatchImportService.importCSV(
        req.file.buffer,
        req.file.originalname,
        userId,
        { dryRun, defaultBank: String(req.body?.bankId || req.body?.bankName || '').trim() || undefined, source: String(req.body?.source || '').trim() || undefined }
      );
      
      return ResponseHelper.success(res, dryRun ? 'The file is valid; nothing was imported.' : 'File imported successfully', result);
      
    } catch (error: any) {
      if (error?.code === 'CASHBOOK_BATCH_VALIDATION') {
        return res.status(400).json({
          success: false,
          message: error.message,
          errors: Array.isArray(error.errors) ? error.errors : [],
          rowErrors: Array.isArray(error.rowErrors) ? error.rowErrors : [],
          totalRows: error.totalRows ?? 0,
        });
      }
      // a business rule raised below the controller (for example a reconciled period) keeps its own status and wording
      if (error?.statusCode >= 400 && error?.statusCode < 500) {
        return res.status(error.statusCode).json({ success: false, message: error.message, errors: [error.message] });
      }
      console.error('❌ Error in CashbookBatchImportController.importCSV:', error);
      console.error('Error details:', {
        message: error.message,
        code: error.code,
        stack: error.stack,
        response: error.response?.data
      });
      
      // Extract meaningful error message (already formatted by service)
      let errorMessage = error.message || 'Unknown error occurred';
      
      // Handle specific error types
      if (error.message?.includes('CSV file is empty') || error.message?.includes('empty')) {
        return ResponseHelper.badRequest(res, 'CSV file is empty', errorMessage);
      }
      
      if (error.message?.includes('No transactions found') || error.message?.includes('must have at least')) {
        return ResponseHelper.badRequest(res, 'Invalid CSV format', errorMessage);
      }
      
      if (error.message?.includes('No valid transactions')) {
        return ResponseHelper.badRequest(res, 'No valid transactions found', errorMessage);
      }
      
      if (error.message?.includes('must have a') || error.message?.includes('column')) {
        return ResponseHelper.badRequest(res, 'Invalid CSV format', errorMessage);
      }
      
      // Check for Prisma errors
      if (error.code === 'P2002') {
        return ResponseHelper.conflict(res, 'Duplicate entry detected', errorMessage);
      }
      
      if (error.code === 'P2025') {
        return ResponseHelper.notFound(res, 'Resource not found', errorMessage);
      }
      
      // Return the actual error message in the response
      return ResponseHelper.error(res, 'Failed to import CSV', errorMessage);
    }
  }
  
  /**
   * Post batch to GL
   * POST /api/cashbook/batches/:batchId/post
   */
  static async postBatch(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      const { batchId } = req.params;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      const { canPostLedger, CashbookApprovalService } = await import('../services/CashbookApprovalService');
      if (!canPostLedger((req as any).user)) {
        // a preparer asks; an approver posts (journals are built at approval)
        const batch = await CashbookApprovalService.requestBatchPost(batchId, (req as any).user);
        return ResponseHelper.success(res, 'Batch sent for approval. Nothing is posted until an approver approves it.', { batchId, status: batch.status, pendingApproval: true });
      }
      const result = await CashbookBatchImportService.postBatch(batchId, userId);
      // an approver posting directly leaves the same record as the approval path: who, when, which batch
      try { const { default: AuditService } = await import('../services/AuditService'); await AuditService.log({ userId, action: 'POST', entityType: 'CashbookBatch', entityId: batchId, newValues: { status: 'POSTED', postedBy: userId, entries: (result as any)?.totalTransactions } }); } catch { /* the post stands even if the log write fails */ }
      
      return ResponseHelper.success(res, 'Batch posted successfully', result);
      
    } catch (error: any) {
      if (error?.statusCode >= 400 && error?.statusCode < 500) return res.status(error.statusCode).json({ success: false, message: error.message });
      if (/already posted|empty batch|not pending|same currency|bank-to-bank|locked|closed|not found/i.test(String(error?.message))) return res.status(409).json({ success: false, message: error.message });
      console.error('Error in CashbookBatchImportController.postBatch:', error);
      // the failure may have happened after the commit (lost acknowledgement): confirm the real state so the message is never false
      try {
        const { prisma: pdb } = await import('../utils/database');
        const now = await pdb.cashbookBatch.findUnique({ where: { id: req.params.batchId }, select: { status: true } });
        if (now?.status === 'POSTED') return res.status(202).json({ success: true, message: 'The batch WAS posted (all entries, once) but the confirmation did not reach you. Do not post it again; refresh the batch to see its status.', data: { batchId: req.params.batchId, status: 'POSTED', confirmationLost: true } });
      } catch { /* fall through to the standard failure message */ }
      // posting is all-or-nothing: tell the user the batch stayed unposted and why (internal database text is not shown)
      const cause = String(error?.message || '').trim();
      const showable = cause && !/prisma|invocation|\$queryRaw|ECONN|ETIMEDOUT/i.test(cause) ? cause.slice(0, 300) : '';
      return ResponseHelper.error(res, showable ? `The batch was not posted and nothing was changed. Cause: ${showable}` : 'The batch was not posted and nothing was changed. Try again, and tell support if it keeps failing.', cause);
    }
  }
  
  /**
   * Get batch details with transactions
   * GET /api/cashbook/batches/:batchId
   */
  static async getBatch(req: Request, res: Response) {
    try {
      const { batchId } = req.params;
      const user = (req as any).user;
      const { canPostLedger } = await import('../services/CashbookApprovalService');

      const batch: any = await CashbookBatchImportService.getBatchDetails(batchId);
      if (batch.createdById !== user?.id && !canPostLedger(user)) {
        return res.status(403).json({ success: false, message: 'You can only open batches you prepared.' });
      }

      return ResponseHelper.success(res, 'Batch retrieved successfully', { ...batch, access: batchAccess(batch, user, canPostLedger) });

    } catch (error: any) {
      if (/not found/i.test(String(error?.message))) return res.status(404).json({ success: false, message: error.message });
      console.error('Error in CashbookBatchImportController.getBatch:', error);
      return ResponseHelper.error(res, 'Failed to get batch', error.message);
    }
  }
  
  /**
   * List all batches with pagination and filtering
   * GET /api/cashbook/batches
   */
  static async listBatches(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      const { page = 1, limit = 10, status, currencyId } = req.query;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      // a preparer sees the batches they made; an approver (manage_ledger) sees every batch so a maker's draft or
      // submitted batch can be reviewed and posted
      const { canPostLedger } = await import('../services/CashbookApprovalService');
      const result = await CashbookBatchImportService.listBatches(
        parseInt(page as string),
        parseInt(limit as string),
        status as string,
        userId,
        currencyId as string | undefined,
        canPostLedger((req as any).user)
      );
      const user = (req as any).user;
      result.batches = result.batches.map((b: any) => ({ ...b, access: batchAccess(b, user, canPostLedger) }));
      
      return ResponseHelper.success(res, 'Batches retrieved successfully', result);
      
    } catch (error: any) {
      console.error('Error in CashbookBatchImportController.listBatches:', error);
      return ResponseHelper.error(res, 'Failed to list batches', error.message);
    }
  }
  
  /**
   * Update batch details
   * PUT /api/cashbook/batches/:batchId
   */
  static async updateBatch(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      const { batchId } = req.params;
      // status is never taken from the client: posting and approval have their own endpoints
      const { name, description, lines, addLines } = req.body || {};

      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }

      const result = await CashbookBatchImportService.updateBatch(
        batchId,
        { name, description, lines, addLines },
        userId,
        (req as any).user
      );

      return ResponseHelper.success(res, 'Batch updated successfully', result);

    } catch (error: any) {
      if (error?.statusCode >= 400 && error?.statusCode < 500) return res.status(error.statusCode).json({ success: false, message: error.message, errors: error.errors });
      console.error('Error in CashbookBatchImportController.updateBatch:', error);
      return ResponseHelper.error(res, 'Failed to update batch', error.message);
    }
  }
  
  /**
   * Delete batch
   * DELETE /api/cashbook/batches/:batchId
   */
  static async deleteBatch(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      const { batchId } = req.params;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      const result = await CashbookBatchImportService.deleteBatch(batchId, userId, (req.body && (req.body as any).reason) || (req.query as any)?.reason, (req as any).user);
      
      return ResponseHelper.success(res, 'Batch deleted successfully', result);
      
    } catch (error: any) {
      console.error('Error in CashbookBatchImportController.deleteBatch:', error);
      if (error?.status) return res.status(error.status).json({ success: false, message: error.message });
      return ResponseHelper.error(res, 'Failed to delete batch', error.message);
    }
  }

  /**
   * Export single batch to CSV
   * GET /api/cashbook/batches/:batchId/export
   */
  static async exportBatch(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      const { batchId } = req.params;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      const { canPostLedger } = await import('../services/CashbookApprovalService');
      const result = await CashbookBatchImportService.exportBatch(batchId, userId, canPostLedger((req as AuthRequest).user));
      
      if (!result.success) {
        return ResponseHelper.badRequest(res, result.message);
      }
      
      return ResponseHelper.success(res, result.message, result.data);
      
    } catch (error: any) {
      console.error('Error in CashbookBatchImportController.exportBatch:', error);
      return ResponseHelper.error(res, 'Failed to export batch', error.message);
    }
  }

  /**
   * Export all batches for user to CSV
   * GET /api/cashbook/batches/export/all
   */
  static async exportAllBatches(req: Request, res: Response) {
    try {
      const userId = (req as AuthRequest).user?.id;
      
      if (!userId) {
        return ResponseHelper.unauthorized(res, 'User not authenticated.');
      }
      
      const result = await CashbookBatchImportService.exportAllBatches(userId);
      
      if (!result.success) {
        return ResponseHelper.badRequest(res, result.message);
      }
      
      return ResponseHelper.success(res, result.message, result.data);
      
    } catch (error: any) {
      console.error('Error in CashbookBatchImportController.exportAllBatches:', error);
      return ResponseHelper.error(res, 'Failed to export batches', error.message);
    }
  }

  /**
   * Get CSV import template
   * GET /api/cashbook/batches/import/template
   */
  static async getTemplate(req: Request, res: Response) {
    try {
      const template = await CashbookBatchImportService.generateTemplate();
      
      // Set response headers
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="cashbook_batch_import_template.csv"');
      
      // Send template
      res.send(template);
      
    } catch (error: any) {
      console.error('Error in CashbookBatchImportController.getTemplate:', error);
      return ResponseHelper.error(res, 'Failed to get template', error.message);
    }
  }
}

// Export multer middleware for use in routes
export { upload };
