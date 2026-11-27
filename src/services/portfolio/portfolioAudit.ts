// @ts-nocheck
/**
 * Portfolio activity trail (UAT Stage C1). Records who did what and when for deal / fund writes so the
 * Activity drawer and the deal timeline show real events. Rows go to audit_logs (entityType Application | Fund |
 * CapitalCall | Distribution). Denied attempts (401/403) are recorded as PORTFOLIO_DENIED.
 * Registered in src/app.ts ahead of the pipeline-cache hook; never blocks or fails a request.
 */
import { prisma } from "../../utils/database";

const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

type Target = { entityType: string; entityId: string; tail: string };

function parseTarget(url: string): Target | null {
  const path = url.split("?")[0].replace(/\/$/, "");
  if (path === "/api/applications") return { entityType: "Application", entityId: "", tail: "applications" };
  if (path === "/api/funds") return { entityType: "Fund", entityId: "", tail: "funds" };
  let m = path.match(/^\/api\/(applications|board-reviews?|term-sheets)\/([^/]+)(?:\/(.*))?$/);
  if (m && !["voting-members", "upload-documents", "bulk"].includes(m[2])) {
    return { entityType: "Application", entityId: m[2], tail: `${m[1]}/${m[3] || ""}`.replace(/\/$/, "") };
  }
  m = path.match(/^\/api\/funds\/([^/]+)(?:\/(.*))?$/);
  if (m) return { entityType: "Fund", entityId: m[1], tail: `funds/${m[2] || ""}`.replace(/\/$/, "") };
  // Implementation, funding request and disbursement writes belong on the deal's Activity trail.
  // The application id is resolved when the write finishes (entityId "@resolve").
  m = path.match(/^\/api\/portfolio\/funds\/([^/]+)\/bank-mappings$/);
  if (m) return { entityType: "Fund", entityId: m[1], tail: "funds/bank-mapping" };
  if (path === "/api/investment-implementations") return { entityType: "Application", entityId: "@impl-create", tail: "implementation:start" };
  if (path === "/api/portfolio/fund-requests") return { entityType: "Application", entityId: "@fr-create", tail: "fund-request:create" };
  m = path.match(/^\/api\/portfolio\/fund-requests\/([^/]+)\/(execute|retry|cancel)$/);
  if (m) return { entityType: "Application", entityId: "@fr:" + m[1], tail: "fund-request:" + m[2] };
  m = path.match(/^\/api\/capital-calls\/([^/]+)(?:\/(.*))?$/);
  if (m) return { entityType: "CapitalCall", entityId: m[1], tail: `capital-calls/${m[2] || ""}`.replace(/\/$/, "") };
  m = path.match(/^\/api\/distributions\/([^/]+)(?:\/(.*))?$/);
  if (m) return { entityType: "Distribution", entityId: m[1], tail: `distributions/${m[2] || ""}`.replace(/\/$/, "") };
  return null;
}

/** Human label for a write. Exposed for the activity endpoint (labels are stored in newValues.label). */
function describe(method: string, tail: string): string {
  const t = tail.replace(/^(applications|board-reviews?|term-sheets|funds|capital-calls|distributions)\/?/, (_m, g) => `${g}:`);
  const rules: Array<[RegExp, string]> = [
    [/^implementation:start$/, "Implementation started"],
    [/^fund-request:create$/, "Funding requested"],
    [/^fund-request:execute$/, "Funding approved and payment executed"],
    [/^fund-request:retry$/, "Payment re-executed"],
    [/^fund-request:cancel$/, "Funding request cancelled"],
    [/^applications:change-stage$/, "Stage changed"],
    [/^applications:due-diligence\/initiate$/, "Due diligence started"],
    [/^applications:due-diligence\/complete$/, "Due diligence completed"],
    [/^applications:due-diligence\/assign-task$/, "Due diligence task assigned"],
    [/^applications:due-diligence/, "Due diligence updated"],
    [/^applications:deal-lead$/, "Deal lead changed"],
    [/^applications:assigned-analyst$/, "Analyst assigned"],
    [/^applications:analyst-screening$/, "Screening assessment recorded"],
    [/^applications:screening-reject$/, "Application rejected at screening"],
    [/^applications:request-clarification$/, "Clarification requested"],
    [/^applications:collaboration/, "Deal discussion message posted"],
    [/^applications:submit$/, "Application submitted"],
    [/^applications:$/, method === "POST" ? "Application created" : method === "DELETE" ? "Application deleted" : "Application updated"],
    [/^applications:rbz-exchange-control-document$/, "RBZ Exchange Control approval uploaded"],
    [/^applications:statutory-compliance$/, "KYC / statutory compliance updated"],
    [/^applications:documents/, "Document changed"],
    [/^applications:/, "Application updated"],
    [/^board-reviews?:.*votes$/, "IC vote recorded"],
    [/^board-reviews?:.*call-to-vote$/, "Call to vote issued"],
    [/^board-reviews?:.*complete$/, "Board review finalised"],
    [/^board-reviews?:/, "Board review updated"],
    [/^term-sheets:.*finalize$/, "Term sheet finalised"],
    [/^term-sheets:.*sign$/, "Term sheet signed"],
    [/^term-sheets:/, method === "POST" ? "Term sheet created" : "Term sheet updated"],
    [/^funds:bank-mapping$/, "Bank account mapped"],
    [/^funds:$/, method === "POST" ? "Fund created" : "Fund updated"],
    [/^funds:/, method === "DELETE" ? "Fund record removed" : "Fund updated"],
    [/^capital-calls:/, "Capital call updated"],
    [/^distributions:/, "Distribution updated"],
  ];
  for (const [re, label] of rules) if (re.test(t)) return label;
  return "Record updated";
}

