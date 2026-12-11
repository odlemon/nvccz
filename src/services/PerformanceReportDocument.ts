// @ts-nocheck
/**
 * One report model, rendered to HTML (preview), PDF, XLSX, PPTX and CSV, so every format carries the same sections.
 * Model: { title, reference, category, classification, version, period, audience, scope, preparedBy, sponsor, note, generatedAt,
 *   sections: [{ title, text?, kpis?: [[label, value]], chart?: { title, xLabel, yLabel, items: [[label, number]] },
 *               table?: { columns, rows }, pageBreak? }] }
 */
import archiver from "archiver";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import { brandLogoBuffer, brandName } from "./p2p/BrandService";
import { drawPerformanceFooters, drawPerformanceLetterhead, performanceLetterheadTitle } from "../utils/performancePdf";

export const REPORT_FILE_FORMATS = ["PDF", "XLSX", "PPTX", "CSV"];
export const MIME = {
  PDF: "application/pdf",
  XLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  PPTX: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  CSV: "text/csv;charset=utf-8",
  HTML: "text/html;charset=utf-8",
};

const str = (v) => (v == null || v === "" || (typeof v === "number" && !Number.isFinite(v)) ? "—" : String(v));
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// organisation time (Africa/Harare, no daylight saving), the same on every server
const when = (d) => `${new Date(+new Date(d) + 2 * 3600e3).toISOString().slice(0, 16).replace("T", " ")} CAT`;
const metaRows = (m) => [["Reference", m.reference], ["Category", m.category], ["Classification", m.classification], ["Version", m.version], ["Period", m.period], ["Audience", m.audience], ["Data scope", m.scope], ["Prepared by", m.preparedBy], ["Executive sponsor", m.sponsor], ["Generated", when(m.generatedAt)]].filter(([, v]) => v);
const footer = (m) => `${m.classification} · ${brandName()} Performance Management · ${m.reference || "Draft"} · ${m.version || "preview"}`;
const maxOf = (items) => Math.max(1, ...items.map(([, v]) => Number(v) || 0));

