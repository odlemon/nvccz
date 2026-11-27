// @ts-nocheck
/**
 * Portfolio Stage C4 routes (UAT 20 Nov 2026), mounted at /api/portfolio.
 *   GET /ic/:applicationId/governance        live tally, policy, final IM identity and the recorded votes (executive roles)
 *   GET /ic/:applicationId/governance.csv    the same evidence as a downloadable report
 */
import { Router } from "express";
import crypto from "crypto";
import { notifyCreator } from "../services/portfolio/portfolioCreatorNotify";
import { authenticate } from "../middleware/authenticate";
import { prisma } from "../utils/database";
import { getFundIcPolicy } from "../services/portfolio/portfolioStageAExtras";
import { InvestmentImplementationService } from "../services/InvestmentImplementationService";
import { InvesteePortalWorkflowService } from "../services/InvesteePortalWorkflowService";
import { BoardReviewService } from "../services/BoardReviewService";
import { denyInvesteeOnStaffApi } from "../middleware/investeeCompanyScope";
import { fundScopeOf } from "./portfolioStageC7Routes";
import { MasterRuleError, assertRegistrationNumber, isPlaceholderRegistration, loadApprovedDeal } from "../services/portfolio/portfolioCompanyMaster";

const router = Router();
const q = (sql: string, ...p: any[]) => prisma.$queryRawUnsafe(sql, ...p) as Promise<any[]>;
const GOVERNANCE_ROLES = new Set([
  "CIO", "INVESTMENT_COMMITTEE_CHAIR", "IC_CHAIR", "BOARD_CHAIR", "PORTFOLIO_ADMINISTRATOR",
  "COMPLIANCE_OFFICER", "RISK_OFFICER", "SECURITY_ADMINISTRATOR", "FUND_MANAGER",
]);

function isGovernanceViewer(user: any): boolean {
  const code = String(user?.roleCode || "").toUpperCase();
  const name = String(user?.role?.name || "").toLowerCase().replace(/\s+/g, "_");
  return GOVERNANCE_ROLES.has(code) || name === "admin" || name === "fund_manager";
}

const recordHash = (v: any) =>
  crypto.createHash("sha256").update([v.id, v.userId, v.vote, Number(v.votingPower), new Date(v.createdAt).toISOString()].join("|")).digest("hex");

async function loadGovernance(applicationId: string) {
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { id: true, dealReference: true, businessName: true, fundId: true, currentStage: true, boardDecision: true },
  });
  if (!app) return null;
  const br: any = await prisma.boardReview.findUnique({ where: { applicationId } });
  if (!br) return { app, br: null };
  // After the IC decision the tally is frozen at the decision: only votes recorded up to completedAt count.
  const frozenAt = br.status === "COMPLETED" && br.completedAt ? new Date(br.completedAt) : null;
  const votes = await q(
    `SELECT v.id, v.userId, v.vote, v.comment, v.votingPower, v.createdAt, u.firstName, u.lastName, u.roleCode
       FROM board_review_votes v LEFT JOIN users u ON u.id = v.userId
      WHERE v.boardReviewId = ?${frozenAt ? " AND v.createdAt <= ?" : ""} ORDER BY v.createdAt ASC, v.id ASC`,
    ...(frozenAt ? [br.id, frozenAt] : [br.id]),
  );
  const eligible = await q(
    `SELECT COUNT(*) AS n, COALESCE(SUM(votingPower),0) AS p FROM users
      WHERE board_voting_disabled = 0 AND votingPower > 0
        AND roleCode IN ('BOARD_CHAIR','BOARD_MEMBER','INV_COMM_MEM','CIO','INVESTMENT_COMMITTEE_MEMBER','INVESTMENT_COMMITTEE_CHAIR','IC_MEMBER','IC_CHAIR')`,
  );
  const fund = app.fundId ? (await q("SELECT name FROM funds WHERE id = ?", app.fundId))[0] : null;
  const policy = await getFundIcPolicy(app.fundId);
  const audit = await q(
    `SELECT a.action, a.newValues, a.createdAt, u.firstName, u.lastName
       FROM audit_logs a LEFT JOIN users u ON u.id = a.userId
      WHERE a.entityType = 'BoardReview' AND a.entityId = ?
        AND a.action IN ('BOARD_IM_UPLOADED','BOARD_CALL_TO_VOTE','BOARD_IM_REPLACE_DENIED','BOARD_VOTE_CAST','BOARD_REVIEW_COMPLETED')
      ORDER BY a.createdAt ASC`,
    br.id,
  );
  const upload = audit.find((r) => r.action === "BOARD_IM_UPLOADED");
  const uploadMeta = typeof upload?.newValues === "string" ? JSON.parse(upload.newValues) : upload?.newValues || {};
  let approve = 0, reject = 0, abstain = 0, approveVotes = 0;
  const rows = votes.map((v, i) => {
    const p = Number(v.votingPower);
    if (v.vote === "APPROVE") { approve += p; approveVotes += 1; } else if (v.vote === "ABSTAIN") abstain += p; else reject += p;
    return {
      reference: `${app.dealReference || "DEAL"}-V${String(i + 1).padStart(2, "0")}`,
      member: `${v.firstName || ""} ${v.lastName || ""}`.trim(),
      role: v.roleCode,
      vote: v.vote,
      votingPower: p,
      comment: v.comment || "",
      recordedAt: v.createdAt,
      recordHash: recordHash(v),
    };
  });
  const completed = br.status === "COMPLETED";
  const result = completed ? (br.investmentApproved ? "Approved" : br.investmentRejected ? "Rejected" : "Recorded") : "Pending";
  return {
    app,
    br,
    payload: {
      applicationId,
      dealReference: app.dealReference,
      businessName: app.businessName,
      fund: fund?.name || null,
      status: br.status,
      result,
      decidedAt: br.completedAt || null,
      policy,
      memorandum: {
        fileName: br.imDocumentFileName || null,
        version: uploadMeta.version ?? 1,
        sha256: uploadMeta.sha256 ?? null,
        uploadedBy: upload ? `${upload.firstName || ""} ${upload.lastName || ""}`.trim() : null,
        uploadedAt: upload?.createdAt || null,
        locked: true,
      },
      tally: {
        votesCast: rows.length,
        eligibleMembers: Number(eligible[0]?.n || 0),
        approve, reject, abstain,
        approvingVotes: approveVotes,
        quorumRequired: policy.quorumYesCount,
        quorumMet: approveVotes >= policy.quorumYesCount,
      },
      votes: rows,
      events: audit.map((r) => ({
        action: r.action,
        by: `${r.firstName || ""} ${r.lastName || ""}`.trim(),
        at: r.createdAt,
      })),
    },
  };
}

