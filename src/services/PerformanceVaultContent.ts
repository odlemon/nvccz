// @ts-nocheck
/** Vault content: the HTML whitelist for authored documents, upload checks, the letterhead PDF and the starting templates. */
import { brandName } from "./p2p/BrandService";
import { drawPerformanceLetterhead, drawPerformanceFooters } from "../utils/performancePdf";
import { sniffMatches } from "./PerformanceReviewEvidenceService";

const PDFDocument = require("pdfkit");

export const esc = (v: any) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const TAGS = new Set(["h1", "h2", "h3", "h4", "p", "br", "div", "b", "strong", "i", "em", "u", "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "pre"]);

/** Keeps only the formatting tags the editor produces, with no attributes at all; everything else becomes text or is dropped. */
export function sanitizeHtml(html: any): string {
  const src = String(html ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|iframe|object|template|noscript)\b[\s\S]*?(<\/\1\s*>|$)/gi, "");
  return src.split(/(<\/?[a-zA-Z][^<>]*>)/).map((part, i) => {
    if (i % 2 === 0) return part.replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const m = /^<(\/?)([a-zA-Z][a-zA-Z0-9]*)/.exec(part);
    const tag = m[2].toLowerCase();
    return TAGS.has(tag) ? `<${m[1]}${tag}>` : "";
  }).join("");
}

export const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const TYPES: Record<string, string> = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", csv: "text/csv", txt: "text/plain", md: "text/plain" };

/** The extension must be allowed and the file's own bytes must match it; the client's mime type is ignored. */
export function checkUpload(file: any): { name: string; mime: string; error: string | null } {
  const name = String(file?.originalname || "").replace(/^.*[\\/]/, "").replace(/[\x00-\x1f<>:"|?*]/g, "_").trim();
  const ext = (/\.([a-z0-9]+)$/i.exec(name)?.[1] || "").toLowerCase();
  let error: string | null = null;
  if (!file?.buffer?.length) error = "Choose a file that is not empty.";
  else if (file.buffer.length > MAX_UPLOAD_BYTES) error = "The file is larger than 15 MB.";
  else if (name.length > 200) error = "The file name must be 200 characters or fewer.";
  else if (!TYPES[ext]) error = "Allowed file types: PDF, PNG, JPG, Word, Excel, PowerPoint, CSV, TXT and MD.";
  else if (!sniffMatches(ext === "pptx" ? "docx" : ext === "md" ? "txt" : ext, file.buffer)) error = `The file's content is not a ${ext.toUpperCase()} file.`;
  return { name, mime: TYPES[ext] || "application/octet-stream", error };
}

// ------------------------------------------------------------------------------------------------------------------ PDF
const decode = (s: string) => s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&");

/** Sanitised HTML to flat blocks: headings, paragraphs, list items and tables. */
export function toBlocks(html: string) {
  const blocks: any[] = [];
  let text = "", kind = "p", table: string[][] | null = null, row: string[] | null = null;
  const flush = () => { const t = decode(text).replace(/[ \t]+/g, " ").trim(); if (t && !table) blocks.push({ kind, text: t }); text = ""; kind = "p"; };
  for (const part of sanitizeHtml(html).split(/(<\/?[a-z0-9]+>)/)) {
    const m = /^<(\/?)([a-z0-9]+)>$/.exec(part);
    if (!m) { text += table || kind === "pre" ? part : part.replace(/\s+/g, " "); continue; }
    const close = !!m[1], tag = m[2];
    if (tag === "table") { if (!close) { flush(); table = []; } else if (table) { if (table.length) blocks.push({ kind: "table", rows: table }); table = null; text = ""; } continue; }
    if (table) {
      if (tag === "tr") { if (!close) row = []; else if (row) { table.push(row); row = null; } }
      else if (tag === "td" || tag === "th") { if (!close) text = ""; else if (row) { row.push(decode(text).replace(/\s+/g, " ").trim()); text = ""; } }
      else if (tag === "br") text += " ";
      continue;
    }
    if (tag === "br") text += "\n";
    else if (["h1", "h2", "h3", "h4", "li", "pre"].includes(tag)) { flush(); if (!close) kind = tag; }
    else if (["p", "div", "ul", "ol"].includes(tag)) flush();
  }
  flush();
  return blocks;
}

export async function documentPdf(d: { title: string; meta: Array<[string, string]>; html: string; footer: string }): Promise<Buffer> {
  const doc = new PDFDocument({ size: "A4", margin: 50, bufferPages: true, info: { Title: d.title, Author: brandName(), Creator: brandName(), Producer: "Performance Management" } });
  const chunks: Buffer[] = [];
  doc.on("data", (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((res) => doc.on("end", () => res(Buffer.concat(chunks))));
  drawPerformanceLetterhead(doc, "Controlled document");
  const width = doc.page.width - 100;
  const room = () => doc.page.height - 60;
  doc.font("Helvetica-Bold").fontSize(17).fillColor("#102a4f").text(d.title, 50, doc.y, { width });
  doc.moveDown(0.4).font("Helvetica").fontSize(8.5).fillColor("#555555").text(d.meta.map(([k, v]) => `${k}: ${v}`).join("   |   "), { width });
  doc.moveDown(0.8);
  const blocks = toBlocks(d.html);
  if (blocks[0]?.kind === "h1" && blocks[0].text === d.title) blocks.shift();
  for (const b of blocks) {
    doc.x = 50;
    if (b.kind === "table") {
      const cols = Math.max(...b.rows.map((r) => r.length));
      const w = width / cols;
      b.rows.forEach((r, i) => {
        doc.font(i === 0 ? "Helvetica-Bold" : "Helvetica").fontSize(8);
        const h = Math.max(...Array.from({ length: cols }, (_, c) => doc.heightOfString(r[c] || " ", { width: w - 8 }))) + 8;
        if (doc.y + h > room()) { doc.addPage(); drawPerformanceLetterhead(doc, "Controlled document"); doc.font(i === 0 ? "Helvetica-Bold" : "Helvetica").fontSize(8); }
        const y = doc.y;
        for (let c = 0; c < cols; c++) {
          if (i === 0) doc.rect(50 + c * w, y, w, h).fill("#e8edf5");
          doc.rect(50 + c * w, y, w, h).lineWidth(0.5).strokeColor("#c9d2e0").stroke();
          doc.fillColor("#111111").text(r[c] || "", 54 + c * w, y + 4, { width: w - 8 });
        }
        doc.x = 50; doc.y = y + h;
      });
      doc.moveDown(0.6);
      continue;
    }
    if (doc.y > room() - 40) { doc.addPage(); drawPerformanceLetterhead(doc, "Controlled document"); }
    if (/^h[1-4]$/.test(b.kind)) doc.moveDown(0.5).font("Helvetica-Bold").fontSize(b.kind === "h1" ? 15 : b.kind === "h2" ? 12 : 10.5).fillColor("#102a4f").text(b.text, 50, doc.y, { width });
    else doc.font("Helvetica").fontSize(10).fillColor("#111111").text(b.kind === "li" ? `•  ${b.text}` : b.text, b.kind === "li" ? 62 : 50, doc.y, { width: b.kind === "li" ? width - 12 : width, lineGap: 2 });
    doc.moveDown(0.35);
  }
  drawPerformanceFooters(doc, d.footer);
  doc.end();
  return done;
}

// ------------------------------------------------------------------------------------------------------------ templates
export const TEMPLATES = [
  { value: "blank", label: "Blank controlled document" },
  { value: "review", label: "Performance Review Template" },
  { value: "compliance", label: "Compliance Report Template" },
  { value: "contract", label: "Performance Contract Template" }
];

const table = (head: string[], rows: any[][]) => `<table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;

/** `facts` are read from live records by the caller, so a new document starts from what the system holds. */
export function templateHtml(key: string, f: { title: string; owner: string; department: string; date: string; ratingLevels?: string[][]; companyGoals?: string[][]; controls?: string[][] }): string {
  const head = `<h1>${esc(f.title)}</h1><p><strong>Owner:</strong> ${esc(f.owner)} &nbsp; <strong>Department:</strong> ${esc(f.department || "—")} &nbsp; <strong>Date:</strong> ${esc(f.date)}</p>`;
  if (key === "review") return `${head}<h2>Review summary</h2><p>Record the review period, the employee and the reviewer.</p><h2>Objectives and measures</h2>${table(["Objective / KPI", "Target", "Actual", "Evidence"], [["", "", "", ""], ["", "", "", ""]])}<h2>Rating scale</h2>${f.ratingLevels?.length ? table(["Rating", "Meaning"], f.ratingLevels) : "<p>No rating scale is configured.</p>"}<h2>Strengths</h2><p></p><h2>Development priorities</h2><p></p><h2>Sign-off</h2>${table(["Role", "Name", "Date"], [["Employee", "", ""], ["Reviewer", "", ""], ["HR / M&E", "", ""]])}`;
  if (key === "compliance") return `${head}<h2>Scope</h2><p>Performance-governance controls for the stated period.</p><h2>Control position at ${esc(f.date)}</h2>${table(["Control", "Open items"], f.controls || [])}<h2>Findings</h2><p></p><h2>Management actions</h2>${table(["Action", "Owner", "Due date"], [["", "", ""]])}<h2>Conclusion</h2><p></p>`;
  if (key === "contract") return `${head}<h2>Parties</h2>${table(["Role", "Name"], [["Employee", ""], ["Line manager", ""], ["HR / M&E", ""]])}<h2>Contract narrative</h2><p>This performance contract sets the agreed outcomes, measures, evidence requirements and review expectations for the performance period.</p><h2>Performance objectives and KPI alignment</h2>${table(["Objective / KPI", "Linked company goal", "Perspective", "Weight", "Target"], (f.companyGoals?.length ? f.companyGoals : [["", ""]]).map(([goal, pillar]) => ["", goal, pillar || "", "", ""]))}<h2>Governance</h2><p>Objective weights must total 100%. Every KPI is linked to an approved company goal. Evidence is reviewed at each check-in.</p><h2>Sign-off</h2>${table(["Role", "Name", "Date"], [["Employee acknowledgement", "", ""], ["Manager acknowledgement", "", ""], ["HR approval", "", ""]])}`;
  return `${head}<h2>Purpose</h2><p>Add the purpose, scope and intended audience.</p><h2>Content</h2><p></p>`;
}
