import { createHash, createHmac, randomInt, timingSafeEqual } from "crypto";
import { prisma } from "../../utils/database";
import AuditService from "../AuditService";
import { SourcingAccessService, phaseOf } from "./SourcingAccessService";
import { MultiCurrencyService } from "../MultiCurrencyService";
import { userHasEffectivePermission, isModulePrivilegedUser } from "../../config/cfoModulePermissions";
import { PROCUREMENT_PERMISSIONS as P } from "../../config/procurementPermissions";
import { BidOpenerService } from "./BidOpenerService";

const fail = (message: string, status = 400, code?: string) => Object.assign(new Error(message), { status, code });

/**
 * SRD §16 controlled opening. An authorised user opens the bids after the closing deadline; the opening is time-stamped, the
 * attendees are recorded, and the record is immutable: there is no update or delete path for it, and its hash is stored so that
 * a change made outside the application is detectable (GET /procurement/rfqs/:id/opening/verify).
 * The exchange rates in force at opening are frozen with it, so every later comparison uses the same stated rates.
 */
function recordHash(opening: any, attendees: any[]) {
  const payload = {
    rfqId: opening.rfqId,
    openedAt: new Date(opening.openedAt).toISOString(),
    openedById: opening.openedById,
    notes: opening.notes ?? null,
    submissionsCount: opening.submissionsCount,
    reportingCurrencyCode: opening.reportingCurrencyCode ?? null,
    fxSnapshot: opening.fxSnapshot ?? null,
    attendees: attendees
      .map((a) => ({ userId: a.userId ?? null, name: a.name, role: a.role ?? null, external: !!a.external }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  };
  return createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
}

export class BidOpeningService {
  private static otpHash(rfqId: string, code: string) {
    const secret = process.env.JWT_SECRET;
    if (!secret) throw fail("Bid-opening OTP signing is not configured.", 503, "OTP_NOT_CONFIGURED");
    return createHmac("sha256", secret).update(`${rfqId}:${code}`).digest("hex");
  }

  /** Generate one 10-minute code and email it to every active, designated bid opener. */
  static async requestOtp(user: any, rfqId: string) {
    const ctx = await SourcingAccessService.resolve(user, rfqId);
    const rfq = ctx.rfq;
    if (ctx.openersConfigured ? !ctx.isIssuer : !ctx.canOpen) {
      await SourcingAccessService.recordDenied(user, rfq.id, "request an opening OTP without being a designated issuer", ctx);
      throw fail(ctx.openersConfigured ? "Only the person named to send the opening code for this tender can send it." : "You are not authorised to request a bid-opening OTP.", 403, "NOT_AUTHORISED_TO_OPEN");
    }
    if (!rfq.sealedBidding || rfq.bidOpenedAt || ["CANCELLED", "AWARDED", "COMPLETED"].includes(String(rfq.status).toUpperCase())) {
      throw fail("This sourcing event is not awaiting a sealed bid opening.", 409, "NOT_AWAITING_OPENING");
    }
    if (rfq.closingAt && Date.now() < new Date(rfq.closingAt).getTime()) {
      await SourcingAccessService.recordDenied(user, rfq.id, "request an opening OTP before the closing deadline", ctx);
      throw fail("An opening OTP can be sent only after the submission deadline.", 409, "BEFORE_DEADLINE");
    }
    const recent = await prisma.rfqBidOpeningOtp.findFirst({ where: { rfqId: rfq.id }, orderBy: { createdAt: "desc" } });
    if (recent && Date.now() - new Date(recent.createdAt).getTime() < 60_000) {
      throw fail("An opening OTP was sent recently. Wait one minute before requesting another.", 429, "OTP_RATE_LIMITED");
    }

    const activeUsers = await prisma.user.findMany({ where: { status: "ACTIVE" }, include: { role: true } });
    const named = await BidOpenerService.ids(rfq.id);
    // Named tender: the code goes to the named openers only. Otherwise to everyone holding the bid-opening authority.
    const recipients = activeUsers.filter((candidate: any) => candidate.email && (
      named.configured ? named.openers.includes(candidate.id) : (userHasEffectivePermission(candidate, P.bidsOpen) || isModulePrivilegedUser(candidate))
    ));
    if (!recipients.length) throw fail("No active bid openers have an email address on file.", 409, "NO_OTP_RECIPIENTS");

    const expiresAt = new Date(Date.now() + 10 * 60_000);
    await prisma.rfqBidOpeningOtp.updateMany({ where: { rfqId: rfq.id, consumedAt: null }, data: { consumedAt: new Date() } });

    const { dispatchProcurementNotification } = await import("../ProcurementNotificationService");
    const title = `Tender opening code · ${rfq.rfqNumber}`;
    const delivery = await Promise.all(recipients.map(async (recipient: any) => {
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const challenge = await prisma.rfqBidOpeningOtp.create({ data: {
        rfqId: rfq.id,
        userId: recipient.id,
        codeSha256: this.otpHash(rfq.id, code),
        expiresAt,
      } });
      const body = `<p>A bid-opening OTP was requested for <strong>${String(rfq.rfqNumber).replace(/[&<>"']/g, "")}</strong> — ${String(rfq.title || "").replace(/[&<>"']/g, "")}.</p><p>Your single-use code is <strong style="font-size:24px;letter-spacing:4px">${code}</strong>.</p><p>It expires in 10 minutes. Do not share it. The code unlocks this tender only.</p>`;
      try {
        const result = await dispatchProcurementNotification({
          title, message: `A bid-opening OTP was sent for ${rfq.rfqNumber}.`, type: "PROCUREMENT_BID_OPENING_OTP",
          relatedEntity: "ProcurementRfq", relatedEntityId: rfq.id,
          email: { to: [recipient.email], subject: title, bodyInnerHtml: body },
        });
        if (!result.emailSent) await prisma.rfqBidOpeningOtp.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });
        return result.emailSent;
      } catch (error) {
        // A code that was not successfully delivered must never remain usable.
        await prisma.rfqBidOpeningOtp.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });
        return false;
      }
    }));
    const delivered = delivery.filter(Boolean).length;
    await AuditService.log({ userId: user.id, action: "BID_OPENING_OTP_SENT", entityType: "ProcurementRfq", entityId: rfq.id, newValues: { recipientCount: recipients.length, deliveredCount: delivered, expiresAt: expiresAt.toISOString() } });
    if (!delivered) {
      throw fail("The OTP could not be delivered to an authorised opener.", 502, "OTP_DELIVERY_FAILED");
    }
    return { expiresAt, recipientCount: recipients.length, deliveredCount: delivered };
  }

  private static async verifyOtp(user: any, rfqId: string, inputCode: string) {
    const ctx = await SourcingAccessService.resolve(user, rfqId);
    if (!ctx.canOpen) {
      await SourcingAccessService.recordDenied(user, ctx.rfq.id, "open the bids without being a named opener", ctx);
      throw fail(ctx.openersConfigured ? "Only the people named to open this tender can open its bids." : "You are not authorised to open bids.", 403, "NOT_AUTHORISED_TO_OPEN");
    }
    if (ctx.rfq.closingAt && Date.now() < new Date(ctx.rfq.closingAt).getTime()) throw fail("Bids cannot be opened before the closing deadline.", 409, "BEFORE_DEADLINE");
    const challenge = await prisma.rfqBidOpeningOtp.findFirst({
      where: { rfqId: ctx.rfq.id, userId: user.id, consumedAt: null, expiresAt: { gt: new Date() }, failedAttempts: { lt: 5 } },
      orderBy: { createdAt: "desc" },
    });
    const candidate = String(inputCode || "").trim();
    const hash = candidate.length === 6 && /^\d{6}$/.test(candidate) ? this.otpHash(ctx.rfq.id, candidate) : "";
    const expected = challenge ? Buffer.from(challenge.codeSha256, "hex") : Buffer.alloc(0);
    const actual = hash ? Buffer.from(hash, "hex") : Buffer.alloc(0);
    if (!challenge || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      if (challenge) await prisma.rfqBidOpeningOtp.updateMany({ where: { id: challenge.id, consumedAt: null, failedAttempts: { lt: 5 } }, data: { failedAttempts: { increment: 1 } } });
      await AuditService.log({ userId: user.id, action: "BID_OPENING_OTP_FAILED", entityType: "ProcurementRfq", entityId: ctx.rfq.id, newValues: { challengeId: challenge?.id ?? null, reason: challenge ? "INVALID_CODE" : "MISSING_EXPIRED_OR_LOCKED" } });
      throw fail("The bid-opening OTP is invalid, expired, or locked after five failed attempts.", 422, "INVALID_OPENING_OTP");
    }
    const consumed = await prisma.rfqBidOpeningOtp.updateMany({ where: { id: challenge.id, consumedAt: null, expiresAt: { gt: new Date() }, failedAttempts: { lt: 5 } }, data: { consumedAt: new Date() } });
    if (consumed.count !== 1) {
      await AuditService.log({ userId: user.id, action: "BID_OPENING_OTP_FAILED", entityType: "ProcurementRfq", entityId: ctx.rfq.id, newValues: { challengeId: challenge.id, reason: "ALREADY_USED_OR_EXPIRED" } });
      throw fail("The bid-opening OTP has already been used or expired.", 422, "INVALID_OPENING_OTP");
    }
    await AuditService.log({ userId: user.id, action: "BID_OPENING_OTP_VERIFIED", entityType: "ProcurementRfq", entityId: ctx.rfq.id, newValues: { challengeId: challenge.id } });
  }

  static async open(
    user: any,
    rfqId: string,
    input: { attendees?: Array<{ userId?: string; name?: string; role?: string; external?: boolean }>; notes?: string; otp?: string }
  ) {
    const ctx = await SourcingAccessService.resolve(user, rfqId);
    const rfq = ctx.rfq;
    if (!ctx.canOpen) {
      await SourcingAccessService.recordDenied(user, rfq.id, "open the bids without being a named opener", ctx);
      throw fail(ctx.openersConfigured ? "Only the people named to open this tender can open its bids." : "You are not authorised to open bids. Bid opening is reserved to users holding the bid-opening authority.", 403, "NOT_AUTHORISED_TO_OPEN");
    }
    if (rfq.bidOpenedAt || (await prisma.rfqBidOpening.findUnique({ where: { rfqId: rfq.id } }))) {
      throw fail("The bids of this event have already been opened; the opening record cannot be changed.", 409, "ALREADY_OPENED");
    }
    if (["CANCELLED", "AWARDED", "COMPLETED"].includes(String(rfq.status).toUpperCase())) {
      throw fail(`This event is ${String(rfq.status).toLowerCase()}, so its bids cannot be opened.`, 409);
    }
    if (rfq.closingAt && Date.now() < new Date(rfq.closingAt).getTime()) {
      await SourcingAccessService.recordDenied(user, rfq.id, "open bids before the closing deadline", ctx);
      throw fail("Bids cannot be opened before the closing deadline.", 409, "BEFORE_DEADLINE");
    }

    const settings = await prisma.procurementSettings.findUnique({ where: { id: "default" } }).catch(() => null);
    const minAttendees = Number((settings as any)?.minOpeningAttendees ?? 2);

    // Attendees: the opener is always one; each other internal attendee is a real, active user.
    const wanted = input.attendees ?? [];
    const attendees: Array<{ userId: string | null; name: string; role: string | null; external: boolean }> = [];
    const seen = new Set<string>([user.id]);
    attendees.push({ userId: user.id, name: [user.firstName, user.lastName].filter(Boolean).join(" ") || user.email, role: "Opened the bids", external: false });
    for (const a of wanted) {
      if (a.userId) {
        if (seen.has(a.userId)) continue;
        const u = await prisma.user.findUnique({ where: { id: a.userId }, select: { id: true, firstName: true, lastName: true, email: true, status: true } });
        if (!u) throw fail("An attendee is not a user of this system.");
        if (String(u.status || "ACTIVE").toUpperCase() !== "ACTIVE") throw fail(`${u.firstName} ${u.lastName} is not an active user and cannot be recorded as an attendee.`);
        seen.add(u.id);
        attendees.push({ userId: u.id, name: [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email, role: a.role?.trim() || "Witness", external: false });
      } else {
        const name = String(a.name ?? "").trim();
        if (!name) continue;
        attendees.push({ userId: null, name: name.slice(0, 191), role: a.role?.trim() || "Observer", external: true });
      }
    }
    if (attendees.length < minAttendees) {
      throw fail(`Bid opening needs at least ${minAttendees} attendees on record (you and ${minAttendees - 1} more); ${attendees.length} given.`, 400, "ATTENDEES_REQUIRED");
    }

    // The committee locks at opening, so an event opened without one can never be evaluated. Refuse before the code is spent.
    const committeeSize = await prisma.rfqEvaluationMember.count({ where: { rfqId: rfq.id } });
    const needed = Math.max(1, Number((rfq as any).minEvaluators ?? 1));
    if (committeeSize < needed) {
      throw fail(`Appoint the evaluation committee before opening the bids: ${needed} member${needed === 1 ? " is" : "s are"} needed, ${committeeSize} appointed. The committee cannot be changed once the bids are opened.`, 409, "COMMITTEE_REQUIRED");
    }

    await this.verifyOtp(user, rfq.id, input.otp || "");

    const live = await prisma.vendorQuotation.findMany({
      where: { procurementRfqId: rfq.id, status: { in: ["SUBMITTED", "UNDER_REVIEW"] } },
      select: { id: true, currencyCode: true },
    });

    // The rates in force now, frozen with the opening.
    const reportingCurrency =
      (rfq.reportingCurrencyId ? await prisma.currency.findUnique({ where: { id: rfq.reportingCurrencyId } }) : null) ||
      (await prisma.currency.findFirst({ where: { isDefault: true } }));
    const fx: Record<string, { rate: number | null; asOf: string }> = {};
    if (reportingCurrency) {
      for (const code of [...new Set(live.map((q) => q.currencyCode))]) {
        const cur = await prisma.currency.findFirst({ where: { code } });
        let rate: number | null = null;
        if (cur) {
          try {
            rate = (await MultiCurrencyService.convertCurrency({ amount: 1, fromCurrencyId: cur.id, toCurrencyId: reportingCurrency.id, date: new Date() })).exchangeRate;
          } catch {
            rate = null;
          }
        }
        fx[code] = { rate, asOf: new Date().toISOString() };
      }
    }

    const openedAt = new Date();
    const created = await prisma.$transaction(async (tx) => {
      const opening = await tx.rfqBidOpening.create({
        data: {
          rfqId: rfq.id,
          openedAt,
          openedById: user.id,
          notes: input.notes?.trim() || null,
          submissionsCount: live.length,
          reportingCurrencyCode: reportingCurrency?.code ?? null,
          fxSnapshot: fx as any,
        },
      });
      const rows = [];
      for (const a of attendees) rows.push(await tx.rfqBidOpeningAttendee.create({ data: { openingId: opening.id, userId: a.userId, name: a.name, role: a.role, external: a.external } }));
      const hash = recordHash(opening, rows);
      await tx.$executeRawUnsafe("UPDATE rfq_bid_openings SET record_sha256 = ? WHERE id = ?", hash, opening.id);
      // Criteria lock at opening. An event opened with none would stay unscoreable for good, so the standard price-only rule
      // (lowest comparable total scores 100) is recorded for it and the audit trail says so.
      if (!(await tx.rfqEvaluationCriterion.count({ where: { rfqId: rfq.id } }))) {
        await tx.rfqEvaluationCriterion.create({ data: { rfqId: rfq.id, code: "PRICE", name: "Price", category: "PRICE", kind: "PRICE", weight: 100, maxScore: 100, mandatory: false, sortOrder: 0, description: "Applied automatically at opening: no criteria had been set. The lowest comparable total scores 100." } as any });
        await AuditService.log({ userId: user.id, action: "UPDATE", entityType: "ProcurementRfq", entityId: rfq.id, newValues: { evaluationCriteria: "Price (100%) applied at opening because none were set" } }).catch(() => undefined);
      }
      await tx.procurementRfq.update({
        where: { id: rfq.id },
        data: {
          bidOpenedAt: openedAt,
          bidOpenedById: user.id,
          sealedBidding: true,
          criteriaLockedAt: openedAt,
          bidOpeningAttendeesJson: { attendees: attendees.map((a) => ({ name: a.name, role: a.role })), notes: input.notes ?? null, openedAt: openedAt.toISOString() } as any,
        },
      });
      // The opening is event-wide. Revoke every other opener's emailed challenge at the same
      // commit so a second designated user cannot reuse a code after the tender has opened.
      await tx.rfqBidOpeningOtp.updateMany({ where: { rfqId: rfq.id, consumedAt: null }, data: { consumedAt: openedAt } });
      return { opening: { ...opening, recordSha256: hash }, attendees: rows };
    });
    { const { ProcurementLifecycleService } = await import("../status/ProcurementLifecycleService"); await ProcurementLifecycleService.advanceRfq(rfq.id, "UNDER_EVALUATION"); }

    await AuditService.log({
      userId: user.id,
      action: "OPEN_BIDS",
      entityType: "ProcurementRfq",
      entityId: rfq.id,
      newValues: { openedAt: openedAt.toISOString(), submissions: live.length, attendees: attendees.map((a) => a.name), sha256: created.opening.recordSha256 },
    });
    return this.describe(rfq.id);
  }

  /** The opening record: public knowledge to procurement staff (who opened, when, in whose presence), never the submissions. */
  static async describe(rfqId: string) {
    const opening = await prisma.rfqBidOpening.findUnique({ where: { rfqId } });
    if (!opening) return null;
    const attendees = await prisma.rfqBidOpeningAttendee.findMany({ where: { openingId: opening.id }, orderBy: { createdAt: "asc" } });
    const opener = await prisma.user.findUnique({ where: { id: opening.openedById }, select: { firstName: true, lastName: true, email: true } });
    return {
      id: opening.id,
      rfqId,
      openedAt: opening.openedAt,
      openedBy: { id: opening.openedById, name: [opener?.firstName, opener?.lastName].filter(Boolean).join(" ") || opener?.email || null },
      notes: opening.notes,
      submissionsCount: opening.submissionsCount,
      reportingCurrencyCode: opening.reportingCurrencyCode,
      fxSnapshot: opening.fxSnapshot,
      attendees: attendees.map((a) => ({ id: a.id, userId: a.userId, name: a.name, role: a.role, external: a.external })),
      recordSha256: (opening as any).recordSha256 ?? null,
    };
  }

  /**
   * A quotation in a currency that had no exchange rate at opening cannot be compared. An authorised user may state the rate to
   * compare at, with a reason; it is recorded and audited, shown in the comparison, and never changes the opening record itself.
   */
  static async setFxRate(user: any, rfqId: string, input: { currency: string; rate: number; reason: string }) {
    const ctx = await SourcingAccessService.resolve(user, rfqId);
    if (!ctx.canOpen) throw fail("Only a user holding the bid-opening authority states an exchange rate.", 403);
    if (ctx.sealed) throw fail("The bids have not been opened.", 409);
    const code = String(input.currency ?? "").toUpperCase();
    const rate = Number(input.rate);
    if (!code || !Number.isFinite(rate) || rate <= 0) throw fail("Give the currency and a rate above zero.");
    if (String(input.reason ?? "").trim().length < 5) throw fail("Say where the rate comes from.");
    const opening = await prisma.rfqBidOpening.findUnique({ where: { rfqId } });
    if (opening?.reportingCurrencyCode && code === opening.reportingCurrencyCode) throw fail("That is the reporting currency.");
    const next = { ...((ctx.rfq.fxOverrides as any) || {}), [code]: { rate, reason: String(input.reason).trim(), setById: user.id, setAt: new Date().toISOString() } };
    await prisma.procurementRfq.update({ where: { id: rfqId }, data: { fxOverrides: next as any } });
    await AuditService.log({ userId: user.id, action: "SET_FX_RATE", entityType: "ProcurementRfq", entityId: rfqId, newValues: { currency: code, rate, reason: input.reason } });
    return next;
  }

  /** Recomputes the record's hash: false means it was changed after it was written. */
  static async verify(rfqId: string) {
    const opening = await prisma.rfqBidOpening.findUnique({ where: { rfqId } });
    if (!opening) return { opened: false, intact: null as boolean | null };
    const attendees = await prisma.rfqBidOpeningAttendee.findMany({ where: { openingId: opening.id } });
    const now = recordHash(opening, attendees);
    return { opened: true, intact: now === (opening as any).recordSha256, recordSha256: (opening as any).recordSha256, recomputed: now };
  }

  static phase(rfq: any) {
    return phaseOf(rfq);
  }
}
