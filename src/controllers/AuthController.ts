// @ts-nocheck

import { userAvailability } from "../config/userMasterAccess";
import { Request, Response, NextFunction } from "express";
import { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import bcrypt from "bcrypt";
import crypto from "crypto";
import { prisma } from "../utils/database";
import AuditService from "../services/AuditService";
import { ShortTermInvestmentService } from "../services/ShortTermInvestmentService";
import { AccountingGoalSyncService } from "../services/AccountingGoalSyncService";
import { logger } from "../utils/logger";
import { backgroundJobsAreDisabled } from "../config/backgroundJobs";
import { emailTransport, getFromAddress } from "../config/email.config";
import { companyNameShortFromEnv } from "../config/companyDisplay";
import { LpPortalMfaService } from "../services/lpPortal/LpPortalMfaService";
import {
  assertPortalLoginAllowed,
  normalizeAuthPortal,
  type AuthPortal,
  hasInvesteeLink,
  resolveLpAccess,
} from "../utils/portalAuth";
import { isGpStaff, isLpUser } from "../services/lpPortal/LpPortalAccessService";
import { portfolioPortalUrl } from "../utils/portfolioEmailBranding";
// Keep the login signer aligned with authenticate() when local dev has no
// JWT_SECRET configured; otherwise login succeeds but every protected call 401s.
const getJwtSecret = () => process.env.JWT_SECRET || "your_jwt_secret_here";

// MySQL may close an idle pooled connection between the API health check and
// the first query in a login request. Login lookup is read-only, so retry that
// lookup once for Prisma's transient connection-closed errors.
async function retryLoginLookup<T>(lookup: () => Promise<T>): Promise<T> {
  try {
    return await lookup();
  } catch (error: any) {
    const message = String(error?.message || "");
    const isTransientConnectionClose =
      error?.code === "P1017" ||
      error?.code === "P1001" ||
      /server has closed the connection|can't reach database server/i.test(message);
    if (!isTransientConnectionClose) throw error;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return lookup();
  }
}

function signUserJwt(
  user: any,
  roleDisplay: string | null,
  roleCodeEffective: string | null,
  portal: AuthPortal = "staff",
  extraClaims: Record<string, any> = {}
) {
  return jwt.sign(
    {
      ...extraClaims,
      userId: user.id,
      roleId: user.roleId,
      roleName: roleDisplay,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      department: user.userDepartment,
      roleCode: roleCodeEffective,
      tokenVersion: user.tokenVersion ?? 0,
      aud: portal,
    },
    getJwtSecret(),
    { expiresIn: "7d" }
  );
}

/** Which portal a password-reset link opens for this user (role first; a portal hint is honoured only with a real link). */
async function resolveResetPortal(user: any, hint: unknown): Promise<"staff" | "lp" | "investee"> {
  const role = String(user?.roleCode || user?.role?.name || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  if (isLpUser(user)) return "lp";
  if (["INVESTEE", "APPLICANT", "INVESTEE_USER", "INVESTEE_ADMIN"].includes(role)) return "investee";
  const h = String(hint || "").trim().toLowerCase();
  if (h === "lp" && (await resolveLpAccess(user.id)) && !isGpStaff(user)) return "lp";
  if ((h === "investee" || h === "apply") && (await hasInvesteeLink(user.id, user.email))) return "investee";
  return "staff";
}

export class AuthController {
  async login(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, password, portal: portalRaw } = req.body || {};
      
      if (!email || !password) {
        return res.status(400).json({ 
          success: false, 
          message: "Email and password required." 
        });
      }

      const portal = normalizeAuthPortal(portalRaw);
      let normalizedEmail = email.trim().toLowerCase();
      
      // Work email, or the Network/SSO username from the User Master when no "@" is given.
      const user = await retryLoginLookup(() => prisma.user.findFirst({
        where: normalizedEmail.includes("@") ? { email: normalizedEmail } : { ssoUsername: email.trim() },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          password: true,
          mustChangePassword: true,
          userDepartment: true,
          roleCode: true,
          roleId: true,
          tokenVersion: true,
          status: true,
          effectiveDate: true,
          endDate: true,
          role: {
            select: {
              name: true
            }
          }
        }
      }));

      if (!user) {
        return res.status(401).json({
          success: false,
          message: "Invalid credentials."
        });
      }

      const isMatch = await bcrypt.compare(password, user.password);
      if (!isMatch) {
        // Security audit: a wrong password for a real account is recorded (who, when, from where; never the password).
        try {
          const failIp = (req as any).ip || req.headers["x-forwarded-for"] || (req as any).socket?.remoteAddress || null;
          await AuditService.log({
            userId: user.id,
            action: "LOGIN_FAILED",
            entityType: "User",
            entityId: user.id,
            ipAddress: typeof failIp === "string" ? failIp : (Array.isArray(failIp) ? failIp[0] : String(failIp ?? "")),
            userAgent: (req.headers["user-agent"] as string) || null,
          });
        } catch (auditError) {
          console.error("Could not record the failed sign-in:", auditError);
        }
        return res.status(401).json({
          success: false,
          message: "Invalid credentials."
        });
      }

      // Only reveal account-status messages after credentials succeed (avoids probing).
      // Status and the effective/end-date validity window (User Master).
      const availability = userAvailability(user);
      if (availability.ok === false) {
        return res.status(403).json({
          success: false,
          code: availability.code,
          message: availability.message
        });
      }
      normalizedEmail = String(user.email).trim().toLowerCase();

      const roleNameFromDb = user.role?.name ? String(user.role.name).trim() : null;
      const roleCodeEffective =
        (user.roleCode && String(user.roleCode).trim()) || roleNameFromDb || null;
      const roleDisplay = roleNameFromDb || roleCodeEffective;

      const portalCheck = await assertPortalLoginAllowed(portal, user, normalizedEmail);
      if (!portalCheck.ok) {
        return res.status(403).json({ success: false, message: portalCheck.message });
      }

      // LP: policy + enrollment. Staff/other portals: require MFA when the user has enrolled TOTP (§44–45 path).
      let requiresMfa = false;
      if (portal === "lp") {
        requiresMfa = await LpPortalMfaService.userRequiresMfaAtLogin(user.id);
      } else {
        const totp = await prisma.userMfaTotp.findUnique({ where: { userId: user.id } });
        requiresMfa = Boolean(totp?.enabledAt);
      }
      if (requiresMfa) {
        const mfaPendingToken = await LpPortalMfaService.createPendingToken(user.id);
        return res.status(200).json({
          success: true,
          message: "MFA verification required",
          mfaRequired: true,
          mfaPendingToken,
          user: {
            id: user.id,
            email: user.email,
            firstName: user.firstName,
            lastName: user.lastName,
          },
        });
      }

      // Stage C2: "Require MFA" policy (Portfolio Settings > Security). An internal user who has not enrolled signs in
      // with a restricted token: every route except /api/auth/* answers 403 MFA_ENROLMENT_REQUIRED until they enrol.
      if (portal === "staff") {
        try {
          const pol = await require("../services/portfolio/portfolioStageC2").getPolicies();
          if (pol.requireMfa === true) {
            const restricted = signUserJwt(user, roleDisplay, roleCodeEffective, portal, { mfaEnrol: true });
            await prisma.auditLog.create({ data: { userId: user.id, action: "MFA_ENROLMENT_REQUIRED", entityType: "User", entityId: user.id, newValues: { portal }, ipAddress: String((req as any).ip || "").slice(0, 100) || null, userAgent: String(req.headers["user-agent"] || "").slice(0, 180) || null } }).catch(() => {});
            return res.status(200).json({
              success: true,
              message: "Multi-factor authentication enrolment is required before you can continue.",
              mfaEnrolmentRequired: true,
              token: restricted,
              user: { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName },
            });
          }
        } catch (e) { /* policy lookup failure must not lock everyone out */ }
      }

      const token = signUserJwt(user, roleDisplay, roleCodeEffective, portal);
      // User Master audit: Last Login. Written straight to the column so it does not touch updatedAt/modified-by.
      await prisma.$executeRaw`UPDATE users SET last_login_at = NOW(3), lastSeen = NOW(3) WHERE id = ${user.id}`;

      // Check if user is an applicant (applicants don't have roles - identified by having an application)
      const application = await prisma.application.findFirst({
        where: { applicantEmail: normalizedEmail }
      });
      const isApplicant = !!application;

      // Check if password has been changed by looking for PASSWORD_CHANGE audit log entry
      const passwordChangeLog = await prisma.auditLog.findFirst({
        where: {
          userId: user.id,
          action: "PASSWORD_CHANGE",
          entityType: "User",
          entityId: user.id
        },
        orderBy: {
          createdAt: "desc"
        }
      });
      const passwordChanged = !!passwordChangeLog;

      // System audit log: LOGIN with user and IP
      const ipAddress = (req as any).ip || req.headers["x-forwarded-for"] || (req as any).socket?.remoteAddress || null;
      const userAgent = (req.headers["user-agent"] as string) || null;
      await AuditService.log({
        userId: user.id,
        action: "LOGIN",
        entityType: "User",
        entityId: user.id,
        ipAddress: typeof ipAddress === "string" ? ipAddress : (Array.isArray(ipAddress) ? ipAddress[0] : String(ipAddress ?? "")),
        userAgent,
      });

      res.status(200).json({
        success: true,
        message: "Logged in successfully",
        token,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          department: user.userDepartment,
          role: roleDisplay,
          roleName: roleNameFromDb,
          roleCode: user.roleCode ?? null,
          roleId: user.roleId,
          isApplicant: isApplicant,
          passwordChanged: passwordChanged, // Flag to indicate if user has changed password from initial email
          // Explicit requirement, as opposed to `passwordChanged` which is inferred from audit
          // history. Set when we issued the password ourselves — an invited LP is emailed a
          // temporary one — and cleared the moment they choose their own. The portal uses this to
          // force the change before anything else is reachable.
          mustChangePassword: !!user.mustChangePassword
        }
      });

      if (!isApplicant && !backgroundJobsAreDisabled()) {
        setImmediate(() => {
          logger.info("Auth login trigger: background sync requested", {
            userId: user.id,
            email: user.email,
          });
          // Short-term investment interest is accrued by the scheduled 23:59 run (AccountingJobService), not on sign-in:
          // a login-driven run booked interest whenever someone happened to sign in, and none on days nobody did.
          // STI_LOGIN_ACCRUAL=on brings the old behaviour back if the scheduler is switched off.
          void Promise.all([
            String(process.env.STI_LOGIN_ACCRUAL || "").toLowerCase() === "on"
              ? ShortTermInvestmentService.maybeRunDailyAccrualAfterLogin(user.id)
              : Promise.resolve(),
            // Goal/KPI sync is event-driven now (journal posted/reversed -> AccountingGoalSyncScheduler); no login trigger.
          ]);
        });
      }

      return;
    } catch (error) {
      next(error);
    }
  }

  async changePassword(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = (req as any).user?.userId || (req as any).user?.id;
      const { currentPassword, newPassword } = req.body;

      if (!userId) {
        return res.status(401).json({
          success: false,
          message: "Unauthorized - user not found"
        });
      }

      if (!currentPassword || !newPassword) {
        return res.status(400).json({
          success: false,
          message: "Current password and new password are required"
        });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({
          success: false,
          message: "New password must be at least 6 characters long"
        });
      }

      // Get user with password
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          password: true
        }
      });

      if (!user) {
        return res.status(404).json({
          success: false,
          message: "User not found"
        });
      }

      // Verify current password
      const isMatch = await bcrypt.compare(currentPassword, user.password);
      if (!isMatch) {
        return res.status(401).json({
          success: false,
          message: "Current password is incorrect"
        });
      }

      // Hash new password
      const hashedPassword = await bcrypt.hash(newPassword, 10);

      // Update password and invalidate existing JWTs
      await prisma.user.update({
        where: { id: userId },
        data: {
          password: hashedPassword,
          // The user has now chosen their own password, so any requirement we imposed is met.
          mustChangePassword: false,
          tokenVersion: { increment: 1 },
        }
      });

      // Log password change in audit log (so we can track if password was changed)
      const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress || null;
      const userAgent = req.headers['user-agent'] || null;
      
      await AuditService.log({
        userId: userId,
        action: "PASSWORD_CHANGE",
        entityType: "User",
        entityId: userId,
        oldValues: { password: "***" }, // Don't log actual password
        newValues: { password: "***" }, // Don't log actual password
        ipAddress: typeof ipAddress === 'string' ? ipAddress : null,
        userAgent: typeof userAgent === 'string' ? userAgent : null
      });

      return res.status(200).json({
        success: true,
        message: "Password changed successfully"
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Request password reset - public endpoint
   * Sends a password reset email with a secure token link
   */
  async forgotPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { email } = req.body;

      if (!email) {
        return res.status(400).json({
          success: false,
          message: "Email is required"
        });
      }

      const normalizedEmail = email.trim().toLowerCase();
      console.log(`[Forgot Password] Request received for email: ${normalizedEmail}`);

      const user = await prisma.user.findUnique({
        where: { email: normalizedEmail },
        select: { id: true, email: true, firstName: true, lastName: true, roleCode: true, role: { select: { name: true } } }
      });

      // For security, always return success, even if user doesn't exist
      if (!user) {
        console.log(`[Forgot Password] User not found for email: ${normalizedEmail}`);
        return res.status(200).json({
          success: true,
          message: "If an account with that email exists, a password reset link has been sent"
        });
      }

      console.log(`[Forgot Password] User found: ${user.id} - ${user.email}`);

      // Invalidate any existing tokens for this user
      await prisma.passwordResetToken.updateMany({
        where: {
          userId: user.id,
          usedAt: null,
          expiresAt: {
            gt: new Date()
          }
        },
        data: {
          usedAt: new Date()
        }
      });

      // Generate secure token
      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

      const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

      await prisma.passwordResetToken.create({
        data: {
          userId: user.id,
          tokenHash,
          expiresAt
        }
      });

      console.log(`[Forgot Password] Reset token created for user: ${user.id}`);

      // The link opens the portal the user signs in to: LP users the LP portal, investees and applicants the investee
      // portal (same origins as the portfolio invite emails, portfolioPortalUrl); staff keep FRONTEND_URL.
      const resetPortal = await resolveResetPortal(user, req.body?.portal);
      const resetUrl =
        resetPortal === "staff"
          ? `${(process.env.FRONTEND_URL || "http://app.kyntaro.com").replace(/\/+$/, "")}/reset-password?token=${rawToken}`
          : portfolioPortalUrl(resetPortal, `/reset-password?token=${rawToken}`);

      const from = getFromAddress("it");
      const shortName = companyNameShortFromEnv();
      const subject = `Reset your ${shortName} account password`;
      const html = `
        <h1>Reset Your Password</h1>
        <p>Hi ${user.firstName || "there"},</p>
        <p>We received a request to reset the password for your ${shortName} account.</p>
        <p>If you made this request, click the button below to reset your password:</p>
        <p>
          <a href="${resetUrl}" style="display:inline-block;padding:10px 20px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:4px;">
            Reset Password
          </a>
        </p>
        <p>If the button doesn't work, copy and paste this link into your browser:</p>
        <p>${resetUrl}</p>
        <p>This link will expire in 1 hour. If you did not request a password reset, you can safely ignore this email.</p>
        <p>Best regards,<br/>${shortName} IT Team</p>
      `;

      const mailOptions = {
        from: `"${from.name}" <${from.address}>`,
        to: user.email, // Simplified - just use email address
        subject,
        html
      };

      console.log(`[Forgot Password] Attempting to send email to: ${user.email}`);
      console.log(`[Forgot Password] From: "${from.name}" <${from.address}>`);

      try {
        const emailResult = await emailTransport.sendMail(mailOptions);
        console.log(`[Forgot Password] ✅ Email sent successfully!`);
        console.log(`[Forgot Password] Message ID: ${emailResult.messageId}`);
        console.log(`[Forgot Password] Response: ${JSON.stringify(emailResult.response)}`);
      } catch (emailError: any) {
        console.error(`[Forgot Password] ❌ Error sending email:`, emailError);
        console.error(`[Forgot Password] Error details:`, {
          message: emailError.message,
          code: emailError.code,
          command: emailError.command,
          response: emailError.response,
          responseCode: emailError.responseCode
        });
        // Still return success to user for security, but log the error
        // The token is already created, so they can request again if needed
      }

      return res.status(200).json({
        success: true,
        message: "If an account with that email exists, a password reset link has been sent"
      });
    } catch (error: any) {
      console.error(`[Forgot Password] ❌ Unexpected error:`, error);
      console.error(`[Forgot Password] Error stack:`, error.stack);
      next(error);
    }
  }

  /**
   * Reset password using token - public endpoint
   */
  async resetPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { token, newPassword } = req.body;

      if (!token || !newPassword) {
        return res.status(400).json({
          success: false,
          message: "Token and new password are required"
        });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({
          success: false,
          message: "New password must be at least 6 characters long"
        });
      }

      const normalizeIncomingToken = (value: unknown): string => {
        let t = String(value ?? "").trim();
        if (!t) return "";

        // Handle clients that paste the full reset URL into the token field.
        // Example: https://app.example.com/reset-password?token=abc123
        try {
          if (/^https?:\/\//i.test(t)) {
            const u = new URL(t);
            const fromUrl = u.searchParams.get("token");
            if (fromUrl) {
              t = fromUrl.trim();
            }
          }
        } catch {
          // ignore URL parse failures
        }

        // Handle clients that paste "token=abc123" or "?token=abc123"
        const match = t.match(/(?:^|\?|&|\s)token=([a-f0-9]+)/i);
        if (match?.[1]) {
          t = match[1].trim();
        }

        // Handle accidental "Bearer ..." prefix
        t = t.replace(/^bearer\s+/i, "").trim();
        return t;
      };

      const normalizedToken = normalizeIncomingToken(token);
      if (!normalizedToken) {
        return res.status(400).json({
          success: false,
          message: "Token and new password are required"
        });
      }

      // Both the raw token we generate (32 random bytes encoded as hex) and its SHA256 hash are 64-hex strings.
      // So we cannot reliably tell which one we received. Support both:
      // - tokenHash stored in DB equals sha256(rawToken)
      // - some clients may mistakenly send tokenHash directly
      const normalizedTokenLower = normalizedToken.toLowerCase();
      const sha256OfIncoming = crypto.createHash("sha256").update(normalizedTokenLower).digest("hex");

      const resetRecord = await prisma.passwordResetToken.findFirst({
        where: {
          tokenHash: {
            in: [sha256OfIncoming, normalizedTokenLower]
          },
          usedAt: null,
          expiresAt: {
            gt: new Date()
          }
        }
      });

      if (!resetRecord) {
        return res.status(400).json({
          success: false,
          message: "Invalid or expired reset token"
        });
      }

      const user = await prisma.user.findUnique({
        where: { id: resetRecord.userId },
        select: { id: true }
      });

      if (!user) {
        return res.status(404).json({
          success: false,
          message: "User not found"
        });
      }

      const hashedPassword = await bcrypt.hash(newPassword, 10);

      await prisma.$transaction([
        prisma.user.update({
          where: { id: user.id },
          data: {
            password: hashedPassword,
            mustChangePassword: false,
            tokenVersion: { increment: 1 },
          }
        }),
        prisma.passwordResetToken.update({
          where: { id: resetRecord.id },
          data: { usedAt: new Date() }
        })
      ]);

      return res.status(200).json({
        success: true,
        message: "Password has been reset successfully"
      });
    } catch (error) {
      next(error);
    }
  }

  async me(req: Request, res: Response, next: NextFunction) {
    try {
      // authenticate() attaches the persisted user row, whose identifier is `id`.
      // Older token-only handlers used `userId`; accept both shapes for compatibility.
      const authenticatedUser = (req as any).user;
      const userId = authenticatedUser?.id || authenticatedUser?.userId;
      if (!userId) {
        return res.status(401).json({ success: false, message: "Unauthorized" });
      }
      
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          userDepartment: true,
          roleCode: true
        }
      });

      if (!user) {
        return res.status(404).json({ 
          success: false, 
          message: "User not found" 
        });
      }

      res.status(200).json({
        success: true,
        data: {
          userId: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          department: user.userDepartment,
          role: user.roleCode
        },
      });
    } catch (error) {
      next(error);
    }
  }

  async mfaEnroll(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = (req as any).user?.id;
      if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
      const email = (req as any).user.email;
      const data = await LpPortalMfaService.startEnrollment(userId, email);
      res.json({ success: true, data });
    } catch (error) {
      next(error);
    }
  }

  async mfaConfirmEnrollment(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = (req as any).user?.id;
      const { token } = req.body;
      if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
      if (!token) return res.status(400).json({ success: false, message: "token is required" });
      const data = await LpPortalMfaService.confirmEnrollment(userId, String(token));
      await AuditService.log({ userId, action: "MFA_ENROLLED", entityType: "User", entityId: userId, ipAddress: String((req as any).ip || "").slice(0, 100) || null, userAgent: (req.headers["user-agent"] as string) || null }).catch(() => {});
      res.json({ success: true, data });
    } catch (error: any) {
      try {
        const uid = (req as any).user?.id;
        if (uid) await AuditService.log({ userId: uid, action: "MFA_ENROLMENT_FAILED", entityType: "User", entityId: uid, ipAddress: String((req as any).ip || "").slice(0, 100) || null, userAgent: (req.headers["user-agent"] as string) || null });
      } catch { /* audit must not break the response */ }
      res.status(error.statusCode || 400).json({ success: false, message: error.message });
    }
  }

  /**
   * Sign-out. Tokens are stateless, so this does not revoke anything; it records that the person ended their session
   * (SRD §33 Logout), with the IP and device the request came from.
   */
  async logout(req: Request, res: Response, next: NextFunction) {
    try {
      const userId = (req as any).user?.id;
      if (userId) {
        // Revoke every token issued to this user (sign out everywhere); authenticate rejects stale tokenVersion.
        await prisma.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } });
        await AuditService.log({ userId, action: "LOGOUT", entityType: "User", entityId: userId });
      }
      res.status(200).json({ success: true, message: "Logged out" });
    } catch (error) {
      next(error);
    }
  }

  async mfaVerifyLogin(req: Request, res: Response, next: NextFunction) {
    try {
      const { mfaPendingToken, token } = req.body;
      // Staff and investee sign-ins pass their portal; the LP client sends none and keeps the LP default.
      const mfaPortal: AuthPortal = req.body?.portal ? normalizeAuthPortal(req.body.portal) : "lp";
      const mfaAudit = async (action: string, userId: string | null) => {
        try {
          if (!userId) return;
          await AuditService.log({
            userId,
            action,
            entityType: "User",
            entityId: userId,
            ipAddress: String((req as any).ip || "").slice(0, 100) || null,
            userAgent: (req.headers["user-agent"] as string) || null,
          });
        } catch (_e) {
          /* audit must not break sign-in */
        }
      };
      if (!mfaPendingToken || !token) {
        return res.status(400).json({ success: false, message: "mfaPendingToken and token are required" });
      }
      const userId = await LpPortalMfaService.peekPendingToken(String(mfaPendingToken));
      if (!userId) return res.status(401).json({ success: false, message: "Invalid or expired MFA session" });

      const ok = await LpPortalMfaService.verifyTotp(userId, String(token));
      if (!ok) {
        await mfaAudit("MFA_FAILED", userId);
        const left = await LpPortalMfaService.recordPendingFailure(String(mfaPendingToken));
        return res.status(401).json({ success: false, message: left > 0 ? "Invalid TOTP code" : "Too many incorrect codes. Sign in again." });
      }
      await LpPortalMfaService.consumePendingToken(String(mfaPendingToken));

      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: { role: true },
      });
      if (!user) return res.status(401).json({ success: false, message: "Unauthorized" });

      const availability = userAvailability(user);
      if (availability.ok === false) {
        return res.status(403).json({ success: false, code: availability.code, message: availability.message });
      }

      // The LP membership may have been revoked after the pending MFA token
      // was issued. Re-check portal access before producing a signed JWT.
      const portalCheck = await assertPortalLoginAllowed(mfaPortal, user, String(user.email || ""));
      if (!portalCheck.ok) {
        return res.status(403).json({ success: false, message: portalCheck.message });
      }

      const roleNameFromDb = user.role?.name ? String(user.role.name).trim() : null;
      const roleCodeEffective =
        (user.roleCode && String(user.roleCode).trim()) || roleNameFromDb || null;
      const roleDisplay = roleNameFromDb || roleCodeEffective;
      const jwtToken = signUserJwt(user, roleDisplay, roleCodeEffective, mfaPortal);
      await mfaAudit("MFA_VERIFIED", user.id);
      await prisma.$executeRaw`UPDATE users SET last_login_at = NOW(3), lastSeen = NOW(3) WHERE id = ${user.id}`;

      res.json({
        success: true,
        message: "Logged in successfully",
        token: jwtToken,
        user: {
          id: user.id,
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          department: user.userDepartment,
          role: roleDisplay,
          roleCode: user.roleCode ?? null,
        },
      });
    } catch (error) {
      next(error);
    }
  }
}

export const authController = new AuthController();
