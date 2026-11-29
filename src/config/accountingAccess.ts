// @ts-nocheck
/**
 * Accounting access: which permission each Accounting / Cashbook route needs. One table, applied by
 * `middleware/accountingAccessGuard.ts` in front of every Accounting router, so a route added later is covered by default
 * rather than left open (304 of 420 routes were login-only; login also admits LP, investee and applicant accounts).
 *
 * Keys (held on `roles.permissions`; the tiers that hold them are written by scripts/run-accounting-rbac-migration.ts):
 *   view_accounting / manage_accounting   read / prepare accounting records (preparers: accountants, officers, assistants)
 *   view_ledger / manage_ledger            read the ledger / post, void and reverse journals, run postings (approvers)
 *   view_financial_reports                 statements, trial balance, dashboards
 *   bank_reconciliation                    reconcile bank accounts
 *   accounting.period_lock.*               periods and locks (view, manage, audit_view, override)
 *   accounting.treasury.view               read short-term investment instruments, rates and reports
 *   accounting.treasury.manage             short-term investments: set up, rate changes, liquidation
 *   accounting.treasury.approve            short-term investments: approve accruals, posting mode (CFO), void
 *   accounting.access.manage               accounting role administration
 * Model and decisions: nvccz-new/design-refs/accounting-sweep/RBAC.md.
 */
export const ACC = {
  VIEW: "view_accounting",
  MANAGE: "manage_accounting",
  LEDGER_VIEW: "view_ledger",
  LEDGER_POST: "manage_ledger",
  REPORTS: "view_financial_reports",
  REPORTS_MANAGE: "manage_financial_reports",
  BANK_REC: "bank_reconciliation",
  PERIOD_VIEW: "accounting.period_lock.view",
  PERIOD_MANAGE: "accounting.period_lock.manage",
  PERIOD_AUDIT: "accounting.period_lock.audit_view",
  PERIOD_OVERRIDE: "accounting.period_lock.override",
  TREASURY_VIEW: "accounting.treasury.view",
  TREASURY_CREATE: "accounting.treasury.create",
  TREASURY: "accounting.treasury.manage",
  TREASURY_APPROVE: "accounting.treasury.approve",
  ACCESS: "accounting.access.manage",
} as const;

const READ_ANY = [ACC.VIEW, ACC.MANAGE, ACC.LEDGER_VIEW, ACC.LEDGER_POST, ACC.REPORTS];
const REPORTS_READ = [ACC.REPORTS];

/** `who` adds an identity check on top of the keys: "approver" = Finance Manager or CFO (isAccountingApprover),
 *  "audit" = CEO or a system administrator (canViewAccountingAuditTrail). */
export type AccessRule = { read?: string[]; write?: string[]; any?: string[]; who?: "approver" | "audit" };
/**
 * Rules by path (after the mount, e.g. "/api/accounting/journal-entries/x/post"), first match wins; "write" means any
 * method other than GET/HEAD/OPTIONS. A rule with `any` applies to every method. `exempt` routes keep only their own
 * router's checks (they are guarded there already, or authenticated by a shared secret).
 */
export const ACCOUNTING_EXEMPT: RegExp[] = [
  // Employee claims are self-service for staff; the claim router/service enforces ownership and every approval step.
  /^\/api\/accounting\/claims(\/|$)/,
  // what accounting keys the signed-in user holds, so the UI can gate itself — needed precisely by someone who
  // holds only a narrow key (e.g. accounting.timesheets.view) and so could never reach it if it required a general
  // one first (found live: a timesheets-only employee couldn't even learn they hold accounting.timesheets.view,
  // because GET /accounting/me itself demanded a general key). No side effects; the router excludes portal users itself
  /^\/api\/accounting\/me(\/|$)/,
  /^\/api\/accounting\/vendors(\/|$)/, // supplier master: procurement.vendors.* on the router (and public self-registration)
  /^\/api\/accounting\/timesheets(\/|$)/, // accounting.timesheets.* on the router
  /^\/api\/accounting\/projects(\/|$)/, // accounting.timesheets.* on the router
  /^\/api\/accounting\/assets\/depreciation\/cron\//, // scheduled run: shared secret
];