async function guard(req, res) {
  if (!isGovernanceViewer(req.user)) {
    res.status(403).json({ success: false, code: "PORTFOLIO_PERMISSION_DENIED", message: "The IC tally and governance evidence are available to the CIO, the IC chair and governance roles." });
    return null;
  }
  const g = await loadGovernance(req.params.applicationId);
  if (!g) { res.status(404).json({ success: false, message: "Deal not found" }); return null; }
  if (!g.br) { res.status(404).json({ success: false, message: "Board review not started" }); return null; }
  return g;
}

// Identity of the final IM (no document URL, no view event): any signed-in staff member who can open the deal.
router.get("/ic/:applicationId/memorandum", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const br: any = await prisma.boardReview.findUnique({ where: { applicationId: req.params.applicationId } });
    if (!br) return res.status(404).json({ success: false, message: "Board review not started" });
    const [up] = await q(
      `SELECT a.newValues, a.createdAt, u.firstName, u.lastName FROM audit_logs a LEFT JOIN users u ON u.id = a.userId
        WHERE a.entityType = 'BoardReview' AND a.entityId = ? AND a.action = 'BOARD_IM_UPLOADED' ORDER BY a.createdAt ASC LIMIT 1`,
      br.id,
    );
    const meta = typeof up?.newValues === "string" ? JSON.parse(up.newValues) : up?.newValues || {};
    res.json({ success: true, data: { fileName: br.imDocumentFileName || null, version: meta.version ?? 1, sha256: meta.sha256 ?? null, uploadedBy: up ? `${up.firstName || ""} ${up.lastName || ""}`.trim() : null, uploadedAt: up?.createdAt || null, locked: true } });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e?.message || "Request failed" });
  }
});

router.get("/ic/:applicationId/governance", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const g = await guard(req, res);
    if (g) res.json({ success: true, data: g.payload });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e?.message || "Request failed" });
  }
});

