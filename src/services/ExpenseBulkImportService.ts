// @ts-nocheck
import * as XLSX from 'xlsx';
import { prisma } from '../utils/database';
import ExpenseService from './ExpenseService';

const MAX_ROWS = 500;
const normalize = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const amount = (v: unknown) => {
  if (v == null || String(v).trim() === '') return NaN;
  const s = String(v).trim();
  if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)$/.test(s)) return NaN;
  return Number(s.replace(/,/g, ''));
};
const HEADERS = {
  vendor: ['supplierid', 'vendorid', 'supplier', 'suppliername', 'vendorname', 'supplieridorname', 'vendoridorname'],
  category: ['category', 'categoryname', 'expensecategory'],
  date: ['date', 'transactiondate', 'billdate'],
  description: ['description', 'whatfor', 'details'],
  amount: ['amount', 'amountbeforevat', 'netamount'],
  currency: ['currencycode', 'currency'],
  method: ['paymentmethod', 'paid'],
  bank: ['bankaccountid', 'bankid', 'bankaccount', 'bankname', 'bankaccountidorname'],
  receipt: ['receiptnumber', 'invoicenumber', 'reference'],
  taxable: ['taxable', 'istaxable', 'includesclaimablevat'],
};

export class ExpenseBulkImportService {
  private static async prepare(buffer: Buffer, filename: string) {
    if (!buffer?.length) throw new Error('Choose a non-empty CSV or Excel expense file.');
    if (buffer.length > 10 * 1024 * 1024) throw new Error('Expense import files must be 10 MB or smaller.');
    if (!/\.(csv|xlsx|xls)$/i.test(String(filename || ''))) throw new Error('Choose a CSV or Excel file (.csv, .xlsx, or .xls).');
    let workbook;
    try { workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true, raw: false }); }
    catch { throw new Error('This file could not be read as a CSV or Excel expense template.'); }
    const sheet = workbook.SheetNames.find(n => XLSX.utils.sheet_to_json(workbook.Sheets[n], { header: 1, defval: '' }).length);
    if (!sheet) throw new Error('The expense file has no worksheet data.');
    // Keep actual Excel date cells as Date objects (and CSV ISO dates as typed cells).
    // raw:false renders dates in locale form such as 10/28/26, which the import
    // validator correctly rejects as non-ISO even when the uploaded CSV used ISO.
    const matrix = XLSX.utils.sheet_to_json(workbook.Sheets[sheet], { header: 1, defval: '', raw: true });
    let header = -1; let columns: Record<string, number> = {};
    for (let i = 0; i < matrix.length; i++) {
      const cells = matrix[i].map(normalize); const found: Record<string, number> = {};
      for (const [key, aliases] of Object.entries(HEADERS)) { const col = cells.findIndex(x => aliases.includes(x)); if (col >= 0) found[key] = col; }
      if (found.vendor !== undefined || found.description !== undefined || found.amount !== undefined) { header = i; columns = found; break; }
    }
    const required = ['vendor', 'category', 'date', 'description', 'amount', 'currency', 'method'];
    const missing = required.filter(k => columns[k] === undefined);
    if (header < 0 || missing.length) throw new Error('This is not an Expense template. Required columns: Supplier ID or Supplier Name, Category, Date, Description, Amount, Currency Code, and Payment Method.');
    const cell = (row: unknown[], key: string) => columns[key] === undefined ? '' : row[columns[key]];
    const rows: any[] = [];
    for (let i = header + 1; i < matrix.length; i++) {
      const row = matrix[i]; if (!row.some(v => String(v ?? '').trim())) continue;
      const dateCell: any = cell(row, 'date');
      let transactionDate = '';
      if (dateCell instanceof Date && !Number.isNaN(dateCell.getTime())) transactionDate = dateCell.toISOString().slice(0, 10);
      else if (typeof dateCell === 'number') { const d = XLSX.SSF.parse_date_code(dateCell); if (d) transactionDate = new Date(Date.UTC(d.y, d.m - 1, d.d)).toISOString().slice(0, 10); }
      else transactionDate = String(dateCell ?? '').trim();
      const method = String(cell(row, 'method') || 'CREDIT').trim().toUpperCase().replace(/[ -]/g, '_');
      rows.push({ rowNumber: i + 1, vendor: String(cell(row, 'vendor') ?? '').trim(), category: String(cell(row, 'category') ?? '').trim(), transactionDate,
        description: String(cell(row, 'description') ?? '').trim(), amount: amount(cell(row, 'amount')), currencyCode: String(cell(row, 'currency') ?? '').trim().toUpperCase(),
        paymentMethod: method, bank: String(cell(row, 'bank') ?? '').trim(), receiptNumber: String(cell(row, 'receipt') ?? '').trim(), isTaxable: /^(1|true|yes|y)$/i.test(String(cell(row, 'taxable') ?? '').trim()) });
    }
    if (!rows.length) throw new Error('The Expense template has headings but no expense rows.');
    if (rows.length > MAX_ROWS) throw new Error(`Import up to ${MAX_ROWS} expenses per file.`);

    const [vendors, currencies, banks, existing] = await Promise.all([
      prisma.vendor.findMany({ where: { isActive: true }, select: { id: true, name: true } }),
      prisma.currency.findMany({ where: { isActive: true }, select: { id: true, code: true } }),
      prisma.bank.findMany({ where: { isActive: true }, select: { id: true, name: true, currencyId: true } }),
      prisma.expense.findMany({ where: { isActive: true, receiptNumber: { not: null } }, select: { vendorId: true, receiptNumber: true } }),
    ]);
    const vendorById = new Map(vendors.map(v => [v.id.toLowerCase(), v]));
    const vendorByName = new Map(vendors.map(v => [v.name.trim().toLowerCase(), v]));
    const currencyByCode = new Map(currencies.map(c => [c.code.toUpperCase(), c]));
    const bankById = new Map(banks.map(b => [b.id.toLowerCase(), b]));
    const bankByName = new Map(banks.map(b => [b.name.trim().toLowerCase(), b]));
    const seen = new Map<string, number[]>();
    for (const r of rows) {
      const v = vendorById.get(r.vendor.toLowerCase()) || vendorByName.get(r.vendor.toLowerCase());
      if (v) r.vendorId = v.id;
      const c = currencyByCode.get(r.currencyCode); if (c) r.currencyId = c.id;
      const b = bankById.get(r.bank.toLowerCase()) || bankByName.get(r.bank.toLowerCase()); if (b) r.bankId = b.id;
      if (r.vendorId && r.receiptNumber) {
        const k = `${r.vendorId}|${r.receiptNumber.toLowerCase()}`; seen.set(k, [...(seen.get(k) || []), r.rowNumber]);
      }
    }
    const errors: Array<{ row: number; message: string }> = [];
    for (const r of rows) {
      const fail = (message: string) => errors.push({ row: r.rowNumber, message });
      if (!r.vendorId) fail(`Supplier “${r.vendor}” was not found or is inactive.`);
      if (!r.category) fail('Category is required.');
      const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(r.transactionDate) ? new Date(`${r.transactionDate}T12:00:00Z`) : null;
      if (!parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== r.transactionDate) fail('Date must use YYYY-MM-DD and be a real calendar date.');
      if (!r.description) fail('Description is required.');
      if (!Number.isFinite(r.amount) || r.amount <= 0) fail('Amount must be greater than zero.');
      if (!r.currencyId) fail(`Currency ${r.currencyCode || '(blank)'} was not found or is inactive.`);
      if (!['BANK', 'CASH', 'CREDIT'].includes(r.paymentMethod)) fail('Payment Method must be BANK, CASH, or CREDIT.');
      if (r.paymentMethod === 'BANK') {
        if (!r.bankId) fail('Choose an active bank for BANK payments.');
        else if (r.bankId && r.currencyId && banks.find(x => x.id === r.bankId)?.currencyId !== r.currencyId) fail('Bank and expense currencies must match.');
      }
      const k = `${r.vendorId || ''}|${r.receiptNumber.toLowerCase()}`;
      if (r.receiptNumber && (seen.get(k)?.length > 1 || existing.some(x => x.vendorId === r.vendorId && x.receiptNumber?.toLowerCase() === r.receiptNumber.toLowerCase()))) fail(`Receipt/reference ${r.receiptNumber} is duplicated for this supplier.`);
    }
    return { rows, errors, totalRows: rows.length, valid: errors.length === 0 };
  }

  static async preview(buffer: Buffer, filename: string) { return this.prepare(buffer, filename); }

  static async import(buffer: Buffer, filename: string, createdById: string) {
    const preview = await this.prepare(buffer, filename);
    if (!preview.valid) throw Object.assign(new Error('Correct the Expense template errors before importing.'), { statusCode: 400, details: preview.errors });
    const results: any[] = [];
    for (const row of preview.rows) {
      try {
        const created = await ExpenseService.createExpense({ vendorId: row.vendorId, category: row.category, amount: row.amount, currencyId: row.currencyId,
          transactionDate: new Date(`${row.transactionDate}T12:00:00Z`), description: row.description, receiptNumber: row.receiptNumber || undefined,
          isTaxable: row.isTaxable, paymentMethod: row.paymentMethod, createdById, ...(row.bankId ? { bankId: row.bankId } : {}) } as any);
        results.push({ row: row.rowNumber, id: created.id, status: 'SUBMITTED' });
      } catch (error: any) { results.push({ row: row.rowNumber, error: error?.message || 'Expense could not be created.' }); }
    }
    return { imported: results.filter(x => x.id).length, failed: results.filter(x => x.error).length, results };
  }
}
