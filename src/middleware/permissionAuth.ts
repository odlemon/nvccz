// @ts-nocheck
import { Request, Response, NextFunction } from "express";
import { isCeoOrPlatformAdministrator, isPlatformAdministrator, userHasEffectivePermission } from "../config/cfoModulePermissions";
import { AuthRequest, authorize } from "./authenticate";
import { isExternalPortalUser } from "../utils/portalAuth";
import { RbacService } from "../services/RbacService";

/**
 * Portfolio feature gate. An active Portfolio policy is authoritative. When a
 * role has no active policy, its explicit legacy Portfolio permission is used;
 * routes with a legacy role allowlist retain that narrower fallback. A route
 * with neither grant must deny by default.
 */
export function requirePortfolioPermission(resource: string, action: string, legacyRoles?: string[]) {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const access = await RbacService.effectivePortfolio(req.user);
      if (access.source === "configured") {
        const allowed = access.permissions[`portfolio.${resource}.${action}`] === true || access.permissions[`portfolio.${resource}.manage`] === true;
        if (!allowed) {
          res.status(403).json({ success: false, code: "PORTFOLIO_PERMISSION_DENIED", message: "Portfolio permission denied." });
          return;
        }
        next();
        return;
      }
      if (access.source === "protected-admin") {
        next();
        return;
      }
      const permission = `portfolio.${resource}.${action}`;
      if (access.permissions[permission] === true || access.permissions[`portfolio.${resource}.manage`] === true) {
        next();
        return;
      }
      // Preserve the narrower old role-code gate for routes that explicitly
      // supplied one, while failing closed on routes with no legacy allowlist.
      if (legacyRoles?.length) {
        authorize(legacyRoles)(req, res, next);
        return;
      }
      res.status(403).json({ success: false, code: "PORTFOLIO_PERMISSION_DENIED", message: "Portfolio permission denied." });
    } catch (_error) {
      res.status(503).json({ success: false, code: "PORTFOLIO_AUTHORIZATION_UNAVAILABLE", message: "Portfolio authorization is temporarily unavailable." });
    }
  };
}

/**
 * Like requirePortfolioPermission, but passes when ANY of the given resource/action pairs is granted.
 * Used where one read serves several screens: the Portfolio dashboard's fund filter calls GET /funds,
 * so a policy with dashboard.view but not funds.view (e.g. M&E) got a 403 on the dashboard itself.
 */
export function requireAnyPortfolioPermission(pairs: Array<[string, string]>, legacyRoles?: string[]) {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const access = await RbacService.effectivePortfolio(req.user);
      if (access.source === "protected-admin") return next();
      const granted = pairs.some(
        ([resource, action]) =>
          access.permissions[`portfolio.${resource}.${action}`] === true ||
          access.permissions[`portfolio.${resource}.manage`] === true
      );
      if (granted) return next();
      if (access.source !== "configured" && legacyRoles?.length) {
        authorize(legacyRoles)(req, res, next);
        return;
      }
      res.status(403).json({ success: false, code: "PORTFOLIO_PERMISSION_DENIED", message: "Portfolio permission denied." });
    } catch (_error) {
      res.status(503).json({ success: false, code: "PORTFOLIO_AUTHORIZATION_UNAVAILABLE", message: "Portfolio authorization is temporarily unavailable." });
    }
  };
}

/**
 * Read gate for portfolio company / valuation data (UAT 2026-11-26: any signed-in staff user, e.g. a
 * procurement Requestor, could read it). Allows anyone holding at least one Portfolio permission, plus
 * the executive / finance roles that consume portfolio data (consolidation, board packs).
 */
// Finance roles are included because Accounting > Group Consolidation reads the company register (prod check 2026-11-26).
const PORTFOLIO_DATA_READ_ROLES = ["admin", "ceo", "cfo", "chief_financial_officer", "cio", "fund_manager", "portfolio_mgr", "inv_analyst", "fin_mgr", "finance_manager", "fin_off", "finance_officer", "accountant"];
const portfolioRoleTokens = (user: any) => {
  const norm = (v: any) => String(v || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  return new Set([norm(user?.roleCode), norm(user?.role?.name), norm(user?.role?.code)]);
};

export function requirePortfolioDataRead(extraRoles: string[] = []) {
  const fallback = [...PORTFOLIO_DATA_READ_ROLES, ...extraRoles];
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const access: any = await RbacService.effectivePortfolio(req.user);
      if (access.source === "protected-admin" || Object.entries(access.permissions || {}).some(([k, v]) => k.startsWith("portfolio.") && v === true)) {
        next();
        return;
      }
      const tokens = portfolioRoleTokens(req.user);
      if (fallback.some((r) => tokens.has(r))) {
        next();
        return;
      }
      authorize(fallback)(req, res, next);
    } catch (_error) {
      res.status(503).json({ success: false, code: "PORTFOLIO_AUTHORIZATION_UNAVAILABLE", message: "Portfolio authorization is temporarily unavailable." });
    }
  };
}

