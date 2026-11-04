// @ts-nocheck
import * as XLSX from 'xlsx';
import { prisma } from '../utils/database';
import { InventoryService } from './InventoryService';

const MAX_ROWS = 500;
const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
const parseAmount = (value: unknown) => {
  if (value == null || String(value).trim() === '') return null;
  const text = String(value).trim();
  if (!/^[+-]?(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)$/.test(text)) return NaN;
  return Number(text.replace(/,/g, ''));
};

const FIELDS = {
  sku: ['sku', 'skunumber', 'itemcode'],
  name: ['itemname', 'name'],
  description: ['description', 'itemdescription'],
  unit: ['unit', 'unitofmeasure', 'uom'],
  quantity: ['openingquantity', 'quantityonhand', 'quantity'],
  cost: ['unitcost', 'costofpurchase', 'purchasecost'],
  reorder: ['reorderlevel', 'reorderquantity'],
  stockAccount: ['inventoryaccountno', 'inventoryassetaccountno'],
  openingAccount: ['openingcontrano', 'openingcontraaccountno', 'openingaccountno'],
};

export class InventoryBulkImportService {
  private static async prepare(fileBuffer: Buffer, fileName: string) {
    if (!fileBuffer?.length) throw new Error('Choose a non-empty CSV or Excel inventory file.');
    if (fileBuffer.length > 10 * 1024 * 1024) throw new Error('Inventory import files must be 10 MB or smaller.');
    const name = String(fileName || '').toLowerCase();
    if (!/\.(csv|xlsx|xls)$/.test(name)) throw new Error('Choose a CSV or Excel inventory file (.csv, .xlsx, or .xls).');

    let workbook;
    try { workbook = XLSX.read(fileBuffer, { type: 'buffer', cellDates: true, raw: false }); }
    catch { throw new Error('This file could not be read as CSV or Excel. Download the Inventory template and use its column headings.'); }
    const sheetName = workbook.SheetNames.find((sheet) => XLSX.utils.sheet_to_json(workbook.Sheets[sheet], { header: 1, defval: '' }).length);
    if (!sheetName) throw new Error('The inventory file has no worksheet data.');
    const matrix = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, defval: '', raw: false });
    const aliases = Object.fromEntries(Object.entries(FIELDS).map(([key, values]) => [key, new Set(values)]));
    let header = -1;
    let columns = {};
    for (let i = 0; i < matrix.length; i++) {
      const normalized = matrix[i].map(normalize);
      const found = {};
      for (const [key, options] of Object.entries(aliases)) {
        const index = normalized.findIndex((cell) => options.has(cell));
        if (index >= 0) found[key] = index;
      }
      if (found.sku !== undefined || found.name !== undefined || found.cost !== undefined) { header = i; columns = found; break; }
    }
    const required = ['sku', 'name', 'cost', 'stockAccount'];
    const missing = required.filter((key) => columns[key] === undefined);
    if (header < 0 || missing.length) {
      throw new Error('This is not a valid Inventory template. Required columns: SKU, Item Name, Unit Cost, and Inventory Account No. Download the CSV or Excel template.');
    }
    const cell = (row, key) => columns[key] === undefined ? '' : String(row[columns[key]] ?? '').trim();
    const parsed = [];
    for (let i = header + 1; i < matrix.length; i++) {
      const row = matrix[i];
      if (!row.some((value) => String(value ?? '').trim())) continue;
      const rowNumber = i + 1;
      const record = {
        rowNumber,
        skuNumber: cell(row, 'sku'),
        itemName: cell(row, 'name'),
        description: cell(row, 'description'),
        unitOfMeasure: cell(row, 'unit') || 'pieces',
        quantityOnHand: parseAmount(cell(row, 'quantity')) ?? 0,
        costOfPurchase: parseAmount(cell(row, 'cost')),
        reorderLevel: parseAmount(cell(row, 'reorder')) ?? 0,
        inventoryAccountNo: cell(row, 'stockAccount'),
        openingContraAccountNo: cell(row, 'openingAccount'),
      };
      parsed.push(record);
    }
    if (!parsed.length) throw new Error('The inventory template has headings but no item rows. Add at least one item.');
    if (parsed.length > MAX_ROWS) throw new Error(`Import up to ${MAX_ROWS} inventory items per file.`);

    const errors = [];
    const fileSkus = new Map<string, number[]>();
    for (const row of parsed) {
      const sku = row.skuNumber.toLowerCase();
      if (sku) fileSkus.set(sku, [...(fileSkus.get(sku) || []), row.rowNumber]);
    }
    for (const row of parsed) {
      const fail = (message) => errors.push({ row: row.rowNumber, message });
      if (!row.skuNumber) fail('SKU is required.');
      if (!row.itemName) fail('Item Name is required.');
      if (!Number.isFinite(row.costOfPurchase) || row.costOfPurchase <= 0) fail('Unit Cost must be a positive number.');
      if (!Number.isFinite(row.quantityOnHand) || row.quantityOnHand < 0) fail('Opening Quantity must be zero or a positive number.');
      if (!Number.isFinite(row.reorderLevel) || row.reorderLevel < 0) fail('Reorder Level must be zero or a positive number.');
      if (!row.inventoryAccountNo) fail('Inventory Account No is required.');
      if (row.quantityOnHand > 0 && !row.openingContraAccountNo) fail('Opening Contra Account No is required when Opening Quantity is above zero.');
      const sku = row.skuNumber.toLowerCase();
      const duplicateRows = sku ? fileSkus.get(sku) || [] : [];
      if (duplicateRows.length > 1) fail(`SKU ${row.skuNumber} is duplicated in this file (rows ${duplicateRows.join(', ')}).`);
    }

    const accountNos = [...new Set(parsed.flatMap((row) => [row.inventoryAccountNo, row.openingContraAccountNo]).filter(Boolean))];
    const accounts = await prisma.chartOfAccounts.findMany({ where: { accountNo: { in: accountNos } }, select: { id: true, accountNo: true, accountName: true, accountType: true, isActive: true } });
    const accountByNo = new Map(accounts.map((account) => [String(account.accountNo).toLowerCase(), account]));
    for (const row of parsed) {
      const stock = accountByNo.get(row.inventoryAccountNo.toLowerCase());
      if (!stock) errors.push({ row: row.rowNumber, message: `Inventory account ${row.inventoryAccountNo} was not found.` });
      else if (!stock.isActive || stock.accountType !== 'Current Asset') errors.push({ row: row.rowNumber, message: `Inventory account ${row.inventoryAccountNo} must be an active Current Asset account.` });
      else row.inventoryAssetAccountId = stock.id;
      if (row.openingContraAccountNo) {
        const contra = accountByNo.get(row.openingContraAccountNo.toLowerCase());
        if (!contra || !contra.isActive) errors.push({ row: row.rowNumber, message: `Opening contra account ${row.openingContraAccountNo} was not found or is inactive.` });
        else if (stock && contra.id === stock.id) errors.push({ row: row.rowNumber, message: 'Opening Contra Account must differ from the Inventory Account.' });
        else row.openingContraAccountId = contra.id;
      }
    }
    // Read SKU keys only, then normalize in memory so a case variation cannot bypass the
    // duplicate check on databases whose string collation is case-sensitive.
    const existing = await prisma.inventoryItem.findMany({ select: { skuNumber: true } });
    const existingSkus = new Set(existing.map((row) => row.skuNumber.trim().toLowerCase()));
    for (const row of parsed) {
      if (!row.skuNumber || !existingSkus.has(row.skuNumber.trim().toLowerCase())) continue;
      errors.push({ row: row.rowNumber, message: `SKU ${row.skuNumber} already exists in Inventory (SKU matching ignores letter case).` });
    }

    const preview = parsed.map(({ rowNumber, skuNumber, itemName, unitOfMeasure, quantityOnHand, costOfPurchase, reorderLevel, inventoryAccountNo }) => ({ row: rowNumber, skuNumber, itemName, unitOfMeasure, quantityOnHand, costOfPurchase, reorderLevel, inventoryAccountNo }));
    return { valid: errors.length === 0, rows: parsed, preview, errors };
  }

  static async preview(fileBuffer: Buffer, fileName: string) {
    const result = await this.prepare(fileBuffer, fileName);
    return { valid: result.valid, totalRows: result.rows.length, rows: result.preview.slice(0, 20), errors: result.errors.slice(0, 100), errorsTruncated: result.errors.length > 100 };
  }

  static async import(fileBuffer: Buffer, fileName: string, createdById: string) {
    const prepared = await this.prepare(fileBuffer, fileName);
    if (!prepared.valid) return { imported: 0, failed: prepared.errors.length, errors: prepared.errors.slice(0, 100), errorsTruncated: prepared.errors.length > 100 };
    const errors = [];
    let imported = 0;
    for (const row of prepared.rows) {
      try {
        await InventoryService.createInventoryItem({
          itemName: row.itemName, skuNumber: row.skuNumber, description: row.description || undefined,
          unitOfMeasure: row.unitOfMeasure, quantityOnHand: row.quantityOnHand,
          costOfPurchase: row.costOfPurchase, reorderLevel: row.reorderLevel,
          inventoryAssetAccountId: row.inventoryAssetAccountId,
          openingContraAccountId: row.quantityOnHand > 0 ? row.openingContraAccountId : undefined,
          createdById,
        });
        imported++;
      } catch (error) { errors.push({ row: row.rowNumber, message: String(error?.message || 'Import failed.') }); }
    }
    return { imported, failed: errors.length, errors: errors.slice(0, 100), errorsTruncated: errors.length > 100 };
  }
}