router.get("/ic/:applicationId/governance.csv", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const g = await guard(req, res);
    if (!g) return;
    const d = g.payload;
    const esc = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [
      ["Deal", d.dealReference, d.businessName].map(esc).join(","),
      ["Fund", d.fund].map(esc).join(","),
      ["Result", d.result, d.decidedAt ? new Date(d.decidedAt).toISOString() : ""].map(esc).join(","),
      ["Policy", `Approval threshold ${Number(d.policy.approvalThresholdPct).toFixed(2)}%`, `Quorum ${d.policy.quorumYesCount} approving votes`].map(esc).join(","),
      ["Final IM", d.memorandum.fileName, `Version ${d.memorandum.version}`, `SHA-256 ${d.memorandum.sha256 || ""}`, `Uploaded by ${d.memorandum.uploadedBy || ""}`].map(esc).join(","),
      ["Tally", `Approve ${Number(d.tally.approve).toFixed(2)}`, `Reject ${Number(d.tally.reject).toFixed(2)}`, `Abstain ${Number(d.tally.abstain).toFixed(2)}`].map(esc).join(","),
      "",
      ["Vote reference", "Member", "Role", "Vote", "Voting power", "Rationale", "Recorded at", "Record hash"].map(esc).join(","),
      ...d.votes.map((v) => [v.reference, v.member, v.role, v.vote, Number(v.votingPower).toFixed(2), v.comment, new Date(v.recordedAt).toISOString(), v.recordHash].map(esc).join(",")),
    ];
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="ic-governance-${d.dealReference || "deal"}.csv"`);
    res.send("﻿" + lines.join("\r\n"));
  } catch (e: any) {
    res.status(500).json({ success: false, message: e?.message || "Request failed" });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Fund requests (UAT MPF-FND-001..011): CIO requests funding for an IC-approved deal, the CFO reviews and executes it
// (one payment, one balanced journal), failures are kept as "Accounting error" and can be retried or cancelled.
//   GET  /fund-requests                list (filters: status, fundId, q, from, to; page, pageSize)
//   POST /fund-requests                create (CIO, fund manager, administrator)
//   POST /fund-requests/:id/execute    CFO only, single-winner
//   POST /fund-requests/:id/retry      CFO only, only after an Accounting error
//   POST /fund-requests/:id/cancel     requester roles or CFO, reason required
// ---------------------------------------------------------------------------------------------------------------
const roleOf = (u: any) => String(u?.roleCode || u?.role?.name || "").toUpperCase().replace(/\s+/g, "_");
const isExecRole = (u: any) => ["CIO", "FUND_MANAGER", "PORTFOLIO_ADMINISTRATOR", "ADMIN", "SUPER_ADMIN"].includes(roleOf(u));
const isCfoRole = (u: any) => ["CFO", "ADMIN", "SUPER_ADMIN"].includes(roleOf(u));
const STATUS_LABEL: Record<string, string> = {
  PENDING: "Pending CFO", PROCESSING: "Processing", DISBURSED: "Disbursed", ACCOUNTING_ERROR: "Accounting error",
  CANCELLED: "Cancelled", REJECTED: "Rejected", APPROVED: "Approved",
};
const x = (sql: string, ...p: any[]) => prisma.$executeRawUnsafe(sql, ...p);
const frRef = (n: any) => `FR-${String(n).padStart(6, "0")}`;
const bad = (res: any, status: number, message: string, code?: string) =>
  res.status(status).json({ success: false, message, ...(code ? { code } : {}) });

async function audit(userId: string, action: string, id: string, values: any) {
  await prisma.auditLog.create({ data: { userId, action, entityType: "FundRequest", entityId: id, newValues: values } }).catch(() => undefined);
}

async function ensureMeta() {
  await x(
    `INSERT IGNORE INTO portfolio_fund_request_meta (disbursement_id, requested_by_id)
       SELECT d.id, NULL FROM fund_disbursements d
        WHERE NOT EXISTS (SELECT 1 FROM portfolio_fund_request_meta m WHERE m.disbursement_id = d.id)`,
  );
}

const FROM_SQL = `
    FROM fund_disbursements d
    JOIN portfolio_fund_request_meta m ON m.disbursement_id = d.id
    LEFT JOIN users ru ON ru.id = m.requested_by_id
    LEFT JOIN users eu ON eu.id = d.disbursedById
    LEFT JOIN funds f ON f.id = d.fundId
    LEFT JOIN investment_implementations ii ON ii.id = d.investmentImplementationId
    LEFT JOIN applications a ON a.id = ii.applicationId
    LEFT JOIN currencies cur ON cur.id = d.payment_currency_id
    LEFT JOIN cashbook_entries ce ON ce.id = d.cashbook_entry_id
    LEFT JOIN banks b ON b.id = COALESCE(m.bank_id, ce.bankId)
    LEFT JOIN journal_entries je ON je.id = ce.journalEntryId`;

const SELECT_ROWS = `
  SELECT d.id, d.fundId, d.status, d.amount, d.disbursementDate, d.disbursementType, d.notes, d.createdAt, d.disbursedAt,
         d.cashbook_entry_id AS cashbookEntryId, d.applied_exchange_rate AS appliedRate, d.amount_commitment_currency AS commitmentAmount,
         m.seq, m.bank_id AS bankId, m.accounting_error AS accountingError, m.accounting_error_at AS accountingErrorAt,
         m.cancel_reason AS cancelReason, m.cancelled_at AS cancelledAt, m.retry_count AS retryCount, m.requested_by_id AS requestedById,
         CONCAT(COALESCE(ru.firstName,''),' ',COALESCE(ru.lastName,'')) AS requestedBy,
         CONCAT(COALESCE(eu.firstName,''),' ',COALESCE(eu.lastName,'')) AS executedBy,
         f.name AS fundName, a.businessName AS company, a.dealReference AS dealReference, a.id AS applicationId,
         ii.id AS implementationId, cur.code AS currency, b.name AS bankName, b.accountNumber AS bankAccount,
         je.referenceNumber AS journalReference, je.id AS journalId, je.usd_zwg_rate_snapshot AS rateSnapshot
  ${FROM_SQL}`;

const shape = (r: any) => ({
  id: r.id,
  reference: frRef(r.seq),
  dealReference: r.dealReference,
  applicationId: r.applicationId,
  implementationId: r.implementationId,
  company: r.company,
  fundId: r.fundId,
  fund: r.fundName,
  amount: Number(r.amount),
  currency: r.currency || "USD",
  bank: r.bankName ? `${r.bankName}${r.bankAccount ? " - " + r.bankAccount : ""}` : null,
  bankId: r.bankId,
  status: r.status,
  statusLabel: STATUS_LABEL[r.status] || r.status,
  requestedBy: String(r.requestedBy || "").trim() || null,
  requestedAt: r.createdAt,
  disbursementDate: r.disbursementDate,
  executedBy: String(r.executedBy || "").trim() || null,
  executedAt: r.disbursedAt,
  journalReference: r.journalReference || null,
  accountingError: r.accountingError || null,
  cancelReason: r.cancelReason || null,
  retryCount: Number(r.retryCount || 0),
  appliedRate: r.appliedRate != null ? Number(r.appliedRate) : null,
  rateSnapshot: r.rateSnapshot != null ? Number(r.rateSnapshot) : null,
  notes: r.notes || null,
});

const loadOne = async (id: string) => {
  await ensureMeta();
  const rows = await q(`${SELECT_ROWS} WHERE d.id = ? LIMIT 1`, id);
  return rows[0] ? shape(rows[0]) : null;
};

router.get("/fund-requests", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    await ensureMeta();
    const where: string[] = []; const args: any[] = [];
    const st = String(req.query.status || "").trim();
    if (st) { where.push("d.status = ?"); args.push(st); }
    const fundId = String(req.query.fundId || "").trim();
    if (fundId) { where.push("d.fundId = ?"); args.push(fundId); }
    const applicationId = String(req.query.applicationId || "").trim();
    if (applicationId) { where.push("a.id = ?"); args.push(applicationId); }
    // Fund isolation (restrictFundAccess policy): users only see requests for funds they are assigned to.
    const fundScope = await fundScopeOf(req);
    if (fundScope) { if (!fundScope.size) where.push("1 = 0"); else { where.push(`d.fundId IN (${[...fundScope].map(() => "?").join(",")})`); args.push(...fundScope); } }
    const from = String(req.query.from || "").trim();
    if (from) { where.push("d.createdAt >= ?"); args.push(new Date(from)); }
    const to = String(req.query.to || "").trim();
    if (to) { where.push("d.createdAt < DATE_ADD(?, INTERVAL 1 DAY)"); args.push(new Date(to)); }
    const term = String(req.query.q || "").trim();
    if (term) {
      where.push("(a.businessName LIKE ? OR a.dealReference LIKE ? OR f.name LIKE ? OR CONCAT('FR-', LPAD(m.seq, 6, '0')) LIKE ?)");
      const like = `%${term}%`; args.push(like, like, like, like);
    }
    const w = where.length ? " WHERE " + where.join(" AND ") : "";
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(req.query.pageSize) || 10));
    const totalRow = await q(`SELECT COUNT(*) AS n ${FROM_SQL}${w}`, ...args);
    const rows = await q(`${SELECT_ROWS}${w} ORDER BY d.createdAt DESC, m.seq DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, ...args);
    const sums = await q(
      `SELECT d.status AS status, COALESCE(cur.code, 'USD') AS currency, COUNT(*) AS n, SUM(d.amount) AS total ${FROM_SQL}${w}
        GROUP BY d.status, COALESCE(cur.code, 'USD')`,
      ...args,
    );
    res.json({
      success: true,
      data: {
        rows: rows.map(shape),
        total: Number(totalRow[0]?.n || 0),
        page, pageSize,
        totals: sums.map((r) => ({ status: r.status, currency: r.currency, count: Number(r.n), amount: Number(r.total || 0) })),
        canRequest: isExecRole(req.user),
        canExecute: isCfoRole(req.user),
      },
    });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e?.message || "Request failed" });
  }
});

