// @ts-nocheck
import accountingJobRoutes from "./routes/accountingJobRoutes";
import accountingMeRoutes from "./routes/accountingMeRoutes";
import accountingAuditRoutes from "./routes/accountingAuditRoutes";
import accountingAccessRoutes from "./routes/accountingAccessRoutes";
import accountingIntegrationsRoutes from "./routes/accountingIntegrationsRoutes";
import accountingOverviewRoutes from "./routes/accountingOverviewRoutes";
import paymentRunRoutes from "./routes/paymentRunRoutes";
import expenseClaimRoutes from "./routes/expenseClaimRoutes"
import receivablesRoutes from "./routes/receivablesRoutes";
import { accountingAccessGuard } from "./middleware/accountingAccessGuard";
import { accountingEntityScope } from "./middleware/accountingEntityScope";
import accountingEntityAccessRoutes from "./routes/accountingEntityAccessRoutes";
import { authenticate } from "./middleware/authenticate";
import { denyMarketingOfficerFromPerformance, auditPerformanceDenials } from "./middleware/performanceModuleAccessGuard";
import "./utils/multerContext"; // must load before any route file builds an upload middleware
import express from "express"
import { createServer } from "http"
import cors from "cors"
import helmet from "helmet"
import dotenv from "dotenv"
import compression from "compression"
import path from "path"

import { errorMiddleware } from "./middleware/error"
import { prisma, checkDatabaseConnection } from "./utils/database"
import { envConfig } from "./utils/env"
import { logger } from "./utils/logger"
let specs: any = { openapi: '3.0.0', info: { title: 'NVCCZ API', version: '1.0.0' }, paths: {} };
try {
  // Load swagger only if generation succeeds to prevent tests from failing on YAML issues
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const swagger = require("./config/swagger");
  if (swagger?.specs) {
    specs = swagger.specs;
  }
} catch (e) {
  // Fallback minimal spec is already assigned
}