export const ACCOUNTING_RULES: Array<[RegExp, AccessRule]> = [
  // Access Control is an administrator/CEO-only review, including direct API calls.
  [/^\/api\/accounting\/access(\/|$)/, { any: [ACC.ACCESS] }],
  // The Audit Trail (every method: list, export, integrity, gap acknowledgement) is for the CEO and system
  // administrators only — Finance Manager and CFO included in the refusal unless they also hold one of those roles.
  [/^\/api\/accounting\/audit(\/|$)/, { any: [ACC.VIEW, ACC.PERIOD_AUDIT, ACC.ACCESS], who: "audit" }],
  [/^\/api\/accounting\/journal-entries\/audit-trail(\/|$)/, { any: [ACC.VIEW, ACC.PERIOD_AUDIT, ACC.ACCESS], who: "audit" }],
  // Closing or reopening a period (committing lock changes) is an approval: Finance Manager / CFO. Drafting the
  // changes, fiscal years and close tasks stay with period managers (Finance Officers and Assistants included).
  [/^\/api\/accounting\/fiscal-calendar\/locks\/commit\/?$/, { any: [ACC.PERIOD_MANAGE], who: "approver" }],
  [/^\/api\/cashbook\/periods\/lock\/?$/, { any: [ACC.PERIOD_MANAGE], who: "approver" }],
  // approving a suggested bank match or rejecting a reconciliation result is an approval
  [/^\/api\/accounting\/bank-reconciliation\/(approve-match|results\/[^/]+\/reject)\/?$/, { any: [ACC.BANK_REC], who: "approver" }],
  [/^\/api\/accounting\/close-tasks(\/|$)/, { read: [ACC.PERIOD_VIEW, ACC.PERIOD_MANAGE, ACC.PERIOD_AUDIT], write: [ACC.PERIOD_MANAGE] }],
  // Portfolio/PE feeds expose financial reporting data and require the same
  // report permission as Accounting statements, regardless of their legacy
  // role-name allowlist in the router.
  [/^\/api\/accounting\/v1(\/|$)/, { read: [ACC.REPORTS], write: [ACC.REPORTS] }],
  // This compatibility endpoint creates a manual journal; preparing journals
  // is not permission to post them.
  [/^\/accounting\/api\/post_journal_entry\/?$/, { any: [ACC.LEDGER_POST] }],
  // ledger postings: approvers only (maker-checker is enforced again in the service: never one's own entry)
  [/^\/api\/accounting\/journal-entries\/[^/]+\/(post|void|reverse|reversal|approve|reject)(\/|$)/, { any: [ACC.LEDGER_POST] }],
  [/^\/api\/accounting\/journal-entries\/(bulk-post|post-all|approve)/, { any: [ACC.LEDGER_POST] }],
  [/^\/api\/accounting\/recurring-journal-templates\/(run-due|[^/]+\/run|[^/]+\/active)(\/|$)/, { any: [ACC.LEDGER_POST] }],
  // cashbook maker-checker: approving, returning or rejecting what a preparer created is for approvers; re-submitting or withdrawing an unposted entry is the preparer's
  [/^\/api\/cashbook\/approvals\/[^/]+\/[^/]+\/(resubmit|withdraw)\/?$/, { any: [ACC.MANAGE, ACC.LEDGER_POST] }],
  [/^\/api\/cashbook\/approvals(\/|$)/, { any: [ACC.LEDGER_POST] }],
  // posting the pending lines of a bank in one go is posting: approvers only (a preparer's batch goes through approval)
  [/^\/api\/cashbook\/[^/]+\/post-batch\/?$/, { any: [ACC.LEDGER_POST] }],
  // voiding a cashbook entry reverses its posting: approvers only (SRD ACC-CB-15, the "Cashbook Void" permission)
  [/^\/api\/cashbook\/(transactions|reversals|entries)\/.*(revers|void)/, { any: [ACC.LEDGER_POST] }],
  [/^\/api\/cashbook\/(transactions|reversals)(\/|$)/, { read: READ_ANY, write: [ACC.LEDGER_POST] }],
  // receivables: voiding a sent invoice reverses its posted journal, and sending a credit note posts one: approvers
  [/^\/api\/accounting\/invoices\/[^/]+\/void(\/|$)/, { any: [ACC.LEDGER_POST] }],
  [/^\/api\/accounting\/purchase-invoices\/[^/]+\/void(\/|$)/, { any: [ACC.LEDGER_POST] }],
  // (a preparer may ask for a credit note to be posted: the service records an approval request instead of posting)
  [/^\/api\/accounting\/credit-notes\/[^/]+\/(send|post)(\/|$)/, { any: [ACC.MANAGE, ACC.LEDGER_POST] }],
  [/^\/api\/accounting\/credit-notes\/[^/]+\/approve(\/|$)/, { any: [ACC.LEDGER_POST] }],
  // supplier credit notes: same maker-checker as customer credit notes; applying, refunding and voiding are checked in the service (manage_ledger)
  [/^\/api\/accounting\/supplier-credit-notes\/[^/]+\/post(\/|$)/, { any: [ACC.MANAGE, ACC.LEDGER_POST] }],
  [/^\/api\/accounting\/supplier-credit-notes\/[^/]+\/(return-to-requester|apply|refund|void)(\/|$)/, { any: [ACC.LEDGER_POST] }],
  // periods and locks (the date check every posting makes stays open to preparers)
  [/^\/api\/cashbook\/periods\/validate-date\/?$/, { any: [...READ_ANY, ACC.MANAGE] }],
  [/^\/api\/cashbook\/periods(\/|$)/, { read: [ACC.PERIOD_VIEW, ACC.PERIOD_MANAGE, ACC.PERIOD_AUDIT], write: [ACC.PERIOD_MANAGE] }],
  [/^\/api\/accounting\/fiscal-calendar(\/|$)/, { read: [ACC.PERIOD_VIEW, ACC.PERIOD_MANAGE], write: [ACC.PERIOD_MANAGE] }],
  // bank reconciliation
  [/^\/api\/accounting\/bank-reconciliation(\/|$)/, { read: [ACC.BANK_REC], write: [ACC.BANK_REC] }],
  [/^\/api\/cashbook\/reconciliation(\/|$)/, { read: [ACC.BANK_REC], write: [ACC.BANK_REC] }],
  // allocating a customer receipt to invoices is receivables work (preparers), not bank reconciliation
  [/^\/api\/cashbook\/open-items(\/|$)/, { read: READ_ANY, write: [ACC.MANAGE] }],
  // payment runs: approving and settling one pays suppliers, so approvers only (preparers create, submit, cancel)
  [/^\/api\/accounting\/payment-runs\/[^/]+\/(approve|settle)(\/|$)/, { any: [ACC.LEDGER_POST] }],
  // Receipt status is available to accounting readers; resending a posted-payment receipt
  // is an audited action restricted to confirmed SMTP 535 failures. Whoever can record the payment
  // (POST /purchase-invoices/:id/pay falls to the default write key, ACC.MANAGE) may retry its receipt email.
  [/^\/api\/accounting\/purchase-invoices\/[^/]+\/receipt-deliveries(\/|$)/, { read: READ_ANY, write: [ACC.MANAGE] }],
  // customer approval: preparers (Finance Assistant) create customers that wait; approving or rejecting is for approvers
  [/^\/api\/accounting\/customers\/[^/]+\/(approve|reject)(\/|$)/, { any: [ACC.LEDGER_POST] }],
  // supplier payment requests: preparers raise them (via the invoice) and see their own; approving or rejecting pays suppliers: approvers only
  [/^\/api\/accounting\/payment-requests\/[^/]+\/(approve|reject)(\/|$)/, { any: [ACC.LEDGER_POST] }],
  [/^\/api\/accounting\/payment-requests(\/|$)/, { read: [ACC.MANAGE, ACC.LEDGER_POST], write: [ACC.MANAGE, ACC.LEDGER_POST] }],
  // a count adjustment writes stock up or off (SRD ACC-INV-06 count variance approval)
  [/^\/api\/accounting\/inventory\/adjustments(\/|$)/, { any: [ACC.LEDGER_POST] }],
  // bank accounts are master data that moves cash: set up and changed by approvers. The list is also read by
  // procurement staff choosing the account a supplier payment is made from (first match wins, so one rule holds both)
  [/^\/api\/cashbook\/banks\/?$/, { read: [...READ_ANY, "procurement.invoices.view", "procurement.invoices.manage"], write: [ACC.LEDGER_POST] }],
  [/^\/api\/cashbook\/banks(\/|$)/, { read: READ_ANY, write: [ACC.LEDGER_POST] }],
  // short-term investments (treasury)
  // A maker may submit a proposed placement for approval, but this endpoint always queues and
  // cannot create or mutate an instrument. Keep the direct instrument endpoint under manage below.
  [/^\/api\/accounting\/short-term-investments\/draft-requests\/?$/, { read: [ACC.TREASURY_VIEW, ACC.TREASURY_CREATE, ACC.TREASURY, ACC.TREASURY_APPROVE], write: [ACC.TREASURY_CREATE, ACC.TREASURY] }],
  [/^\/api\/accounting\/short-term-investments\/(settings|config|posting-mode|accruals\/[^/]+\/approve|accruals\/approve-all|instruments\/[^/]+\/accruals\/approve|instruments\/[^/]+\/void)/, { read: [ACC.TREASURY_VIEW, ACC.TREASURY, ACC.TREASURY_APPROVE], write: [ACC.TREASURY_APPROVE] }],
  [/^\/api\/accounting\/short-term-investments\/instruments\/[^/]+\/?$/, { read: [ACC.TREASURY_VIEW, ACC.TREASURY, ACC.TREASURY_APPROVE], write: [ACC.TREASURY] }],
  [/^\/api\/accounting\/short-term-investments(\/|$)/, { read: [ACC.TREASURY_VIEW, ACC.TREASURY, ACC.TREASURY_APPROVE], write: [ACC.TREASURY] }],
  // postings made by a run: depreciation, FX revaluation
  [/^\/api\/accounting\/assets\/depreciation(\/|$)/, { read: READ_ANY, write: [ACC.LEDGER_POST] }],
  [/^\/api\/accounting\/assets\/[^/]+\/(depreciation|depreciate|backfill|dispose|disposal|impair|revalue)/, { read: READ_ANY, write: [ACC.LEDGER_POST] }],
  // the month-end revaluation (/revaluation) is prepared by a preparer as a draft an approver posts; the older direct
  // postings stay with approvers
  [/^\/api\/accounting\/multi-currency\/(banks\/[^/]+\/revalu|post-forex-gain-loss)/, { read: READ_ANY, write: [ACC.LEDGER_POST] }],
  // scheduled jobs: readers see them; running one now or switching it is for people who may post to the ledger
  [/^\/api\/accounting\/jobs(\/|$)/, { read: READ_ANY, write: [ACC.LEDGER_POST] }],
  // statements and reports
  [/^\/api\/accounting\/dashboard(\/|$)/, { any: [ACC.VIEW, ACC.MANAGE, ACC.LEDGER_VIEW, ACC.LEDGER_POST, ACC.REPORTS] }],
  [/^\/api\/accounting\/gl-ledger-detail(\/|$)/, { any: [ACC.LEDGER_VIEW, ACC.LEDGER_POST] }],
  // Trial Balance is read-only. Accounting readers (including Finance Assistant)
  // and ledger/report readers may view it; mutating methods remain report-manager only.
  [/^\/api\/accounting\/trial-balance(\/|$)/, { read: [ACC.VIEW, ACC.MANAGE, ACC.REPORTS, ACC.LEDGER_VIEW, ACC.LEDGER_POST], write: [ACC.REPORTS_MANAGE] }],
  [/^\/api\/accounting\/(income-statement|cash-flow|balance-sheet|statement-of-equity|control-reconciliation|consolidation|statements)(\/|$)/, { any: REPORTS_READ }], // "generate" is a POST that only reads
  [/^\/api\/vat(\/|$)/, { read: REPORTS_READ, write: [ACC.MANAGE] }],
];
export const ACCOUNTING_DEFAULT: AccessRule = { read: [ACC.VIEW, ACC.MANAGE, ACC.LEDGER_VIEW, ACC.LEDGER_POST, ACC.REPORTS], write: [ACC.MANAGE] };
