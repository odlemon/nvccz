// @ts-nocheck
import { PrismaClient } from '@prisma/client';
import { Decimal } from 'decimal.js';
import csv from 'csv-parser';
import * as XLSX from 'xlsx';

import { prisma } from '../utils/database';

/** Parsed row from the standard bank statement format (image format) */
export interface BankStatementRow {
  transactionDate: Date;
  valueDate?: Date | null;
  reference?: string | null;
  description: string;
  debitAmount: number;
  creditAmount: number;
  balance?: number | null;
}

/** Result of parsing the bank statement CSV (template format like the image) */
export interface ParsedBankStatement {
  accountNumber?: string | null;
  accountCurrency?: string | null;
  openingBalance?: number | null;
  closingBalance?: number | null;
  items: BankStatementRow[];
}

interface BankTransactionData {
  transactionDate: Date;
  description: string;
  amount: Decimal;
  reference?: string;
}

interface UploadResult {
  reconciliationId: string;
  fileName: string;
  fileUrl: string;
  success: boolean;
  message: string;
}

/** Parse date from DD-Mon-YYYY (e.g. 03-Apr-2020) or ISO */
function parseStatementDate(s: string | number | Date): Date | null {
  if (s instanceof Date) return Number.isNaN(s.getTime()) ? null : s;
  if (typeof s === 'number' && Number.isFinite(s)) {
    const parts = XLSX.SSF.parse_date_code(s);
    return parts ? new Date(parts.y, parts.m - 1, parts.d) : null;
  }
  if (!s || typeof s !== 'string') return null;
  const trimmed = s.trim();
  if (!trimmed) return null;
  const dayFirst = trimmed.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
  if (dayFirst) {
    const [, d, m, y] = dayFirst;
    const parsed = new Date(Number(y), Number(m) - 1, Number(d));
    return parsed.getFullYear() === Number(y) && parsed.getMonth() === Number(m) - 1 && parsed.getDate() === Number(d) ? parsed : null;
  }
  const d = new Date(trimmed);
  if (!isNaN(d.getTime())) return d;
  return null;
}

/** Parse number from string (strip commas, allow minus) */
function parseNumber(s: string): number | null {
  if (s === undefined || s === null || s === '') return null;
  const raw = String(s).trim();
  if (!raw) return null;
  if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)$/.test(raw)) return null;
  const str = raw.replace(/,/g, '');
  const n = Number(str);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse CSV in the standard bank statement format:
 * Optional rows: "Account Number", value; "Account Currency", value; "Opening Balance", value; "Closing Balance", value.
 * Then a header row: Transaction Date, Value Date, Reference, Description, Debit, Credit, Balance.
 * Then data rows.
 */
export function parseBankStatementCSV(fileBuffer: Buffer): ParsedBankStatement {
  const text = fileBuffer.toString('utf-8');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  return parseBankStatementRows(lines.map(parseCSVLine));
}

/** Parse the same standard template from the first worksheet of an Excel workbook. */
export function parseBankStatementExcel(fileBuffer: Buffer): ParsedBankStatement {
  if (!fileBuffer?.length) throw new Error('The uploaded statement arrived empty; choose the file again.');
  const workbook = XLSX.read(fileBuffer, { type: 'buffer', cellDates: true });
  const sheetName = workbook.SheetNames.find((name) => XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: true }).length);
  if (!sheetName) throw new Error('The Excel statement has no worksheet data.');
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, raw: true, defval: '' }) as any[][];
  return parseBankStatementRows(rows.map((row) => row.map((value) => value instanceof Date ? value.toISOString().slice(0, 10) : value == null ? '' : String(value))));
}