import authRoutes from "./routes/authRoutes"
import roleRoutes from "./routes/roleRoutes"
import userRoutes from "./routes/userRoutes"
import departmentRoutes from "./routes/departmentRoutes"
import auditLogRoutes from "./routes/auditLogRoutes"
import postRoutes from "./routes/postRoutes"
import newsletterRoutes from "./routes/newsletterRoutes"
import newsletterSubscriptionRoutes from "./routes/newsletterSubscriptionRoutes"
import newsFeedRoutes from "./routes/newsFeedRoutes"
import eventRoutes from "./routes/eventRoutes"
import eventAccountingRoutes from "./routes/eventAccountingRoutes"
import portfolioFeeBillingRoutes from "./routes/portfolioFeeBillingRoutes"
import homepageRoutes from "./routes/homepageRoutes"
import serviceRequestRoutes from "./routes/serviceRequestRoutes"
import appAccessRequestRoutes from "./routes/appAccessRequestRoutes"
import calendarEntryRoutes from "./routes/calendarEntryRoutes"
import assistantRoutes from "./routes/assistantRoutes"
import currencyRoutes from "./routes/currencyRoutes"
import vendorRoutes from "./routes/vendorRoutes"
import vendorPublicRegistrationRoutes from "./routes/vendorPublicRegistrationRoutes"
import publicProcurementRoutes from "./routes/publicProcurementRoutes"
import expenseCategoryRoutes from "./routes/expenseCategoryRoutes"
import expenseRoutes from "./routes/expenseRoutes"
import journalEntryRoutes from "./routes/journalEntryRoutes"
import qaFaultRoutes from "./routes/qaFaultRoutes"
import openingBalanceRoutes from "./routes/openingBalanceRoutes"
import { qaFaultsAvailable } from "./utils/qaFaults"
import chartOfAccountsRoutes from "./routes/chartOfAccountsRoutes"
import invoiceRoutes from "./routes/invoiceRoutes"
import purchaseInvoiceRoutes from "./routes/purchaseInvoiceRoutes"
import settlementDiscountPolicyRoutes from "./routes/settlementDiscountPolicyRoutes"
import purchaseInvoicePaymentRequestRoutes from "./routes/purchaseInvoicePaymentRequestRoutes"
import customerRoutes from "./routes/customerRoutes"
import incomeStatementRoutes from "./routes/incomeStatementRoutes"
import cashFlowRoutes from "./routes/cashFlowRoutes"
import balanceSheetRoutes from "./routes/balanceSheetRoutes"
import consolidationRoutes from "./routes/consolidationRoutes"
import accountingDashboardRoutes from "./routes/accountingDashboardRoutes"
import shortTermInvestmentRoutes from "./routes/shortTermInvestmentRoutes"
import accountingPeIntegrationV1Routes from "./routes/accountingPeIntegrationV1Routes"
import statementOfEquityRoutes from "./routes/statementOfEquityRoutes"
import controlReconciliationRoutes from "./routes/controlReconciliationRoutes"
import revenueRoutes from "./routes/revenueRoutes"
import revenueSourceRoutes from "./routes/revenueSourceRoutes"
import revenueCategoryRoutes from "./routes/revenueCategoryRoutes"
import bankReconciliationRoutes from "./routes/bankReconciliationRoutes"
import cashbookRoutes from "./routes/cashbookRoutes"
import cashbookRoutesEnhanced from "./routes/cashbookRoutes-Enhanced"
import cashbookBatchImportRoutes from "./routes/cashbookBatchImportRoutes"
import openItemMatchingRoutes from "./routes/openItemMatchingRoutes"
import transactionReversalRoutes from "./routes/transactionReversalRoutes"
import cashbookTransferRoutes from "./routes/cashbookTransferRoutes"
import cashbookApprovalRoutes from "./routes/cashbookApprovalRoutes"
import entryTypeRoutes from "./routes/entryTypeRoutes"
import trialBalanceRoutes from "./routes/trialBalanceRoutes"
import fiscalCalendarRoutes from "./routes/fiscalCalendarRoutes"
import accountingCloseTaskRoutes from "./routes/accountingCloseTaskRoutes"
import miniKycRoutes from "./routes/miniKycRoutes"
import companyProfileRoutes from "./routes/companyProfileRoutes"
import portfolioCompanyRoutes from "./routes/portfolioCompanyRoutes"
import applicationRoutes from "./routes/applicationRoutes"
import applicantPortalRoutes from "./routes/applicantPortalRoutes"
import boardReviewRoutes from "./routes/boardReviewRoutes"
import termSheetRoutes from "./routes/termSheetRoutes"
import portfolioTeamTemplateRoutes from "./routes/portfolioTeamTemplateRoutes"
import investmentImplementationRoutes from "./routes/investmentImplementationRoutes"
import listedEquityMarketDataRoutes from "./routes/listedEquityMarketDataRoutes"
import listedEquityPortfolioRoutes from "./routes/listedEquityPortfolioRoutes"
import listedEquityTradeRoutes from "./routes/listedEquityTradeRoutes"
import investmentOpsRoutes from "./routes/investmentOpsRoutes"
import investmentMonitoringRoutes from "./routes/investmentMonitoringRoutes"
import fundRoutes from "./routes/fundRoutes"
import lpFeesAndDistributionsRoutes from "./routes/lpFeesAndDistributionsRoutes"
import clientRoutes from "./routes/clientRoutes"
import targetRoutes from "./routes/targetRoutes"
import targetTrackingRoutes from "./routes/targetTrackingRoutes"
import auditRoutes from "./routes/auditRoutes"
import systemAuditLogRoutes from "./routes/systemAuditLogRoutes"
import performanceGoalRoutes from "./routes/performanceGoalRoutes"
import performanceFpaIntegrationRoutes from "./routes/performanceFpaIntegrationRoutes"
import performanceETLRoutes from "./routes/performanceETLRoutes"
import performanceWorkflowRoutes from "./routes/performanceWorkflowRoutes"
import performanceDashboardRoutes from "./routes/performanceDashboardRoutes"
import taskRoutes from "./routes/taskRoutes"
import kpiRoutes from "./routes/kpiRoutes"
import hardcodedKPIRoutes from "./routes/hardcodedKPIRoutes"
import performanceKpiCatalogRoutes from "./routes/performanceKpiCatalogRoutes"
import activityLogRoutes from "./routes/activityLogRoutes"
import ceoDashboardRoutes from "./routes/ceoDashboardRoutes"
import stakeholderRoutes from "./routes/stakeholderRoutes"
import performanceReviewRoutes from "./routes/performanceReviewRoutes"
import automatedReportingRoutes from "./routes/automatedReportingRoutes"
import dealSourcingRoutes from "./routes/dealSourcingRoutes"
import researchReportRoutes from "./routes/researchReportRoutes"
import riskAssessmentRoutes from "./routes/riskAssessmentRoutes"
import budgetManagementRoutes from "./routes/budgetManagementRoutes"
import portfolioValuationRoutes from "./routes/portfolioValuationRoutes"
import portfolioDashboardRoutes from "./routes/portfolioDashboardRoutes"
import exitInterviewRoutes from "./routes/exitInterviewRoutes"
import enhancedGoalTrackingRoutes from "./routes/enhancedGoalTrackingRoutes"
import enhancedETLRoutes from "./routes/enhancedETLRoutes"
import performanceReviewCycleRoutes from "./routes/performanceReviewCycleRoutes"
import performanceBreakdownRoutes from "./routes/performanceBreakdownRoutes"
import individualGoalToTaskRoutes from "./routes/individualGoalToTaskRoutes"
import scorecardPillarRoutes from "./routes/scorecardPillarRoutes"
import payrollRoutes from "./routes/payrollRoutes"
import payrollDashboardRoutes from "./routes/payrollDashboardRoutes"
import payrollComplianceRoutes from "./routes/payrollComplianceRoutes"
import portfolioDocumentsVaultRoutes from "./routes/portfolioDocumentsVaultRoutes"
import portfolioLpManagementRoutes from "./routes/portfolioLpManagementRoutes"
import portfolioESignatureRoutes from "./routes/portfolioESignatureRoutes"
import portfolioStageARoutes from "./routes/portfolioStageARoutes"
import reportsVaultRoutes from "./routes/reportsVaultRoutes"
import portfolioMailerListsRoutes from "./routes/portfolioMailerListsRoutes"
import fundReportingRoutes from "./routes/fundReportingRoutes"
import fundReportingCronRoutes from "./routes/fundReportingCronRoutes"
import lpPortalRoutes from "./routes/lpPortalRoutes"
import lpPortalCronRoutes from "./routes/lpPortalCronRoutes"
import investmentMemoRoutes from "./routes/investmentMemoRoutes"
import capTableRoutes from "./routes/capTableRoutes"
import fundraisingRoutes from "./routes/fundraisingRoutes"
import fundraisingKycPublicRoutes from "./routes/fundraisingKycPublicRoutes"
import investorRoutes from "./routes/investorRoutes"
import quarterlyStatementRoutes from "./routes/quarterlyStatementRoutes"
import dealExecutionPackRoutes from "./routes/dealExecutionPackRoutes"
import taxReturnPackRoutes from "./routes/taxReturnPackRoutes"
import exchangeRateDisplayRoutes from "./routes/exchangeRateDisplayRoutes"
import exchangeRateDisplayCronRoutes from "./routes/exchangeRateDisplayCronRoutes"
import { stopStreetRateAutoRefresh } from "./services/exchangeRateDisplay/StreetRateAutoRefreshScheduler"
import { startBackgroundJobs } from "./services/BackgroundJobScheduler"
import procurementRoutes from "./routes/procurementRoutes"
import procurementSuite06Routes from "./routes/procurementSuite06Routes"
import vendorDocumentAttachmentRoutes from "./routes/vendorDocumentAttachmentRoutes"
import forecastEntityRoutes from "./routes/forecastEntityRoutes"
import fpaRoutes from "./routes/fpaRoutes"
import vendorQuotationRoutes from "./routes/vendorQuotationRoutes"
import approvalWorkflowRoutes from "./routes/approvalWorkflowRoutes"
import procurementApprovalConfigRoutes from "./routes/procurementApprovalConfigRoutes"
import approvalRoutes from "./routes/approvalRoutes"
import inventoryRoutes from "./routes/inventoryRoutes"
import assetRoutes from "./routes/assetRoutes"
import cronRoutes from "./routes/cronRoutes"
import publicReportingTestRoutes from "./routes/publicReportingTestRoutes"
import creditNoteRoutes from "./routes/creditNoteRoutes"
import supplierCreditNoteRoutes from "./routes/supplierCreditNoteRoutes"
import statementRoutes from "./routes/statementRoutes"
import multiCurrencyRoutes from "./routes/multiCurrencyRoutes"
import vatRateRoutes from "./routes/vatRateRoutes"
import hardcodedRoleRoutes from "./routes/hardcodedRoleRoutes"
import activityRoutes from "./routes/activityRoutes"
import rollupCalculationRoutes from "./routes/rollupCalculationRoutes"
import performanceScorecardRoutes from "./routes/performanceScorecardRoutes"
import performanceAnalyticsRoutes from "./routes/performanceAnalyticsRoutes"
import performanceConfigRoutes from "./routes/performanceConfigRoutes"
import performanceIntegrationRoutes from "./routes/performanceIntegrationRoutes"
import performanceBscEntryRoutes from "./routes/performanceBscEntryRoutes"
import bscWorkflowRoutes from "./routes/bscWorkflowRoutes"
import performanceContractRoutes from "./routes/performanceContractRoutes"
import performanceCorrectiveActionRoutes from "./routes/performanceCorrectiveActionRoutes"
import performanceSettingsRoutes from "./routes/performanceSettingsRoutes"
import performanceKpiEvaluationRoutes from "./routes/performanceKpiEvaluationRoutes"
import performanceAlertRoutes from "./routes/performanceAlertRoutes"
import performanceDocumentRoutes from "./routes/performanceDocumentRoutes"
import performanceScorecardEntryRoutes from "./routes/performanceScorecardEntryRoutes"
import performanceOrgRoutes from "./routes/performanceOrgRoutes"
import performanceRiskRoutes from "./routes/performanceRiskRoutes"
import performanceKpiRegistryRoutes from "./routes/performanceKpiRegistryRoutes"
import performancePillarGovernanceRoutes from "./routes/performancePillarGovernanceRoutes"
import performanceProjectRoutes from "./routes/performanceProjectRoutes"
import performanceTaskControlRoutes from "./routes/performanceTaskControlRoutes"
import performanceAccessRoutes from "./routes/performanceAccessRoutes"
import performanceReportRoutes from "./routes/performanceReportRoutes"
import performanceStrategyHubRoutes from "./routes/performanceStrategyHubRoutes"
import performanceImportRoutes from "./routes/performanceImportRoutes"
import performanceGoLiveRoutes from "./routes/performanceGoLiveRoutes"
import performanceCalibrationRoutes from "./routes/performanceCalibrationRoutes"
import performanceCommandCentreRoutes from "./routes/performanceCommandCentreRoutes"
import performanceExecutiveOverviewRoutes from "./routes/performanceExecutiveOverviewRoutes"
import performanceAssuranceRoutes from "./routes/performanceAssuranceRoutes"
import performanceBscDashboardRoutes from "./routes/performanceBscDashboardRoutes"
import accountingApiRoutes from "./routes/accountingApiRoutes"
import vatReportRoutes from "./routes/vatReportRoutes"
import glLedgerDetailRoutes from "./routes/glLedgerDetailRoutes"
import publicMediaRoutes from "./routes/publicMediaRoutes"
import publicMediaTestRoutes from "./routes/publicMediaTestRoutes"
import { initSocketServer } from "./services/RealtimeSocketService"


