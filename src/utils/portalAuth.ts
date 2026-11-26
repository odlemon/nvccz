// @ts-nocheck
import { prisma } from "../utils/database";
import { isGpStaff, isLpUser } from "../services/lpPortal/LpPortalAccessService";

export type AuthPortal = "staff" | "lp" | "investee";

export function normalizeAuthPortal(raw: unknown): AuthPortal {
  const p = String(raw || "staff").trim().toLowerCase();
  if (p === "lp" || p === "investee") return p;
  return "staff";
}

export async function resolveApplicantFlag(userId: string, email: string): Promise<boolean> {
  const application = await prisma.application.findFirst({
    where: { applicantEmail: email.trim().toLowerCase() },
  });
  if (application) return true;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: { select: { name: true } }, roleCode: true },
  });
  const role = String(user?.roleCode || user?.role?.name || "").toLowerCase();
  return role === "applicant";
}

/** Same link ApplicantPortalController.isApplicant requires for every investee-portal data call. */
export async function hasInvesteeLink(userId: string, email: string): Promise<boolean> {
  const raw = String(email || "").trim();
  const application = await prisma.application.findFirst({
    where: { applicantEmail: { in: Array.from(new Set([raw, raw.toLowerCase()])) } },
    select: { id: true },
  });
  if (application) return true;
  const membership = await prisma.investeeCompanyTeamMember.findFirst({
    where: { userId, status: "ACTIVE" },
    select: { id: true },
  });
  return !!membership;
}

export async function resolveLpAccess(userId: string): Promise<boolean> {
  const relation = await prisma.lpUserRelation.findFirst({
    where: { userId, isActive: true },
  });
  if (relation) return true;
  const priorMembership = await prisma.lpUserRelation.findFirst({ where: { userId } });
  if (priorMembership) return false;
  const legacyClient = await prisma.client.findUnique({ where: { userId } });
  if (legacyClient && legacyClient.status === "ACTIVE") return true;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { role: true },
  });
  // Must mirror LpPortalAccessService.resolveAccess, which the LP routes call on every request and which answers 401
  // when there is no membership or client. Admitting a role-only account here let it sign in, then 401 on its first
  // API call, and the web client turns a 401 into a sign-out: "logs in then logs out".
  return isGpStaff(user);
}

/**
 * Account types that belong to an external portal and must never be admitted to
 * the staff portal.
 *
 * This exists because the staff branch of assertPortalLoginAllowed ends in a
 * default `return { ok: true }`. An INVESTEE account matched none of the earlier
 * cases -- its role NAME is "INVESTEE" and its roleCode is null, so the
 * applicant check missed it -- and fell through to that default. It could then
 * sign in to the staff portal, read the entire staff directory through
 * GET /api/users, and create an IT_MGR account.
 *
 * Narrowing the staff portal to isGpStaff() instead would lock out almost
 * everyone: GP_ROLE_CODES is only {admin, fund_manager, cfo}, so HR, Payroll,
 * Operations and Analyst roles are not "GP staff". Classifying the external
 * types is the change that closes the hole without taking the platform down.
 */
const EXTERNAL_PORTAL_ROLE_TOKENS = new Set([
  "investee",
  "applicant",
  "limited_partner",
  "lp_viewer",
  "lp_institutional_manager",
]);

export function isExternalPortalUser(user: any): boolean {
  const name = String(user?.role?.name || "").trim().toLowerCase();
  const code = String(user?.roleCode || "").trim().toLowerCase();
  return EXTERNAL_PORTAL_ROLE_TOKENS.has(name) || EXTERNAL_PORTAL_ROLE_TOKENS.has(code);
}

export async function assertPortalLoginAllowed(
  portal: AuthPortal,
  user: any,
  email: string
): Promise<{ ok: true } | { ok: false; message: string }> {
  const roleName = String(user?.role?.name || "").trim().toLowerCase();
  const roleCode = String(user?.roleCode || "").trim();
  // An "INVESTEE" role is an investee-portal account just like "applicant": without this it was refused by both portals.
  const isApplicant =
    roleName === "applicant" ||
    roleCode.toLowerCase() === "applicant" ||
    roleName === "investee" ||
    roleCode.toLowerCase() === "investee" ||
    (await resolveApplicantFlag(user.id, email));

  if (portal === "investee") {
    if (!isApplicant) {
      return { ok: false, message: "This account is not authorized for the investee portal." };
    }
    // Must mirror ApplicantPortalController.isApplicant, which every investee data endpoint checks: an application
    // under this email, or an active investee company team membership. An applicant-role account with neither was
    // let in here and then got 403 on every portal call ("logs in, then nothing works").
    if (!(await hasInvesteeLink(user.id, email))) {
      return {
        ok: false,
        message: "This investee account is not linked to an application or company yet. Please contact NVCCZ.",
      };
    }
    return { ok: true };
  }

  // Applicant authorization is complete at this point. Avoid resolving LP
  // membership for an investee login: that path reads the Client model and is
  // unrelated to applicant access, so a missing LP-only schema column must not
  // take the Investee portal sign-in down.
  const hasLp = await resolveLpAccess(user.id);
  const isStaffUser = isGpStaff(user) || roleName === "admin" || roleCode.toLowerCase() === "admin";

  if (portal === "lp") {
    if (!hasLp) {
      if (isLpUser(user)) {
        return { ok: false, message: "This LP account is not linked to an investor profile yet. Please contact your fund administrator." };
      }
      return { ok: false, message: "This account is not authorized for the LP portal." };
    }
    return { ok: true };
  }

  // staff portal
  if (isStaffUser) {
    return { ok: true };
  }
  if (isApplicant) {
    return { ok: false, message: "Applicant accounts must use the investee portal." };
  }
  if (hasLp && isLpUser(user)) {
    return { ok: false, message: "LP accounts must use the LP portal." };
  }
  // Any account belonging to an external portal is refused here regardless of
  // whether the checks above happened to recognise it.
  if (isExternalPortalUser(user)) {
    return { ok: false, message: "This account is not authorized for the staff portal." };
  }
  return { ok: true };
}
