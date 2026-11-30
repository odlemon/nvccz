// @ts-nocheck
/**
 * Server-side payslip PDF generator (for emailing as attachment).
 * Uses accounting Company Profile + active letterhead address (same identity as capital call notices).
 */
const PDFDocument = require("pdfkit");
import type { CapitalCallAccountingLetterhead } from "./capitalCallAccountingLetterhead";
import { drawLetterhead } from "./letterheadPdf";

function fmtMoney(n: number): string {
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function safePayslipPdfFileBaseName(part: string): string {
  const s = part.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return s.slice(0, 80) || "payslip";
}

function drawKeyValueRow(
  doc: any,
  key: string,
  val: string,
  opts?: { keyW?: number; valW?: number; x?: number; y?: number; ellipsis?: boolean }
) {
  const keyW = opts?.keyW ?? 140;
  const startX = opts?.x ?? doc.x;
  const startY = opts?.y ?? doc.y;
  const valW = opts?.valW ?? doc.page.width - (startX + keyW) - 50;
  doc.font("Helvetica-Bold").fillColor("#333333").text(key, startX, startY, { width: keyW });
  doc.font("Helvetica").fillColor("#000000");
  // Long values (names, emails) shrink to fit one line, down to 7pt, before any ellipsis,
  // so they stay readable without wrapping onto the next row or adding a page.
  const baseSize = doc._fontSize || 10;
  if (opts?.ellipsis) {
    let size = baseSize;
    while (size > 7 && doc.fontSize(size).widthOfString(String(val ?? "")) > valW - 2) size -= 0.5;
    doc.fontSize(size);
  }
  doc.text(val, startX + keyW, startY, {
    width: valW,
    // PDFKit only truncates when a height is given; without it a long value wrapped onto the next row.
    ...(opts?.ellipsis ? { height: 12, ellipsis: true, lineBreak: false } : {}),
  });
  doc.fontSize(baseSize);
  doc.y = Math.max(doc.y, startY + 14);
  doc.x = 50;
}

function drawTwoColumnDetails(doc: any, params: { left: Array<[string, string]>; right: Array<[string, string]> }) {
  const margin = 50;
  const pageW = doc.page.width;
  const contentW = pageW - margin * 2;
  const colGap = 22;
  const colW = (contentW - colGap) / 2;
  const keyW = 100;
  const valW = colW - keyW;

  const startY = doc.y;
  const maxRows = Math.max(params.left.length, params.right.length);
  let y = startY;
  doc.fontSize(10);

  for (let i = 0; i < maxRows; i++) {
    const l = params.left[i];
    const r = params.right[i];
    if (l) {
      drawKeyValueRow(doc, l[0], l[1], { x: margin, y, keyW, valW, ellipsis: true });
    }
    if (r) {
      drawKeyValueRow(doc, r[0], r[1], { x: margin + colW + colGap, y, keyW, valW, ellipsis: true });
    }
    y += 18;
  }
  doc.y = y;
  doc.x = margin;
}

function drawTable(
  doc: any,
  params: {
    title: string;
    rows: Array<{ label: string; amount: string }>;
    totalLabel?: string;
    totalAmount?: string;
  }
) {
  doc.moveDown(0.35);
  doc.font("Helvetica-Bold").fontSize(11).fillColor("#111111").text(params.title, 50, doc.y, { width: doc.page.width - 100, align: "left" });
  doc.moveDown(0.35);

  const margin = 50;
  const pageW = doc.page.width;
  const tableW = pageW - margin * 2;
  const col1W = Math.floor(tableW * 0.7);
  const col2W = tableW - col1W;

  const headerY = doc.y;
  doc.save();
  doc.rect(margin, headerY, tableW, 18).fill("#f2f4f7");
  doc.restore();
  doc.font("Helvetica-Bold").fontSize(9).fillColor("#333333");
  doc.text("Description", margin + 6, headerY + 5, { width: col1W - 12 });
  doc.text("Amount", margin + col1W + 6, headerY + 5, { width: col2W - 12, align: "right" });
  doc.moveDown(1.2);

  doc.font("Helvetica").fontSize(9).fillColor("#000000");
  for (const r of params.rows) {
    const y = doc.y;
    doc.text(r.label, margin + 6, y, { width: col1W - 12 });
    doc.text(r.amount, margin + col1W + 6, y, { width: col2W - 12, align: "right" });
    doc.moveDown(0.9);
  }

  if (params.totalLabel && params.totalAmount) {
    doc.save();
    const y = doc.y + 2;
    doc.rect(margin, y, tableW, 18).fill("#f8fafc");
    doc.restore();
    doc.font("Helvetica-Bold").fontSize(9).fillColor("#111111");
    doc.text(params.totalLabel, margin + 6, doc.y + 7, { width: col1W - 12 });
    doc.text(params.totalAmount, margin + col1W + 6, doc.y + 7, { width: col2W - 12, align: "right" });
    doc.moveDown(1.4);
  } else {
    doc.moveDown(0.4);
  }
}

export async function buildPayslipPdfBuffer(params: {
  payslipNumber: string;
  payPeriod: string;
  paymentDateLabel: string;
  currencyCode: string;
  employeeName: string;
  employeeNumber: string | null;
  employeeEmail: string | null;
  bankName: string | null;
  bankAccountNumber: string | null;
  bankBranchCode: string | null;
  grossPay: number;
  totalDeductions: number;
  netPay: number;
  basicSalary: number | null;
  allowances?: Array<{ name: string; amount: number }>;
  deductions?: Array<{ name: string; amount: number; currencyCode?: string }>;
  employerContributions?: Array<{ name: string; amount: number; currencyCode?: string }>;
  currencyLegs?: Array<{ currencyCode: string; grossPay: number; totalDeductions: number; netPay: number }>;
  letterhead?: CapitalCallAccountingLetterhead | null;
  /** How this period was calculated: proration, salary changes, leave, hours, loans, corrections. */
  calculationNotes?: string[];
}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Buffer pages so a level, consistently placed confidentiality/footer line
    // can be added to every page after PDFKit has laid out all earnings rows.
    const doc = new PDFDocument({ margin: { top: 50, right: 50, bottom: 70, left: 50 }, size: "A4", bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const lh = params.letterhead;
    const margin = 50;
    const pageW = doc.page.width;
    const contentW = pageW - margin * 2;
    drawLetterhead(doc, lh);

    doc.font("Helvetica-Bold").fontSize(18).fillColor("#111111").text("Payslip", { align: "center" });
    doc.moveDown(0.2);
    doc.font("Helvetica").fontSize(11).fillColor("#333333").text(params.payPeriod, { align: "center" });
    doc.moveDown(1.0);

    doc.font("Helvetica-Bold").fontSize(11).fillColor("#111111").text("Employee details");
    doc.moveDown(0.35);
    drawTwoColumnDetails(doc, {
      left: [
        ["Employee name", params.employeeName],
        ["Employee number", params.employeeNumber || "—"],
      ],
      right: [
        ["Email", params.employeeEmail || "—"],
        ["Payment date", params.paymentDateLabel],
      ],
    });
    doc.moveDown(0.6);

    const ccy = params.currencyCode;
    const currencyLegs = (params.currencyLegs || []).filter((leg) => Number(leg.grossPay) !== 0 || Number(leg.totalDeductions) !== 0 || Number(leg.netPay) !== 0);
    const allowances = params.allowances || [];
    const deductions = params.deductions || [];

    const allowanceRows = allowances
      .filter((a) => Number(a.amount || 0) !== 0)
      .map((a) => ({ label: a.name, amount: `${ccy} ${fmtMoney(Number(a.amount || 0))}` }));

    const earningsRows: Array<{ label: string; amount: string }> = [];
    // Basic is itemised alongside allowances so the earnings reconcile to gross (UAT PAY-SAL-002).
    if (params.basicSalary !== null && params.basicSalary !== undefined && Number(params.basicSalary) !== 0) {
      earningsRows.push({ label: "Basic salary", amount: `${ccy} ${fmtMoney(Number(params.basicSalary))}` });
    }
    earningsRows.push(...allowanceRows);
    if (currencyLegs.length) {
      earningsRows.push(...currencyLegs.map((leg) => ({
        label: `Gross pay (${leg.currencyCode})`,
        amount: `${leg.currencyCode} ${fmtMoney(Number(leg.grossPay) || 0)}`,
      })));
    } else {
      earningsRows.push({ label: "Gross pay", amount: `${ccy} ${fmtMoney(params.grossPay)}` });
    }
    drawTable(doc, { title: "Earnings", rows: earningsRows });

    const deductionRows = deductions
      .filter((d) => Number(d.amount || 0) !== 0)
      .map((d) => {
        const deductionCurrency = String(d.currencyCode || ccy).toUpperCase();
        return { label: d.name, amount: `${deductionCurrency} ${fmtMoney(Number(d.amount || 0))}` };
      });
    if (deductionRows.length === 0) {
      if (currencyLegs.length) {
        deductionRows.push(...currencyLegs.map((leg) => ({
          label: `Total deductions (${leg.currencyCode})`,
          amount: `${leg.currencyCode} ${fmtMoney(Number(leg.totalDeductions) || 0)}`,
        })));
      } else {
        deductionRows.push({ label: "Total deductions", amount: `${ccy} ${fmtMoney(params.totalDeductions)}` });
      }
    }
    const deductionTotal = currencyLegs.length
      ? currencyLegs.map((leg) => `${leg.currencyCode} ${fmtMoney(Number(leg.totalDeductions) || 0)}`).join(" · ")
      : `${ccy} ${fmtMoney(params.totalDeductions)}`;
    drawTable(doc, { title: "Deductions", rows: deductionRows, totalLabel: currencyLegs.length ? "Totals by currency" : "Total deductions", totalAmount: deductionTotal });

    const employerContributionRows = (params.employerContributions || [])
      .filter((item) => Number(item.amount || 0) !== 0)
      .map((item) => ({
        label: item.name,
        amount: `${String(item.currencyCode || ccy).toUpperCase()} ${fmtMoney(Number(item.amount || 0))}`,
      }));
    if (employerContributionRows.length) {
      drawTable(doc, { title: "Employer contributions (not deducted from pay)", rows: employerContributionRows });
    }

    // Net pay band
    doc.save();
    const bandY = doc.y + 6;
    doc.rect(margin, bandY, contentW, 28).fill("#111827");
    doc.restore();
    doc.font("Helvetica-Bold").fontSize(12).fillColor("#ffffff");
    doc.text("Net pay", margin + 10, bandY + 8, { width: contentW * 0.5 });
    const netPayLabel = currencyLegs.length
      ? currencyLegs.map((leg) => `${leg.currencyCode} ${fmtMoney(Number(leg.netPay) || 0)}`).join(" · ")
      : `${ccy} ${fmtMoney(params.netPay)}`;
    doc.text(netPayLabel, margin + 10, bandY + 8, { width: contentW - 20, align: "right" });
    // Tighter when calculation notes follow, so a typical payslip still fits one page.
    doc.moveDown((params.calculationNotes || []).length ? 1.6 : 2.2);

    doc.font("Helvetica-Bold").fontSize(11).fillColor("#111111").text("Bank details", margin, doc.y);
    doc.moveDown(0.35);
    drawTwoColumnDetails(doc, {
      left: [
        ["Bank", params.bankName || "—"],
        ["Account number", params.bankAccountNumber || "—"],
      ],
      right: [["Branch code", params.bankBranchCode || "—"]],
    });

    const notes = (params.calculationNotes || []).filter(Boolean);
    if (notes.length) {
      doc.moveDown(0.7);
      doc.font("Helvetica-Bold").fontSize(10).fillColor("#111111").text("Calculation notes", margin, doc.y);
      doc.moveDown(0.2);
      doc.font("Helvetica").fontSize(8).fillColor("#333333");
      for (const note of notes) doc.text(`• ${note}`, margin, doc.y, { width: contentW, lineGap: 0.5 });
    }

    // The company name is already in the letterhead and the footer, so it is not repeated here:
    // as a trailing line it was what spilled onto a blank page 2 (UAT PAY-PAY-006). The
    // disclaimer goes in the body when it fits, otherwise just above the footer rule of the
    // last page, never on a page of its own.
    const disclaimer = "This is a computer-generated payslip. If you have any queries, please contact the HR/Payroll department.";
    doc.moveDown(notes.length ? 0.7 : 1.2);
    doc.font("Helvetica").fontSize(8.5).fillColor("#666666");
    const bodyBottom = doc.page.height - doc.page.margins.bottom;
    const disclaimerHeight = doc.heightOfString(disclaimer, { width: contentW });
    const disclaimerInFooter = doc.y + disclaimerHeight > bodyBottom;
    if (!disclaimerInFooter) doc.text(disclaimer, margin, doc.y, { width: contentW, align: "left" });

    const pageRange = doc.bufferedPageRange();
    for (let pageIndex = pageRange.start; pageIndex < pageRange.start + pageRange.count; pageIndex += 1) {
      doc.switchToPage(pageIndex);
      // The footer sits inside the bottom margin; without lifting the margin PDFKit
      // treats each footer line as overflow and appends a blank page for it.
      doc.page.margins.bottom = 0;
      const pageWidth = doc.page.width;
      const pageHeight = doc.page.height;
      const footerY = pageHeight - 46;
      doc.save();
      if (disclaimerInFooter && pageIndex === pageRange.start + pageRange.count - 1) {
        doc.font("Helvetica").fontSize(7.5).fillColor("#666666");
        doc.text(disclaimer, margin, footerY - 13, { width: pageWidth - margin * 2, lineBreak: false, ellipsis: true, height: 10 });
      }
      doc.strokeColor("#24376f").lineWidth(1.2).moveTo(margin, footerY).lineTo(pageWidth - margin, footerY).stroke();
      doc.font("Helvetica").fontSize(7.5).fillColor("#56627c");
      doc.text(`${lh?.displayName || process.env.COMPANY_NAME_SHORT || "NVCCZ"} · Payroll · Confidential`, margin, footerY + 8, {
        width: pageWidth - margin * 2 - 65,
        lineBreak: false,
      });
      doc.text(`Page ${pageIndex + 1} of ${pageRange.count}`, pageWidth - margin - 60, footerY + 8, {
        width: 60,
        align: "right",
        lineBreak: false,
      });
      doc.restore();
    }

    doc.end();
  });
}