export function renderHtml(m): string {
  const logo = brandLogoBuffer();
  const sec = (s) => `${s.pageBreak ? '<div style="page-break-before:always;border-top:2px dashed #ccd;margin:22px 0"></div>' : ""}${s.title ? `<h2>${esc(s.title)}</h2>` : ""}${s.text ? `<p>${esc(s.text).replace(/\n/g, "<br>")}</p>` : ""}${s.kpis ? `<div class="kv">${s.kpis.map(([k, v]) => `<div><span>${esc(k)}</span><strong>${esc(str(v))}</strong></div>`).join("")}</div>` : ""}${s.chart ? `<figure><figcaption><strong>${esc(s.chart.title)}</strong><span>${esc(s.chart.yLabel)} by ${esc(s.chart.xLabel.toLowerCase())}</span></figcaption>${s.chart.items.length ? s.chart.items.map(([k, v]) => `<div class="bar"><span>${esc(k)}</span><i><b style="width:${Math.max(0, (Number(v) / maxOf(s.chart.items)) * 100).toFixed(1)}%"></b></i><em>${esc(str(v))}</em></div>`).join("") : "<p>No data for this chart in the selected scope.</p>"}</figure>` : ""}${s.table ? `<table><thead><tr>${s.table.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${s.table.rows.length ? s.table.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(str(c))}</td>`).join("")}</tr>`).join("") : `<tr><td colspan="${s.table.columns.length}">No records match this report's scope.</td></tr>`}</tbody></table>` : ""}`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(m.title)}</title><style>body{font:13px/1.5 system-ui,Segoe UI,Arial;color:#111;margin:32px}h1{font-size:22px;margin:14px 0 2px}h2{font-size:15px;margin:22px 0 6px}.muted{color:#555}.head{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #18356b;padding-bottom:10px}.head img{max-height:56px}.meta{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin:12px 0}.meta span,.kv span{display:block;color:#555;font-size:11px}table{border-collapse:collapse;width:100%;font-size:11px;overflow-wrap:anywhere;margin-top:8px}th{background:#f2f3f6;text-align:left}td,th{border:1px solid #d5d8e0;padding:4px 5px;vertical-align:top}.kv{display:flex;gap:24px;margin:10px 0;flex-wrap:wrap}.kv strong{font-size:17px}figure{margin:10px 0}figcaption span{display:block;color:#555;font-size:11px;margin-bottom:6px}.bar{display:grid;grid-template-columns:190px 1fr 56px;gap:8px;align-items:center;font-size:11px;margin:3px 0}.bar i{background:#eef0f6;height:10px;border-radius:5px}.bar b{display:block;height:10px;border-radius:5px;background:#4b46c8}.bar em{font-style:normal;text-align:right}.foot{margin-top:22px;font-size:11px;color:#555;border-top:1px solid #ccc;padding-top:8px}</style></head><body>
<div class="head"><div>${logo ? `<img src="data:image/png;base64,${logo.toString("base64")}" alt="${esc(brandName())}">` : ""}<div><strong>${esc(brandName())}</strong></div></div><div class="muted" style="text-align:right">${esc(performanceLetterheadTitle())}<br>${esc(m.classification)}</div></div>
<h1>${esc(m.title)}</h1><div class="meta">${metaRows(m).map(([k, v]) => `<div><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`).join("")}</div>
${m.note ? `<p class="muted"><strong>Preparation note:</strong> ${esc(m.note)}</p>` : ""}
${m.sections.map(sec).join("")}
<div class="foot">${esc(footer(m))}</div></body></html>`;
}

// ---------------------------------------------------------------- PDF
/* the standard PDF fonts are WinAnsi: anything outside it would print as garbage */
const pdfText = (v) => str(v).replace(/[→➜]/g, "->").replace(/≥/g, ">=").replace(/≤/g, "<=").replace(/[^\x09\x0A\x20-\x7E\xA0-\xFF–—‘’“”•…€]/g, "?");

export function renderPdf(m): Promise<Buffer> {
  const wide = m.sections.some((s) => s.table && s.table.columns.length > 6);
  const doc = new PDFDocument({ size: "A4", layout: wide ? "landscape" : "portrait", margin: 40, bufferPages: true, info: { Title: m.title, Author: brandName() } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((res, rej) => { doc.on("data", (c) => chunks.push(c)); doc.on("end", () => res(Buffer.concat(chunks))); doc.on("error", rej); });
  const left = 40, width = doc.page.width - 80;
  const bottom = () => doc.page.height - 52;
  const newPage = () => { doc.addPage(); drawPerformanceLetterhead(doc, m.classification); };
  const need = (h) => { if (doc.y + h > bottom()) newPage(); };
  const line = (text, size = 10, bold = false, color = "#111111") => { doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor(color); need(doc.heightOfString(pdfText(text), { width })); doc.text(pdfText(text), left, doc.y, { width }); };

  drawPerformanceLetterhead(doc, m.classification);
  line(m.title, 18, true, "#17365d");
  doc.y += 6;
  const meta = metaRows(m);
  for (let i = 0; i < meta.length; i += 2) {
    const y = doc.y; let h = 0;
    meta.slice(i, i + 2).forEach(([k, v], j) => { const x = left + j * (width / 2); doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#555555").text(k, x, y, { width: 95 }); doc.font("Helvetica").fillColor("#111111").text(pdfText(v), x + 98, y, { width: width / 2 - 106 }); h = Math.max(h, doc.y - y); });
    doc.y = y + h + 2; doc.x = left;
  }
  if (m.note) { doc.y += 6; line(`Preparation note: ${m.note}`, 9, false, "#444444"); }

  for (const s of m.sections) {
    if (s.pageBreak) newPage();
    if (s.title) { doc.y += 12; need(60); line(s.title, 12.5, true, "#17365d"); doc.y += 3; }
    if (s.text) line(s.text, 10);
    if (s.kpis) {
      const per = Math.min(4, s.kpis.length || 1), w = width / per;
      for (let i = 0; i < s.kpis.length; i += per) {
        need(40); const y = doc.y + 4;
        s.kpis.slice(i, i + per).forEach(([k, v], j) => { doc.rect(left + j * w, y, w - 6, 32).strokeColor("#d5d8e0").lineWidth(0.7).stroke(); doc.font("Helvetica").fontSize(8).fillColor("#555555").text(pdfText(k), left + j * w + 6, y + 4, { width: w - 18, lineBreak: false, ellipsis: true }); doc.font("Helvetica-Bold").fontSize(12).fillColor("#111111").text(pdfText(v), left + j * w + 6, y + 16, { width: w - 18, lineBreak: false, ellipsis: true }); });
        doc.y = y + 36; doc.x = left;
      }
    }
    if (s.chart) {
      doc.y += 6; need(60);
      line(s.chart.title, 10, true);
      line(`${s.chart.yLabel} (bar length) by ${s.chart.xLabel.toLowerCase()}`, 8, false, "#555555");
      if (!s.chart.items.length) line("No data for this chart in the selected scope.", 9);
      const max = maxOf(s.chart.items);
      for (const [k, v] of s.chart.items) {
        need(15); const y = doc.y + 3;
        doc.font("Helvetica").fontSize(8).fillColor("#111111").text(pdfText(k), left, y, { width: 170, height: 10, lineBreak: false, ellipsis: true });
        const full = width - 230;
        doc.rect(left + 176, y, full, 8).fill("#eef0f6"); const w = (Math.max(0, Number(v) || 0) / max) * full; if (w > 0) doc.rect(left + 176, y, w, 8).fill("#4b46c8");
        doc.fillColor("#111111").text(pdfText(v), left + 182 + full, y, { width: 48, align: "right", lineBreak: false });
        doc.y = y + 11; doc.x = left;
      }
    }
    if (s.table) {
      const cols = s.table.columns;
      const weight = cols.map((c, i) => Math.min(34, Math.max(7, String(c).length, ...s.table.rows.slice(0, 200).map((r) => Math.ceil(str(r[i]).length * 0.7)))));
      const total = weight.reduce((a, b) => a + b, 0);
      const widths = weight.map((w) => (w / total) * width);
      const measure = (cells, bold) => { doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(7.5); return Math.max(...cells.map((c, i) => doc.heightOfString(pdfText(c), { width: widths[i] - 6 }))) + 6; };
      const draw = (cells, bold) => {
        const h = measure(cells, bold); const y = doc.y; let x = left;
        cells.forEach((c, i) => { if (bold) doc.rect(x, y, widths[i], h).fill("#f2f3f6"); doc.rect(x, y, widths[i], h).strokeColor("#d5d8e0").lineWidth(0.5).stroke(); doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(7.5).fillColor("#111111").text(pdfText(c), x + 3, y + 3, { width: widths[i] - 6 }); x += widths[i]; });
        doc.y = y + h; doc.x = left;
      };
      doc.y += 6; need(40); draw(cols, true);
      if (!s.table.rows.length) line("No records match this report's scope.", 9);
      /* a cell is never taller than a page, so every row fits somewhere */
      for (const r of s.table.rows) { const cells = r.map((c) => str(c).slice(0, 600)); if (doc.y + measure(cells, false) > bottom()) { newPage(); draw(cols, true); } draw(cells, false); }
    }
  }
  drawPerformanceFooters(doc, footer(m).split(" · ")[0].toUpperCase() + ` · ${m.reference || "DRAFT"} · ${m.version || "preview"}`);
  doc.end();
  return done;
}

// ---------------------------------------------------------------- XLSX
export async function renderXlsx(m): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = brandName();
  const used = new Set<string>();
  const sheetName = (t) => { const base = String(t || "Section").replace(/[\\/*?:[\]]/g, " ").slice(0, 28); let n = base, i = 2; while (used.has(n.toLowerCase())) n = `${base} ${i++}`; used.add(n.toLowerCase()); return n; };
  const head = (ws, title) => {
    ws.addRow([performanceLetterheadTitle()]).font = { bold: true, color: { argb: "FF17365D" } };
    ws.addRow([title]).font = { bold: true, size: 14 };
    ws.addRow([footer(m)]).font = { size: 9, color: { argb: "FF666666" } };
    ws.addRow([]);
  };
  const header = (ws, cells) => { const r = ws.addRow(cells); r.font = { bold: true }; r.eachCell((c) => { c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF2F3F6" } }; }); };
  const cell = (v) => (typeof v === "number" && Number.isFinite(v) ? v : str(v));
  const sum = wb.addWorksheet(sheetName("Summary"));
  head(sum, m.title);
  metaRows(m).forEach(([k, v]) => sum.addRow([k, v]));
  if (m.note) sum.addRow(["Preparation note", m.note]);
  sum.addRow([]);
  for (const s of m.sections) {
    if (s.text || s.kpis) { if (s.title) sum.addRow([s.title]).font = { bold: true }; if (s.text) sum.addRow([s.text]); (s.kpis || []).forEach(([k, v]) => sum.addRow([k, cell(v)])); sum.addRow([]); }
  }
  sum.getColumn(1).width = 34; sum.getColumn(2).width = 60;
  for (const s of m.sections) {
    if (!s.table && !s.chart) continue;
    const ws = wb.addWorksheet(sheetName(s.title));
    head(ws, s.title || m.title);
    if (s.chart) { ws.addRow([`Chart data: ${s.chart.title}`]).font = { bold: true }; header(ws, [s.chart.xLabel, s.chart.yLabel]); s.chart.items.forEach(([k, v]) => ws.addRow([k, cell(v)])); if (!s.chart.items.length) ws.addRow(["No data in the selected scope."]); ws.addRow([]); }
    if (s.table) { header(ws, s.table.columns); s.table.rows.forEach((r) => ws.addRow(r.map(cell))); if (!s.table.rows.length) ws.addRow(["No records match this report's scope."]); }
    const cols = Math.max(2, s.table ? s.table.columns.length : 2);
    for (let i = 1; i <= cols; i++) { const col = ws.getColumn(i); col.width = Math.min(48, Math.max(14, ...(s.table ? s.table.rows.slice(0, 200).map((r) => str(r[i - 1]).length + 2) : [0]))); col.alignment = { wrapText: true, vertical: "top" }; }
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------------------------------------------------------------- CSV
export function renderCsv(m): Buffer {
  const c = (v) => { let s = str(v).replace(/\s+/g, " ").trim(); if (/^[=+@]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const out: any[][] = [[performanceLetterheadTitle()], [m.title], ...metaRows(m)];
  if (m.note) out.push(["Preparation note", m.note]);
  for (const s of m.sections) {
    out.push([], [s.title || "Section"]);
    if (s.text) out.push([s.text]);
    (s.kpis || []).forEach((k) => out.push(k));
    if (s.chart) { out.push([s.chart.title], [s.chart.xLabel, s.chart.yLabel], ...s.chart.items); }
    if (s.table) out.push(s.table.columns, ...(s.table.rows.length ? s.table.rows : [["No records match this report's scope."]]));
  }
  return Buffer.from("﻿" + out.map((r) => r.map(c).join(",")).join("\r\n") + "\r\n", "utf8");
}

// ---------------------------------------------------------------- PPTX (OOXML written directly)
const x = (v) => esc(String(v ?? "").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, " "));
const EMU = 12700; // one point
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const rels = (list) => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join("")}</Relationships>`;
const xfrm = (px, py, w, h, tag = "a:xfrm") => `<${tag}><a:off x="${Math.round(px * EMU)}" y="${Math.round(py * EMU)}"/><a:ext cx="${Math.round(w * EMU)}" cy="${Math.round(h * EMU)}"/></${tag}>`;
const run = (text, size, bold, color) => `<a:r><a:rPr lang="en-GB" sz="${size * 100}"${bold ? ' b="1"' : ""} dirty="0"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:rPr><a:t>${x(text)}</a:t></a:r>`;
function slideShapes() {
  let id = 2; const parts: string[] = [];
  return {
    text(px, py, w, h, lines, size = 14, bold = false, color = "111111") { parts.push(`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="T${id++}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(px, py, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"><a:normAutofit/></a:bodyPr><a:lstStyle/>${lines.map((l) => `<a:p>${run(l, size, bold, color)}</a:p>`).join("")}</p:txBody></p:sp>`); },
    rect(px, py, w, h, color) { parts.push(`<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="R${id++}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(px, py, w, h)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></p:spPr></p:sp>`); },
    table(px, py, w, columns, rows) {
      const cw = Math.round((w / columns.length) * EMU);
      const tr = (cells, head) => `<a:tr h="${22 * EMU}">${cells.map((c) => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p>${run(str(c), 8, head, "111111")}</a:p></a:txBody><a:tcPr marL="45720" marR="45720" marT="22860" marB="22860"><a:solidFill><a:srgbClr val="${head ? "F2F3F6" : "FFFFFF"}"/></a:solidFill></a:tcPr></a:tc>`).join("")}</a:tr>`;
      parts.push(`<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Tb${id++}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>${xfrm(px, py, w, 22 * (rows.length + 1), "p:xfrm")}<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>${columns.map(() => `<a:gridCol w="${cw}"/>`).join("")}</a:tblGrid>${tr(columns, true)}${rows.map((r) => tr(r, false)).join("")}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`);
    },
    xml: () => `${XML}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>${parts.join("")}</p:spTree></p:cSld></p:sld>`,
  };
}

function pptxSlides(m): string[] {
  const slides: string[] = [];
  const base = (title) => { const s = slideShapes(); s.rect(0, 0, 960, 6, "18356B"); s.text(32, 18, 600, 14, [performanceLetterheadTitle()], 9, true, "17365D"); if (title) s.text(32, 40, 896, 28, [title], 20, true, "17365D"); s.text(32, 516, 896, 14, [footer(m)], 8, false, "666666"); return s; };
  const cover = base("");
  cover.text(32, 90, 896, 80, [m.title], 30, true, "17365D");
  cover.text(32, 190, 896, 240, metaRows(m).map(([k, v]) => `${k}: ${v}`), 12);
  if (m.note) cover.text(32, 440, 896, 60, [`Preparation note: ${m.note}`], 11, false, "444444");
  slides.push(cover.xml());
  for (const s of m.sections) {
    const title = s.title || "Section";
    if (s.text || s.kpis) {
      const sl = base(title); let y = 82;
      if (s.text) { sl.text(32, y, 896, 200, String(s.text).split("\n"), 13); y += 210; }
      (s.kpis || []).slice(0, 8).forEach(([k, v], i) => { const px = 32 + (i % 4) * 226, py = y + Math.floor(i / 4) * 80; sl.rect(px, py, 214, 66, "F2F3F6"); sl.text(px + 10, py + 8, 196, 14, [k], 10, false, "555555"); sl.text(px + 10, py + 28, 196, 28, [str(v)], 20, true); });
      slides.push(sl.xml());
    }
    if (s.chart) {
      const items = s.chart.items;
      for (let i = 0; i === 0 || i < items.length; i += 16) {
        const sl = base(`${title}: ${s.chart.title}`);
        sl.text(32, 76, 896, 16, [`${s.chart.yLabel} (bar length) by ${s.chart.xLabel.toLowerCase()}`], 10, false, "555555");
        if (!items.length) sl.text(32, 110, 600, 20, ["No data for this chart in the selected scope."], 12);
        items.slice(i, i + 16).forEach(([k, v], j) => { const y = 104 + j * 25; sl.text(32, y, 250, 14, [k], 10); sl.rect(290, y, 560, 12, "EEF0F6"); const w = (Math.max(0, Number(v) || 0) / maxOf(items)) * 560; if (w > 0) sl.rect(290, y, w, 12, "4B46C8"); sl.text(858, y, 70, 14, [str(v)], 10); });
        slides.push(sl.xml());
      }
    }
    if (s.table) {
      for (let i = 0; i === 0 || i < s.table.rows.length; i += 11) {
        const sl = base(i ? `${title} (continued)` : title);
        if (!s.table.rows.length) sl.text(32, 90, 600, 20, ["No records match this report's scope."], 12);
        else sl.table(32, 82, 896, s.table.columns, s.table.rows.slice(i, i + 11).map((r) => r.map((c) => str(c).slice(0, 90))));
        slides.push(sl.xml());
      }
    }
  }
  return slides;
}

export function renderPptx(m): Promise<Buffer> {
  const slides = pptxSlides(m);
  const zip = archiver("zip");
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((res, rej) => { zip.on("data", (c) => chunks.push(c)); zip.on("end", () => res(Buffer.concat(chunks))); zip.on("error", rej); });
  const add = (name, body) => zip.append(body, { name });
  const ct = "application/vnd.openxmlformats-officedocument";
  add("[Content_Types].xml", `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="${ct}.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="${ct}.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="${ct}.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="${ct}.theme+xml"/>${slides.map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="${ct}.presentationml.slide+xml"/>`).join("")}</Types>`);
  add("_rels/.rels", rels([["rId1", "officeDocument", "ppt/presentation.xml"]]));
  add("ppt/presentation.xml", `${XML}<p:presentation ${NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`).join("")}</p:sldIdLst><p:sldSz cx="${960 * EMU}" cy="${540 * EMU}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`);
  add("ppt/_rels/presentation.xml.rels", rels([["rId1", "slideMaster", "slideMasters/slideMaster1.xml"], ["rId2", "theme", "theme/theme1.xml"], ...slides.map((_, i) => [`rId${i + 3}`, "slide", `slides/slide${i + 1}.xml`])]));
  const empty = '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>';
  add("ppt/slideMasters/slideMaster1.xml", `${XML}<p:sldMaster ${NS}>${empty}<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`);
  add("ppt/slideMasters/_rels/slideMaster1.xml.rels", rels([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"], ["rId2", "theme", "../theme/theme1.xml"]]));
  add("ppt/slideLayouts/slideLayout1.xml", `${XML}<p:sldLayout ${NS} type="blank">${empty}</p:sldLayout>`);
  add("ppt/slideLayouts/_rels/slideLayout1.xml.rels", rels([["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"]]));
  const clr = (n, v) => `<a:${n}><a:srgbClr val="${v}"/></a:${n}>`;
  const fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
  const font = (n) => `<a:${n}><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:${n}>`;
  add("ppt/theme/theme1.xml", `${XML}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Report"><a:themeElements><a:clrScheme name="Report">${clr("dk1", "000000")}${clr("lt1", "FFFFFF")}${clr("dk2", "17365D")}${clr("lt2", "F2F3F6")}${clr("accent1", "4B46C8")}${clr("accent2", "18356B")}${clr("accent3", "00B779")}${clr("accent4", "FFAD00")}${clr("accent5", "006CFF")}${clr("accent6", "D93636")}${clr("hlink", "006CFF")}${clr("folHlink", "6517FF")}</a:clrScheme><a:fontScheme name="Report">${font("majorFont")}${font("minorFont")}</a:fontScheme><a:fmtScheme name="Report"><a:fillStyleLst>${fill.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${`<a:ln w="9525">${fill}</a:ln>`.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${fill.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`);
  slides.forEach((s, i) => { add(`ppt/slides/slide${i + 1}.xml`, s); add(`ppt/slides/_rels/slide${i + 1}.xml.rels`, rels([["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"]])); });
  zip.finalize();
  return done;
}

export async function renderFile(format: string, m): Promise<Buffer> {
  if (format === "PDF") return renderPdf(m);
  if (format === "XLSX") return renderXlsx(m);
  if (format === "PPTX") return renderPptx(m);
  if (format === "CSV") return renderCsv(m);
  throw new Error(`Unknown report format ${format}.`);
}
