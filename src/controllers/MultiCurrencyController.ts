// @ts-nocheck
import { Request, Response } from 'express';
import { MultiCurrencyService } from '../services/MultiCurrencyService';
import { PrismaClient } from '@prisma/client';

import { prisma } from '../utils/database';
import { prismaInvoiceSnapshotSelect } from '../config/accountingSnapshotResponseSelect';
import { UnrealizedFxReportService } from '../services/UnrealizedFxReportService';
import { parseDate } from "../utils/dateHelper";

interface AuthRequest extends Request {
  user?: {
    id: string;
    email: string;
    role: string;
  };
}

export class MultiCurrencyController {
  /**
   * Create exchange rate
   */
  static async createExchangeRate(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const {
        effectiveDate,
        fromCurrencyId,
        toCurrencyId,
        rate,
        notes
      } = req.body;

      // Validation
      if (!effectiveDate || !fromCurrencyId || !toCurrencyId || rate === undefined || rate === null || rate === '') {
        res.status(400).json({
          error: 'Missing required fields: effectiveDate, fromCurrencyId, toCurrencyId, rate'
        });
        return;
      }
      const numericRate = Number(rate);
      if (!Number.isFinite(numericRate) || numericRate <= 0) {
        res.status(400).json({ success: false, error: 'Exchange rate must be a number greater than zero.' });
        return;
      }

      const exchangeRate = await MultiCurrencyService.createExchangeRate({
        date: parseDate(effectiveDate),
        fromCurrencyId,
        toCurrencyId,
        rate: parseFloat(rate),
        createdById: userId
      });

      res.status(201).json({
        success: true,
        message: 'Exchange rate created successfully',
        data: exchangeRate
      });
    } catch (error: any) {
      console.error('Error creating exchange rate:', error);
      if (error?.code === 'P2002' || /already exists/i.test(String(error?.message || ''))) {
        res.status(409).json({ success: false, error: 'An exchange rate for this date and currency pair already exists. Edit the existing rate instead.' });
        return;
      }
      res.status(500).json({
        error: 'Failed to create exchange rate',
        details: error.message
      });
    }
  }

  /**
   * Convert currency
   */
  static async convertCurrency(req: AuthRequest, res: Response): Promise<void> {
    try {
      const {
        amount,
        fromCurrencyId,
        toCurrencyId,
        date
      } = req.body;

      // Validation
      if (!amount || !fromCurrencyId || !toCurrencyId) {
        res.status(400).json({
          error: 'Missing required fields: amount, fromCurrencyId, toCurrencyId'
        });
        return;
      }

      const result = await MultiCurrencyService.convertCurrency({
        amount: parseFloat(amount),
        fromCurrencyId,
        toCurrencyId,
        date: date ? parseDate(date) : undefined
      });

      res.json({
        success: true,
        data: result
      });
    } catch (error: any) {
      console.error('Error converting currency:', error);
      res.status(500).json({
        error: 'Failed to convert currency',
        details: error.message
      });
    }
  }

  /**
   * Process multi-currency payment
   */
  static async processMultiCurrencyPayment(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const {
        invoiceId,
        paymentCurrencyId,
        paymentAmount,
        exchangeRate
      } = req.body;

      // Validation
      if (!invoiceId || !paymentCurrencyId || !paymentAmount) {
        res.status(400).json({
          error: 'Missing required fields: invoiceId, paymentCurrencyId, paymentAmount'
        });
        return;
      }

      const result = await MultiCurrencyService.processMultiCurrencyPayment({
        invoiceId,
        paymentCurrencyId,
        paymentAmount: parseFloat(paymentAmount),
        exchangeRate: exchangeRate ? parseFloat(exchangeRate) : undefined,
        createdById: userId
      });

      res.json({
        success: true,
        message: 'Multi-currency payment processed successfully',
        data: result
      });
    } catch (error: any) {
      console.error('Error processing multi-currency payment:', error);
      res.status(500).json({
        error: 'Failed to process multi-currency payment',
        details: error.message
      });
    }
  }

  /**
   * Get exchange rates with filtering
   */
  static async getExchangeRates(req: AuthRequest, res: Response): Promise<void> {
    try {
      const {
        fromCurrencyId,
        toCurrencyId,
        dateFrom,
        dateTo,
        page = 1,
        limit = 10
      } = req.query;

      const result = await MultiCurrencyService.getExchangeRates({
        fromCurrencyId: fromCurrencyId as string,
        toCurrencyId: toCurrencyId as string,
        dateFrom: dateFrom ? new Date(dateFrom as string) : undefined,
        dateTo: dateTo ? new Date(dateTo as string) : undefined,
        page: Number.isFinite(parseInt(page as string, 10)) ? parseInt(page as string, 10) : 1,
        limit: Number.isFinite(parseInt(limit as string, 10)) ? parseInt(limit as string, 10) : 10,
        userId: req.user?.id
      });

      res.json({
        success: true,
        data: result
      });
    } catch (error: any) {
      console.error('Error getting exchange rates:', error);
      res.status(500).json({
        error: 'Failed to get exchange rates',
        details: error.message
      });
    }
  }

  /**
   * Get forex gain/loss records
   */
  static async getForexGainLoss(req: AuthRequest, res: Response): Promise<void> {
    try {
      const {
        invoiceId,
        gainLossType,
        dateFrom,
        dateTo,
        page = 1,
        limit = 10
      } = req.query;

      const result = await MultiCurrencyService.getForexGainLoss({
        invoiceId: invoiceId as string,
        gainLossType: gainLossType as string,
        dateFrom: dateFrom ? new Date(dateFrom as string) : undefined,
        dateTo: dateTo ? new Date(dateTo as string) : undefined,
        page: parseInt(page as string),
        limit: parseInt(limit as string)
      });

      res.json({
        success: true,
        data: result
      });
    } catch (error: any) {
      console.error('Error getting forex gain/loss:', error);
      res.status(500).json({
        error: 'Failed to get forex gain/loss',
        details: error.message
      });
    }
  }

  /**
   * Update exchange rate
   */
  static async updateExchangeRate(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const { id } = req.params;
      const updates = req.body;
      if (updates && updates.rate !== undefined) {
        const numericRate = Number(updates.rate);
        if (!Number.isFinite(numericRate) || numericRate <= 0) {
          res.status(400).json({ success: false, error: 'Exchange rate must be a number greater than zero.' });
          return;
        }
      }

      const updatedExchangeRate = await MultiCurrencyService.updateExchangeRate(id, updates, userId);

      res.json({
        success: true,
        message: 'Exchange rate updated successfully',
        data: updatedExchangeRate
      });
    } catch (error: any) {
      console.error('Error updating exchange rate:', error);
      res.status(500).json({
        error: 'Failed to update exchange rate',
        details: error.message
      });
    }
  }

  /**
   * Delete exchange rate
   */
  static async deleteExchangeRate(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const { id } = req.params;

      await MultiCurrencyService.deleteExchangeRate(id, userId);

      res.json({
        success: true,
        message: 'Exchange rate deleted successfully'
      });
    } catch (error: any) {
      console.error('Error deleting exchange rate:', error);
      res.status(500).json({
        error: 'Failed to delete exchange rate',
        details: error.message
      });
    }
  }

  /**
   * Get multi-currency dashboard data
   */
  static async getMultiCurrencyDashboard(req: AuthRequest, res: Response): Promise<void> {
    try {
      const [
        totalExchangeRates,
        activeExchangeRates,
        totalForexGainLoss,
        totalGains,
        totalLosses,
        recentExchangeRates,
        recentForexGainLoss
      ] = await Promise.all([
        prisma.exchangeRate.count(),
        prisma.exchangeRate.count({ where: { isActive: true } }),
        prisma.forexGainLoss.count(),
        prisma.forexGainLoss.aggregate({
          where: { gainLossType: 'GAIN' },
          _sum: { gainLossAmount: true }
        }),
        prisma.forexGainLoss.aggregate({
          where: { gainLossType: 'LOSS' },
          _sum: { gainLossAmount: true }
        }),
        prisma.exchangeRate.findMany({
          orderBy: { date: 'desc' },
          take: 10,
          include: {
            fromCurrency: {
              select: {
                code: true,
                name: true,
                symbol: true
              }
            },
            toCurrency: {
              select: {
                code: true,
                name: true,
                symbol: true
              }
            }
          }
        }),
        prisma.forexGainLoss.findMany({
          orderBy: { transactionDate: 'desc' },
          take: 10,
          include: {
            invoice: {
              select: {
                id: true,
                invoiceNumber: true,
                totalAmount: true,
                ...prismaInvoiceSnapshotSelect
              }
            },
            fromCurrency: {
              select: {
                code: true,
                symbol: true
              }
            },
            toCurrency: {
              select: {
                code: true,
                symbol: true
              }
            }
          }
        })
      ]);

      res.json({
        success: true,
        data: {
          totalExchangeRates,
          activeExchangeRates,
          totalForexGainLoss,
          totalGains: Number(totalGains._sum.gainLossAmount || 0),
          totalLosses: Number(totalLosses._sum.gainLossAmount || 0),
          recentExchangeRates,
          recentForexGainLoss
        }
      });
    } catch (error: any) {
      console.error('Error getting multi-currency dashboard:', error);
      res.status(500).json({
        error: 'Failed to get multi-currency dashboard',
        details: error.message
      });
    }
  }

  /**
   * Calculate forex gain/loss
   */
  static async calculateForexGainLoss(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { invoiceId, paymentCurrency, paymentAmount } = req.body;

      // Validation
      if (!invoiceId || !paymentCurrency || !paymentAmount) {
        res.status(400).json({
          error: 'Missing required fields: invoiceId, paymentCurrency, paymentAmount'
        });
        return;
      }

      const result = await MultiCurrencyService.calculateForexGainLoss(
        invoiceId, 
        paymentCurrency, 
        paymentAmount
      );

      res.json({
        success: true,
        data: result
      });
    } catch (error: any) {
      console.error('Error calculating forex gain/loss:', error);
      res.status(500).json({
        error: 'Failed to calculate forex gain/loss',
        details: error.message
      });
    }
  }

  /**
   * Post forex gain/loss
   */
  static async postForexGainLoss(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const { amount, currency, gainLoss } = req.body;

      // Validation
      if (!amount || !currency || !gainLoss) {
        res.status(400).json({
          error: 'Missing required fields: amount, currency, gainLoss'
        });
        return;
      }

      if (!['GAIN', 'LOSS'].includes(gainLoss)) {
        res.status(400).json({
          error: 'Invalid gainLoss. Must be GAIN or LOSS'
        });
        return;
      }

      const result = await MultiCurrencyService.postForexGainLoss(
        amount, 
        currency, 
        gainLoss, 
        userId
      );

      res.json({
        success: true,
        message: 'Forex gain/loss posted successfully',
        data: result
      });
    } catch (error: any) {
      console.error('Error posting forex gain/loss:', error);
      res.status(500).json({
        error: 'Failed to post forex gain/loss',
        details: error.message
      });
    }
  }

  /**
   * Reconcile multi-currency invoice
   */
  static async reconcileMultiCurrencyInvoice(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { invoiceId } = req.params;

      if (!invoiceId) {
        res.status(400).json({
          error: 'Missing required parameter: invoiceId'
        });
        return;
      }

      const result = await MultiCurrencyService.reconcileMultiCurrencyInvoice(invoiceId);

      res.json({
        success: true,
        data: result
      });
    } catch (error: any) {
      console.error('Error reconciling multi-currency invoice:', error);
      res.status(500).json({
        error: 'Failed to reconcile multi-currency invoice',
        details: error.message
      });
    }
  }

  /**
   * Revalue foreign currency bank account
   */
  static async revalueForeignCurrencyBank(req: AuthRequest, res: Response): Promise<void> {
    // retired: it valued the whole bank ledger at one rate and booked the full movement again on every run (FX-01)
    res.status(410).json({ success: false, message: 'Bank revaluation is part of the month-end revaluation: GET/POST /api/accounting/multi-currency/revaluation.' });
    return;
    try {
      const userId = req.user?.id;
      if (!userId) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }

      const { bankId } = req.params;
      const { newExchangeRate, revaluationDate, baseCurrencyId, oldExchangeRateDate } = req.body;

      // Validation
      if (!bankId || !newExchangeRate || !baseCurrencyId) {
        res.status(400).json({
          error: 'Missing required fields: bankId, newExchangeRate, baseCurrencyId'
        });
        return;
      }

      const result = await MultiCurrencyService.revalueForeignCurrencyBank(
        bankId,
        parseFloat(newExchangeRate),
        revaluationDate ? parseDate(revaluationDate) : new Date(),
        baseCurrencyId,
        userId,
        oldExchangeRateDate ? parseDate(oldExchangeRateDate) : undefined
      );

      res.json({
        success: true,
        message: 'Foreign currency bank revalued successfully',
        data: result
      });
    } catch (error: any) {
      console.error('Error revaluing foreign currency bank:', error);
      res.status(500).json({
        error: 'Failed to revalue foreign currency bank',
        details: error.message
      });
    }
  }

  /**
   * Month-end unrealized FX: open AR revalued at current rates vs original post/sent rates.
   * GET ?asOfDate=2026-03-31 (optional; defaults to now)
   */
  static async getUnrealizedFxReport(req: AuthRequest, res: Response): Promise<void> {
    try {
      const raw = req.query.asOfDate as string | undefined;
      let asOfDate: Date | undefined;
      if (raw) {
        asOfDate = new Date(raw);
        if (Number.isNaN(asOfDate.getTime())) {
          res.status(400).json({ success: false, error: 'Invalid asOfDate' });
          return;
        }
      }

      const data = await UnrealizedFxReportService.run(asOfDate);
      res.json({ success: true, data });
    } catch (error: any) {
      console.error('Error running unrealized FX report:', error);
      res.status(500).json({
        success: false,
        error: 'Failed to run unrealized FX report',
        details: error.message,
      });
    }
  }
}