dotenv.config()



const app = express()
const httpServer = createServer(app)
const port = envConfig.get("PORT")

// Disable automatic ETag generation so successful JSON responses aren't converted to 304s
app.set("etag", false)

// Deployed behind exactly one reverse proxy (Traefik on prod, nginx on dev). Without this, req.ip is the
// proxy's address, so express-rate-limit buckets every client together and audit logs record the proxy.
app.set("trust proxy", Number(process.env.TRUST_PROXY_HOPS ?? 1))

// Public media must run before Helmet/compression so no middleware adds CORP/COOP and PNGs are not gzip-broken.
app.use("/api/public-media", publicMediaRoutes)

// Stage C2: deal documents are served only through signed, expiring links the API issues in its own responses.
app.use(require("./services/MediaUrlSigner").installSignedMediaResponseHook)

// TODO: tighten CORP/COOP for production once public-media + CDN behavior is settled.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: false,
    crossOriginOpenerPolicy: false,
  })
)
app.use(cors({
  origin: function (origin, callback) {
    // Allow requests with no origin (like mobile apps or curl requests)
    if (!origin) return callback(null, true);
    
    const allowedOrigins = [
      "https://nvcczz.vercel.app",
      "http://app.kyntaro.com",
      "https://dev.arcus.co.zw",
      "https://dev-api.arcus.co.zw",
      "https://app.arcus.co.zw",
      "https://arcus.co.zw",
      "https://app.kyntaro.com",
      "https://nvccz-new-taupe.vercel.app",
      "http://31.220.82.129",
      "http://207.180.234.151",
      "http://207.180.234.151:8080",
      "http://207.180.234.151:3006",
      "http://207.180.234.151:3009",
      "http://kyntaro.com",
      "https://kyntaro.com",
      "https://nvccz-frontend.vercel.app",
      "https://arcus-eight.vercel.app",
      "http://dev.kyntaro.com",
      "https://dev.kyntaro.com",
      "https://nvccz-new.vercel.app",
      "https://nvcc.vercel.app",
      "https://nvccz-pi.vercel.app",
      // NVCCZ production portals
      "https://nvccz.online",
      "https://lp.nvccz.online",
      "https://investee.nvccz.online",
      "https://vendor.nvccz.online",
      "https://events.nvccz.online",
      "https://api.nvccz.online",
      // NVCCZ staff portal (Matanho alias)
      "https://nvfnvvcz.my.matanho.com",
      // Arcus dev Matanho domains
      "https://dev.matanho.com",
      "https://dev-api.matanho.com",
      "https://dev.lp.matanho.com",
      "https://dev.investee.matanho.com",
      "https://dev.apply.matanho.com",
      "https://dev.vendor.matanho.com",
      "https://dev.events.matanho.com",
      // Localhost / dev
      "http://localhost:3000",
      "http://localhost:3001",
      "http://localhost:3002",
      "http://localhost:3110",
      // A second set of portal instances, for running a test pass without disturbing the
      // default 3001/3110 pair. See scripts/run-portal-dev.mjs --port/--dist.
      "http://localhost:3201",
      "http://localhost:3210",
      "http://localhost:3120",
      "http://localhost:3130",
      // Vendor (supplier) and events portals, the standalone builds run by scripts/run-portal-dev.mjs
      "http://localhost:3140",
      "http://localhost:3150",
      // Dedicated Performance worktree UI.
      "http://localhost:3162",
      // Payroll UAT worktree UI.
      "http://localhost:3171",
      "http://127.0.0.1:3171",
      "http://127.0.0.1:3000",
      "http://127.0.0.1:3001",
      "http://127.0.0.1:3002",
      "http://127.0.0.1:3110",
      "http://127.0.0.1:3201",
      "http://127.0.0.1:3210",
      "http://127.0.0.1:3120",
      "http://127.0.0.1:3130",
      "http://127.0.0.1:3140",
      "http://127.0.0.1:3150",
      "http://127.0.0.1:3162",
      "http://k8cgsgsckswkkkgo0k4sko84.31.220.82.129.sslip.io",
      "http://yoogo0gw888okwwsgk0s88og.31.220.82.129.sslip.io",
      "http://rk0kkk0wok0c4c8s48wc04k0.31.220.82.129.sslip.io",
      "https://demo.31.220.82.129.sslip.io",
      "https://demo-api.31.220.82.129.sslip.io",
      "https://demo.arcus.co.zw",
      "https://demo-api.arcus.co.zw"
    ];

    // Also honor CORS_ORIGINS from env (comma-separated), used on Singapore/VPS deploys
    const fromEnv = (process.env.CORS_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const o of fromEnv) {
      if (!allowedOrigins.includes(o)) allowedOrigins.push(o);
    }
    
    // Allow all Vercel preview deployments for development
    if (origin && origin.includes('.vercel.app')) {
      return callback(null, true);
    }

    // Escape hatch for local work on a port that is not in the list above. Opt-in via
    // ALLOW_LOOPBACK_CORS=1 rather than keyed off NODE_ENV, because this dev machine's .env pins
    // NODE_ENV=production and a NODE_ENV-gated branch would be silently dead here. A rejected
    // origin surfaces in the browser only as "Request failed", with no clue as to the cause.
    if (origin && process.env.ALLOW_LOOPBACK_CORS === "1" && /^https?:\/\/(([a-z0-9-]+\.)?localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return callback(null, true);
    }
    
    // Check if origin is allowed
    if (allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      // Log the blocked origin for debugging
      console.log('CORS blocked origin:', origin);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'Origin',
    'Idempotency-Key',
    'If-Match',
    'X-Request-Id',
    'X-Client-Application',
    'X-Depreciation-Cron-Secret',
    'X-Reporting-Reminders-Cron-Secret',
    // Test-only headers honoured outside production (UAT PM-07-006 simulated failure, PM-08-003 test clock).
    ...(process.env.NODE_ENV !== 'production' ? ['X-Simulate-Failure', 'X-Perf-As-Of'] : []),
  ],
  exposedHeaders: ['X-Request-Id', 'ETag', 'X-Total-Count'],
  optionsSuccessStatus: 200
}))
// Stage C2: optional fund isolation (Settings > Security > Restrict users to assigned funds); no-op while the policy is off.
// Registered after CORS so a refusal reaches the browser as a readable 403.
app.use(require("./services/portfolio/portfolioStageC2").fundIsolationMiddleware)
const jsonBodyVerify = (req: any, _res: any, buf: Buffer) => {
  const url = String(req.originalUrl || req.url || "");
  if (url.includes("/webhooks/")) {
    req.rawBody = Buffer.from(buf);
  }
};
app.use((req, res, next) => {
  const url = String(req.originalUrl || req.url || "");
  const largeBody =
    req.method === "POST" && /\/api\/investment-ops\/files(\/?$|\?)/.test(url);
  const signaturePath = url.split("?")[0];
  const signatureCompleteBody =
    req.method === "POST" &&
    signaturePath.startsWith("/api/portfolio/e-signatures/sign/") &&
    signaturePath.endsWith("/complete") &&
    signaturePath.split("/").length === 7;
  express.json({
    limit: largeBody ? "30mb" : signatureCompleteBody ? "3mb" : "100kb",
    verify: jsonBodyVerify,
  })(req, res, next);
});
app.use(express.urlencoded({ extended: true }))

// BigInt-safe JSON responses. mysql2 returns BigInt for BIGINT/DECIMAL columns,
// which JSON.stringify cannot serialize ("Do not know how to serialize a BigInt").
// In-range values become Number (keeps amounts numeric); out-of-range (e.g. big
// unsigned IDs) become String. Applied globally so every endpoint is covered.
const bigIntJsonReplacer = (_key, value) => {
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  return value;
};
app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body) => originalJson(JSON.parse(JSON.stringify(body, bigIntJsonReplacer)));
  next();
});
// Legacy local uploads. New media uploads use `/api/public-media/...` via `RemoteUploadService`.
app.use(
  "/api/uploads",
  express.static(path.join(process.cwd(), "uploads"), {
    etag: true,
    maxAge: process.env.NODE_ENV === "production" ? "7d" : "0"
  })
)
app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.headers["x-no-compression"]) return false
      return compression.filter(req, res)
    },
  })
)

