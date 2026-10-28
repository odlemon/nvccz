export const PORTFOLIO_CATALOGUE_VERSION = "portfolio-1";
export const PORTFOLIO_ACTIONS = ["view", "create", "edit", "approve", "export", "manage", "delete"] as const;
export type PortfolioAction = typeof PORTFOLIO_ACTIONS[number];

export const PORTFOLIO_RESOURCES = [
  ["dashboard", "Dashboard"], ["deals", "Deal Flow"], ["funds", "Funds"], ["capital_calls", "Capital Calls"],
  ["distributions", "Distributions"], ["companies", "Portfolio Companies"], ["cash_accounts", "Cash Accounts"],
  ["cash_overview", "Cash Overview"], ["cash_ledger", "Cash Ledger"], ["reservations", "Reservations"],
  ["statement_imports", "Statement Imports"], ["reconciliations", "Reconciliations"], ["exceptions", "Exceptions"],
  ["period_close", "Period Close & GL"], ["e_signatures", "E-Signatures"], ["documents_vault", "Documents Vault"],
  ["reports_vault", "Reports Vault"], ["reporting_schedules", "Reporting Schedules"], ["fund_performance", "Fund Performance"],
  ["lp_management", "LP Management"], ["mailer_lists", "Mailer Lists"], ["settings", "Settings & Integrations"],
] as const;

export const PORTFOLIO_PERMISSION_KEYS = PORTFOLIO_RESOURCES.flatMap(([resource]) =>
  PORTFOLIO_ACTIONS.map((action) => `portfolio.${resource}.${action}`),
);

export const portfolioCatalogue = () => ({
  version: PORTFOLIO_CATALOGUE_VERSION,
  actions: PORTFOLIO_ACTIONS,
  resources: PORTFOLIO_RESOURCES.map(([key, label]) => ({ key, label, permissions: PORTFOLIO_ACTIONS.map((action) => `portfolio.${key}.${action}`) })),
});
