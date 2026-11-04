// @ts-nocheck
import nodemailer from 'nodemailer';

// Deployments without MAIL_PROVIDER keep their current ZeptoMail connection.
// Brevo credentials belong in the environment, never in source control.
const selectedMailProvider = String(process.env.MAIL_PROVIDER || "zeptomail").trim().toLowerCase();
const legacyEmailConfig = {
  smtp: {
    host: process.env.ZEPTO_SMTP_HOST?.trim() || "smtp.zeptomail.com",
    port: 587,
    auth: {
      user: process.env.ZEPTO_SMTP_USER?.trim() || "emailapikey",
      pass: process.env.ZEPTO_SMTP_KEY?.trim() || "",
    },
  },

  // SMTP From address (domain). Names are NOT hardcoded — see fromNames.
  fromAddress: process.env.EMAIL_FROM_ADDRESS || "noreply@matanho.com",

  fromNames: {
    verification:
      process.env.EMAIL_FROM_NAME_DEFAULT ||
      process.env.COMPANY_NAME_SHORT ||
      "Notifications",
    security: process.env.COMPANY_NAME_SHORT
      ? `${process.env.COMPANY_NAME_SHORT} Security`
      : process.env.EMAIL_FROM_NAME_DEFAULT || "Security",
    notifications:
      process.env.EMAIL_FROM_NAME_DEFAULT ||
      process.env.COMPANY_NAME_SHORT ||
      "Notifications",
    investment:
      process.env.EMAIL_FROM_NAME_INVESTMENT ||
      process.env.COMPANY_NAME_SHORT ||
      "Investment Team",
    payroll:
      process.env.EMAIL_FROM_NAME_PAYROLL ||
      process.env.COMPANY_NAME_SHORT ||
      "Payroll Team",
    procurement:
      process.env.EMAIL_FROM_NAME_PROCUREMENT ||
      process.env.COMPANY_NAME_SHORT ||
      "Procurement Team",
    finance:
      process.env.EMAIL_FROM_NAME_FINANCE ||
      process.env.COMPANY_NAME_SHORT ||
      "Finance Team",
    events: "ZB Events Team",
    it:
      process.env.EMAIL_FROM_NAME_IT ||
      process.env.COMPANY_NAME_SHORT ||
      "IT Team",
    platform:
      process.env.EMAIL_FROM_NAME_PLATFORM ||
      process.env.COMPANY_NAME_SHORT ||
      "Investment Platform",
    default:
      process.env.EMAIL_FROM_NAME_DEFAULT ||
      process.env.COMPANY_NAME_SHORT ||
      "Notifications",
  },
};

export const emailConfig = {
  ...legacyEmailConfig,
  provider: selectedMailProvider,
  smtp: selectedMailProvider === "brevo" ? {
    host: process.env.BREVO_SMTP_HOST?.trim() || "smtp-relay.brevo.com",
    port: Number(process.env.BREVO_SMTP_PORT || 587),
    auth: {
      user: process.env.BREVO_SMTP_USER?.trim() || "",
      pass: process.env.BREVO_SMTP_KEY?.trim() || "",
    },
  } : legacyEmailConfig.smtp,
};

export function assertEmailConfiguration(): void {
  if (emailConfig.provider === "zeptomail" && !emailConfig.smtp.auth.pass) {
    throw new Error("ZeptoMail is not configured: add ZEPTO_SMTP_KEY to the backend environment");
  }
  if (!["brevo", "zeptomail"].includes(emailConfig.provider)) {
    throw new Error("MAIL_PROVIDER must be brevo or zeptomail");
  }
  if (emailConfig.provider === "brevo") {
    const missing = [
      !emailConfig.smtp.auth.user && "BREVO_SMTP_USER",
      !emailConfig.smtp.auth.pass && "BREVO_SMTP_KEY",
      !process.env.EMAIL_FROM_ADDRESS?.trim() && "EMAIL_FROM_ADDRESS (a verified Brevo sender)",
    ].filter(Boolean);
    if (missing.length) throw new Error(`Brevo is not configured: add ${missing.join(", ")} to the backend .env`);
    if (![587, 465, 2525].includes(emailConfig.smtp.port)) {
      throw new Error("BREVO_SMTP_PORT must be 587, 465, or 2525");
    }
  }
}

export const emailTransport = nodemailer.createTransport({
  host: emailConfig.smtp.host,
  port: emailConfig.smtp.port,
  secure: emailConfig.smtp.port === 465,
  requireTLS: emailConfig.smtp.port !== 465,
  connectionTimeout: 20000,
  greetingTimeout: 20000,
  socketTimeout: 30000,
  auth: {
    user: emailConfig.smtp.auth.user,
    pass: emailConfig.smtp.auth.pass,
  },
  tls: {
    rejectUnauthorized: String(process.env.ZEPTO_SMTP_TLS_REJECT_UNAUTHORIZED || "true").toLowerCase() !== "false",
    minVersion: "TLSv1.2",
  },
});

const configuredSendMail = emailTransport.sendMail.bind(emailTransport);
emailTransport.sendMail = async (options = {}) => {
  assertEmailConfiguration();
  return configuredSendMail(options);
};

