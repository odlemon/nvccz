import { createHash, randomBytes } from "crypto";
import bcrypt from "bcrypt";
import { prisma } from "../utils/database";
import { emailTransport, getFromAddress } from "../config/email.config";
import { buildPortfolioEmailDocument, portfolioEmailLogoAttachment, portfolioPortalUrl } from "../utils/portfolioEmailBranding";
import { escapeHtmlForEmail } from "../utils/newsletterEmailLayout";

export class InvesteePortalWorkflowError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

export class InvesteePortalWorkflowService {
  static async companyForUser(userId: string, options: { include?: any; select?: any } = {}): Promise<any> {
    return prisma.portfolioCompany.findFirst({
      where: { OR: [{ userId }, { teamMembers: { some: { userId, status: "ACTIVE" } } }] },
      ...(options.select ? { select: options.select } : {}),
      ...(options.include ? { include: options.include } : {}),
    });
  }

  static async listForecasts(userId: string) {
    const company = await this.companyForUser(userId, { select: { id: true } });
    // An applicant whose company is not onboarded yet simply has no forecasts: an empty list, not a 404.
    if (!company) return [];
    return prisma.investeeForecast.findMany({
      where: { portfolioCompanyId: company.id },
      orderBy: [{ updatedAt: "desc" }, { title: "asc" }],
      select: { id: true, title: true, scenario: true, currency: true, periodStart: true, horizonMonths: true, data: true, createdAt: true, updatedAt: true },
    });
  }

  static async saveForecast(userId: string, input: { title: string; scenario: string; currency: string; periodStart: Date; horizonMonths: number; data: any }) {
    const company = await this.companyForUser(userId, { select: { id: true } });
    if (!company) throw new InvesteePortalWorkflowError("No portfolio company is linked to this account.", 404);
    return prisma.investeeForecast.upsert({
      where: { portfolioCompanyId_scenario_title: { portfolioCompanyId: company.id, scenario: input.scenario, title: input.title } },
      create: { portfolioCompanyId: company.id, createdById: userId, ...input },
      update: { createdById: userId, currency: input.currency, periodStart: input.periodStart, horizonMonths: input.horizonMonths, data: input.data },
      select: { id: true, title: true, scenario: true, currency: true, periodStart: true, horizonMonths: true, data: true, createdAt: true, updatedAt: true },
    });
  }

  static async listTeam(userId: string) {
    const company = await this.companyForUser(userId, { include: { user: { select: { id: true, firstName: true, lastName: true, email: true } } } });
    // Not onboarded yet: report that plainly instead of a 404 the portal would have to treat as an error.
    if (!company) return { companyLinked: false, companyName: null, owner: null, members: [] };
    const rows = await prisma.investeeCompanyTeamMember.findMany({
      where: { portfolioCompanyId: company.id },
      include: { user: { select: { firstName: true, lastName: true, email: true } } },
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
    });
    return {
      companyName: company.name,
      owner: { name: [company.user.firstName, company.user.lastName].filter(Boolean).join(" "), email: company.user.email },
      members: rows.map(row => ({ id: row.id, name: row.user ? [row.user.firstName, row.user.lastName].filter(Boolean).join(" ") : row.invitedName, email: row.invitedEmail, status: row.status, invitedAt: row.createdAt, expiresAt: row.expiresAt, acceptedAt: row.acceptedAt })),
    };
  }