router.get("/fund-requests/options/:applicationId", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const [impl] = await q(
      `SELECT ii.id AS implementationId, ii.fundId, f.name AS fundName, a.businessName, a.dealReference, a.currentStage
         FROM investment_implementations ii JOIN applications a ON a.id = ii.applicationId LEFT JOIN funds f ON f.id = ii.fundId
        WHERE ii.applicationId = ? LIMIT 1`,
      req.params.applicationId,
    );
    if (!impl) return bad(res, 404, "No investment implementation exists for this deal yet.");
    const banks = await q(
      `SELECT b.id, b.name, b.accountNumber, b.currencyId, c.code AS currency
         FROM fund_bank_mappings fm JOIN banks b ON b.id = fm.bank_id AND b.isActive = 1 AND b.glAccountId IS NOT NULL
         LEFT JOIN currencies c ON c.id = b.currencyId WHERE fm.fund_id = ? AND fm.is_active = 1 ORDER BY b.name`,
      impl.fundId,
    );
    res.json({ success: true, data: { ...impl, banks: banks.map((b) => ({ id: b.id, label: `${b.name}${b.accountNumber ? " - " + b.accountNumber : ""}`, currencyId: b.currencyId, currency: b.currency })) } });
  } catch (e: any) {
    res.status(500).json({ success: false, message: e?.message || "Request failed" });
  }
});

router.post("/fund-requests", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    if (!isExecRole(req.user)) return bad(res, 403, "Only the CIO or an administrator can request funding.", "PORTFOLIO_PERMISSION_DENIED");
    const b = req.body || {};
    const raw = b.amount === undefined || b.amount === null ? "" : String(b.amount).trim().replace(/,/g, "");
    if (!raw) return bad(res, 400, "Enter the amount to request.", "AMOUNT_REQUIRED");
    if (!/^-?\d+(\.\d+)?$/.test(raw)) return bad(res, 400, "Amount must be a number, for example 250000.00.", "AMOUNT_INVALID");
    const amount = Number(raw);
    if (!(amount > 0)) return bad(res, 400, "Amount must be greater than zero.", "AMOUNT_NOT_POSITIVE");
    if (!/^\d+(\.\d{1,2})?$/.test(raw)) return bad(res, 400, "Amount can have at most 2 decimal places. It is not rounded for you, enter the exact amount.", "AMOUNT_PRECISION");
    if (!String(b.paymentCurrencyId || "").trim()) return bad(res, 400, "Select the currency of the request.", "CURRENCY_REQUIRED");
    if (!String(b.bankId || "").trim()) return bad(res, 400, "Select the bank account the request is paid from.", "BANK_REQUIRED");
    const implementationId = String(b.investmentImplementationId || "").trim();
    if (!implementationId) return bad(res, 400, "The deal has no investment implementation yet. Start implementation first.", "IMPLEMENTATION_REQUIRED");
    const [impl] = await q(
      `SELECT ii.id, ii.fundId, a.currentStage, a.id AS applicationId, br.status AS brStatus, br.investmentApproved AS approved
         FROM investment_implementations ii JOIN applications a ON a.id = ii.applicationId LEFT JOIN board_reviews br ON br.applicationId = a.id
        WHERE ii.id = ? LIMIT 1`,
      implementationId,
    );
    if (!impl) return bad(res, 404, "Investment implementation not found.");
    if (impl.brStatus !== "COMPLETED" || !impl.approved || /REJECT/.test(String(impl.currentStage))) {
      return bad(res, 409, "Funding can only be requested for deals the Investment Committee has approved.", "DEAL_NOT_APPROVED");
    }
    const mapped = await q("SELECT 1 AS ok FROM fund_bank_mappings WHERE fund_id = ? AND bank_id = ? AND is_active = 1 LIMIT 1", impl.fundId, b.bankId);
    if (!mapped.length) return bad(res, 400, "That bank account is not mapped to this fund. Choose one of the fund's own accounts.", "BANK_NOT_MAPPED");
    const [bank] = await q("SELECT id, currencyId FROM banks WHERE id = ? AND isActive = 1 AND glAccountId IS NOT NULL", b.bankId);
    if (!bank) return bad(res, 400, "That bank account is inactive or has no ledger account.", "BANK_INVALID");
    if (String(bank.currencyId) !== String(b.paymentCurrencyId)) return bad(res, 400, "The bank account currency does not match the selected currency.", "BANK_CURRENCY_MISMATCH");

    // Refuse at raise time a payment date that falls in a locked GL/bank period or inside the bank's reconciled range.
    const raiseDate = b.disbursementDate ? new Date(b.disbursementDate) : new Date();
    if (Number.isNaN(raiseDate.getTime())) return bad(res, 400, "Enter a valid payment date.", "DATE_INVALID");
    {
      const { default: PeriodLockService } = await import("../services/PeriodLockService");
      for (const mod of ["GL", "BANK"]) {
        const st = await PeriodLockService.getDateStatus(mod, raiseDate);
        if (!st.open) return bad(res, 409, `${st.message || `The ${mod} period for this date is locked.`} Choose a date in an open period.`, "PERIOD_LOCKED");
      }
      const { ShortTermInvestmentService } = await import("../services/ShortTermInvestmentService");
      try {
        await ShortTermInvestmentService.assertStartDateOpenForBank(String(b.bankId), raiseDate.toISOString().slice(0, 10));
      } catch (e: any) {
        return bad(res, 409, String(e?.message || "That date falls inside a period already reconciled for this bank account.").replace(/^Start date/, "Payment date"), "PERIOD_RECONCILED");
      }
    }
    const created: any = await InvestmentImplementationService.createFundDisbursement({
      investmentImplementationId: implementationId,
      amount,
      disbursementDate: raiseDate,
      disbursementType: String(b.disbursementType || "EQUITY"),
      notes: b.notes ? String(b.notes) : undefined,
      paymentCurrencyId: String(b.paymentCurrencyId),
      milestoneId: b.milestoneId || undefined,
    } as any);
    await x(
      "INSERT INTO portfolio_fund_request_meta (disbursement_id, requested_by_id, bank_id) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE requested_by_id = VALUES(requested_by_id), bank_id = VALUES(bank_id)",
      created.id, req.user.id, b.bankId,
    );
    const row = await loadOne(created.id);
    await audit(req.user.id, "FUND_REQUEST_CREATED", created.id, { reference: row?.reference, amount, currency: row?.currency, bank: row?.bank, fund: row?.fund });
    res.status(201).json({ success: true, data: row });
  } catch (e: any) {
    res.status(400).json({ success: false, message: String(e?.message || "Request failed").replace(/^Failed to create (fund )?disbursement:\s*/i, "") });
  }
});