/**
 * Non-throwing form of the same rule, for endpoints that serve everyone but must return a smaller payload
 * to people who cannot read portfolio data (e.g. the requisition modal's company picker).
 */
export async function canReadPortfolioData(user: any): Promise<boolean> {
  try {
    const access: any = await RbacService.effectivePortfolio(user);
    if (access.source === "protected-admin" || Object.entries(access.permissions || {}).some(([k, v]) => k.startsWith("portfolio.") && v === true)) return true;
  } catch (_e) {
    return false;
  }
  const roles = portfolioRoleTokens(user);
  return PORTFOLIO_DATA_READ_ROLES.some((r) => roles.has(r));
}

export { authorize };

/**
 * Refuses accounts that belong to an external portal (investee, applicant, LP).
 *
 * `authenticate` only proves a token is valid, not that its holder is one of
 * our own staff. userRoutes applied nothing else, so an INVESTEE account that
 * reached the staff portal could list every user and create new ones. Use this
 * on any route whose data is internal but whose audience is "all staff", where
 * a specific permission would be too narrow -- assignment pickers and directory
 * lookups being the usual case.
 */
export function requireInternalStaffUser() {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    if (isExternalPortalUser(req.user)) {
      res.status(403).json({
        success: false,
        message: "This account is not authorized for staff resources.",
      });
      return;
    }
    next();
  };
}

/**
 * FP&A is not a generic internal-staff module. Keep this role allowlist aligned
 * with the frontend FP&A policy; Investment Analysts are intentionally excluded
 * by the restricted ERP access policy. This check is route-wide so newly added
 * endpoints inherit the module boundary.
 */
export function requireFpaModuleAccess() {
  const allowedRoleCodes = new Set([
    "CEO", "CFO", "FIN_MGR", "FIN_OFF", "FINANCE_OWNER", "ACCOUNTANT", "FIN_ASST",
    "OPS_MGR", "HR_MGR", "SALES_MGR", "MKT_MGR", "BOARD_CHAIR",
    "BOARD_MEMBER", "LIMITED_PARTNER", "ADMIN", "ADMINISTRATOR", "SYSADMIN", "IT_MGR",
  ]);
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    const roleCode = String(req.user.roleCode || "").trim().toUpperCase();
    const roleName = String((req.user as any).role?.name || "")
      .trim()
      .toUpperCase()
      .replace(/\s+/g, "_");
    if (!allowedRoleCodes.has(roleCode) && !allowedRoleCodes.has(roleName)) {
      res.status(403).json({ success: false, message: "This account is not authorized for FP&A." });
      return;
    }
    next();
  };
}

/** Staff, or any signed-in account reading its own record (`req.params[param]` is its own user id). */
export function requireInternalStaffUserOrSelf(param = "id") {
  const staffOnly = requireInternalStaffUser();
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (req.user && req.params[param] && req.params[param] === req.user.id) {
      next();
      return;
    }
    staffOnly(req, res, next);
  };
}

/** User Master detail is visible to the subject, the CEO, or platform admins. */
export function requireCeoOrAdminOrSelf(param = "id") {
  const elevated = requireCeoOrAdmin();
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    if (req.params[param] && req.params[param] === req.user.id) {
      next();
      return;
    }
    elevated(req, res, next);
  };
}

/** Identity and access administration is restricted to the CEO and platform admins. */
export function requireCeoOrAdmin() {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    if (!isCeoOrPlatformAdministrator(req.user)) {
      res.status(403).json({ success: false, message: "Only the CEO or an administrator may view or manage user access." });
      return;
    }
    next();
  };
}

/** Platform-only administration for settings outside the CEO's Accounting scope. */
export function requirePlatformAdministrator() {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ success: false, message: "Unauthorized" });
      return;
    }
    if (!isPlatformAdministrator(req.user)) {
      res.status(403).json({ success: false, message: "Only a platform administrator may manage this setting." });
      return;
    }
    next();
  };
}

export function requirePermission(permissionName: string) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ 
        success: false,
        message: "Unauthorized" 
      });
      return;
    }

    if (!userHasEffectivePermission(req.user, permissionName)) {
      res.status(403).json({ 
        success: false,
        message: `Insufficient permissions. Required: ${permissionName}` 
      });
      return;
    }

    next();
  };
}