  static async inviteTeamMember(userId: string, input: { email: string; name: string }) {
    const company = await prisma.portfolioCompany.findUnique({ where: { userId }, include: { user: { select: { firstName: true, lastName: true } } } });
    if (!company) throw new InvesteePortalWorkflowError("Only the company account owner can invite team members.", 403);
    const email = input.email.trim().toLowerCase();
    const name = input.name.trim();
    if (!/^\S+@\S+\.\S+$/.test(email) || !name) throw new InvesteePortalWorkflowError("Enter a valid name and email address.");
    if (email === company.contactEmail?.trim().toLowerCase()) throw new InvesteePortalWorkflowError("The company contact cannot invite itself.");
    const previous = await prisma.investeeCompanyTeamMember.findUnique({ where: { portfolioCompanyId_invitedEmail: { portfolioCompanyId: company.id, invitedEmail: email } } });
    if (previous?.status === "ACTIVE") throw new InvesteePortalWorkflowError("This person already has company portal access.", 409);
    if (previous?.status === "INVITED" && previous.expiresAt && previous.expiresAt > new Date()) throw new InvesteePortalWorkflowError("An invitation to this email is already pending.", 409);

    const token = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const member = previous
      ? await prisma.investeeCompanyTeamMember.update({ where: { id: previous.id }, data: { userId: null, invitedName: name, invitedById: userId, tokenHash, status: "INVITED", expiresAt, acceptedAt: null } })
      : await prisma.investeeCompanyTeamMember.create({ data: { portfolioCompanyId: company.id, invitedEmail: email, invitedName: name, invitedById: userId, tokenHash, status: "INVITED", expiresAt } });

    const invitationUrl = portfolioPortalUrl("investee", `/investee-invitation/${token}`);
    const safeName = escapeHtmlForEmail(name);
    const safeCompany = escapeHtmlForEmail(company.name);
    const safeUrl = escapeHtmlForEmail(invitationUrl);
    const html = buildPortfolioEmailDocument({
      title: `Join ${company.name} on the NVCCZ Investee Portal`,
      preheader: "A company administrator invited you to access the NVCCZ Investee Portal.",
      bodyHtml: `<p>Hello ${safeName},</p><p>${safeCompany} has invited you to collaborate in its NVCCZ Investee Portal workspace. Accept the invitation within seven days to set up or link your account.</p><p style="margin:24px 0;"><a href="${safeUrl}" style="display:inline-block;padding:12px 20px;background:#17365d;color:#ffffff;text-decoration:none;font-weight:700;">Review invitation</a></p><p>If you were not expecting this invitation, ignore this email. No company records are shared until the invitation is accepted.</p>`,
      footerNote: "This invitation is intended for the named recipient and expires in seven days.",
    });
    try {
      await emailTransport.sendMail({ from: getFromAddress("investment"), to: email, subject: "NVCCZ Investee Portal invitation", html, attachments: [portfolioEmailLogoAttachment()] });
    } catch {
      await prisma.investeeCompanyTeamMember.update({ where: { id: member.id }, data: { status: "DELIVERY_FAILED", tokenHash: null } });
      throw new InvesteePortalWorkflowError("Invitation email could not be sent. Check the configured mail service and try again.", 502);
    }
    return { id: member.id, name, email, status: "INVITED", invitedAt: member.createdAt, expiresAt };
  }

  static async revokeInvitation(userId: string, memberId: string) {
    const company = await prisma.portfolioCompany.findUnique({ where: { userId }, select: { id: true } });
    if (!company) throw new InvesteePortalWorkflowError("Only the company account owner can manage invitations.", 403);
    const member = await prisma.investeeCompanyTeamMember.findFirst({ where: { id: memberId, portfolioCompanyId: company.id, status: "INVITED" } });
    if (!member) throw new InvesteePortalWorkflowError("Pending invitation not found.", 404);
    await prisma.investeeCompanyTeamMember.update({ where: { id: member.id }, data: { status: "REVOKED", tokenHash: null } });
  }