async function runExecution(req: any, res: any, isRetry: boolean) {
  const id = req.params.id;
  if (!isCfoRole(req.user)) {
    await audit(req.user?.id, "FUND_REQUEST_EXECUTE_DENIED", id, { role: roleOf(req.user) });
    return bad(res, 403, "Only the CFO can execute a fund request payment.", "PORTFOLIO_PERMISSION_DENIED");
  }
  await ensureMeta();
  const [meta] = await q("SELECT requested_by_id AS requestedById, bank_id AS bankId FROM portfolio_fund_request_meta WHERE disbursement_id = ?", id);
  if (!meta) return bad(res, 404, "Fund request not found.");
  if (meta.requestedById && meta.requestedById === req.user.id && roleOf(req.user) !== "ADMIN") {
    return bad(res, 403, "A request cannot be executed by the person who raised it.", "SEGREGATION_OF_DUTIES");
  }
  const from = isRetry ? "('ACCOUNTING_ERROR')" : "('PENDING','ACCOUNTING_ERROR')";
  const claimed = await x(`UPDATE fund_disbursements SET status = 'PROCESSING', updatedAt = ? WHERE id = ? AND status IN ${from}`, new Date(), id);
  if (!Number(claimed)) {
    const current = await loadOne(id);
    if (!current) return bad(res, 404, "Fund request not found.");
    return res.status(409).json({ success: false, code: "ALREADY_PROCESSED", message: `This request is already ${String(current.statusLabel).toLowerCase()}. Nothing was posted again.`, data: current });
  }
  try {
    if (isRetry) await x("UPDATE portfolio_fund_request_meta SET retry_count = retry_count + 1 WHERE disbursement_id = ?", id);
    await InvestmentImplementationService.approveFundDisbursement(id, req.user.id, String(meta.bankId || ""));
    await x("UPDATE portfolio_fund_request_meta SET accounting_error = NULL, accounting_error_at = NULL, executed_by_id = ? WHERE disbursement_id = ?", req.user.id, id);
    const row = await loadOne(id);
    await audit(req.user.id, isRetry ? "FUND_REQUEST_RETRY_EXECUTED" : "FUND_REQUEST_EXECUTED", id, { reference: row?.reference, journal: row?.journalReference, amount: row?.amount, currency: row?.currency });
    await notifyCreator({ creatorId: meta.requestedById, actorId: req.user.id, type: "FUND_REQUEST_DISBURSED", entity: "FundRequest", entityId: id, title: "Fund request approved and disbursed", message: `Your fund request ${row?.reference || ""} was approved and the payment was posted.`, path: "/portfolio/fund-requests" });
    return res.json({ success: true, data: row });
  } catch (e: any) {
    const reason = String(e?.message || "Accounting posting failed").replace(/^Failed to approve (fund )?disbursement:\s*/i, "").replace(/[.\s]+$/, "");
    await x("UPDATE fund_disbursements SET status = 'ACCOUNTING_ERROR', updatedAt = ? WHERE id = ?", new Date(), id);
    await x("UPDATE portfolio_fund_request_meta SET accounting_error = ?, accounting_error_at = ? WHERE disbursement_id = ?", reason.slice(0, 2000), new Date(), id);
    const row = await loadOne(id);
    await audit(req.user.id, "FUND_REQUEST_ACCOUNTING_ERROR", id, { reference: row?.reference, reason });
    return res.status(422).json({ success: false, code: "ACCOUNTING_ERROR", message: `Accounting could not post the payment: ${reason}. The request is kept as an Accounting error and can be retried.`, data: row });
  }
}

