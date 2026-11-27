import { isRequesterScoped } from "../utils/procurementRequesterScope";
import { ProcurementRbacService } from "../services/ProcurementRbacService";

type Requirement = { any: string[] } | { all: string[] } | { selfService: true };
const p = (resource: string, action: string) => `procurement.${resource}.${action}`;
const requirement = (resource: string, action: string): Requirement => ({ any: [p(resource, action), p(resource, "manage")] });

/** Fail-closed mapping for every authenticated staff Procurement API below /api/procurement. */
export function procurementRouteRequirement(method: string, rawPath: string): Requirement | null {
  const verb = method.toUpperCase();
  const path = rawPath.replace(/\/+$/, "") || "/";
  const read = verb === "GET" || verb === "HEAD" || verb === "OPTIONS";

  if (path === "/me/access") return { selfService: true };
  if (path === "/requisitions" && verb === "POST") return { selfService: true };
  // This POST only batches read context. Flow.context filters every id through
  // its requester/approval-route/visibility check before returning any details.
  if (path === "/requisitions/context" && verb === "POST") return { selfService: true };
  // Names only (no other vendor data) of vendors suggested on requisitions the caller's screens already list.
  if (path === "/requisitions/vendor-names" && verb === "POST") return { selfService: true };
  if (path === "/requisitions/my" && read) return { selfService: true };
  if (["/requisition-options", "/requisition-projects", "/requisitions/line-suggestions", "/statuses"].includes(path) && read) return { selfService: true };
  if (path === "/requisitions/pending-approval" && read) return requirement("approvals", "view");
  if (/^\/requisitions\/[^/]+$/.test(path) && verb === "PUT") return { selfService: true };

  if (/^\/requisitions\/[^/]+\/(approve|reject|return|delegate)$/.test(path)) return requirement("approvals", "approve");
  if (/^\/requisitions\/[^/]+\/(submit|cancel|close|reopen)$/.test(path)) {
    const suffix = path.split("/").pop() || "";
    const actions: Record<string, string> = { submit: "submit", cancel: "cancel", close: "edit", reopen: "reopen" };
    return requirement("requisitions", actions[suffix] || "edit");
  }
  if (/^\/requisitions\/[^/]+\/(comments|attachments)(\/[^/]+)?$/.test(path)) return read ? requirement("requisitions", "view") : requirement("requisitions", "edit");
  if (/^\/requisitions\/[^/]+\/(decisions|position|delegate-candidates)$/.test(path)) return requirement("approvals", "view");
  if (path.startsWith("/requisitions/")) return requirement("requisitions", read ? "view" : "edit");
  if (path === "/requisitions") return requirement("requisitions", "view");
  // A requester sees the budget lines their form checks against; only planners change them.
  if (path === "/budgets" && read) return { any: [p("plans", "view"), p("requisitions", "view")] };
  if (/^\/(requisition-projects|requisition-options|requisition-policy|budgets)$/.test(path)) return requirement(path === "/budgets" ? "plans" : "requisitions", read ? "view" : "manage");
  if (path.startsWith("/budgets/")) return requirement("plans", read ? "view" : "manage");
  if (path === "/requisitions/context" || path === "/requisition-policy") return requirement("requisitions", read ? "view" : "manage");
  if (/^\/requisitions\/investee/.test(path)) return requirement("requisitions", "view");
  if (path === "/evaluation-declaration-options") return requirement("evaluation", read ? "view" : "manage");
  if (/^\/evaluation-declaration-options\//.test(path)) return requirement("evaluation", read ? "view" : "manage");

  if (path.startsWith("/rfqs/") && /\/evaluation(?:\/|$)/.test(path)) {
    if (/\/recommendation\/decide$/.test(path)) return requirement("awards", "approve");
    if (/\/recommendation(?:\/submit)?$/.test(path)) return requirement("awards", read ? "view" : "submit");
    if (/\/declaration(?:-options)?(?:\/|$)/.test(path) || /\/committee$/.test(path) || /\/criteria/.test(path) || /\/scores$/.test(path) || /\/scorecard/.test(path)) return requirement("evaluation", read ? "view" : "edit");
    if (/\/consolidation$|\/my-scorecard$/.test(path)) return requirement("evaluation", "view");
  }
  if (path.startsWith("/rfqs/") && /\/(opening|open|open-bids)(?:\/|$)/.test(path)) return requirement("bids", /opening\/verify$/.test(path) ? "view" : "open");
  if (path.startsWith("/rfqs/") && /\/quotations(?:\/|$)/.test(path)) return requirement("quotations", read ? "view" : "manage");
  if (/^\/rfqs\/[^/]+\/quotations\/[^/]+\/verify$/.test(path)) return requirement("quotations", "view");
  if (path === "/rfqs/award-queue") return requirement("awards", "view");
  if (path.startsWith("/rfqs/") && /\/(award|award-queue|recommendation)(?:\/|$)/.test(path)) return requirement("awards", read ? "view" : "approve");
  if (path.startsWith("/rfq") || path.startsWith("/rfqs")) return requirement("rfq", read ? "view" : "manage");

  if (path.startsWith("/vendor-registration")) return requirement("vendors", read ? "view" : "manage");
  // A vendor's own change history, shown on its profile (the route also accepts audit.view).
  if (path === "/vendor-audit-events" && read) return { any: [p("vendors", "view"), p("vendors", "manage"), p("audit", "view")] };
  if (/^\/vendors\/[^/]+\/(bank-details|bank-account)$/.test(path)) return requirement("vendor_banks", read ? "view" : "manage");
  if (path.startsWith("/vendors")) return requirement("vendors", read ? "view" : "manage");
  if (path.startsWith("/vendor-banks")) return requirement("vendor_banks", read ? "view" : "manage");

  // Whoever can open an order can read who approved it; only the queue and the decisions need approval rights.
  if (read && /^\/purchase-orders\/[^/]+\/(approvals|history)$/.test(path)) return requirement("orders", "view");
  if (path.startsWith("/purchase-orders/approval-queue") || /\/purchase-orders\/[^/]+\/approval/.test(path)) return requirement("approvals", read ? "view" : "approve");
  if (path.startsWith("/purchase-orders")) {
    const suffix = path.split("/").pop();
    const action = suffix === "send" || suffix === "resend-email" || suffix === "submit-for-approval" ? "submit" : read ? "view" : "manage";
    return requirement("orders", action);
  }
  if (path.startsWith("/goods-received-notes") || path.startsWith("/grn-")) {
    const action = /\/(approve|reject)$/.test(path) ? "approve" : read ? "view" : "manage";
    return requirement("receiving", action);
  }
  // MAC-INT-004/008: sending an approved invoice to Accounting is an approver's or payer's step; reading its status is a view.
  if (/^\/invoices\/[^/]+\/accounting-sync$/.test(path)) return read ? requirement("invoices", "view") : { any: [p("invoices", "approve"), p("invoices", "pay")] };
  // The finance hand-off (submit / accept / reject / pay) belongs to whoever approves or pays invoices.
  if (/^\/invoices\/[^/]+\/finance-handoff$/.test(path) && verb === "POST") return { any: [p("invoices", "approve"), p("invoices", "manage")] };
  // Reading, matching and flagging a captured invoice is the Accounts Clerk's review step (intake), not an invoice-management (pay/override) right.
  if (/^\/invoices\/[^/]+\/(match|read|flag)$/.test(path) && verb === "POST") return { any: [p("invoices", "manage"), p("intake", "manage")] };
  if (path.startsWith("/invoices") || path.startsWith("/payments")) {
    const action = /\/(approve|reject)$/.test(path) ? "approve" : /payment-file/.test(path) ? "view_sensitive_financial" : read ? "view" : "manage";
    return requirement("invoices", action);
  }
  // AI usage is an audit report; the route has the same explicit audit.view guard.
  if (path === "/ai/usage" && read) return requirement("audit", "view");
  if (path.startsWith("/ai/") || path.startsWith("/intakes") || path.startsWith("/verification-queue")) return requirement("intake", read ? "view" : "manage");
  if (path === "/cfo-dashboard") return requirement("intake", "view");
  if (path === "/ai-usage") return requirement("audit", "view");

  if (path.startsWith("/plans")) {
    const action = /\/(approve|reject)$/.test(path) ? "approve" : read ? "view" : "manage";
    return requirement("plans", action);
  }
  if (path.startsWith("/contracts")) return requirement("contracts", read ? "view" : "manage");
  if (path.startsWith("/documents")) return requirement("documents", read ? "view" : "manage");
  if (path.startsWith("/reports")) return requirement("reports", /\/export$/.test(path) ? "export" : read ? "view" : "manage");
  if (path.startsWith("/audit-events") || path === "/status-history") return requirement("audit", "view");
  if (path === "/notification-log" || path === "/vendor-links") return requirement("audit", "view");
  if (path === "/email-status") return { any: [p("orders", "send"), p("rfq", "manage"), p("audit", "view")] };
  if (path === "/extract-for-capture" || path === "/attach-source-document" || path === "/suite06/attach-source-document" || path === "/field-corrections" || path.startsWith("/intakes/") || path === "/intakes") return requirement("intake", read ? "view" : "manage");
  if (/^\/purchase-invoices\/[^/]+\/run-match$/.test(path)) return requirement("invoices", "manage");
  if (path === "/dashboards/executive") return { any: [p("executive_dashboard", "view"), p("dashboard", "executive"), p("dashboard", "manage")] };
  if (path.startsWith("/dashboards") || path === "/dashboard") return requirement("dashboard", "view");
  if (path === "/settings") return requirement("settings", read ? "view" : "administer");
  if (path === "/approval-matrix") return requirement("approvals", read ? "view" : "manage");
  // The stated exchange rates are read-only reference data: the registers that show a figure in another currency read them.
  if (path === "/fx/rates" && read) return { any: [p("settings", "view"), p("orders", "view"), p("rfq", "view")] };
  // Whoever can read the audit trail can read the notification rules; changing them is a settings right.
  if (read && path === "/notification-rules") return { any: [p("settings", "view"), p("audit", "view")] };
  if (/^(\/(invoice-auto-approval|notification-rules|notification-jobs|numbering|fx)(\/|$))/.test(path)) return requirement("settings", read ? "view" : "administer");
  if (/^(\/(rpa-jobs|compliance-reminders|ai-usage|authz\/))/.test(path)) return requirement("settings", "administer");
  if (path === "/consolidation-fx") return { any: [p("orders", "view"), p("rfq", "view")] };
  if (path === "/p2p/config") return requirement("settings", "view");
  if (path === "/statuses" || path === "/currencies" || path === "/ai/status") return requirement("dashboard", "view");
  return null;
}

export async function requireProcurementRoutePermission(req: any, res: any, next: any) {
  try {
    const required = procurementRouteRequirement(req.method, req.path);
    if (!required) return res.status(403).json({ success: false, code: "PROCUREMENT_PERMISSION_UNMAPPED", message: "This Procurement endpoint has no permission mapping." });
    if ("selfService" in required) return next();
    // A requester has no organisation-wide dashboards (their view is "My work", /my-dashboard).
    if (/^\/(dashboards(\/(?!me$)|$)|dashboard$)/.test(req.path) && isRequesterScoped(req.user)) return res.status(403).json({ success: false, code: "PROCUREMENT_PERMISSION_DENIED", message: "Organisation-wide dashboards are not available to the Requestor role. Use My work." });
    const access = await ProcurementRbacService.effective(req.user);
    if (access.source === "protected-admin") return next();
    const list = "any" in required ? required.any : required.all;
    const allowedBy = (key: string) => {
      const resource = key.split(".").slice(0, 2).join(".");
      return access.permissions[key] === true || access.permissions[`${resource}.manage`] === true || access.permissions[`${resource}.administer`] === true;
    };
    const allowed = "any" in required
      ? list.some(allowedBy)
      : list.every(allowedBy);
    if (!allowed) return res.status(403).json({ success: false, code: "PROCUREMENT_PERMISSION_DENIED", message: `Procurement permission denied: ${list.join(" or ")}` });
    return next();
  } catch (error) {
    return res.status(503).json({ success: false, code: "PROCUREMENT_AUTHORIZATION_UNAVAILABLE", message: "Procurement authorization is temporarily unavailable." });
  }
}

export function requireProcurementPermission(resource: string, action: string) {
  return async (req: any, res: any, next: any) => {
    try {
      const access = await ProcurementRbacService.effective(req.user);
      if (access.source === "protected-admin") return next();
      const key = p(resource, action);
      if (access.permissions[key] === true || access.permissions[p(resource, "manage")] === true || access.permissions[p(resource, "administer")] === true) return next();
      return res.status(403).json({ success: false, code: "PROCUREMENT_PERMISSION_DENIED", message: `Procurement permission denied: ${key}` });
    } catch (_error) {
      return res.status(503).json({ success: false, code: "PROCUREMENT_AUTHORIZATION_UNAVAILABLE", message: "Procurement authorization is temporarily unavailable." });
    }
  };
}
