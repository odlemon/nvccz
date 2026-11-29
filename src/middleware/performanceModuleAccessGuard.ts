import { AuthRequest } from "./authenticate";
import { isPerfReadOnlyOrganisation, isPerfAdmin, perfCan, perfScopeOf, PERF_RESOURCE_KEYS } from "../services/PerformanceScope";

const normalized = (value: unknown) => String(value || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");

/** Marketing Officers have no Performance module access, including direct API requests. */
export function denyMarketingOfficerFromPerformance(req: AuthRequest, res: any, next: any) {
  if (!req.user) return res.status(401).json({ success: false, message: "Unauthorized" });
  const code = normalized(req.user.roleCode || req.user.role?.code);
  const name = normalized(req.user.role?.name);
  if (["MKT_OFF", "MARKETING_OFFICER"].includes(code) || ["MKT_OFF", "MARKETING_OFFICER"].includes(name)) {
    return res.status(403).json({ success: false, code: "PERFORMANCE_FORBIDDEN", message: "Your role does not include access to Performance." });
  }
  return denyPerformanceWithoutAccess(req, res, () => denyReadOnlyOrganisationWrites(req, res, next));
}

/**
 * A person with no Performance role (no view or manage grant on any Performance resource, no department or organisation
 * scope, and not a module administrator) works in Tasks & Projects only. Their own tasks come from /api/tasks, which is
 * scoped to them; the project list is scoped to the projects they own or are on. Everything else under the Performance
 * API is refused, so a direct request gets the same answer as the screen.
 */
const PERF_OPEN_TO_ANY_SIGNED_IN_PERSON = [/^\/api\/performance\/access\/me$/, /^\/api\/performance\/projects\/?$/];
export function hasPerformanceAccess(user: any): boolean {
  if (!user) return false;
  if (perfScopeOf(user) !== "self" || isPerfAdmin(user)) return true;
  return PERF_RESOURCE_KEYS.some((key: string) => perfCan(user, key, "view"));
}
export function denyPerformanceWithoutAccess(req: AuthRequest, res: any, next: any) {
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  if (!/^\/api\/performance(-reviews)?(\/|$)/.test(path)) return next();
  if (!req.user || hasPerformanceAccess(req.user)) return next();
  if (String(req.method || "GET").toUpperCase() === "GET" && PERF_OPEN_TO_ANY_SIGNED_IN_PERSON.some((re) => re.test(path))) return next();
  return res.status(403).json({ success: false, code: "PERFORMANCE_FORBIDDEN", message: "Your role does not include access to Performance. Tasks & Projects is available to you." });
}

/**
 * An organisation-scope role with no Performance `.manage` grant (the board) sees every record but changes none. Several
 * Performance routes treat organisation scope as HR reach (imports, go-live, calibration rules, KPI-evaluation validation,
 * assurance jobs), so without this the board's read scope would also be write reach. Its own self-service stays open:
 * signing a contract it is named on, its notification preferences, report previews, and its own reviews and tasks
 * (/api/performance-reviews and /api/tasks are not under /api/performance/).
 */
const READ_ONLY_SELF_SERVICE = [
  /^\/api\/performance\/contracts\/[^/]+\/sign$/,
  /^\/api\/performance\/assurance\/notification-preferences(\/|$)/,
  /^\/api\/performance\/reports\/preview$/,
  /^\/api\/performance\/goals\/[^/]+\/check-in$/,
];
export function denyReadOnlyOrganisationWrites(req: AuthRequest, res: any, next: any) {
  const method = String(req.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return next();
  const path = String(req.originalUrl || req.url || "").split("?")[0];
  if (!/^\/api\/performance\//.test(path)) return next();
  if (!isPerfReadOnlyOrganisation(req.user)) return next();
  if (READ_ONLY_SELF_SERVICE.some((re) => re.test(path))) return next();
  return res.status(403).json({ success: false, code: "PERFORMANCE_READ_ONLY", message: "Your role sees the whole organisation's performance read-only; it cannot change records." });
}

/**
 * Records every refused Performance request (401/403) in the audit log: who, which route and method, and when.
 * No request body and no record values are stored, so a denial never copies the data it protected (UAT PM-01-004, PM-01-008).
 */
export function auditPerformanceDenials(req: AuthRequest, res: any, next: any) {
  res.on("finish", () => {
    if (res.statusCode !== 401 && res.statusCode !== 403) return;
    const path = String(req.originalUrl || req.url || "").split("?")[0].slice(0, 300);
    const idMatch = path.match(/\/([a-z0-9]{20,36})(?:\/|$)/i);
    // lazy import: the audit service pulls in prisma, which this guard module does not otherwise need
    import("../services/AuditService")
      .then(({ default: AuditService }) => AuditService.log({
        userId: req.user?.id || null,
        action: "PERFORMANCE_ACCESS_DENIED",
        entityType: "PerformanceAccess",
        entityId: idMatch ? idMatch[1] : "-",
        newValues: { method: req.method, path, status: res.statusCode }
      }))
      .catch(() => undefined);
  });
  return next();
}
