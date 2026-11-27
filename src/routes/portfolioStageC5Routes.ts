// @ts-nocheck
/**
 * Portfolio Stage C5 routes (UAT 20 Nov 2026), mounted at /api/portfolio and /api/deals.
 *   GET  /portfolio/kpi/companies/:companyId        approved-only KPI summary with drill-down sources
 *   GET  /deals/kpi-summary?deal=<ref|id>           read-only summary for the performance system (writes are refused)
 *   GET  /portfolio/scorecard/config?fundId=        current weighted scorecard definition and version list
 *   PUT  /portfolio/scorecard/config                save a new version (CIO, administrators)
 *   PUT  /portfolio/scorecard/actuals               enter or amend actuals and targets (audited, history kept)
 *   GET  /portfolio/scorecard/dashboard             weighted result for a month, perspectives and indicators
 *   GET  /portfolio/scorecard/export.csv            the same view as a download
 *   GET  /portfolio/scorecard/indicator             one fund-wide indicator across companies
 *   GET  /portfolio/reporting/reports/:id/source-compare  typed statement values against the attached source file
 */
import { Router } from "express";
import { authenticate } from "../middleware/authenticate";
import { denyInvesteeOnStaffApi } from "../middleware/investeeCompanyScope";
import { prisma } from "../utils/database";
import { loadScope, getPolicies } from "../services/portfolio/portfolioStageC2";
import {
  KpiError,
  companyKpiSummary,
  dealKpiSummary,
  getScorecardConfig,
  saveScorecardConfig,
  saveScorecardActuals,
  scorecardDashboard,
  scorecardCsv,
  indicatorComparison,
} from "../services/portfolio/portfolioKpiScorecard";

const router = Router();
const dealsRouter = Router();

const CONFIG_ROLES = new Set(["CIO", "PORTFOLIO_ADMINISTRATOR", "FUND_MANAGER", "CEO"]);
const ENTRY_ROLES = new Set(["CIO", "PORTFOLIO_ADMINISTRATOR", "FUND_MANAGER", "INVESTMENT_ANALYST", "CEO"]);
const roleOf = (u: any) => ({
  code: String(u?.roleCode || "").toUpperCase(),
  name: String(u?.role?.name || "").toLowerCase().replace(/\s+/g, "_"),
});
const isAdmin = (u: any) => ["admin", "administrator", "system_administrator", "sysadmin"].includes(roleOf(u).name);
const canConfigure = (u: any) => isAdmin(u) || CONFIG_ROLES.has(roleOf(u).code) || roleOf(u).name === "fund_manager";
const canEnter = (u: any) => canConfigure(u) || ENTRY_ROLES.has(roleOf(u).code);

function fail(res: any, e: any) {
  if (e instanceof KpiError) return res.status(e.status).json({ success: false, code: e.code, message: e.message });
  console.error("[portfolio-c5]", e);
  return res.status(500).json({ success: false, message: e?.message || "Unexpected error" });
}

/** Same fund isolation the other portfolio screens use: a scoped user cannot read a fund they are not assigned to. */
async function assertFundAccess(req: any, res: any, fundId: string | null | undefined): Promise<boolean> {
  if (!fundId) return true;
  const policy = await getPolicies();
  if (policy.restrictFundAccess !== true) return true;
  const uid = req.user?.id || req.user?.userId;
  const scope = uid ? await loadScope(uid) : null;
  if (!scope || scope.all || scope.funds.has(fundId)) return true;
  await prisma.auditLog
    .create({ data: { userId: uid, action: "FUND_ACCESS_DENIED", entityType: "Fund", entityId: fundId, newValues: { method: req.method, path: String(req.originalUrl || "").split("?")[0] } } })
    .catch(() => undefined);
  res.status(403).json({ success: false, code: "FUND_ACCESS_DENIED", message: "This fund is not available to you." });
  return false;
}

router.get("/kpi/options", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const funds: any[] = (await prisma.$queryRawUnsafe("SELECT id, name FROM funds ORDER BY name")) as any[];
    const companies: any[] = (await prisma.$queryRawUnsafe("SELECT id, name, fundId FROM portfolio_companies ORDER BY name")) as any[];
    const policy = await getPolicies();
    const uid = req.user?.id || req.user?.userId;
    const scope = policy.restrictFundAccess === true && uid ? await loadScope(uid) : null;
    const allowed = (fid: any) => !scope || scope.all || (fid && scope.funds.has(fid));
    return res.json({
      success: true,
      data: {
        funds: funds.filter((f) => allowed(f.id)),
        companies: companies.filter((c) => allowed(c.fundId)),
        canConfigure: canConfigure(req.user),
        canEnter: canEnter(req.user),
      },
    });
  } catch (e) {
    return fail(res, e);
  }
});

