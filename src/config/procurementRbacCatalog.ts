export const PROCUREMENT_RBAC_VERSION = "procurement-1";

export const PROCUREMENT_RBAC_ACTIONS = [
  "view", "create", "edit", "submit", "approve", "reject", "return", "cancel",
  "reopen", "export", "upload", "download", "administer", "view_sensitive_financial",
  "manage", "delete", "open",
] as const;

export type ProcurementRbacAction = typeof PROCUREMENT_RBAC_ACTIONS[number];

/** Resources mirror the Procurement navigation and the actual staff API domains. */
export const PROCUREMENT_RBAC_RESOURCES = [
  ["dashboard", "Command Centre"],
  ["executive_dashboard", "Executive Dashboard"],
  ["requisitions", "Purchase Requisitions"],
  ["approvals", "Approval Centre"],
  ["plans", "Annual Procurement Plan"],
  ["rfq", "Tenders & RFx"],
  ["quotations", "Quotations & Comparison"],
  ["bids", "Sealed Bid Opening"],
  ["evaluation", "Bid Evaluation"],
  ["awards", "Awards"],
  ["contracts", "Contracts"],
  ["vendors", "Vendor Registry & Registration"],
  ["vendor_banks", "Vendor Banking Details"],
  ["orders", "Purchase Orders"],
  ["receiving", "Receiving & Inspection"],
  ["invoices", "Invoices & 3-Way Match"],
  ["intake", "Invoice Intake & AI Capture"],
  ["reports", "Reports Vault"],
  ["audit", "Audit & Compliance"],
  ["documents", "Document Vault"],
  ["settings", "Procurement Settings"],
  ["access", "Roles & Access Management"],
] as const;

export const PROCUREMENT_PERMISSION_KEYS = PROCUREMENT_RBAC_RESOURCES.flatMap(([resource]) =>
  PROCUREMENT_RBAC_ACTIONS.map((action) => `procurement.${resource}.${action}`),
);

export const procurementCatalogue = () => ({
  version: PROCUREMENT_RBAC_VERSION,
  actions: PROCUREMENT_RBAC_ACTIONS,
  resources: PROCUREMENT_RBAC_RESOURCES.map(([key, label]) => ({
    key,
    label,
    permissions: PROCUREMENT_RBAC_ACTIONS.map((action) => `procurement.${key}.${action}`),
  })),
});

const grant = (...keys: string[]) => {
  const result: Record<string, boolean> = Object.fromEntries(PROCUREMENT_PERMISSION_KEYS.map((key) => [key, false]));
  for (const key of keys) result[key.startsWith("procurement.") ? key : `procurement.${key}`] = true;
  return result;
};

