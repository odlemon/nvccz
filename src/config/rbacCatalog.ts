/**
 * Single staff RBAC catalogue.
 *
 * These keys are deliberately stable API contracts: UI labels may change, but
 * stored grants and backend guards must continue to use the same key.
 */
export type RbacAction = "view" | "create" | "edit" | "approve" | "export" | "manage" | "delete";
export type RbacResource = {
  module: string;
  resource: string;
  label: string;
  actions: RbacAction[];
};

const actions = (module: string, resource: string, label: string, available: RbacAction[]): RbacResource => ({ module, resource, label, actions: available });

export const STAFF_RBAC_CATALOG: RbacResource[] = [
  actions("home", "home", "Home", ["view"]),
  actions("portfolio", "dashboard", "Dashboard", ["view"]),
  actions("portfolio", "funds", "Funds", ["view", "create", "edit", "export"]),
  actions("portfolio", "cash_accounts", "Client / Fund Accounts", ["view", "create", "edit", "export"]),
  actions("portfolio", "cash_ledger", "Cash Ledger", ["view", "create", "edit", "export"]),
  actions("portfolio", "reservations", "Reservations", ["view", "create", "edit", "approve"]),
  actions("portfolio", "statement_imports", "Statement Imports", ["view", "create", "manage"]),
  actions("portfolio", "reconciliations", "Reconciliations", ["view", "create", "edit", "approve", "export"]),
  actions("portfolio", "exceptions", "Exceptions", ["view", "edit", "approve"]),
  actions("portfolio", "period_close", "Period Close and GL", ["view", "manage", "approve"]),
  actions("portfolio", "documents", "Document Vault", ["view", "create", "edit", "export", "manage"]),
  actions("portfolio", "settings", "Settings and Roles", ["view", "manage"]),
  actions("performance", "dashboard", "Command Centre", ["view"]),
  actions("performance", "strategy", "Strategy and Configuration", ["view", "create", "edit", "manage"]),
  actions("performance", "goals", "Goals and Projects", ["view", "create", "edit", "approve"]),
  actions("performance", "kpi", "KPI Registry", ["view", "create", "edit", "approve", "export"]),
  actions("performance", "scorecards", "Scorecards", ["view", "create", "edit", "approve", "export"]),
  actions("performance", "contracts", "Performance Contracts", ["view", "create", "edit", "approve", "export", "manage"]),
  actions("performance", "reviews", "Performance Reviews", ["view", "create", "edit", "approve", "export"]),
  actions("performance", "documents", "Document Vault", ["view", "create", "edit", "export", "manage"]),
  actions("performance", "analytics", "Analytics and Reports", ["view", "export"]),
  actions("performance", "access", "Roles and Access", ["view", "manage"]),
  actions("procurement", "dashboard", "Dashboard", ["view"]),
  actions("procurement", "plans", "Annual Procurement Plans", ["view", "create", "edit", "approve", "export"]),
  actions("procurement", "requisitions", "Purchase Requisitions", ["view", "create", "edit", "approve", "export"]),
  actions("procurement", "vendors", "Vendor Registry", ["view", "create", "edit", "approve", "export"]),
  actions("procurement", "tenders", "Tenders and RFx", ["view", "create", "edit", "approve", "export"]),
  actions("procurement", "documents", "Document Vault", ["view", "create", "edit", "export", "manage"]),
  actions("procurement", "reports", "Reports Vault", ["view", "export"]),
  actions("procurement", "settings", "Configuration and Roles", ["view", "manage"]),
  actions("accounting", "dashboard", "Dashboard", ["view"]),
  actions("accounting", "chart_of_accounts", "Chart of Accounts", ["view", "create", "edit", "export"]),
  actions("accounting", "journals", "Journal Entries", ["view", "create", "approve", "export"]),
  actions("accounting", "ledger", "General Ledger", ["view", "export"]),
  actions("accounting", "cashbook", "Cashbook", ["view", "create", "edit", "approve", "export"]),
  actions("accounting", "payables", "Payables and Payments", ["view", "create", "edit", "approve", "export"]),
  actions("accounting", "vault", "Document Vault", ["view", "create", "edit", "export", "manage"]),
  actions("accounting", "access", "Roles and Access", ["view", "manage"]),
  actions("payroll", "dashboard", "Dashboard", ["view"]),
  actions("payroll", "employees", "Employee Records", ["view", "create", "edit", "export"]),
  actions("payroll", "runs", "Payroll Runs", ["view", "create", "edit", "approve", "export"]),
  actions("payroll", "documents", "Document Vault", ["view", "create", "edit", "export", "manage"]),
  actions("payroll", "access", "Roles and Access", ["view", "manage"]),
  // FP&A uses the `forecasting` module id in the staff UI and `fpa-*` page ids.
  // Keep the page-view catalogue here so live RBAC can expose and gate the same
  // routes as the older role-code policy without granting additional actions.
  actions("forecasting", "fpa_home", "FP&A Home", ["view"]),
  actions("forecasting", "fpa_models", "Model Planning", ["view"]),
  actions("forecasting", "fpa_model_builder", "Model Builder", ["view"]),
  actions("forecasting", "fpa_worksheet", "Worksheet", ["view"]),
  actions("forecasting", "fpa_scenarios", "Scenarios", ["view"]),
  actions("forecasting", "fpa_budget", "Budgeting", ["view"]),
  actions("forecasting", "fpa_rolling", "Forecasts", ["view"]),
  actions("forecasting", "fpa_drivers", "Assumptions", ["view"]),
  actions("forecasting", "fpa_workforce", "Workforce", ["view"]),
  actions("forecasting", "fpa_revenue", "Revenue", ["view"]),
  actions("forecasting", "fpa_expenses", "Expenses", ["view"]),
  actions("forecasting", "fpa_cashflow", "Cash Flow", ["view"]),
  actions("forecasting", "fpa_variance", "Variance", ["view"]),
  actions("forecasting", "fpa_reports", "Reports", ["view"]),
  actions("forecasting", "fpa_workflow", "Workflow", ["view"]),
  actions("forecasting", "fpa_audit_logs", "Audit Logs", ["view"]),
  actions("forecasting", "fpa_settings", "Settings", ["view"]),
];

export const rbacKey = (module: string, resource: string, action: RbacAction) => `${module}.${resource}.${action}`;
export const moduleAccessKey = (module: string) => `${module}.access.view`;

export const STAFF_MODULE_ALIASES: Record<string, string> = {
  "home-v3": "home",
  "portfolio-v11": "portfolio",
  "performance-v22": "performance",
  "procurement-v23": "procurement",
  "accounting-v52": "accounting",
  "payroll-v6": "payroll",
};