router.get("/kpi/companies/:companyId", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const co: any[] = (await prisma.$queryRawUnsafe("SELECT fundId FROM portfolio_companies WHERE id = ?", req.params.companyId)) as any[];
    if (!co[0]) return res.status(404).json({ success: false, code: "COMPANY_NOT_FOUND", message: "Portfolio company not found" });
    if (!(await assertFundAccess(req, res, co[0].fundId))) return;
    const data = await companyKpiSummary(req.params.companyId, { asOf: req.query.asOf ? String(req.query.asOf) : undefined });
    return res.json({ success: true, data });
  } catch (e) {
    return fail(res, e);
  }
});

dealsRouter.get("/kpi-summary", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const ref = String(req.query.deal || req.query.dealId || "");
    if (!ref) return res.status(400).json({ success: false, code: "DEAL_REQUIRED", message: "deal (reference or id) is required" });
    const app: any[] = (await prisma.$queryRawUnsafe("SELECT fundId FROM applications WHERE id = ? OR dealReference = ? LIMIT 1", ref, ref)) as any[];
    if (app[0] && !(await assertFundAccess(req, res, app[0].fundId))) return;
    const fundId = String(req.query.fundId || "");
    if (fundId && app[0] && app[0].fundId && app[0].fundId !== fundId)
      return res.status(404).json({ success: false, code: "DEAL_NOT_FOUND", message: "Deal not found in this fund" });
    const data = await dealKpiSummary(ref);
    return res.json({ success: true, data });
  } catch (e) {
    return fail(res, e);
  }
});
// The summary is read only. Any write verb answers 405 so an integration cannot change PMS data through it.
dealsRouter.all("/kpi-summary", (req: any, res) => {
  res.setHeader("Allow", "GET");
  return res.status(405).json({ success: false, code: "READ_ONLY_ENDPOINT", message: "The KPI summary is read only." });
});

router.get("/scorecard/config", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const fundId = String(req.query.fundId || "");
    if (!fundId) return res.status(400).json({ success: false, message: "fundId is required" });
    if (!(await assertFundAccess(req, res, fundId))) return;
    const version = req.query.version ? Number(req.query.version) : undefined;
    return res.json({ success: true, data: await getScorecardConfig(fundId, version) });
  } catch (e) {
    return fail(res, e);
  }
});

router.put("/scorecard/config", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    if (!canConfigure(req.user))
      return res.status(403).json({ success: false, code: "PORTFOLIO_PERMISSION_DENIED", message: "Only the CIO or an administrator can change the scorecard configuration." });
    const fundId = String(req.body?.fundId || "");
    if (!fundId) return res.status(400).json({ success: false, message: "fundId is required" });
    if (!(await assertFundAccess(req, res, fundId))) return;
    return res.json({ success: true, data: await saveScorecardConfig(fundId, req.body, req.user) });
  } catch (e) {
    return fail(res, e);
  }
});

router.put("/scorecard/actuals", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    if (!canEnter(req.user))
      return res.status(403).json({ success: false, code: "PORTFOLIO_PERMISSION_DENIED", message: "Your role cannot enter scorecard actuals." });
    const fundId = String(req.body?.fundId || "");
    if (!fundId) return res.status(400).json({ success: false, message: "fundId is required" });
    if (!(await assertFundAccess(req, res, fundId))) return;
    return res.json({ success: true, data: await saveScorecardActuals(fundId, req.body, req.user) });
  } catch (e) {
    return fail(res, e);
  }
});

router.get("/scorecard/dashboard", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const fundId = String(req.query.fundId || "");
    if (!fundId) return res.status(400).json({ success: false, message: "fundId is required" });
    if (!(await assertFundAccess(req, res, fundId))) return;
    return res.json({ success: true, data: await scorecardDashboard(fundId, String(req.query.period || ""), req.query.companyId ? String(req.query.companyId) : null) });
  } catch (e) {
    return fail(res, e);
  }
});