const enablePublicMediaTest =
  process.env.ALLOW_PUBLIC_MEDIA_TEST_UPLOAD === "true" ||
  process.env.NODE_ENV === "development" ||
  process.env.npm_lifecycle_event === "dev";
if (enablePublicMediaTest) {
  app.use("/api/dev/public-media-test", publicMediaTestRoutes);
}

// Disallow intermediate caching for API responses to keep freshness predictable
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
})

// Database connection health-check middleware (cached to avoid hammering the DB)
const HEALTH_CHECK_INTERVAL_MS = Number(process.env.DB_HEALTH_CHECK_INTERVAL_MS || 30000);
let lastHealthCheck = 0;
let lastHealthCheckStatus = true;

app.use(async (req, res, next) => {
  // Skip health checks for OPTIONS requests and when explicit bypass flag is set
  if (req.method === "OPTIONS" || process.env.SKIP_REQUEST_HEALTH_CHECK === "true") {
    return next();
  }
  // Static-ish media proxy + dev upload smoke test (no DB)
  if (
    req.path.startsWith("/api/public-media") ||
    req.path.startsWith("/api/dev/public-media-test")
  ) {
    return next();
  }

  const now = Date.now();
  if (now - lastHealthCheck < HEALTH_CHECK_INTERVAL_MS) {
    if (!lastHealthCheckStatus) {
      logger.warn("Database health check previously failed; skipping request.");
      return res.status(503).json({
        success: false,
        message: "Database temporarily unavailable",
        error: "Service temporarily unavailable"
      });
    }
    return next();
  }

  lastHealthCheck = now;

  try {
    lastHealthCheckStatus = await checkDatabaseConnection();
    if (!lastHealthCheckStatus) {
      logger.warn("Database connection lost, attempting to reconnect");
      await prisma.$connect();
      lastHealthCheckStatus = true;
    }
    next();
  } catch (error: any) {
    lastHealthCheckStatus = false;
    logger.error("Database connection error in middleware", { error: error.message });
    res.status(503).json({
      success: false,
      message: "Database temporarily unavailable",
      error: "Service temporarily unavailable"
    });
  }
});

// Attach request metadata (ip, user-agent) for audit logging
import { attachRequestMeta } from "./middleware/requestMeta"
app.use(attachRequestMeta)