async function resolveApplicationId(token: string, reqBody: any, resBody: any): Promise<string | null> {
  try {
    if (token === "@impl-create") return String(reqBody?.applicationId || resBody?.data?.applicationId || "") || null;
    let implId = "";
    let disbId = "";
    if (token === "@fr-create") implId = String(reqBody?.investmentImplementationId || "");
    else if (token.startsWith("@fr:")) disbId = token.slice(4);
    if (disbId) {
      const rows: any[] = await prisma.$queryRawUnsafe(
        "SELECT ii.applicationId AS id FROM fund_disbursements d JOIN investment_implementations ii ON ii.id = d.investmentImplementationId WHERE d.id = ? LIMIT 1", disbId);
      return rows[0]?.id ? String(rows[0].id) : null;
    }
    if (implId) {
      const rows: any[] = await prisma.$queryRawUnsafe("SELECT applicationId AS id FROM investment_implementations WHERE id = ? LIMIT 1", implId);
      return rows[0]?.id ? String(rows[0].id) : null;
    }
  } catch { /* ignore */ }
  return null;
}

async function stageOf(id: string) {
  try {
    const rows: any[] = await prisma.$queryRawUnsafe("SELECT currentStage, screeningOutcome FROM applications WHERE id = ? LIMIT 1", id);
    return rows[0] ? `${rows[0].currentStage}` : null;
  } catch {
    return null;
  }
}