router.get("/scorecard/export.csv", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const fundId = String(req.query.fundId || "");
    if (!(await assertFundAccess(req, res, fundId))) return;
    const csv = await scorecardCsv(fundId, String(req.query.period || ""), req.query.companyId ? String(req.query.companyId) : null);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="scorecard-${String(req.query.period || "")}.csv"`);
    return res.send(csv);
  } catch (e) {
    return fail(res, e);
  }
});

router.get("/scorecard/indicator", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const fundId = String(req.query.fundId || "");
    if (!(await assertFundAccess(req, res, fundId))) return;
    return res.json({ success: true, data: await indicatorComparison(fundId, String(req.query.code || ""), String(req.query.period || "")) });
  } catch (e) {
    return fail(res, e);
  }
});

/**
 * RPT-013: the values typed into a statement against the figures read out of the file the investee attached.
 * GET /portfolio/reporting/reports/:id/source-compare
 */
// Common spreadsheet wording mapped to the statement field it means, so "Revenue" in a file lines up with the typed Gross Sales.
const LABEL_ALIAS: Record<string, string> = {
  revenue: "grosssales", sales: "grosssales", totalrevenue: "grosssales", turnover: "grosssales", netsales: "grosssales",
  costofsales: "goodspurchased", costofgoodssold: "goodspurchased", cogs: "goodspurchased", purchases: "goodspurchased",
  wages: "salariesbenefitsandwages", salaries: "salariesbenefitsandwages", staffcosts: "salariesbenefitsandwages",
};
const normLabel = (t: string) => {
  const n = String(t || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  return LABEL_ALIAS[n] || n;
};
function flattenNumbers(obj: any, prefix = "", out: Array<{ key: string; path: string; value: number }> = []) {
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "sourceNotes") continue;
    if (typeof v === "number" && Number.isFinite(v)) out.push({ key: k, path: prefix ? `${prefix}.${k}` : k, value: v });
    else if (v && typeof v === "object" && !Array.isArray(v)) flattenNumbers(v, prefix ? `${prefix}.${k}` : k, out);
  }
  return out;
}
const parseJson = (raw: any) => {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "object" && !Buffer.isBuffer(raw)) return raw;
  try {
    return JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
  } catch {
    return null;
  }
};

router.get("/reporting/reports/:id/source-compare", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT fr.id, fr.reportType, fr.status, fr.reportingPeriod, fr.parsedSnapshot, fr.mappingSnapshot, pc.fundId
         FROM financial_reports fr JOIN portfolio_companies pc ON pc.id = fr.portfolioCompanyId WHERE fr.id = ? LIMIT 1`,
      String(req.params.id)
    );
    if (!rows[0]) return res.status(404).json({ success: false, message: "Report not found" });
    if (!(await assertFundAccess(req, res, rows[0].fundId))) return;
    const typed = flattenNumbers(parseJson(rows[0].parsedSnapshot));
    const source = parseJson(rows[0].mappingSnapshot)?.sourceFile;
    if (!source || !Array.isArray(source.rows) || !source.rows.length) {
      return res.json({ success: true, data: { hasFile: !!source, fileName: source?.name || null, comparable: false, reason: source ? "No labelled numeric rows could be read from the attached file." : "No source file was attached to this report.", rows: [], summary: { match: 0, different: 0, notInFile: 0, inFileOnly: 0 } } });
    }
    // Multi-year sheets: compare the column of the report's own year (else the latest year) and expose every year side by side.
    const allRows: any[] = source.rows;
    const yearSet = [...new Set(allRows.filter((r: any) => r.year).map((r: any) => Number(r.year)))].sort((a, b) => b - a);
    const reportYear = rows[0].reportingPeriod ? new Date(rows[0].reportingPeriod).getFullYear() : null;
    const selYear = yearSet.length ? (reportYear && yearSet.includes(reportYear) ? reportYear : yearSet[0]) : null;
    source.rows = allRows.filter((r: any) => !r.year || Number(r.year) === selYear);
    let yearComparison: any = null;
    if (yearSet.length) {
      const labels = [...new Set(allRows.filter((r: any) => r.year).map((r: any) => String(r.label)))];
      yearComparison = {
        years: yearSet,
        selectedYear: selYear,
        rows: labels.map((label) => {
          const values: Record<string, number | null> = {};
          for (const y of yearSet) values[String(y)] = allRows.find((r: any) => r.year === y && r.label === label)?.value ?? null;
          const yoyPct: Record<string, number | null> = {};
          for (const y of yearSet) {
            const cur = values[String(y)], prev = values[String(y - 1)];
            yoyPct[String(y)] = cur !== null && prev !== null && prev !== 0 ? Math.round((cur / prev - 1) * 1000) / 10 : null;
          }
          return { label, values, yoyPct };
        }),
      };
    }
    // The investee form takes figures in USD 000 and stores them in full dollars; a source file kept in USD 000
    // must be scaled the same way, or every line reads as "Different" by a factor of 1,000.
    let sourceScale = 1;
    {
      let atUnit = 0, atThousand = 0;
      for (const t of typed) {
        if (!t.value) continue;
        const r = source.rows.find((x: any) => normLabel(x.label) === normLabel(t.key));
        if (!r || !Number(r.value)) continue;
        if (Math.abs(t.value - r.value) <= 0.005) atUnit++;
        else if (Math.abs(t.value - r.value * 1000) <= 0.5) atThousand++;
      }
      if (atThousand > atUnit) {
        sourceScale = 1000;
        source.rows = source.rows.map((r: any) => ({ ...r, value: Number(r.value) * 1000 }));
      }
    }
    const used = new Set<number>();
    const out: any[] = [];
    for (const t of typed) {
      const nk = normLabel(t.key);
      const idx = source.rows.findIndex((r: any, i: number) => !used.has(i) && normLabel(r.label) === nk);
      if (idx < 0) {
        // A zero that the file does not mention is not a discrepancy; only typed figures the file lacks are reported.
        if (t.value !== 0) out.push({ field: t.key, label: t.key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, (c) => c.toUpperCase()), typed: t.value, source: null, difference: null, status: "NOT_IN_FILE", where: null });
        continue;
      }
      used.add(idx);
      const s = source.rows[idx];
      const diff = Math.round((t.value - s.value) * 100) / 100;
      out.push({ field: t.key, label: s.label, typed: t.value, source: s.value, difference: diff, status: Math.abs(diff) <= 0.005 ? "MATCH" : "DIFFERENT", where: `${s.sheet}!${s.cell}` });
    }
    source.rows.forEach((r: any, i: number) => {
      if (!used.has(i)) out.push({ field: null, label: r.label, typed: null, source: r.value, difference: null, status: "IN_FILE_ONLY", where: `${r.sheet}!${r.cell}` });
    });
    const rank: Record<string, number> = { DIFFERENT: 0, IN_FILE_ONLY: 1, NOT_IN_FILE: 2, MATCH: 3 };
    out.sort((a, b) => rank[a.status] - rank[b.status]);
    const count = (s: string) => out.filter((r) => r.status === s).length;
    return res.json({
      success: true,
      data: { hasFile: true, fileName: source.name, comparable: true, sourceScale, yearComparison, rows: out, summary: { match: count("MATCH"), different: count("DIFFERENT"), notInFile: count("NOT_IN_FILE"), inFileOnly: count("IN_FILE_ONLY") } },
    });
  } catch (e) {
    return fail(res, e);
  }
});