router.post("/fund-requests/:id/execute", authenticate, denyInvesteeOnStaffApi, (req: any, res) => { runExecution(req, res, false).catch((e) => bad(res, 500, e?.message || "Request failed")); });
router.post("/fund-requests/:id/retry", authenticate, denyInvesteeOnStaffApi, (req: any, res) => { runExecution(req, res, true).catch((e) => bad(res, 500, e?.message || "Request failed")); });

router.post("/fund-requests/:id/cancel", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    if (!isExecRole(req.user) && !isCfoRole(req.user)) return bad(res, 403, "You cannot cancel fund requests.", "PORTFOLIO_PERMISSION_DENIED");
    const reason = String(req.body?.reason || "").trim();
    if (!reason) return bad(res, 400, "Enter the reason for cancelling this request.", "REASON_REQUIRED");
    await ensureMeta();
    const claimed = await x("UPDATE fund_disbursements SET status = 'CANCELLED', updatedAt = ? WHERE id = ? AND status IN ('PENDING','ACCOUNTING_ERROR') AND cashbook_entry_id IS NULL", new Date(), req.params.id);
    if (!Number(claimed)) {
      const cur = await loadOne(req.params.id);
      if (!cur) return bad(res, 404, "Fund request not found.");
      return bad(res, 409, `A request that is ${String(cur.statusLabel).toLowerCase()} cannot be cancelled.`, "NOT_CANCELLABLE");
    }
    await x("UPDATE portfolio_fund_request_meta SET cancel_reason = ?, cancelled_by_id = ?, cancelled_at = ? WHERE disbursement_id = ?", reason.slice(0, 1000), req.user.id, new Date(), req.params.id);
    const row = await loadOne(req.params.id);
    await audit(req.user.id, "FUND_REQUEST_CANCELLED", req.params.id, { reference: row?.reference, reason });
    const [cm] = await q("SELECT requested_by_id AS requestedById FROM portfolio_fund_request_meta WHERE disbursement_id = ?", req.params.id).catch(() => []);
    await notifyCreator({ creatorId: cm?.requestedById, actorId: req.user.id, type: "FUND_REQUEST_REJECTED", entity: "FundRequest", entityId: req.params.id, title: "Fund request cancelled", message: `Your fund request ${row?.reference || ""} was cancelled. Reason: ${reason}`, path: "/portfolio/fund-requests" });
    res.json({ success: true, data: row });
  } catch (e: any) {
    bad(res, 500, e?.message || "Request failed");
  }
});

// ---------------------------------------------------------------------------------------------------------------
// INV: portfolio company master record
//   GET   /companies/approved-deals     IC-approved deals a company can be created from
//   POST  /companies/from-deal          create (or complete) the company record for an approved deal
//   GET   /companies/:id/master         identity, originating deal, date of first investment, investee users
//   PATCH /companies/:id/master         legal name and registration number (mandatory, unique)
//   POST  /companies/:id/invite         staff invitation to the investee portal
// ---------------------------------------------------------------------------------------------------------------
async function auditCompany(userId: string, action: string, id: string, values: any) {
  await prisma.auditLog.create({ data: { userId, action, entityType: "PortfolioCompany", entityId: id, newValues: values } }).catch(() => undefined);
}
const masterFail = (res: any, e: any) =>
  e instanceof MasterRuleError ? bad(res, e.status, e.message, e.code) : bad(res, 500, e?.message || "Request failed");

async function companyForDeal(deal: any) {
  const [byLink] = await q("SELECT id FROM portfolio_companies WHERE initialDealId = ? LIMIT 1", deal.id);
  if (byLink) return byLink.id;
  const [byImpl] = await q("SELECT portfolioCompanyId AS id FROM investment_implementations WHERE applicationId = ? AND portfolioCompanyId IS NOT NULL LIMIT 1", deal.id);
  if (byImpl) return byImpl.id;
  const [byEmail] = await q("SELECT id FROM portfolio_companies WHERE LOWER(contactEmail) = LOWER(?) LIMIT 1", deal.applicantEmail || "");
  return byEmail?.id || null;
}