export function portfolioAuditMiddleware(req: any, res: any, next: any) {
  if (!WRITE.has(req.method)) return next();
  const target = parseTarget(String(req.originalUrl || ""));
  if (!target) return next();
  const finish = (before: string | null) => {
    const origJson = res.json.bind(res);
    res.json = (body: any) => {
      res.locals.__pfBody = body;
      return origJson(body);
    };
    res.on("finish", async () => {
      try {
        const status = res.statusCode;
        const denied = status === 401 || status === 403;
        if (status >= 400 && !denied) return;
        const body = res.locals.__pfBody;
        let entityId = target.entityId;
        // POST /api/funds and POST /api/applications: the new id comes from the response.
        if (target.entityId === "") {
          entityId = body?.data?.id || body?.id || entityId;
        }
        if (String(entityId).startsWith("@")) {
          entityId = await resolveApplicationId(String(entityId), req.body, body);
          if (!entityId) return;
        }
        let label = denied ? "Action denied (no permission)" : describe(req.method, target.tail);
        let amountText = "";
        if (!denied && /^fund-request:/.test(target.tail)) {
          const row = body?.data || {};
          const amt = row.amount ?? req.body?.amount;
          if (amt != null && amt !== "") {
            amountText = `${row.currencyCode || row.currency || "USD"} ${Number(String(amt).replace(/,/g, "")).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
            label = `${label}: ${amountText}${row.reference ? " (" + row.reference + ")" : ""}`;
          }
        }
        const newValues: any = { label, method: req.method, status };
        if (target.entityType === "Application" && !denied) {
          const after = await stageOf(entityId);
          if (before && after && before !== after) {
            newValues.fromStage = before;
            newValues.toStage = after;
            newValues.label = `Stage changed from ${before.replace(/_/g, " ")} to ${after.replace(/_/g, " ")}`;
          }
        }
        if (req.body && typeof req.body === "object") {
          for (const k of ["reason", "notes", "decision", "vote", "stage", "newStage", "targetStage", "dealLeadId", "status"]) {
            if (req.body[k] != null && typeof req.body[k] !== "object") newValues[k] = String(req.body[k]).slice(0, 300);
          }
        }
        await prisma.auditLog.create({
          data: {
            userId: req.user?.id || null,
            action: denied ? "PORTFOLIO_DENIED" : "PORTFOLIO_ACTIVITY",
            entityType: target.entityType,
            entityId: String(entityId),
            newValues,
            ipAddress: req.ip ? String(req.ip).slice(0, 100) : null,
            userAgent: String(req.headers["user-agent"] || "").slice(0, 180) || null,
          },
        });
      } catch {
        /* audit must never break a request */
      }
    });
    next();
  };
  if (target.entityType === "Application" && target.entityId && !target.entityId.startsWith("@")) {
    stageOf(target.entityId).then(finish, () => finish(null));
  } else {
    finish(null);
  }
}

/** Events for one record: audit rows (and, for applications, deal discussion messages are NOT merged here). */
export async function listPortfolioActivity(entityType: string, entityId: string, limit = 100) {
  const rows: any[] = await prisma.$queryRawUnsafe(
    `SELECT a.id, a.action, a.newValues, a.createdAt, TRIM(CONCAT(COALESCE(u.firstName,''),' ',COALESCE(u.lastName,''))) AS actor
       FROM audit_logs a LEFT JOIN users u ON u.id = a.userId
      WHERE a.entityType = ? AND a.entityId = ? AND a.action IN ('PORTFOLIO_ACTIVITY','PORTFOLIO_DENIED')
      ORDER BY a.createdAt DESC LIMIT ${Math.max(1, Math.min(500, limit | 0))}`,
    entityType,
    entityId
  );
  const leadIds = new Set<string>();
  for (const r of rows) {
    let v: any = r.newValues;
    if (typeof v === "string") {
      try { v = JSON.parse(v); } catch { v = {}; }
    }
    if (v && v.dealLeadId) leadIds.add(String(v.dealLeadId));
  }
  const leadNames = new Map<string, string>();
  if (leadIds.size) {
    const ids = [...leadIds];
    const us: any[] = await prisma.$queryRawUnsafe(
      `SELECT id, TRIM(CONCAT(COALESCE(firstName,''),' ',COALESCE(lastName,''))) AS name FROM users WHERE id IN (${ids.map(() => "?").join(",")})`,
      ...ids
    );
    for (const u of us) leadNames.set(String(u.id), String(u.name || "").trim());
  }
  // Rows are newest first; walk oldest first so each deal-lead change can name the lead it replaced.
  const leadDetail = new Map<string, string>();
  let lastLead = "Unassigned";
  for (const r of [...rows].reverse()) {
    let v: any = r.newValues;
    if (typeof v === "string") {
      try { v = JSON.parse(v); } catch { v = {}; }
    }
    if (v && /deal lead/i.test(String(v.label || "")) && r.action === "PORTFOLIO_ACTIVITY") {
      const to = v.dealLeadId ? leadNames.get(String(v.dealLeadId)) || "a team member" : "Unassigned";
      leadDetail.set(r.id, `${lastLead} to ${to}`);
      lastLead = to;
    }
  }
  const own = rows.map((r) => {
    let nv: any = r.newValues;
    if (typeof nv === "string") {
      try {
        nv = JSON.parse(nv);
      } catch {
        nv = {};
      }
    }
    nv = nv || {};
    return {
      at: r.createdAt,
      actor: r.actor || "System",
      event: nv.label || "Record updated",
      denied: r.action === "PORTFOLIO_DENIED",
      fromStage: nv.fromStage || null,
      toStage: nv.toStage || null,
      detail: [nv.trigger, leadDetail.get(r.id), nv.reason || nv.notes || nv.decision || nv.vote].filter(Boolean).join(" · ") || null,
    };
  });
  if (entityType !== "Application") return own;
  // Deal-to-exit trace (handbook S12.4): a deal's timeline also carries what happened after funding, which is
  // audited on other records: Accounting errors/retries on its fund requests, and valuations, dividends and the
  // exit on the portfolio company it became.
  const linked = await listLinkedDealEvents(entityId, limit).catch(() => [] as any[]);
  // Deals that moved through the pipeline before stage changes were audited (26 Nov 2026) have no stage rows;
  // rebuild those milestones from the dated records each stage leaves behind.
  const derived = own.some((e) => e.toStage) ? [] : await deriveDealStageEvents(entityId).catch(() => [] as any[]);
  if (!linked.length && !derived.length) return own;
  return [...own, ...linked, ...derived]
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, Math.max(1, Math.min(500, limit | 0)));
}

const money = (v: any) =>
  Number(v || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Stage milestones rebuilt from application, due diligence, board/IC, term sheet, implementation and funding dates. */
async function deriveDealStageEvents(applicationId: string) {
  const one = async (sql: string) => ((await prisma.$queryRawUnsafe(sql, applicationId)) as any[])[0] || null;
  const [app, dd, br, ts, ii, fd] = await Promise.all([
    one("SELECT createdAt, submittedAt FROM applications WHERE id = ? LIMIT 1"),
    one("SELECT createdAt, completedAt, status FROM due_diligence_reviews WHERE applicationId = ? ORDER BY createdAt ASC LIMIT 1"),
    one("SELECT createdAt, completedAt, status, investmentApproved FROM board_reviews WHERE applicationId = ? ORDER BY createdAt ASC LIMIT 1"),
    one("SELECT createdAt, signedAt, applicantSignedAt, investorSignedAt, status FROM term_sheets WHERE applicationId = ? ORDER BY createdAt ASC LIMIT 1"),
    one("SELECT id, createdAt, completedAt FROM investment_implementations WHERE applicationId = ? ORDER BY createdAt ASC LIMIT 1"),
    one(`SELECT MIN(COALESCE(d.disbursedAt, d.approvedAt)) AS fundedAt FROM fund_disbursements d
           JOIN investment_implementations ii ON ii.id = d.investmentImplementationId
          WHERE ii.applicationId = ? AND d.status IN ('APPROVED','DISBURSED','COMPLETED','PAID')`),
  ]);
  const out: any[] = [];
  const add = (at: any, event: string, toStage: string, detail?: string | null) => {
    if (!at) return;
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return;
    out.push({ at: d, actor: "System", event, denied: false, fromStage: null, toStage, detail: ["Derived from the deal's records", detail].filter(Boolean).join(" · "), derived: true });
  };
  if (app) add(app.submittedAt || app.createdAt, "Application submitted", "SUBMITTED");
  if (dd) {
    add(dd.createdAt, "Due diligence started", "DUE_DILIGENCE");
    if (dd.completedAt) add(dd.completedAt, "Due diligence completed", "DUE_DILIGENCE");
  }
  if (br) {
    add(br.createdAt, "Board review started", "BOARD_REVIEW");
    if (br.completedAt && String(br.status).toUpperCase() === "COMPLETED") {
      add(br.completedAt, br.investmentApproved ? "Investment Committee approved the investment" : "Investment Committee declined the investment", br.investmentApproved ? "APPROVED" : "REJECTED");
    }
  }
  if (ts) {
    add(ts.createdAt, "Term sheet issued", "TERM_SHEET");
    const signed = ts.signedAt || (ts.applicantSignedAt && ts.investorSignedAt ? (new Date(ts.applicantSignedAt) > new Date(ts.investorSignedAt) ? ts.applicantSignedAt : ts.investorSignedAt) : null);
    if (signed) add(signed, "Term sheet signed", "TERM_SHEET");
  }
  // A seeded or re-saved implementation row can post-date the funding it led to; never show it after funding.
  if (ii) add(fd && fd.fundedAt && new Date(fd.fundedAt) < new Date(ii.createdAt) ? fd.fundedAt : ii.createdAt, "Investment implementation started", "IMPLEMENTATION");
  if (fd && fd.fundedAt) add(fd.fundedAt, "Deal funded", "FUNDED");
  return out;
}

async function listLinkedDealEvents(applicationId: string, limit: number) {
  const links: any[] = await prisma.$queryRawUnsafe(
    `SELECT ii.portfolioCompanyId AS companyId, d.id AS requestId
       FROM investment_implementations ii LEFT JOIN fund_disbursements d ON d.investmentImplementationId = ii.id
      WHERE ii.applicationId = ?`,
    applicationId
  );
  const companyIds = [...new Set(links.map((l) => l.companyId).filter(Boolean).map(String))];
  const requestIds = [...new Set(links.map((l) => l.requestId).filter(Boolean).map(String))];
  const where: string[] = [];
  const args: any[] = [];
  if (requestIds.length) {
    where.push(`(a.entityType = 'FundRequest' AND a.entityId IN (${requestIds.map(() => "?").join(",")}) AND a.action IN ('FUND_REQUEST_ACCOUNTING_ERROR','FUND_REQUEST_RETRY_EXECUTED'))`);
    args.push(...requestIds);
  }
  if (companyIds.length) {
    where.push(`(a.entityType = 'PORTFOLIO_COMPANY' AND a.entityId IN (${companyIds.map(() => "?").join(",")}) AND a.action IN ('PORTFOLIO_VALUATION_ADJUSTMENT','PORTFOLIO_DIVIDEND_RECORDED','PORTFOLIO_EXIT_SUBMITTED','PORTFOLIO_EXIT_COMPLETED'))`);
    args.push(...companyIds);
  }
  if (!where.length) return [];
  const rows: any[] = await prisma.$queryRawUnsafe(
    `SELECT a.action, a.newValues, a.createdAt, TRIM(CONCAT(COALESCE(u.firstName,''),' ',COALESCE(u.lastName,''))) AS actor
       FROM audit_logs a LEFT JOIN users u ON u.id = a.userId
      WHERE ${where.join(" OR ")}
      ORDER BY a.createdAt DESC LIMIT ${Math.max(1, Math.min(500, limit | 0))}`,
    ...args
  );
  const parsed = rows.map((r) => {
    let v: any = r.newValues;
    if (typeof v === "string") {
      try { v = JSON.parse(v); } catch { v = {}; }
    }
    return { r, v: v || {} };
  });
  const journalIds = [...new Set(parsed.map(({ v }) => v.journal || v.journalEntryId).filter(Boolean).map(String))];
  const refs = new Map<string, string>();
  if (journalIds.length) {
    const js: any[] = await prisma.$queryRawUnsafe(
      `SELECT id, referenceNumber, status FROM journal_entries WHERE id IN (${journalIds.map(() => "?").join(",")})`,
      ...journalIds
    );
    for (const j of js) refs.set(String(j.id), `${j.referenceNumber}${j.status ? " (" + String(j.status).toLowerCase() + ")" : ""}`);
  }
  return parsed.map(({ r, v }) => {
    const journal = refs.get(String(v.journal || v.journalEntryId || ""));
    let event = "Record updated";
    let detail: string | null = null;
    switch (r.action) {
      case "FUND_REQUEST_ACCOUNTING_ERROR":
        event = `Accounting not reached${v.reference ? " (" + v.reference + ")" : ""}`;
        detail = v.reason ? String(v.reason) : null;
        break;
      case "FUND_REQUEST_RETRY_EXECUTED":
        event = `Payment posted on retry${v.reference ? " (" + v.reference + ")" : ""}`;
        detail = v.journal ? "Journal " + v.journal : null;
        break;
      case "PORTFOLIO_VALUATION_ADJUSTMENT":
        event = `Valuation recorded: USD ${money(v.newValue)}`;
        detail = [v.difference != null ? "Change " + money(v.difference) : "", v.reasonForAdjustment, journal ? "Journal " + journal : ""].filter(Boolean).join(" · ") || null;
        break;
      case "PORTFOLIO_DIVIDEND_RECORDED":
        event = `Dividend recorded: USD ${money(v.amount)}`;
        detail = v.reference ? String(v.reference) : null;
        break;
      case "PORTFOLIO_EXIT_SUBMITTED":
        event = `Exit submitted: proceeds USD ${money(v.proceeds)}`;
        detail = [v.type ? String(v.type).replace(/_/g, " ").toLowerCase() : "", v.cost != null ? "cost " + money(v.cost) : ""].filter(Boolean).join(" · ") || null;
        break;
      case "PORTFOLIO_EXIT_COMPLETED":
        event = "Exit completed";
        detail = journal ? "Journal " + journal : null;
        break;
    }
    return { at: r.createdAt, actor: r.actor || "System", event, denied: false, fromStage: null, toStage: null, detail };
  });
}

const DB_LEAK = /(table|column)[^.]{0,80}(does not exist|doesn't exist|not exist)|does not exist in the current database|Invalid `prisma\.|PrismaClient|Unknown (arg|field|column)|P20(0|1|2)\d|ER_NO_SUCH_TABLE|ER_BAD_FIELD_ERROR|Raw query failed/i;

/** Server errors that leak database or Prisma wording are replaced with a plain message; the original stays in the server log. */
export function friendlyDbErrorMiddleware(req: any, res: any, next: any) {
  const origJson = res.json.bind(res);
  res.json = (body: any) => {
    try {
      if (res.statusCode >= 400 && body && typeof body === "object") {
        const hit = [body.message, body.error].some((v) => typeof v === "string" && DB_LEAK.test(v));
        if (hit) {
          console.error("[friendly-db-error]", req.method, req.originalUrl, String(body.message || body.error).slice(0, 300));
          body = {
            ...body,
            message: "This feature is not available in this environment yet. Please contact your administrator.",
            ...(body.error != null ? { error: "Service unavailable" } : {}),
            code: body.code || "FEATURE_UNAVAILABLE",
          };
        }
      }
    } catch {
      /* never block a response */
    }
    return origJson(body);
  };
  next();
}