export function requireAnyPermission(permissionNames: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ 
        success: false,
        message: "Unauthorized" 
      });
      return;
    }

    const hasAnyPermission = permissionNames.some((permissionName) =>
      userHasEffectivePermission(req.user, permissionName)
    );

    if (!hasAnyPermission) {
      res.status(403).json({ 
        success: false,
        message: `Insufficient permissions. Required one of: ${permissionNames.join(', ')}` 
      });
      return;
    }

    next();
  };
}

export function requireAllPermissions(permissionNames: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ 
        success: false,
        message: "Unauthorized" 
      });
      return;
    }

    const hasAllPermissions = permissionNames.every((permissionName) =>
      userHasEffectivePermission(req.user, permissionName)
    );

    if (!hasAllPermissions) {
      res.status(403).json({ 
        success: false,
        message: `Insufficient permissions. Required all: ${permissionNames.join(', ')}` 
      });
      return;
    }

    next();
  };
}

export function requireApplicantRole() {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({
        success: false,
        message: "Unauthorized"
      });
      return;
    }

    const roleName = req.user.role?.name?.toLowerCase();
    const roleCode = req.user.roleCode?.toString().toUpperCase();

    // Same set the investee login gate admits (portalAuth.assertPortalLoginAllowed); a narrower check here would let an
    // "investee" role sign in and then get 403 on every investee-portal call.
    const isApplicant =
      roleName === "applicant" || roleName === "investee" || roleCode === "APPLICANT" || roleCode === "INVESTEE";

    if (!isApplicant) {
      res.status(403).json({
        success: false,
        message: "Forbidden: applicants only"
      });
      return;
    }

    next();
  };
}

/** Merge role permissions with employee compliance blocks (cert expiry revocations). */
export async function getEffectivePermissionsForUser(
  userId: string,
  rolePermissions: Array<{ name: string; value: boolean }>
): Promise<Array<{ name: string; value: boolean }>> {
  const { CompliancePermissionService, filterPermissionsByCompliance } = await import(
    "../services/payroll/CompliancePermissionService"
  );
  const blocked = await CompliancePermissionService.getBlockedPermissionsForUser(userId);
  return filterPermissionsByCompliance(rolePermissions || [], blocked);
}

/**
 * Deal-team write gate (UAT CFG-005 / DD-004). Applied after requirePortfolioPermission on due-diligence writes.
 * An analyst may change DD data only on deals they are assigned to (assigned analyst, deal lead, DD reviewer).
 * Managers (portfolio deals approve/manage), admins, CEO and CIO are not restricted. Denials return 403 and are
 * recorded by the Portfolio activity trail (PORTFOLIO_DENIED).
 */
export function requireAssignedDealTeam() {
  return async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
    try {
      const user: any = req.user;
      const applicationId = String(req.params.id || "");
      if (!user?.id || !applicationId) {
        next();
        return;
      }
      const roleName = String(user.role?.name || user.roleCode || "").trim().toLowerCase();
      if (["admin", "super admin", "superadmin", "ceo", "cio"].includes(roleName)) {
        next();
        return;
      }
      const access: any = await RbacService.effectivePortfolio(user);
      const p = access?.permissions || {};
      if (access?.source === "protected-admin" || p["portfolio.deals.approve"] === true || p["portfolio.deals.manage"] === true) {
        next();
        return;
      }
      const { prisma } = await import("../utils/database");
      const rows: any[] = await prisma.$queryRawUnsafe(
        "SELECT a.assignedAnalystId, a.deal_lead_id AS dealLeadId, (SELECT d.reviewerId FROM due_diligence_reviews d WHERE d.applicationId = a.id LIMIT 1) AS reviewerId FROM applications a WHERE a.id = ? LIMIT 1",
        applicationId
      );
      const row = rows[0];
      if (!row) {
        next();
        return;
      }
      if ([row.assignedAnalystId, row.dealLeadId, row.reviewerId].some((v) => v && String(v) === String(user.id))) {
        next();
        return;
      }
      res.status(403).json({
        success: false,
        code: "DEAL_NOT_ASSIGNED",
        message: "You are not assigned to this deal, so you cannot change its due diligence.",
      });
    } catch (_error) {
      res.status(503).json({ success: false, code: "PORTFOLIO_AUTHORIZATION_UNAVAILABLE", message: "Portfolio authorization is temporarily unavailable." });
    }
  };
}