async function loadMaster(companyId: string) {
  const [c] = await q(
    `SELECT pc.id, pc.name, pc.registrationNumber, pc.status, pc.startDate, pc.initialDealId, pc.userId, pc.contactEmail, f.name AS fundName
       FROM portfolio_companies pc LEFT JOIN funds f ON f.id = pc.fundId WHERE pc.id = ? LIMIT 1`,
    companyId,
  );
  if (!c) return null;
  const [deal] = c.initialDealId
    ? await q("SELECT id, dealReference, businessName, currentStage FROM applications WHERE id = ?", c.initialDealId)
    : [];
  const [first] = await q(
    `SELECT d.id, d.amount, d.disbursementDate, cur.code AS currency, m.seq
       FROM fund_disbursements d JOIN investment_implementations ii ON ii.id = d.investmentImplementationId
       LEFT JOIN currencies cur ON cur.id = COALESCE(d.payment_currency_id, d.commitment_currency_id)
       LEFT JOIN portfolio_fund_request_meta m ON m.disbursement_id = d.id
      WHERE ii.portfolioCompanyId = ? AND d.status = 'DISBURSED'
      ORDER BY d.disbursementDate ASC, d.createdAt ASC LIMIT 1`,
    companyId,
  );
  const [owner] = await q("SELECT firstName, lastName, email FROM users WHERE id = ?", c.userId);
  const team = await q(
    "SELECT invited_name AS name, invited_email AS email, status FROM investee_company_team_members WHERE portfolio_company_id = ? ORDER BY created_at DESC",
    companyId,
  );
  return {
    id: c.id,
    name: c.name,
    registrationNumber: c.registrationNumber,
    registrationPending: isPlaceholderRegistration(c.registrationNumber),
    status: c.status,
    fund: c.fundName || null,
    originatingDeal: deal ? { id: deal.id, reference: deal.dealReference, name: deal.businessName, stage: deal.currentStage } : null,
    dateOfInvestment: c.startDate ? new Date(c.startDate).toISOString() : null,
    firstDisbursement: first
      ? { reference: first.seq ? frRef(first.seq) : "Legacy payment", date: first.disbursementDate, amount: Number(first.amount), currency: first.currency || null }
      : null,
    users: [
      ...(owner ? [{ name: [owner.firstName, owner.lastName].filter(Boolean).join(" "), email: owner.email, role: "Account owner", status: "Active" }] : []),
      ...team.map((t: any) => ({ name: t.name, email: t.email, role: "Team member", status: ({ INVITED: "Invited", ACTIVE: "Active", REVOKED: "Revoked", DELIVERY_FAILED: "Email failed" } as any)[t.status] || t.status })),
    ],
  };
}

router.get("/companies/approved-deals", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const rows = await q(
      `SELECT a.id, a.dealReference, a.businessName, a.industry, a.fundId, f.name AS fundName
         FROM applications a JOIN board_reviews br ON br.applicationId = a.id AND br.status = 'COMPLETED' AND br.investmentApproved = 1
         LEFT JOIN funds f ON f.id = a.fundId
        WHERE a.currentStage NOT LIKE '%REJECT%' ORDER BY a.dealReference DESC`,
    );
    const out: any[] = [];
    for (const r of rows) {
      const cid = await companyForDeal({ id: r.id, applicantEmail: "" });
      out.push({ id: r.id, reference: r.dealReference, name: r.businessName, sector: r.industry, fund: r.fundName, companyId: cid, hasCompany: !!cid });
    }
    res.json({ success: true, data: out });
  } catch (e: any) { bad(res, 500, e?.message || "Request failed"); }
});

router.post("/companies/from-deal", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    if (!isExecRole(req.user)) return bad(res, 403, "Only portfolio executives can create a company record.", "PORTFOLIO_PERMISSION_DENIED");
    const deal = await loadApprovedDeal(req.body?.applicationId);
    const reg = await assertRegistrationNumber(req.body?.registrationNumber, (await companyForDeal(deal)) || undefined);
    const name = String(req.body?.name || deal.businessName || "").trim();
    if (!name) return bad(res, 400, "Enter the company legal name.", "NAME_REQUIRED");
    let companyId = await companyForDeal(deal);
    let created = false;
    if (!companyId) {
      const application = await prisma.application.findUnique({ where: { id: deal.id } });
      await BoardReviewService.createUserAndPortfolioCompany(application);
      companyId = await companyForDeal(deal);
      created = true;
      if (!companyId) return bad(res, 500, "The company record could not be created for this deal.");
    }
    await x("UPDATE portfolio_companies SET name = ?, registrationNumber = ?, initialDealId = ?, updatedAt = ? WHERE id = ?", name, reg, deal.id, new Date(), companyId);
    await auditCompany(req.user.id, created ? "PORTFOLIO_COMPANY_CREATED" : "PORTFOLIO_COMPANY_RECORD_COMPLETED", companyId, { dealReference: deal.dealReference, registrationNumber: reg, name });
    res.status(created ? 201 : 200).json({ success: true, data: { created, ...(await loadMaster(companyId)) } });
  } catch (e: any) { masterFail(res, e); }
});

router.get("/companies/:id/master", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const m = await loadMaster(req.params.id);
    if (!m) return bad(res, 404, "Company not found.");
    res.json({ success: true, data: { ...m, canEdit: isExecRole(req.user) } });
  } catch (e: any) { bad(res, 500, e?.message || "Request failed"); }
});

router.patch("/companies/:id/master", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    if (!isExecRole(req.user)) {
      await auditCompany(req.user?.id, "PORTFOLIO_COMPANY_EDIT_DENIED", req.params.id, { role: roleOf(req.user) });
      return bad(res, 403, "Only portfolio executives can change the company record.", "PORTFOLIO_PERMISSION_DENIED");
    }
    const before = await loadMaster(req.params.id);
    if (!before) return bad(res, 404, "Company not found.");
    const reg = await assertRegistrationNumber(req.body?.registrationNumber, req.params.id);
    const name = String(req.body?.name ?? before.name).trim();
    if (!name) return bad(res, 400, "Enter the company legal name.", "NAME_REQUIRED");
    await x("UPDATE portfolio_companies SET name = ?, registrationNumber = ?, updatedAt = ? WHERE id = ?", name, reg, new Date(), req.params.id);
    await auditCompany(req.user.id, "PORTFOLIO_COMPANY_MASTER_UPDATED", req.params.id, { before: { name: before.name, registrationNumber: before.registrationNumber }, after: { name, registrationNumber: reg } });
    res.json({ success: true, data: await loadMaster(req.params.id) });
  } catch (e: any) { masterFail(res, e); }
});

