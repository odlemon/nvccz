// @ts-nocheck
/**
 * Strategy realisation report (UAT PM-11-003): goal tree under a strategic goal for a chosen
 * quarter, contribution-weighted roll-up and a plain-language explanation per node, plus PDF.
 * Linking: performance_goals.parentGoalId. Weight: scorecardWeight (missing/zero -> equal shares).
 * A node with in-period children takes its achievement ONLY from them (its own progressPercentage
 * is ignored), so grandchildren count exactly once, through their parent.
 */
import fs from "fs";
import path from "path";
import { prisma } from "../utils/database";
import { ensureDirectoryForFile, toSafeFileName } from "./performanceBackendSupport";
import { brandName } from "./p2p/BrandService";

const PDFDocument = require("pdfkit");

export class RealisationError extends Error {
  statusCode: number;
  constructor(m: string, s = 400) { super(m); this.statusCode = s; }
}

const pdfSafe = (t: any) => String(t ?? "").replace(/[–—]/g, "-").replace(/[·×]/g, "x").replace(/[^\x20-\x7E]/g, "");
const r2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number | null) => (n == null ? "n/a" : `${Number(r2(n))}%`);

/** "Q1" / "Q1-2026" / "2026-Q1" + optional year -> UTC range. */
export function quarterRange(period?: string, year?: any) {
  const m = String(period || "").toUpperCase().match(/Q([1-4])/);
  if (!m) throw new RealisationError("period must be a quarter, e.g. Q1");
  const q = Number(m[1]);
  const y = Number(String(period).match(/(20\d\d)/)?.[1] || year || new Date().getUTCFullYear());
  const start = new Date(Date.UTC(y, (q - 1) * 3, 1));
  const end = new Date(Date.UTC(y, q * 3, 1) - 1);
  return { label: `Q${q} ${y}`, quarter: q, year: y, start, end };
}