export const PROCUREMENT_SRD_ROLE_DEFAULTS = [
  { name: "System Administrator", description: "System configuration, accounts, permissions and technical administration.", permissions: grant("settings.administer", "access.administer") },
  { name: "Procurement Administrator", description: "Procurement configuration, categories, vendors and workflow administration.", permissions: grant("settings.administer", "vendors.manage", "vendors.approve", "plans.manage", "rfq.manage", "contracts.manage", "documents.manage", "reports.view", "audit.view") },
  { name: "Requestor", description: "Creates and monitors requisitions.", permissions: grant("dashboard.view", "requisitions.view", "requisitions.create", "requisitions.edit", "requisitions.submit", "requisitions.cancel") },
  { name: "Line Manager", description: "Reviews and approves subordinate requisitions.", permissions: grant("dashboard.view", "requisitions.view", "approvals.view", "approvals.approve", "requisitions.approve", "requisitions.reject", "requisitions.return") },
  { name: "Budget Owner", description: "Reviews budget-related requests.", permissions: grant("dashboard.view", "requisitions.view", "plans.view", "plans.approve", "approvals.view", "approvals.approve") },
  { name: "Procurement Officer", description: "Manages sourcing events, RFQs and procurement processes.", permissions: grant("dashboard.view", "requisitions.view", "plans.view", "plans.create", "plans.edit", "rfq.view", "rfq.create", "rfq.edit", "rfq.manage", "quotations.view", "quotations.manage", "quotations.create", "bids.open", "evaluation.view", "evaluation.create", "evaluation.edit", "awards.view", "contracts.view", "contracts.create", "contracts.edit", "vendors.view", "vendors.manage", "orders.view", "orders.create", "orders.edit", "orders.manage", "receiving.view", "receiving.create", "receiving.manage", "invoices.view", "documents.view", "documents.upload", "reports.view") },
  { name: "Procurement Manager", description: "Supervises procurement activity and approvals.", permissions: grant("dashboard.view", "executive_dashboard.view", "requisitions.view", "approvals.view", "approvals.approve", "plans.view", "plans.manage", "plans.approve", "rfq.view", "rfq.manage", "rfq.approve", "quotations.view", "quotations.manage", "quotations.create", "bids.open", "evaluation.view", "evaluation.manage", "awards.view", "awards.approve", "contracts.view", "contracts.manage", "vendors.view", "vendors.manage", "vendors.approve", "orders.view", "orders.manage", "receiving.view", "receiving.manage", "receiving.approve", "invoices.view", "documents.view", "documents.manage", "reports.view", "reports.export", "audit.view") },
  { name: "Evaluation Committee Member", description: "Reviews and scores supplier submissions.", permissions: grant("rfq.view", "quotations.view", "evaluation.view", "evaluation.create", "evaluation.edit", "documents.view") },
  { name: "Finance User", description: "Reviews financial information, coding and invoice-related information.", permissions: grant("dashboard.view", "orders.view", "receiving.view", "invoices.view", "invoices.view_sensitive_financial", "intake.view", "intake.manage", "vendors.view", "vendor_banks.view", "documents.view", "reports.view") },
  { name: "Finance Approver", description: "Approves relevant financial stages.", permissions: grant("dashboard.view", "approvals.view", "approvals.approve", "invoices.view", "invoices.view_sensitive_financial", "invoices.approve", "invoices.reject", "invoices.export", "plans.view", "plans.approve", "vendor_banks.view", "reports.view", "reports.export") },
  { name: "Executive Approver", description: "Approves items within delegated limits.", permissions: grant("dashboard.view", "executive_dashboard.view", "approvals.view", "approvals.approve", "plans.view", "plans.approve", "rfq.view", "awards.view", "awards.approve", "contracts.view", "orders.view", "reports.view", "reports.export") },
  { name: "Project Sponsor", description: "Executive oversight and reporting.", permissions: grant("dashboard.view", "executive_dashboard.view", "reports.view", "reports.export", "plans.view", "requisitions.view") },
  { name: "Auditor", description: "Read-only access to transactions, documents and audit histories.", permissions: grant("dashboard.view", "requisitions.view", "approvals.view", "plans.view", "rfq.view", "quotations.view", "evaluation.view", "awards.view", "contracts.view", "vendors.view", "orders.view", "receiving.view", "invoices.view", "invoices.view_sensitive_financial", "reports.view", "reports.export", "audit.view", "documents.view") },
  { name: "Compliance/Risk User", description: "Reviews supplier and procurement compliance information.", permissions: grant("dashboard.view", "vendors.view", "vendors.approve", "rfq.view", "quotations.view", "evaluation.view", "contracts.view", "orders.view", "receiving.view", "invoices.view", "audit.view", "documents.view", "reports.view") },
  { name: "Reporting User", description: "Accesses approved reports and dashboards.", permissions: grant("dashboard.view", "executive_dashboard.view", "reports.view", "reports.export") },
  { name: "Technical Support", description: "Technical administration with restricted business-data permissions.", permissions: grant("settings.view", "settings.administer", "access.view") },
  // These additional internal names appear in the older Arcus Procurement SRD.
  { name: "Finance Assistant", description: "Finance preparer: raises requisitions and captures invoices (manual and AI capture), saves drafts and submits them. Can accept an approved invoice for Finance and record its payment (invoices.manage); cannot approve, administer vendors or change settings.", permissions: grant("dashboard.view", "requisitions.create", "requisitions.edit", "requisitions.submit", "requisitions.cancel", "plans.view", "invoices.view", "invoices.create", "invoices.edit", "invoices.submit", "invoices.upload", "invoices.download", "invoices.manage", "intake.view", "intake.manage", "documents.view", "documents.upload", "vendors.view", "vendor_banks.view", "orders.view", "receiving.view") },
  { name: "Accounts Clerk", description: "Invoice OCR and invoice review duties named in the older Procurement SRD.", permissions: grant("dashboard.view", "invoices.view", "invoices.edit", "intake.view", "intake.manage", "documents.view", "vendors.view", "orders.view", "receiving.view") },
  { name: "Department Manager", description: "Reviews and approves team requisitions in the older Procurement SRD.", permissions: grant("dashboard.view", "requisitions.view", "approvals.view", "approvals.approve", "requisitions.approve", "requisitions.reject", "requisitions.return", "reports.view") },
  { name: "Finance Manager", description: "Reviews outstanding purchase orders, invoices and committed spend in the older Procurement SRD.", permissions: grant("dashboard.view", "executive_dashboard.view", "requisitions.view", "orders.view", "receiving.view", "invoices.view", "invoices.view_sensitive_financial", "invoices.approve", "invoices.reject", "invoices.manage", "approvals.view", "approvals.approve", "awards.view", "awards.approve", "reports.view", "reports.export", "audit.view") },
] as const;