function parseBankStatementRows(rows: string[][]): ParsedBankStatement {
  const result: ParsedBankStatement = { items: [] };
  let headerIndex = -1;
  const normalizeHeader = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');
  const headerAliases: Record<string, string[]> = {
    transactionDate: ['transactiondate', 'date'],
    valueDate: ['valuedate'],
    reference: ['reference', 'referencenumber', 'ref'],
    description: ['description', 'details', 'narration', 'transactiondescription'],
    debit: ['debit', 'debits', 'withdrawal', 'withdrawals', 'moneyout'],
    credit: ['credit', 'credits', 'deposit', 'deposits', 'moneyin'],
    balance: ['balance', 'runningbalance'],
  };
  let columns: Record<string, number> = {};

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const first = (row[0] || '').trim();
    if (/^account\s*number$/i.test(first) && row[1] !== undefined) {
      result.accountNumber = row[1].trim() || null;
      continue;
    }
    if (/^account\s*currency$/i.test(first) && row[1] !== undefined) {
      result.accountCurrency = row[1].trim() || null;
      continue;
    }
    if (/^opening\s*balance$/i.test(first) && row[1] !== undefined) {
      result.openingBalance = parseNumber(row[1]);
      continue;
    }
    if (/^closing\s*balance$/i.test(first) && row[1] !== undefined) {
      result.closingBalance = parseNumber(row[1]);
      continue;
    }
    const normalized = row.map((cell) => normalizeHeader(cell || ''));
    const mapped: Record<string, number> = {};
    for (const [field, aliases] of Object.entries(headerAliases)) {
      const index = normalized.findIndex((value) => aliases.includes(value));
      if (index >= 0) mapped[field] = index;
    }
    if (mapped.transactionDate !== undefined || mapped.description !== undefined || mapped.debit !== undefined || mapped.credit !== undefined) {
      headerIndex = i;
      columns = mapped;
      break;
    }
  }

  if (headerIndex < 0) {
    throw new Error('This file is not a bank statement template: required columns Transaction Date, Description, Debit, and Credit were not found. Download the CSV or Excel template and fill it in.');
  }
  const requiredFields = ['transactionDate', 'description', 'debit', 'credit'];
  const missing = requiredFields.filter((field) => columns[field] === undefined);
  if (missing.length) {
    const labels: Record<string, string> = { transactionDate: 'Transaction Date', description: 'Description', debit: 'Debit', credit: 'Credit' };
    throw new Error(`This file is missing required bank statement columns: ${missing.map((field) => labels[field]).join(', ')}. Download the CSV or Excel template and use its column headings.`);
  }
  const dataStart = headerIndex + 1;
  const col = (r: string[], field: string) => {
    const index = columns[field];
    return index !== undefined && r[index] !== undefined ? r[index].trim() : '';
  };

  for (let i = dataStart; i < rows.length; i++) {
    const r = rows[i];
    if (!r.some((cell) => String(cell || '').trim())) continue;
    const transactionDateText = col(r, 'transactionDate');
    const transactionDate = parseStatementDate(transactionDateText);
    const valueDateText = col(r, 'valueDate');
    const valueDate = (valueDateText ? parseStatementDate(valueDateText) : null) || transactionDate;
    const reference = col(r, 'reference') || null;
    const description = col(r, 'description');
    const debitText = col(r, 'debit');
    const creditText = col(r, 'credit');
    const debit = parseNumber(debitText);
    const credit = parseNumber(creditText);
    const balanceText = col(r, 'balance');
    const balance = balanceText ? parseNumber(balanceText) : null;

    if (!transactionDate) throw new Error(`Bank statement row ${i + 1} has an invalid or missing Transaction Date.`);
    if (!description) throw new Error(`Bank statement row ${i + 1} has no Description.`);
    if (debitText && debit === null) throw new Error(`Bank statement row ${i + 1} has an invalid Debit amount.`);
    if (creditText && credit === null) throw new Error(`Bank statement row ${i + 1} has an invalid Credit amount.`);
    if (balanceText && balance === null) throw new Error(`Bank statement row ${i + 1} has an invalid Balance amount.`);

    const debitAmount = debit != null && debit > 0 ? debit : 0;
    const creditAmount = credit != null && credit > 0 ? credit : 0;
    if (debitAmount === 0 && creditAmount === 0) throw new Error(`Bank statement row ${i + 1} must have a positive Debit or Credit amount.`);
    if (debitAmount > 0 && creditAmount > 0) throw new Error(`Bank statement row ${i + 1} cannot have both Debit and Credit amounts.`);

    const amount = creditAmount > 0 ? creditAmount : -debitAmount;

    result.items.push({
      transactionDate,
      valueDate: valueDate || undefined,
      reference: reference || undefined,
      description,
      debitAmount: debitAmount,
      creditAmount: creditAmount,
      balance: balance ?? undefined
    });
  }

  return result;
}

function parseCSVLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      inQuotes = !inQuotes;
    } else if ((c === ',' && !inQuotes) || (c === '\t' && !inQuotes)) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += c;
    }
  }
  out.push(cur.trim());
  return out;
}

export class BankStatementUploadService {
  static async uploadBankStatement(file: Express.Multer.File, userId: string): Promise<UploadResult> {
    if (!file || !file.buffer) {
      throw new Error('No file provided');
    }

    const reconciliation = await prisma.bankReconciliation.create({
      data: {
        fileName: file.originalname,
        fileUrl: 'inline_upload',
        status: 'PENDING',
        createdById: userId
      }
    });

    return {
      reconciliationId: reconciliation.id,
      fileName: file.originalname,
      fileUrl: 'inline_upload',
      success: true,
      message: 'File received and stored inline'
    };
  }

  static async parseCSVFile(fileBuffer: Buffer): Promise<BankTransactionData[]> {
    return new Promise((resolve, reject) => {
      const transactions: BankTransactionData[] = [];
      const stream = require('stream');
      const bufferStream = new stream.PassThrough();
      bufferStream.end(fileBuffer);

      bufferStream
        .pipe(csv())
        .on('data', (row: any) => {
          const normalizedRow = this.normalizeCSVRow(row);
          if (normalizedRow) {
            transactions.push(normalizedRow);
          }
        })
        .on('end', () => {
          resolve(transactions);
        })
        .on('error', (error: any) => {
          reject(error);
        });
    });
  }

  private static normalizeCSVRow(row: any): BankTransactionData | null {
    try {
      const dateField = row.date || row.Date || row.DATE || row.transactionDate || row.TransactionDate || row['Transaction Date'];
      const descriptionField = row.description || row.Description || row.DESCRIPTION || row.narrative || row.Narrative;
      const amountField = row.amount || row.Amount || row.debit || row.Debit || row.credit || row.Credit;
      const referenceField = row.reference || row.Reference || row.ref || row.Ref;

      if (!dateField || !descriptionField) return null;
      const debitVal = row.debit ?? row.Debit ?? row['Debit'];
      const creditVal = row.credit ?? row.Credit ?? row['Credit'];
      let amountNum = 0;
      if (debitVal !== undefined && debitVal !== '' && parseNumber(String(debitVal)) != null) {
        amountNum = -Math.abs(parseNumber(String(debitVal))!);
      } else if (creditVal !== undefined && creditVal !== '' && parseNumber(String(creditVal)) != null) {
        amountNum = Math.abs(parseNumber(String(creditVal))!);
      } else if (amountField !== undefined && amountField !== '') {
        amountNum = parseNumber(String(amountField)) ?? 0;
      }
      const transactionDate = parseStatementDate(String(dateField)) || new Date(dateField);
      if (isNaN(transactionDate.getTime())) return null;

      return {
        transactionDate,
        description: String(descriptionField).trim(),
        amount: new Decimal(amountNum),
        reference: referenceField ? String(referenceField).trim() : undefined
      };
    } catch (error) {
      console.error('Error normalizing CSV row:', error);
      return null;
    }
  }

  static async storeTransactions(reconciliationId: string, transactions: BankTransactionData[]): Promise<number> {
    try {
      const bankTransactions = transactions.map(transaction => ({
        reconciliationId,
        transactionDate: transaction.transactionDate,
        description: transaction.description,
        amount: transaction.amount,
        reference: transaction.reference || null,
        isMatched: false
      }));

      const result = await prisma.bankTransaction.createMany({
        data: bankTransactions
      });

      await prisma.bankReconciliation.update({
        where: { id: reconciliationId },
        data: {
          totalTransactions: result.count,
          status: 'PROCESSING'
        }
      });

      return result.count;
    } catch (error) {
      console.error('Error storing transactions:', error);
      throw error;
    }
  }
}