// ── Valuation history + sync retry (Stage C6) ─────────────────────────────────────────────────
router.get("/valuations/history", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const { PortfolioCompanyAccountingService } = await import("../services/PortfolioCompanyAccountingService");
    await PortfolioCompanyAccountingService.ensureSyncTable();
    const companyId = req.query.companyId ? String(req.query.companyId) : null;
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT v.id, v.portfolioCompanyId, pc.name AS companyName, pc.fundId, v.valuationDate, v.previousAmount, v.newAmount, v.difference,
              v.journalEntryId, v.createdAt, COALESCE(s.status, IF(v.journalEntryId IS NULL, 'NOT_POSTED', 'POSTED')) AS syncStatus,
              s.error AS syncError, s.attempts, je.status AS journalStatus
         FROM portfolio_company_valuations v
         JOIN portfolio_companies pc ON pc.id = v.portfolioCompanyId
         LEFT JOIN portfolio_valuation_sync s ON s.valuation_id = v.id
         LEFT JOIN journal_entries je ON je.id = v.journalEntryId
        ${companyId ? "WHERE v.portfolioCompanyId = ?" : ""}
        ORDER BY v.valuationDate DESC, v.createdAt DESC LIMIT 500`,
      ...(companyId ? [companyId] : [])
    );
    const out: any[] = [];
    for (const r of rows) {
      const uid = req.user?.id || req.user?.userId;
      if (r.fundId) {
        const policy = await getPolicies();
        if (policy.restrictFundAccess === true) {
          const scope = uid ? await loadScope(uid) : null;
          if (scope && !scope.all && !scope.funds.has(r.fundId)) continue;
        }
      }
      out.push({ ...r, previousAmount: Number(r.previousAmount), newAmount: Number(r.newAmount), difference: Number(r.difference), canRetry: canConfigure(req.user) });
    }
    return res.json({ success: true, data: out });
  } catch (e) {
    return fail(res, e);
  }
});

router.post("/valuations/:id/retry-sync", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    if (!canConfigure(req.user)) return res.status(403).json({ success: false, code: "PORTFOLIO_PERMISSION_DENIED", message: "Only the CIO, a fund manager or an administrator can retry a valuation sync." });
    const { PortfolioCompanyAccountingService } = await import("../services/PortfolioCompanyAccountingService");
    const data = await PortfolioCompanyAccountingService.retryValuationSync(String(req.params.id), req.user.id || req.user.userId, { manualRecovery: isAdmin(req.user) || roleOf(req.user).code === "PORTFOLIO_ADMINISTRATOR" });
    return res.json({ success: true, data });
  } catch (e: any) {
    if (e?.statusCode) return res.status(e.statusCode).json({ success: false, message: e.message });
    return res.status(502).json({ success: false, message: "Accounting could not post the journal yet: " + (e?.message || e) });
  }
});

export { dealsRouter };
export default router;