/**
 * ---------------------------------------------------------------------------
 * Outbound-mail safety interceptor
 * ---------------------------------------------------------------------------
 * This module exports ONE transport, and 52 call sites across 9 services use
 * it — AuthController, EmailNotificationService, LpPortalInviteService,
 * FundraisingMailerService and others. The only place every recipient can be
 * intercepted at once is here.
 *
 * OFF BY DEFAULT. With MAIL_REDIRECT_ENFORCE unset, sendMail is untouched and
 * production behaviour is exactly what it was.
 *
 * With MAIL_REDIRECT_ENFORCE=true:
 *   MAIL_REDIRECT_TO set   -> every to/cc/bcc is replaced by that one address.
 *                             The real recipients survive in the subject and in
 *                             an X-Original-To header, so a test can still
 *                             assert who the message was addressed to.
 *   MAIL_REDIRECT_TO unset -> NOTHING is sent. The message is logged and a
 *                             nodemailer-shaped result is returned, because
 *                             callers read .messageId and .response.
 *
 * Fail-closed is deliberate. A half-configured guard that quietly delivers is
 * worse than no guard, because it gets trusted: LP invitations and payslip
 * notices go to real people, and this transport has live SMTP credentials.
 */
const MAIL_ENFORCE = String(process.env.MAIL_REDIRECT_ENFORCE || "").toLowerCase() === "true";
const MAIL_REDIRECT_TO = String(process.env.MAIL_REDIRECT_TO || "").trim();
const MAIL_ALLOW_EVENT_INVITATIONS = String(process.env.MAIL_ALLOW_EVENT_INVITATIONS || "").toLowerCase() === "true";

if (MAIL_ENFORCE) {
  const realSendMail = emailTransport.sendMail.bind(emailTransport);

  /** nodemailer accepts a string, an {name,address} object, or an array of either. */
  const flatten = (v) => {
    if (!v) return "";
    if (Array.isArray(v)) return v.map(flatten).filter(Boolean).join(", ");
    if (typeof v === "string") return v;
    return v.address || "";
  };

  emailTransport.sendMail = async (options = {}) => {
    const original = ["to", "cc", "bcc"]
      .map((k) => flatten(options[k]))
      .filter(Boolean)
      .join("; ");
    const subject = options.subject || "";

    // Local Events UAT can send the two approved event messages, while
    // unrelated application notifications remain blocked.
    if (MAIL_ALLOW_EVENT_INVITATIONS && (/^You're Invited:/i.test(String(subject)) || /^Save the date:/i.test(String(subject)))) {
      console.warn("[mail:ALLOW] Sending an approved local Events email to its intended recipient.");
      return realSendMail(options);
    }

    if (!MAIL_REDIRECT_TO) {
      console.warn(
        `[mail:BLOCKED] to="${original}" subject="${subject}" — MAIL_REDIRECT_ENFORCE is on and MAIL_REDIRECT_TO is not set, so nothing was sent.`,
      );
      return {
        messageId: `<blocked-${Date.now()}@mail-guard.local>`,
        accepted: [],
        rejected: [],
        pending: [],
        response: "250 Blocked by MAIL_REDIRECT_ENFORCE (MAIL_REDIRECT_TO is not configured)",
        envelope: { from: options.from, to: [] },
      };
    }

    console.warn(`[mail:REDIRECT] to="${original}" -> ${MAIL_REDIRECT_TO} subject="${subject}"`);
    return realSendMail({
      ...options,
      to: MAIL_REDIRECT_TO,
      cc: undefined,
      bcc: undefined,
      subject: `[TEST -> ${original}] ${subject}`,
      headers: { ...(options.headers || {}), "X-Original-To": original },
    });
  };

  console.warn(
    MAIL_REDIRECT_TO
      ? `[mail-guard] ACTIVE — every outbound message is redirected to ${MAIL_REDIRECT_TO}`
      : MAIL_ALLOW_EVENT_INVITATIONS
        ? `[mail-guard] ACTIVE — only Events invitations and Save the Date announcements may be sent; all other outbound mail is blocked.`
        : `[mail-guard] ACTIVE — outbound mail is BLOCKED. Set MAIL_REDIRECT_TO to deliver to a single inbox instead.`,
  );
}

export async function verifyEmailConnection(): Promise<boolean> {
  try {
    assertEmailConfiguration();
    await emailTransport.verify();
    console.log("✅ Email transport connection verified successfully");
    return true;
  } catch (error: any) {
    console.error("❌ Email transport connection failed:", error);
    return false;
  }
}

export function getFromAddress(
  module: keyof typeof emailConfig.fromNames | "default" = "default"
): { name: string; address: string } {
  return {
    name: emailConfig.fromNames[module] || emailConfig.fromNames.default,
    // Events are a separate client-facing mail stream. Keep their sender
    // domain independent from the platform-wide default.
    address: module === "events"
      ? (process.env.EMAIL_FROM_ADDRESS_EVENTS?.trim() || "events@matanho.com")
      : emailConfig.fromAddress,
  };
}

/** Company short name from env — for email body / public pages. */
export function getCompanyShortName(): string {
  return process.env.COMPANY_NAME_SHORT || process.env.EMAIL_FROM_NAME_DEFAULT || "Investment Platform";
}