export const PerformanceStrategyRealisationService = {
  /** Top-level goals that have child contributions: the selectable report roots. */
  async roots() {
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT g.id,g.title,g.type,COUNT(c.id) AS childCount FROM performance_goals g
         JOIN performance_goals c ON c.parentGoalId=g.id
        WHERE g.parentGoalId IS NULL AND g.status NOT IN ('cancelled','archived','deleted')
        GROUP BY g.id,g.title,g.type,g.updatedAt ORDER BY g.updatedAt DESC LIMIT 200`
    );
    return rows.map((r) => ({ ...r, childCount: Number(r.childCount) }));
  },

  async report(goalId: string, period?: string, year?: any) {
    if (!goalId) throw new RealisationError("goalId is required");
    const range = quarterRange(period, year);
    const root: any[] = await prisma.$queryRawUnsafe(
      "SELECT id,title,type,departmentName,parentGoalId,progressPercentage,scorecardWeight,startDate,endDate,status FROM performance_goals WHERE id=?",
      goalId
    );
    if (!root.length) throw new RealisationError("Goal not found", 404);

    const seen = new Set<string>([goalId]);
    const build = async (g: any, depth: number): Promise<any> => {
      const kids: any[] = depth > 8 ? [] : await prisma.$queryRawUnsafe(
        `SELECT id,title,type,departmentName,parentGoalId,progressPercentage,scorecardWeight,startDate,endDate,status
           FROM performance_goals
          WHERE parentGoalId=? AND status NOT IN ('cancelled','archived','deleted')
            AND startDate<=? AND endDate>=?
          ORDER BY departmentName,title`,
        g.id, range.end, range.start
      );
      const children = [];
      for (const k of kids) {
        if (seen.has(k.id)) continue; // cycle guard: each goal counted once
        seen.add(k.id);
        children.push(await build(k, depth + 1));
      }
      const DEPT_CODE = { Finance: "FIN", Operations: "OPS", Sales: "SLS", Procurement: "PRC", "Human Resources": "HR", Marketing: "MKT", Legal: "LEG", IT: "IT", Investments: "INV" };
      const label = g.departmentName ? (DEPT_CODE[g.departmentName] || g.departmentName) : g.title;
      const node: any = {
        id: g.id, code: g.departmentName ? label : null, title: g.title, type: g.type, department: g.departmentName || null,
        parentGoalId: g.parentGoalId || null, rawWeight: g.scorecardWeight == null ? null : Number(g.scorecardWeight),
        children, label
      };
      if (!children.length) {
        node.achievement = g.progressPercentage == null ? 0 : r2(Number(g.progressPercentage));
        node.source = "own";
        node.explanation = `${g.title} ${fmt(node.achievement)} (own measured progress for ${range.label})`;
      } else {
        const ws = children.map((c) => (c.rawWeight && c.rawWeight > 0 ? c.rawWeight : null));
        const equal = ws.every((w) => w == null) || ws.some((w) => w == null);
        const raw = equal ? children.map(() => 1) : (ws as number[]);
        const total = raw.reduce((a, b) => a + b, 0);
        children.forEach((c, i) => { c.share = r2((raw[i] / total) * 100); c.contribution = r2((raw[i] / total) * c.achievement); });
        node.achievement = r2(children.reduce((a, c, i) => a + (raw[i] / total) * c.achievement, 0));
        node.source = "rollup";
        node.weighting = equal ? "equal" : "weighted";
        node.explanation = `${g.title} ${fmt(node.achievement)} = ` +
          children.map((c) => `${fmt(c.share)} x ${c.label} ${fmt(c.achievement)}`).join(" + ");
      }
      // Linked scorecards: department scorecards overlapping the period, plus scorecards whose rows name this goal.
      node.scorecards = await prisma.$queryRawUnsafe(
        `SELECT id,scorecardType,status,departmentName,periodLabel,finalScore FROM performance_scorecards
          WHERE archivedAt IS NULL AND periodStart<=? AND periodEnd>=?
            AND ((? IS NOT NULL AND departmentName=? AND subjectUserId IS NULL) OR JSON_SEARCH(matrixRows,'one',?) IS NOT NULL)
          ORDER BY periodStart DESC LIMIT 20`,
        range.end, range.start, g.departmentName || null, g.departmentName || null, g.id
      ).then((rows: any[]) => rows.map((s) => ({ ...s, finalScore: s.finalScore == null ? null : Number(s.finalScore) })))
        .catch(() => []);
      return node;
    };
    const tree = await build(root[0], 0);
    const count = (n: any): number => 1 + n.children.reduce((a, c) => a + count(c), 0);
    return {
      period: range.label, periodStart: range.start, periodEnd: range.end,
      tree, nodeCount: count(tree),
      method: "Each parent = sum(share x child achievement). Shares come from child weights; equal weights (or none) give equal shares. A goal with children ignores its own progress, so grandchildren count only through their parent."
    };
  },

  async pdf(goalId: string, period?: string, year?: any) {
    const rep = await this.report(goalId, period, year);
    const file = path.resolve(process.cwd(), "storage", "performance", "strategy-reports",
      `${toSafeFileName(rep.tree.title)}-${toSafeFileName(rep.period)}-${Date.now()}.pdf`);
    ensureDirectoryForFile(file);
    await new Promise<void>((resolve, reject) => {
      const doc = new PDFDocument({ margin: 50, size: "A4" });
      const stream = fs.createWriteStream(file);
      doc.pipe(stream);
      doc.fontSize(10).fillColor("#555555").text(pdfSafe(brandName()), { align: "right" }).fillColor("#000000");
      doc.fontSize(18).text("Strategy Realisation Report", { align: "center" });
      doc.moveDown(0.4);
      doc.fontSize(11).text(pdfSafe(`Strategic goal: ${rep.tree.title}`));
      doc.text(`Period: ${rep.period}`);
      doc.text(`Overall achievement: ${fmt(rep.tree.achievement)}`);
      doc.moveDown();
      doc.fontSize(13).text("Goal hierarchy", { underline: true }).moveDown(0.3);
      const walk = (n: any, d: number) => {
        const share = n.share != null ? ` (share ${fmt(n.share)})` : "";
        doc.fontSize(10).text(pdfSafe(`${"    ".repeat(d)}${d ? "- " : ""}${n.title}${n.department ? ` [${n.department}]` : ""}: ${fmt(n.achievement)}${share}`));
        for (const s of n.scorecards || []) doc.fontSize(9).fillColor("#444444").text(pdfSafe(`${"    ".repeat(d + 1)}scorecard: ${s.scorecardType} ${s.periodLabel || ""} ${s.status} score ${s.finalScore ?? "n/a"}`)).fillColor("#000000");
        n.children.forEach((c) => walk(c, d + 1));
      };
      walk(rep.tree, 0);
      doc.moveDown();
      doc.fontSize(13).text("Roll-up explanation", { underline: true }).moveDown(0.3);
      const explain = (n: any) => { if (n.children.length) { doc.fontSize(10).text(pdfSafe(n.explanation)); n.children.forEach(explain); } };
      explain(rep.tree);
      doc.moveDown(0.5);
      doc.fontSize(9).fillColor("#444444").text(pdfSafe(rep.method));
      doc.end();
      stream.on("finish", () => resolve());
      stream.on("error", reject);
    });
    return { file, fileName: path.basename(file), report: rep };
  }
};