// SRD §33: audit history is append-only. General audit write routes are refused here; the one
// permission-checked Payroll export endpoint below may append an export event to its separate
// Payroll audit ledger. No caller can edit or delete existing audit entries.
app.use((req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const auditPath = req.path.replace(/^\/api/i, "");
  const payrollAuditExportAppend = req.method === "POST" && /^\/payroll\/audit\/export\/?$/i.test(auditPath);
  if (!payrollAuditExportAppend && /(^|\/)audit([-_](logs?|events?|trail|entries))?(\/|$)/i.test(auditPath)) {
    return res.status(405).json({ success: false, code: "AUDIT_IMMUTABLE", message: "Audit history is immutable: entries cannot be created, edited or deleted through the API." });
  }
  next();
});

// Debug endpoint to check Swagger spec (development only)
if (process.env.NODE_ENV === 'development') {
  app.get('/api-spec', (req, res) => {
    res.json({
      success: true,
      spec: specs,
      paths: Object.keys(specs.paths || {}),
      totalPaths: Object.keys(specs.paths || {}).length,
      environment: process.env.NODE_ENV
    });
  });
}

// FASTEST FIX - Pure HTML with CDN resources (no swagger-ui-express)
const docsHandler = (req, res) => {
  const { resolveSwaggerServersForRequest } = require("./config/swagger-servers");
  const specForDocs = {
    ...specs,
    servers: resolveSwaggerServersForRequest(req),
  };
  res.setHeader('Content-Type', 'text/html');
  res.send(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>Role-Based Access Control API Documentation</title>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" type="text/css" href="https://unpkg.com/swagger-ui-dist@5.27.1/swagger-ui.css" />
      <style>
        html { box-sizing: border-box; overflow: -moz-scrollbars-vertical; overflow-y: scroll; }
        *, *:before, *:after { box-sizing: inherit; }
        body { margin:0; background: #fafafa; }
        .swagger-ui .topbar { display: none; }
        .swagger-ui { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif; }
        .swagger-ui .scheme-container { background: #fafafa; padding: 15px 0; }
        .swagger-ui .info { margin: 50px 0; }
        .swagger-ui .info .title { font-size: 36px; color: #3b4151; }
        .swagger-ui .opblock .opblock-summary { padding: 15px; }
        .swagger-ui .opblock.opblock-post { border-color: #49cc90; background: rgba(73, 204, 144, 0.1); }
        .swagger-ui .opblock.opblock-get { border-color: #61affe; background: rgba(97, 175, 254, 0.1); }
        .swagger-ui .opblock.opblock-put { border-color: #fca130; background: rgba(252, 161, 48, 0.1); }
        .swagger-ui .opblock.opblock-delete { border-color: #f93e3e; background: rgba(249, 62, 62, 0.1); }
        .swagger-ui .filter-container { display: none !important; }
        .swagger-ui .filter { display: none !important; }
        .swagger-ui .search-properties { display: none !important; }
      </style>
    </head>
    <body>
      <div id="swagger-ui"></div>
      <script src="https://unpkg.com/swagger-ui-dist@5.27.1/swagger-ui-bundle.js"></script>
      <script src="https://unpkg.com/swagger-ui-dist@5.27.1/swagger-ui-standalone-preset.js"></script>
      <script>
        window.onload = function() {
          let ui;
          ui = SwaggerUIBundle({
            spec: ${JSON.stringify(specForDocs)},
            dom_id: '#swagger-ui',
            deepLinking: true,
            presets: [
              SwaggerUIBundle.presets.apis,
              SwaggerUIStandalonePreset
            ],
            plugins: [
              SwaggerUIBundle.plugins.DownloadUrl
            ],
            layout: "StandaloneLayout",
            persistAuthorization: true,
            displayRequestDuration: true,
            filter: false,
            showRequestHeaders: true,
            docExpansion: 'list',
            defaultModelsExpandDepth: 1,
            defaultModelExpandDepth: 1,
            tryItOutEnabled: true,
            supportedSubmitMethods: ['get', 'post', 'put', 'delete', 'patch'],
            validatorUrl: null,
            responseInterceptor: function(response) {
              try {
                var url = (response && response.url) ? String(response.url) : '';
                if (url.indexOf('/auth/login') !== -1 && response.status >= 200 && response.status < 300) {
                  var payload = response.obj;
                  if (!payload && response.text) {
                    payload = JSON.parse(response.text);
                  }
                  if (payload && payload.token && ui && ui.preauthorizeApiKey) {
                    ui.preauthorizeApiKey('bearerAuth', payload.token);
                  }
                }
              } catch (e) { /* ignore parse errors */ }
              return response;
            }
          });
          window.ui = ui;
        };
      </script>
    </body>
    </html>
  `);
};

app.get('/api-docs', docsHandler);
app.get('/docs', docsHandler);

// Bump this string when you deploy — curl /test-api or /health to confirm prod picked up the build.
const DEPLOY_MARKER = "NVCCZ deploy marker — swagger Forecasting + PDF protected modules — 2026-06-15";

// Test endpoint to verify API is working
app.get('/test-api', (req, res) => {
  res.json({
    message: 'API is working',
    customText: DEPLOY_MARKER,
    timestamp: new Date().toISOString(),
    swaggerUrl: '/api-docs'
  });
});

// Health check endpoint
app.get("/health", (req, res) => {
  res.status(200).json({
    status: "OK",
    customText: DEPLOY_MARKER,
    timestamp: new Date().toISOString(),
    environment: envConfig.get("NODE_ENV"),
    database: "connected", // Prisma handles connection status
  })
})

// Database test endpoint
app.get("/test-db", async (req, res) => {
  try {
    await prisma.$connect();
    
    // Try a simple query
    const userCount = await prisma.user.count();
    
    res.status(200).json({
      success: true,
      message: "Database connection successful",
      userCount: userCount,
      timestamp: new Date().toISOString()
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: "Database connection failed",
      error: error.message,
      timestamp: new Date().toISOString()
    });
  }
})

// Cron / automation (no JWT — use route-specific secrets)
app.use("/api/cron", cronRoutes)
app.use("/api/public/reporting", publicReportingTestRoutes)

// Portfolio activity trail (who did what, when) for deal and fund writes, including denied attempts.
app.use("/api", require("./services/portfolio/portfolioAudit").friendlyDbErrorMiddleware)
app.use("/api", require("./services/portfolio/portfolioAudit").portfolioAuditMiddleware)

// Pipeline list cache: any successful write under /api invalidates it so deal lists never lag a change.
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && req.method !== "OPTIONS" && req.method !== "HEAD") {
    res.on("finish", () => {
      if (res.statusCode < 400) {
        try {
          require("./services/ApplicationService").ApplicationService.invalidateLightListCache()
        } catch {
          /* cache only */
        }
        // Tell open Portfolio workspaces the pipeline changed (applicant portal submits, other staff edits).
        try {
          const url = String(req.originalUrl || "")
          if (/^\/api\/(applications|funds|board-reviews?|portfolio|fundraising|capital-calls|distributions|term-sheets)(\/|\?|$)/.test(url)) {
            require("./services/RealtimeSocketService").emitToAll("portfolio:changed", { method: req.method, at: Date.now() })
          }
        } catch {
          /* realtime hint only */
        }
      }
    })
  }
  next()
})

// Auth routes
app.use("/api/auth", authRoutes)

// Role management routes
app.use("/api/roles", roleRoutes)

// Hardcoded Roles (System roles grouped by department)
app.use("/api/hardcoded-roles", hardcodedRoleRoutes)

// User management routes
app.use("/api/users", userRoutes)

// Org departments (id + name for FP&A budget owners, etc.)
app.use("/api/departments", departmentRoutes)

// Audit logs (admin only)
app.use("/api/audit-logs", auditLogRoutes)

// Homepage features routes
app.use("/api/posts", postRoutes)
app.use("/api/newsletters", newsletterRoutes)
app.use("/api/newsletter", newsletterSubscriptionRoutes)
app.use("/api/news-feed", newsFeedRoutes)
app.use("/api/events", eventAccountingRoutes)
app.use("/api/events", eventRoutes)
app.use("/api/homepage", homepageRoutes)
app.use("/api/service-requests", serviceRequestRoutes)
app.use("/api/app-access-requests", appAccessRequestRoutes)
app.use("/api/calendar-entries", calendarEntryRoutes)
app.use("/api/assistant", assistantRoutes)

// Public vendor self-registration (no JWT)
app.use("/api/public", vendorPublicRegistrationRoutes)
app.use("/api/public", publicProcurementRoutes)

// Accounting module routes
// Accounting access: one guard in front of every Accounting and Cashbook router below — staff only, and the permission the
// route's rule names (src/config/accountingAccess.ts). Routers keep their own checks on top.
app.use(["/api/accounting", "/api/cashbook", "/api/vat", "/accounting/api"], accountingAccessGuard)
app.use(["/api/accounting", "/api/cashbook", "/api/vat", "/accounting/api"], accountingEntityScope)
app.use("/api/accounting/access/entities", accountingEntityAccessRoutes)
app.use("/api/accounting/jobs", accountingJobRoutes)
app.use("/api/accounting/me", accountingMeRoutes)
app.use("/api/accounting/audit", accountingAuditRoutes)
app.use("/api/accounting/access", accountingAccessRoutes)
app.use("/api/accounting/integrations", accountingIntegrationsRoutes)
app.use("/api/accounting/overview", accountingOverviewRoutes)
app.use("/api/accounting/payment-runs", paymentRunRoutes)
app.use("/api/accounting/claims", expenseClaimRoutes)
app.use("/api/accounting/receivables", receivablesRoutes)
app.use("/api/accounting/currencies", currencyRoutes)
app.use("/api/accounting/vendors", vendorRoutes)
app.use("/api/accounting/expense-categories", expenseCategoryRoutes)
app.use("/api/accounting/expenses", expenseRoutes)
app.use("/api/accounting/opening-balances", openingBalanceRoutes)
app.use("/api/accounting/journal-entries", journalEntryRoutes)
// QA-only failure injection: mounted only when UAT_FAULTS=1 against a loopback arcus_dev/arcus_uat database (see utils/qaFaults.ts)
if (qaFaultsAvailable()) app.use("/api/qa-faults", qaFaultRoutes)
app.use("/api/accounting/chart-of-accounts", chartOfAccountsRoutes)
app.use("/api/accounting/invoices", invoiceRoutes)
app.use("/api/accounting/settlement-discount-policy", settlementDiscountPolicyRoutes)
app.use("/api/accounting/purchase-invoices", purchaseInvoiceRoutes)
app.use("/api/accounting/payment-requests", purchaseInvoicePaymentRequestRoutes)
app.use("/api/accounting/customers", customerRoutes)
app.use("/api/accounting/income-statement", incomeStatementRoutes)
app.use("/api/accounting/cash-flow", cashFlowRoutes)
app.use("/api/accounting/balance-sheet", balanceSheetRoutes)
app.use("/api/accounting/consolidation", consolidationRoutes)
app.use("/api/accounting/dashboard", accountingDashboardRoutes)
app.use("/api/accounting/short-term-investments", shortTermInvestmentRoutes)
app.use("/api/accounting/v1", accountingPeIntegrationV1Routes)
app.use("/api/accounting/statement-of-equity", statementOfEquityRoutes)
app.use("/api/accounting/control-reconciliation", controlReconciliationRoutes)
app.use("/api/accounting/revenues", revenueRoutes)
app.use("/api/accounting/revenue-sources", revenueSourceRoutes)
app.use("/api/accounting/revenue-categories", revenueCategoryRoutes)
app.use("/api/accounting/bank-reconciliation", bankReconciliationRoutes)
app.use("/api/vat", vatReportRoutes)
app.use("/api/accounting/gl-ledger-detail", glLedgerDetailRoutes)

// Cashbook specific routes (must be BEFORE general /api/cashbook route)
app.use("/api/cashbook/batches", cashbookBatchImportRoutes)
app.use("/api/cashbook/open-items", openItemMatchingRoutes)
app.use("/api/cashbook/transactions", transactionReversalRoutes)
app.use("/api/cashbook/reversals", transactionReversalRoutes)
app.use("/api/cashbook/transfers", cashbookTransferRoutes)
app.use("/api/cashbook/approvals", cashbookApprovalRoutes)

// Enhanced cashbook routes (void, reconcile, etc.)
app.use("/api/cashbook", cashbookRoutesEnhanced)

// General cashbook routes (must be AFTER specific routes)
app.use("/api/cashbook", cashbookRoutes)
// Import new cashbook routes
import contraEntryRoutes from "./routes/contraEntryRoutes"
import batchImportExportRoutes from "./routes/batchImportExportRoutes"
import periodLockoutRoutes from "./routes/periodLockoutRoutes"
import recurringJournalRoutes from "./routes/recurringJournalRoutes"
import projectRoutes from "./routes/projectRoutes"
import timesheetRoutes from "./routes/timesheetRoutes"
import accountingDocumentRoutes from "./routes/accountingDocumentRoutes"

// Register new cashbook routes (must be BEFORE general /api/cashbook route)
app.use("/api/cashbook/contra", contraEntryRoutes)
app.use("/api/cashbook/entry-types", entryTypeRoutes)
app.use("/api/cashbook/periods", periodLockoutRoutes)
app.use("/api/accounting/trial-balance", trialBalanceRoutes)
app.use("/api/accounting/fiscal-calendar", fiscalCalendarRoutes)
app.use("/api/accounting/close-tasks", accountingCloseTaskRoutes)
app.use("/api/accounting/recurring-journal-templates", recurringJournalRoutes)
app.use("/api/accounting/projects", projectRoutes)
app.use("/api/accounting/timesheets", timesheetRoutes)
app.use("/api/accounting/documents", accountingDocumentRoutes)
app.use("/accounting/api", accountingApiRoutes)

// Mini-KYC routes
app.use("/api/mini-kyc", miniKycRoutes)

// Company Profile routes
app.use("/api/company-profile", companyProfileRoutes)

// Portfolio Company routes
app.use("/api/portfolio-companies", portfolioCompanyRoutes)

// Application routes
app.use("/api/applications", applicationRoutes)

// Applicant Portal routes
app.use("/api/applicant", applicantPortalRoutes)

// Board Review routes
app.use("/api/board-reviews", boardReviewRoutes)
app.use("/api/term-sheets", termSheetRoutes)
app.use("/api/portfolio-team-templates", portfolioTeamTemplateRoutes)

// Investment Implementation routes
app.use("/api/investment-implementations", investmentImplementationRoutes)
// Listed equity market terminal — literal paths before PE parametric routes
app.use("/api/investment-ops", investmentOpsRoutes)
app.use("/api/investments/market-data", listedEquityMarketDataRoutes)
app.use("/api/investments/portfolio", listedEquityPortfolioRoutes)
app.use("/api/investments/trades", listedEquityTradeRoutes)
// Portfolio monitoring: investments/{id}/valuations & exit (spec §2.4)
app.use("/api/investments", investmentMonitoringRoutes)

// Fund Management routes
app.use("/api/funds", portfolioFeeBillingRoutes)
app.use("/api/funds", fundRoutes)

// LP Fees & Distributions (fee policy, management fees, distributions). Mounted on the same prefix
// since paths are scoped under `/:fundId/...`; siblings to Capital Calls inside fundRoutes.
app.use("/api/funds", lpFeesAndDistributionsRoutes)

// Client Management routes
app.use("/api/clients", clientRoutes)

// Target management routes
app.use("/api/targets", targetRoutes)

// Target tracking routes
app.use("/api/target-tracking", targetTrackingRoutes)

// Audit logs
app.use("/api/audit-logs", auditRoutes)
// System audit log (activity log: login, record creation, report export with user and IP)
app.use("/api/system-audit-log", systemAuditLogRoutes)

// Performance Management routes
// Shared task/KPI activity APIs also back Performance; close these paths before
// the routers so every endpoint is protected, including direct API requests.
app.use(["/api/performance", "/api/performance-reviews", "/api/tasks", "/api/activities", "/api/kpis", "/api/activity-logs"], auditPerformanceDenials, authenticate, denyMarketingOfficerFromPerformance)
app.use("/api/performance/goals", performanceGoalRoutes)
app.use("/api/performance/fpa-integration", performanceFpaIntegrationRoutes)
app.use("/api/performance/etl", performanceETLRoutes)
app.use("/api/performance/dashboard", performanceDashboardRoutes)
app.use("/api/performance/workflow", performanceWorkflowRoutes)
app.use("/api/tasks", taskRoutes)
app.use("/api/activities", activityRoutes)
app.use("/api/kpis", kpiRoutes)
app.use("/api/performance/kpis", hardcodedKPIRoutes)
app.use("/api/performance/kpis", performanceKpiCatalogRoutes)
app.use("/api/performance/scorecard-pillars", scorecardPillarRoutes)
app.use("/api/activity-logs", activityLogRoutes)
app.use("/api/performance/rollup", rollupCalculationRoutes)
app.use("/api/performance/scorecards", performanceScorecardRoutes)
app.use("/api/performance/analytics", performanceAnalyticsRoutes)
app.use("/api/performance/config", performanceConfigRoutes)
app.use("/api/performance/integration", performanceIntegrationRoutes)
app.use("/api/performance/bsc-entry", performanceBscEntryRoutes)
app.use("/api/performance/bsc-workflow", bscWorkflowRoutes)
app.use("/api/performance/contracts", performanceContractRoutes)
app.use("/api/performance/corrective-actions", performanceCorrectiveActionRoutes)
app.use("/api/performance/settings", performanceSettingsRoutes)
app.use("/api/performance/alerts", performanceAlertRoutes)
app.use("/api/performance/documents", performanceDocumentRoutes)
app.use("/api/performance/scorecard-entries", performanceScorecardEntryRoutes)
app.use("/api/performance/org", performanceOrgRoutes)
app.use("/api/performance/risks", performanceRiskRoutes)
app.use("/api/performance/kpi-registry", performanceKpiRegistryRoutes)
app.use("/api/performance/kpi-evaluation", performanceKpiEvaluationRoutes)
app.use("/api/performance/pillar-governance", performancePillarGovernanceRoutes)
app.use("/api/performance/projects", performanceProjectRoutes)
app.use("/api/performance/task-control", performanceTaskControlRoutes)
app.use("/api/performance/access", performanceAccessRoutes)
app.use("/api/performance/reports", performanceReportRoutes)
app.use("/api/performance/strategy-hub", performanceStrategyHubRoutes)
app.use("/api/performance/imports", performanceImportRoutes)
app.use("/api/performance/go-live", performanceGoLiveRoutes)
app.use("/api/performance/calibration", performanceCalibrationRoutes)
app.use("/api/performance/command-centre", performanceCommandCentreRoutes)
app.use("/api/performance/executive-overview", performanceExecutiveOverviewRoutes)
app.use("/api/performance/assurance", performanceAssuranceRoutes)
app.use("/api/performance/bsc-dashboard", performanceBscDashboardRoutes)

// CEO Dashboard routes
app.use("/api/ceo-dashboard", ceoDashboardRoutes)

// Stakeholder Management routes
app.use("/api/stakeholders", stakeholderRoutes)

// Performance Review routes
app.use("/api/performance-reviews", performanceReviewRoutes)

// Automated Reporting routes
app.use("/api/automated-reporting", automatedReportingRoutes)

// Deal Management routes
// app.use("/api/deal-sourcing", dealSourcingRoutes)

// Research Report routes
app.use("/api/research-reports", researchReportRoutes)

// Risk Assessment routes
app.use("/api/risk-assessments", riskAssessmentRoutes)

// Budget Management routes
app.use("/api/budget-management", budgetManagementRoutes)

// Portfolio Valuation routes
app.use("/api/portfolio-valuations", portfolioValuationRoutes)
app.use("/api/portfolio/dashboard", portfolioDashboardRoutes)

// Exit Interview routes
app.use("/api/exit-interviews", exitInterviewRoutes)

app.use("/api/performance/goal-tracking", enhancedGoalTrackingRoutes)
app.use("/api/performance/enhanced-etl", enhancedETLRoutes)
app.use("/api/performance/review-cycles", performanceReviewCycleRoutes)
app.use("/api/performance/breakdown", performanceBreakdownRoutes)
app.use("/api/performance/individual-goals", individualGoalToTaskRoutes)

// Payroll Management routes
app.use("/api/payroll", require("./middleware/payrollDbUnavailable").payrollDbUnavailableResponse)
app.use("/api/payroll", payrollRoutes)
app.use("/api/payroll/compliance", payrollComplianceRoutes)
app.use("/api/payroll/dashboard", payrollDashboardRoutes)
app.use("/api/payroll", require("./middleware/payrollDbUnavailable").payrollDbUnavailableErrorHandler)

// Fund Performance Reporting
app.use("/api/fund-reporting", fundReportingRoutes)
app.use("/api/portfolio-documents-vault", portfolioDocumentsVaultRoutes)
app.use("/api/portfolio-lp-management", portfolioLpManagementRoutes)
app.use("/api/portfolio/e-signatures", portfolioESignatureRoutes)
app.use("/api/portfolio", portfolioStageARoutes)
app.use("/api/portfolio", require("./routes/portfolioStageC2Routes").default)
app.use("/api/portfolio", require("./routes/portfolioStageC4Routes").default)
app.use("/api/portfolio", require("./routes/portfolioStageC5Routes").default)
app.use("/api/portfolio", require("./routes/portfolioStageC7Routes").default)
app.use("/api/portfolio", require("./routes/portfolioStageC8Routes").default)
app.use("/api/portfolio-companies", require("./routes/portfolioStageC7Routes").valuationGuardRouter)
app.use("/api/deals", require("./routes/portfolioStageC5Routes").dealsRouter)
app.use("/api/reports-vault", reportsVaultRoutes)
app.use("/api/portfolio-mailer-lists", portfolioMailerListsRoutes)
app.use("/api/cron/fund-reporting", fundReportingCronRoutes)

// LP Portal
app.use("/api/lp-portal", lpPortalRoutes)
app.use("/api/cron/lp-portal", lpPortalCronRoutes)

// Investment Memo Editing
app.use("/api/investment-memos", investmentMemoRoutes)
app.use("/api/cap-table", capTableRoutes)
app.use("/api/fundraising", fundraisingRoutes)
app.use("/api/public/fundraising-kyc", fundraisingKycPublicRoutes)
app.use("/api/investors", investorRoutes)
app.use("/api/quarterly-statements", quarterlyStatementRoutes)
app.use("/api/deal-execution-packs", dealExecutionPackRoutes)
app.use("/api/tax-return-packs", taxReturnPackRoutes)

// Street Exchange Rate Display
app.use("/api/exchange-rate-display", exchangeRateDisplayRoutes)
app.use("/api/cron/exchange-rate-display", exchangeRateDisplayCronRoutes)

// Procurement Management routes — specific sub-routers BEFORE generic /procurement (which applies authenticate globally)
app.use("/api/procurement/document-attachments", vendorDocumentAttachmentRoutes)
app.use("/api/procurement/suite06", procurementSuite06Routes)
app.use("/api/procurement", procurementRoutes)

// Forecast entities (Tax Return Pack + FP&A dimension)
app.use("/api/forecast-entities", forecastEntityRoutes)
app.use("/api/v1/forecast-entities", forecastEntityRoutes)

// FP&A Planning, Budgeting, Forecasting
app.use("/api/v1/fpa", fpaRoutes)

// Vendor Quotation routes (some are public/unauthenticated)
app.use("/api/vendor-quotations", vendorQuotationRoutes)

// Approval Workflow routes
app.use("/api/approval-workflows", approvalWorkflowRoutes)

// Procurement Approval Configuration routes
app.use("/api/procurement-approval-configs", procurementApprovalConfigRoutes)

// Approval Action routes
app.use("/api/approvals", approvalRoutes)

// Inventory Management routes
app.use("/api/accounting/inventory", inventoryRoutes)

// Asset Management routes
app.use("/api/accounting/assets", assetRoutes)

// Credit Note routes
app.use("/api/accounting/credit-notes", creditNoteRoutes)
app.use("/api/accounting/supplier-credit-notes", supplierCreditNoteRoutes)

// Statement of Accounts routes
app.use("/api/accounting/statements", statementRoutes)

// Multi-Currency routes
app.use("/api/accounting/multi-currency", multiCurrencyRoutes)
app.use("/api/accounting/vat-rates", vatRateRoutes)



app.use(errorMiddleware)

const startServer = async (): Promise<void> => {
  try {
    // Add retry mechanism for database connection
    let retries = 3;
    let connected = false;
    
    while (retries > 0 && !connected) {
      try {
        connected = await checkDatabaseConnection();
        
        if (connected) {
          logger.info("✅ Connected to MySQL database successfully");
          break;
        }
      } catch (error: any) {
        retries--;
        logger.warn(`Database connection attempt failed, ${retries} retries left`, { error: error.message });
        
        if (retries > 0) {
          await new Promise(resolve => setTimeout(resolve, 2000)); // Wait 2 seconds before retry
        }
      }
    }
    
    if (!connected) {
      throw new Error("Failed to connect to database after 3 attempts");
    }

    initSocketServer(httpServer)
    // All server-startup schedulers, including delayed first runs, pass through the local opt-out gate.
    startBackgroundJobs()

    httpServer.listen(port, '0.0.0.0', () => {
      logger.info(`🚀 Server running on port ${port}`, {
        environment: envConfig.get("NODE_ENV"),
        port: port,
      })
      logger.info(`📚 API Documentation available at http://localhost:${port}/api-docs`)
      logger.info(`🌐 Server accessible at http://31.220.82.129:${port}`)
    })
  } catch (error: any) {
    logger.error("Failed to start server", { error: error.message })
    process.exit(1)
  }
}

const gracefulShutdown = async (signal: string): Promise<void> => {
  logger.info(`Received ${signal}. Shutting down gracefully...`)

  try {
    stopStreetRateAutoRefresh()
    await prisma.$disconnect()
    logger.info("Server shut down successfully")
    process.exit(0)
  } catch (error: any) {
    logger.error("Error during shutdown", { error: error.message })
    process.exit(1)
  }
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"))
process.on("SIGINT", () => gracefulShutdown("SIGINT"))

// Importing the Express app in tests should not bind a real network port. Integration
// suites use Supertest directly, while the dev/start scripts run with NODE_ENV!=test.
if (process.env.NODE_ENV !== "test") {
  startServer()
}

export default app
