// Text based CBZ statements place each cell on its own extracted line. Keep this
// parser strict: an unexpected layout must fail before a statement is imported.
import pdfParse from 'pdf-parse';

const amount = (s: string) => Number(s.replace(/,/g, '').trim());
const money = (s: string) => /^-?\d{1,3}(?:,\d{3})*\.\d{2}$|^-?\d+\.\d{2}$/.test(s.trim());
const date = (s: string) => /^\d{2}\/\d{2}\/\d{2}$/.test(s.trim());
const isoDate = (s: string) => {
  const [day, month, year] = s.split('/').map(Number);
  const fullYear = 2000 + year;
  const d = new Date(Date.UTC(fullYear, month - 1, day, 12));
  if (d.getUTCDate() !== day || d.getUTCMonth() !== month - 1) throw new Error('Invalid statement transaction date.');
  return d;
};

export async function parseCBZStatementPdf(buffer: Buffer) {
  type Cell = { x: number; y: number; text: string };
  let cells: Cell[] = [];
  // An uploaded file reaches this function as multer's Buffer, which for a small statement is
  // a view into Node's shared 8KB allocation pool. pdf-parse 1.1.4 passes that object straight
  // to pdfjs-dist 1.10.100 without normalising it, and reading the live view intermittently
  // ends in "Invalid PDF structure" for a document the same endpoint read a second earlier
  // (proved by the bank reconciliation UAT audit: one upload of 2.7 KB answered 200 for its
  // preview and 400 for its import). Copying the bytes into their own ArrayBuffer costs a few
  // KB, and naming the byte count on failure makes any remaining refusal mean "these bytes are
  // not a readable PDF" instead of leaving the transport and the parser indistinguishable.
  const data = Buffer.alloc(buffer.byteLength);
  buffer.copy(data);
  let pdf: any;
  try {
    pdf = await pdfParse(data, { pagerender: async (page: any) => {
      const content = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: true });
      cells = content.items.map((item: any) => ({ x: item.transform[4], y: item.transform[5], text: String(item.str || '').trim() })).filter((item: Cell) => item.text);
      return content.items.map((item: any) => item.str).join('\n');
    } });
  } catch (e: any) {
    throw new Error('The statement PDF could not be read (' + buffer.byteLength + ' bytes received, starts ' + JSON.stringify(Buffer.from(data.subarray(0, 8)).toString('latin1')) + '): ' + ((e && e.message) || e));
  }
  if (pdf.numpages !== 1) throw new Error('This CBZ statement must contain one text page.');
  const summaryHeading = cells.find(x => /^Summary Of Statement$/i.test(x.text));
  const postingHeading = cells.find(x => /^Posting$/i.test(x.text));
  if (!summaryHeading || !postingHeading || summaryHeading.y >= postingHeading.y) throw new Error('The CBZ statement layout is not recognized.');
  const anchors = cells.filter(x => x.x < 35 && date(x.text) && x.y < postingHeading.y && x.y > summaryHeading.y).sort((a,b) => b.y - a.y);
  if (!anchors.length) throw new Error('The statement has no transactions.');
  const summaryAmounts = cells.filter(x => x.y < summaryHeading.y && money(x.text)).sort((a,b) => a.x - b.x).map(x => amount(x.text));
  if (summaryAmounts.length !== 4) throw new Error('Statement opening, debit, credit, or closing total is missing.');
  const [openingBalance, totalDebits, totalCredits, closingBalance] = summaryAmounts;
  let previous = openingBalance;
  const items = anchors.map((anchor, index) => {
    const nextY = anchors[index + 1]?.y ?? summaryHeading.y;
    const row = cells.filter(x => x.y <= anchor.y + 1 && x.y > nextY + 1);
    const valueCell = row.find(x => x.x > 45 && x.x < 85 && date(x.text));
    const debitCell = row.find(x => x.x >= 395 && x.x < 460 && money(x.text));
    const creditCell = row.find(x => x.x >= 460 && x.x < 530 && money(x.text));
    const balanceCell = row.find(x => x.x >= 530 && money(x.text));
    if (!valueCell || !balanceCell || (!!debitCell === !!creditCell)) throw new Error(`Statement row ${index + 1}: date, amount, or balance is missing.`);
    const balance = amount(balanceCell.text);
    const value = amount((debitCell || creditCell)!.text);
    const delta = Math.round((balance - previous) * 100) / 100;
    if (Math.abs(Math.abs(delta) - value) > 0.01 || !value || (delta < 0) !== !!debitCell) throw new Error(`Statement row ${index + 1}: running balance does not agree with the debit or credit.`);
    previous = balance;
    const description = row.filter(x => x.x >= 85 && x.x < 250).sort((a,b) => b.y-a.y || a.x-b.x).map(x => x.text).join(' ').trim();
    const reference = row.filter(x => x.x >= 250 && x.x < 395).sort((a,b) => b.y-a.y || a.x-b.x).map(x => x.text).join(' ').trim() || null;
    if (!description) throw new Error(`Statement row ${index + 1}: description is missing.`);
    return { transactionDate: isoDate(anchor.text), valueDate: isoDate(valueCell.text), reference, description, debitAmount: debitCell ? value : 0, creditAmount: creditCell ? value : 0, balance };
  });
  const debits = Math.round(items.reduce((n, x) => n + x.debitAmount, 0) * 100) / 100;
  const credits = Math.round(items.reduce((n, x) => n + x.creditAmount, 0) * 100) / 100;
  if (Math.abs(debits - totalDebits) > 0.01 || Math.abs(credits - totalCredits) > 0.01 || Math.abs(previous - closingBalance) > 0.01 || Math.abs(openingBalance + credits - debits - closingBalance) > 0.01) throw new Error('Statement totals do not agree with its transaction rows.');
  const accountLabel = cells.find(x => /^Account Number$/i.test(x.text));
  const accountNumber = accountLabel ? cells.find(x => Math.abs(x.x-accountLabel.x) < 35 && x.y < accountLabel.y && x.y > accountLabel.y-35 && /^\d{8,20}$/.test(x.text))?.text || null : null;
  const currency = cells.find(x => /^(USD|ZWL|ZWG|EUR|GBP|ZAR)$/i.test(x.text))?.text || null;
  return { accountNumber, accountCurrency: currency, openingBalance, closingBalance, items };
}