  /** Support request from an investee user: in-app notification + email to fund investment staff, and a confirmation email to the sender. */
  static async submitSupportRequest(userId: string, input: { category: string; subject: string; message: string }) {
    const linkedCompany = await this.companyForUser(userId, { select: { id: true, name: true, fund: { select: { name: true } } } });
    const sender = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, firstName: true, lastName: true } });
    if (!sender) throw new InvesteePortalWorkflowError("Account not found.", 404);
    const senderName = [sender.firstName, sender.lastName].filter(Boolean).join(" ") || sender.email;
    // Applicants whose company is not onboarded yet still need help: fall back to their application's business name.
    let company: { id: string | null; name: string; fund?: { name: string } | null } | null = linkedCompany;
    if (!company) {
      const application = await prisma.application.findFirst({ where: { applicantEmail: sender.email }, orderBy: { createdAt: "desc" }, select: { id: true, businessName: true } });
      company = { id: null, name: application?.businessName || senderName, fund: null };
    }
    const reference = `SUP-${Date.now().toString(36).toUpperCase()}${randomBytes(2).toString("hex").toUpperCase()}`;
    const staff = await prisma.user.findMany({
      where: { userDepartment: "Investments", roleCode: { in: ["BOARD_CHAIR", "CIO", "INV_ANALYST"] } },
      select: { id: true, email: true, firstName: true, lastName: true },
    });
    const title = `Support request: ${input.subject}`;
    const preview = input.message.length > 400 ? `${input.message.slice(0, 397)}...` : input.message;
    if (staff.length) {
      await prisma.notification.createMany({
        data: staff.map(user => ({
          userId: user.id,
          type: "INVESTEE_SUPPORT_REQUEST",
          title,
          message: `${company.name} (${senderName}): ${preview}`,
          relatedEntity: company.id ? "PortfolioCompany" : null,
          relatedEntityId: company.id,
          data: { reference, category: input.category, companyId: company.id, companyName: company.name, fundName: company.fund?.name || null, fromName: senderName, fromEmail: sender.email, subject: input.subject, message: input.message },
        })),
      });
    }
    const safe = escapeHtmlForEmail;
    const detailsHtml = `<p><strong>${safe(company.name)}</strong>${company.fund?.name ? ` (${safe(company.fund.name)})` : ""} sent a support request.</p><p><strong>Reference:</strong> ${safe(reference)}<br><strong>Topic:</strong> ${safe(input.category)}<br><strong>From:</strong> ${safe(senderName)} &lt;${safe(sender.email)}&gt;<br><strong>Subject:</strong> ${safe(input.subject)}</p><p style="white-space:pre-wrap;">${safe(input.message)}</p>`;
    let emailed = 0;
    if (staff.length) {
      try {
        await emailTransport.sendMail({
          from: getFromAddress("investment"),
          to: staff.map(user => `"${[user.firstName, user.lastName].filter(Boolean).join(" ") || user.email}" <${user.email}>`).join(", "),
          replyTo: sender.email,
          subject: `[${reference}] ${title}`,
          html: buildPortfolioEmailDocument({ title: "Investee support request", preheader: title, bodyHtml: `${detailsHtml}<p>Reply to this email to respond to the sender directly.</p>` }),
          attachments: [portfolioEmailLogoAttachment()],
        });
        emailed = staff.length;
      } catch (error) {
        console.error("[submitSupportRequest] staff email failed:", error);
      }
    }
    try {
      await emailTransport.sendMail({
        from: getFromAddress("investment"),
        to: sender.email,
        subject: `We received your support request ${reference}`,
        html: buildPortfolioEmailDocument({ title: "Support request received", preheader: `Reference ${reference}`, bodyHtml: `<p>Hello ${safe(sender.firstName || senderName)},</p><p>Your request has been passed to the fund team and they will reply by email.</p><p><strong>Reference:</strong> ${safe(reference)}<br><strong>Subject:</strong> ${safe(input.subject)}</p>` }),
        attachments: [portfolioEmailLogoAttachment()],
      });
    } catch (error) {
      console.error("[submitSupportRequest] confirmation email failed:", error);
    }
    if (!staff.length) throw new InvesteePortalWorkflowError("No fund staff are available to receive support requests. Please email your fund manager directly.", 503);
    return { reference, notified: staff.length, emailed };
  }

  static async previewInvitation(token: string) {
    if (!/^[a-f0-9]{64}$/i.test(token)) throw new InvesteePortalWorkflowError("This invitation link is invalid or expired.", 404);
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const invite = await prisma.investeeCompanyTeamMember.findUnique({ where: { tokenHash }, include: { portfolioCompany: { select: { name: true } } } });
    if (!invite || invite.status !== "INVITED" || !invite.expiresAt || invite.expiresAt <= new Date()) throw new InvesteePortalWorkflowError("This invitation link is invalid or expired.", 404);
    return { inviteeName: invite.invitedName, email: invite.invitedEmail, companyName: invite.portfolioCompany.name, expiresAt: invite.expiresAt };
  }

  static async acceptInvitation(input: { token: string; firstName?: string; lastName?: string; password?: string }) {
    const token = String(input.token || "");
    if (!/^[a-f0-9]{64}$/i.test(token)) throw new InvesteePortalWorkflowError("This invitation link is invalid or expired.", 404);
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const invite = await prisma.investeeCompanyTeamMember.findUnique({ where: { tokenHash } });
    if (!invite || invite.status !== "INVITED" || !invite.expiresAt || invite.expiresAt <= new Date()) throw new InvesteePortalWorkflowError("This invitation link is invalid or expired.", 404);
    const existing = await prisma.user.findUnique({ where: { email: invite.invitedEmail }, include: { role: { select: { name: true } } } });
    let userId = existing?.id;
    if (existing) {
      const roleName = String(existing.role?.name || existing.roleCode || "").toLowerCase();
      if (!/applicant|investee/.test(roleName)) throw new InvesteePortalWorkflowError("This email belongs to an account that cannot join the Investee Portal.", 409);
    } else {
      const password = String(input.password || "");
      if (password.length < 12) throw new InvesteePortalWorkflowError("Choose a password with at least 12 characters.");
      const role = await prisma.role.findFirst({ where: { name: "Applicant" }, select: { id: true } });
      if (!role) throw new InvesteePortalWorkflowError("The Investee Portal account role is not configured.", 500);
      const firstName = String(input.firstName || invite.invitedName.split(/\s+/)[0] || "").trim();
      const lastName = String(input.lastName || invite.invitedName.split(/\s+/).slice(1).join(" ") || "").trim();
      if (!firstName || !lastName) throw new InvesteePortalWorkflowError("Enter your first and last name.");
      userId = (await prisma.user.create({ data: { firstName, lastName, email: invite.invitedEmail, password: await bcrypt.hash(password, 12), roleId: role.id, roleCode: "applicant", userDepartment: "Investee", status: "ACTIVE" }, select: { id: true } })).id;
    }
    if (!userId) throw new InvesteePortalWorkflowError("Could not link the invitation to an account.", 500);
    await prisma.$transaction([prisma.investeeCompanyTeamMember.update({ where: { id: invite.id }, data: { userId, status: "ACTIVE", acceptedAt: new Date(), tokenHash: null } })]);
    const company = await prisma.portfolioCompany.findUnique({ where: { id: invite.portfolioCompanyId }, select: { name: true } });
    return { email: invite.invitedEmail, companyName: company?.name || "company" };
  }
}