router.post("/companies/:id/invite", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    if (!isExecRole(req.user)) return bad(res, 403, "Only portfolio executives can invite investee users.", "PORTFOLIO_PERMISSION_DENIED");
    const [c] = await q("SELECT id, userId FROM portfolio_companies WHERE id = ?", req.params.id);
    if (!c) return bad(res, 404, "Company not found.");
    const out = await InvesteePortalWorkflowService.inviteTeamMember(c.userId, { email: String(req.body?.email || ""), name: String(req.body?.name || "") });
    await auditCompany(req.user.id, "INVESTEE_USER_INVITED", req.params.id, { email: out.email, name: out.name });
    res.status(201).json({ success: true, data: out });
  } catch (e: any) {
    if (e?.statusCode || e?.status) return bad(res, e.statusCode || e.status, e.message);
    bad(res, 500, e?.message || "Request failed");
  }
});

// ---------------------------------------------------------------------------------------------------------------
// INV-007: reporting requests per company and period, with Open / Overdue / Submitted / Returned / Approved status
//   GET /reporting/requests?q=&status=&from=&to=&page=&pageSize=
// ---------------------------------------------------------------------------------------------------------------
router.get("/reporting/requests", authenticate, denyInvesteeOnStaffApi, async (req: any, res) => {
  try {
    const qs = req.query || {};
    const rows = await q(
      `SELECT l.portfolio_company_id AS companyId, pc.name AS company, DATE_FORMAT(l.reporting_period, '%Y-%m-%d') AS period,
              MAX(l.created_at) AS requestedAt,
              SUBSTRING_INDEX(GROUP_CONCAT(JSON_UNQUOTE(JSON_EXTRACT(l.meta, '$.dueDate')) ORDER BY l.created_at DESC SEPARATOR ','), ',', 1) AS dueDate
         FROM reporting_notification_logs l JOIN portfolio_companies pc ON pc.id = l.portfolio_company_id
        WHERE l.event_type = 'REQUEST' AND l.reporting_period REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
        GROUP BY l.portfolio_company_id, pc.name, l.reporting_period`,
    );
    const reports = await q(
      `SELECT portfolioCompanyId AS companyId, DATE_FORMAT(reportingPeriod, '%Y-%m-%d') AS period, status, COUNT(*) AS n
         FROM financial_reports WHERE reportingPeriod IS NOT NULL GROUP BY portfolioCompanyId, reportingPeriod, status`,
    );
    const reminders = await q(
      `SELECT portfolio_company_id AS companyId, DATE_FORMAT(reporting_period, '%Y-%m-%d') AS period, event_type AS type, MAX(created_at) AS at, COUNT(*) AS n
         FROM reporting_notification_logs WHERE event_type IN ('REMINDER_T_MINUS_3','OVERDUE_T_PLUS_1','MANUAL_NUDGE') GROUP BY portfolio_company_id, reporting_period, event_type`,
    );
    const today = new Date().toISOString().slice(0, 10);
    const all = rows.map((r: any) => {
      const mine = reports.filter((x: any) => x.companyId === r.companyId && x.period === r.period);
      const count = (st: string) => Number((mine.find((x: any) => x.status === st) || {}).n || 0);
      const submitted = count("PENDING"), accepted = count("ACCEPTED"), returned = count("NEEDS_REVISION") + count("REJECTED"), drafts = count("DRAFT");
      const due = String(r.dueDate || "").slice(0, 10);
      const overdueDays = due && today > due ? Math.round((Date.parse(today) - Date.parse(due)) / 86400000) : 0;
      let status = "Open";
      if (accepted && !submitted && !returned) status = "Approved";
      else if (returned) status = "Returned";
      else if (submitted || accepted) status = "Submitted";
      else if (overdueDays > 0) status = "Overdue";
      const rem = reminders.filter((x: any) => x.companyId === r.companyId && x.period === r.period);
      const od = rem.find((x: any) => x.type === "OVERDUE_T_PLUS_1");
      const t3 = rem.find((x: any) => x.type === "REMINDER_T_MINUS_3");
      const nudge = rem.find((x: any) => x.type === "MANUAL_NUDGE");
      const lastReminder = [t3, nudge].filter(Boolean).sort((a: any, b: any) => +new Date(b.at) - +new Date(a.at))[0];
      return {
        companyId: r.companyId, company: r.company, period: r.period, dueDate: due || null, status,
        daysOverdue: status === "Overdue" ? overdueDays : 0, drafts, submitted, accepted, returned,
        reminderSentAt: lastReminder ? lastReminder.at : null, overdueNoticeAt: od ? od.at : null, overdueNotices: od ? Number(od.n) : 0,
        wasOverdue: overdueDays > 0 && status !== "Open" && status !== "Overdue",
      };
    });
    const needle = String(qs.q || "").trim().toLowerCase();
    const f = all.filter((r: any) =>
      (!needle || r.company.toLowerCase().includes(needle) || r.period.includes(needle)) &&
      (!qs.status || r.status.toLowerCase() === String(qs.status).toLowerCase()) &&
      (!qs.from || (r.dueDate && r.dueDate >= String(qs.from))) &&
      (!qs.to || (r.dueDate && r.dueDate <= String(qs.to))));
    f.sort((a: any, b: any) => String(b.dueDate).localeCompare(String(a.dueDate)) || a.company.localeCompare(b.company));
    const pageSize = Math.min(50, Math.max(1, Number(qs.pageSize) || 10));
    const page = Math.max(1, Number(qs.page) || 1);
    const totals = all.reduce((t: any, r: any) => { t[r.status] = (t[r.status] || 0) + 1; return t; }, {});
    res.json({ success: true, data: { rows: f.slice((page - 1) * pageSize, page * pageSize), total: f.length, page, pageSize, totals, asOf: today } });
  } catch (e: any) { bad(res, 500, e?.message || "Request failed"); }
});

export default router;