/** Map the existing route guard names to this module's isolated permission catalogue. */
export const PROCUREMENT_LEGACY_PERMISSION_MAP: Record<string, string[]> = {
  "procurement.dashboard.view": ["procurement.dashboard.view"],
  "procurement.dashboard.executive": ["procurement.executive_dashboard.view"],
  "procurement.requisitions.view": ["procurement.requisitions.view"],
  "procurement.rfq.view": ["procurement.rfq.view"],
  "procurement.rfq.manage": ["procurement.rfq.manage"],
  "procurement.rfq.award": ["procurement.rfq.approve", "procurement.awards.approve"],
  "procurement.quotations.view": ["procurement.quotations.view"],
  "procurement.quotations.manage": ["procurement.quotations.manage"],
  "procurement.quotations.capture": ["procurement.quotations.create", "procurement.quotations.manage"],
  "procurement.bids.open": ["procurement.bids.open"],
  "procurement.orders.view": ["procurement.orders.view"],
  "procurement.orders.manage": ["procurement.orders.manage"],
  "procurement.orders.send": ["procurement.orders.submit", "procurement.orders.manage"],
  "procurement.receiving.view": ["procurement.receiving.view"],
  "procurement.receiving.manage": ["procurement.receiving.manage"],
  "procurement.receiving.approve": ["procurement.receiving.approve"],
  "procurement.invoices.view": ["procurement.invoices.view"],
  "procurement.invoices.approve": ["procurement.invoices.approve"],
  "procurement.invoices.pay": ["procurement.invoices.manage"],
  "procurement.invoices.override_match": ["procurement.invoices.manage"],
  "procurement.ai.use": ["procurement.intake.manage"],
  "procurement.vendors.view": ["procurement.vendors.view"],
  "procurement.vendors.manage": ["procurement.vendors.manage"],
  "procurement.vendors.approve": ["procurement.vendors.approve"],
  "procurement.vendors.banks.view": ["procurement.vendor_banks.view"],
  "procurement.vendors.banks.manage": ["procurement.vendor_banks.manage"],
  "procurement.intake.view": ["procurement.intake.view"],
  "procurement.intake.manage": ["procurement.intake.manage"],
  "procurement.audit.view": ["procurement.audit.view"],
  "procurement.plans.view": ["procurement.plans.view"],
  "procurement.plans.manage": ["procurement.plans.manage"],
  "procurement.plans.approve": ["procurement.plans.approve"],
  "procurement.contracts.view": ["procurement.contracts.view"],
  "procurement.contracts.manage": ["procurement.contracts.manage"],
  "procurement.documents.view": ["procurement.documents.view"],
  "procurement.documents.manage": ["procurement.documents.manage"],
  "procurement.reports.view": ["procurement.reports.view"],
  "procurement.reports.export": ["procurement.reports.export"],
};
