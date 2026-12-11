// @ts-nocheck
/**
 * Shared letterhead for Performance PDFs (Reviews and Scorecards exports): brand logo (left) and
 * "<BRAND> · PERFORMANCE MANAGEMENT" (right) from the API brand profile (Matanho on dev, NVCCZ on production).
 * Returns the y position where body content can start.
 */
import { brandLogoBuffer, brandName } from "../services/p2p/BrandService";

export function performanceLetterheadTitle(suffix?: string): string {
  return `${brandName().toUpperCase()} · PERFORMANCE MANAGEMENT${suffix ? ` · ${suffix.toUpperCase()}` : ""}`;
}

export function drawPerformanceLetterhead(doc: any, suffix?: string): number {
  const margin = doc.page.margins?.left ?? 50;
  const width = doc.page.width - margin * 2;
  const logo = brandLogoBuffer();
  let y = 36;
  if (logo) {
    /* opened once per document: passing the buffer on every page would embed a copy of the logo per page */
    try { doc.image((doc._perfLogo ||= doc.openImage(logo)), margin, y, { fit: [130, 40] }); } catch { /* name only */ }
  }
  doc.fillColor("#17365d").font("Helvetica-Bold").fontSize(10).text(performanceLetterheadTitle(suffix), margin, y + 8, { width, align: "right", lineBreak: false });
  doc.moveTo(margin, y + 48).lineTo(margin + width, y + 48).lineWidth(1.5).strokeColor("#18356b").stroke();
  doc.fillColor("#000000").font("Helvetica");
  doc.x = margin;
  doc.y = y + 60;
  return doc.y;
}

/** Page footer text on every buffered page: "CONTROLLED DOCUMENT" + brand + page n of m. */
export function drawPerformanceFooters(doc: any, label = "CONTROLLED DOCUMENT") {
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const margin = doc.page.margins?.left ?? 50;
    const y = doc.page.height - 36;
    const bottom = doc.page.margins.bottom; doc.page.margins.bottom = 0; // footer text sits in the bottom margin: do not let it add a page
    doc.font("Helvetica").fontSize(8).fillColor("#666666");
    doc.text(`${label} · ${brandName()} Performance Management`, margin, y, { width: doc.page.width - margin * 2 - 80, align: "left", lineBreak: false });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, margin, y, { width: doc.page.width - margin * 2, align: "right", lineBreak: false });
    doc.page.margins.bottom = bottom;
  }
}
