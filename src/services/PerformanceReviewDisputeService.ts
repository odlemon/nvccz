// @ts-nocheck
/**
 * Performance review disputes and HR calibration (UAT PM-09-003, PM-09-004, PM-09-007, PM-13-003).
 *
 * The agreed manager rating on performance_reviews.ratingValue is never rewritten. A calibration or an amended dispute
 * outcome is stored beside it (calibratedRatingValue + reason + who/when), and the final rating shown is
 * calibrated ?? agreed. Tables/columns come from migration 20261127220000_performance_review_disputes_calibration and
 * are read with raw SQL so nothing depends on regenerating the shared Prisma client.
 */
import { randomUUID } from "crypto";
import { prisma } from "../utils/database";
import { perfScopeOf, isPerfAdmin } from "./PerformanceScope";
import { rawRatingBandLabel } from "./performanceScorecardSupport";
import AuditService from "./AuditService";

const MIN_REASON = 30;
const MIN_DECISION = 20;

export class DisputeError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

const isHr = (user: any) => perfScopeOf(user) === "organization" || isPerfAdmin(user);
const name = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(" ") || u?.email || "Someone";
const n = (v: any) => (v == null ? null : Number(v));

async function notify(userIds: (string | null | undefined)[], title: string, message: string, reviewId: string, disputeId?: string) {
  const ids = [...new Set(userIds.filter(Boolean))] as string[];
  if (!ids.length) return;
  try {
    await prisma.notification.createMany({
      data: ids.map((userId) => ({
        title,
        message,
        type: "PERFORMANCE_REVIEW_DISPUTE",
        userId,
        data: { reviewId, disputeId: disputeId || null, path: `/performance/reviews?review=${reviewId}` },
        relatedEntity: "PerformanceReview",
        relatedEntityId: reviewId,
      })),
    });
  } catch (e: any) {
    console.warn("[performance-disputes] notification failed", e?.message);
  }
}

/** HR recipients: active users holding the HR Manager role (the organisation-wide people owners). */
async function hrUserIds(): Promise<string[]> {
  const rows = await prisma.user.findMany({
    where: { status: "ACTIVE", role: { name: { in: ["HR Manager", "HR", "Human Resources"] } } },
    select: { id: true },
    take: 50,
  }).catch(() => [] as any[]);
  return rows.map((u: any) => u.id);
}

function shape(row: any) {
  if (!row) return row;
  return {
    ...row,
    originalRating: n(row.originalRating),
    amendedRating: n(row.amendedRating),
    originalRatingLabel: rawRatingBandLabel(n(row.originalRating)),
    amendedRatingLabel: rawRatingBandLabel(n(row.amendedRating)),
  };
}

export class PerformanceReviewDisputeService {
  static async calibration(reviewId: string) {
    const rows: any[] = await prisma.$queryRawUnsafe(
      "SELECT `calibratedRatingValue`,`calibrationReason`,`calibratedById`,`calibratedAt` FROM `performance_reviews` WHERE `id`=?",
      reviewId
    );
    const r = rows[0] || {};
    return {
      calibratedRatingValue: n(r.calibratedRatingValue),
      calibrationReason: r.calibrationReason ?? null,
      calibratedById: r.calibratedById ?? null,
      calibratedAt: r.calibratedAt ?? null,
    };
  }

  private static async loadReview(reviewId: string) {
    const review = await prisma.performanceReview.findUnique({
      where: { id: reviewId },
      select: { id: true, title: true, revieweeId: true, reviewerId: true, ratingValue: true, isLocked: true },
    });
    if (!review) throw new DisputeError("Performance review not found", 404);
    return review;
  }

  private static async assertCanSee(review: any, user: any) {
    if (isHr(user) || review.revieweeId === user?.id || review.reviewerId === user?.id) return;
    throw new DisputeError("This review is outside what your role can see.", 403);
  }

  static async raise(reviewId: string, user: any, body: any) {
    const review = await this.loadReview(reviewId);
    if (review.revieweeId !== user?.id) throw new DisputeError("Only the person being reviewed can dispute their rating.", 403);
    if (!review.isLocked) throw new DisputeError("A rating can be disputed once the review is signed and finalised.");
    if (review.ratingValue == null) throw new DisputeError("This review has no agreed rating to dispute.");
    const reason = String(body?.reason || "").trim();
    if (reason.length < MIN_REASON) throw new DisputeError(`Explain why you disagree, in at least ${MIN_REASON} characters.`);
    const id = randomUUID();
    const evidence = String(body?.evidence || "").trim() || null;
    // PM-12-004: lock the review row so two simultaneous submissions cannot both open a dispute.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe("SELECT id FROM performance_reviews WHERE id=? FOR UPDATE", reviewId);
      const open: any[] = await tx.$queryRawUnsafe("SELECT id FROM performance_review_disputes WHERE reviewId=? AND status='OPEN' LIMIT 1", reviewId);
      if (open.length) throw new DisputeError("This review already has an open dispute with HR.");
      await tx.$executeRawUnsafe(
        "INSERT INTO performance_review_disputes (id, reviewId, raisedById, reason, evidence, status, originalRating, createdAt, updatedAt) VALUES (?,?,?,?,?,'OPEN',?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
        id, reviewId, user.id, reason, evidence, review.ratingValue
      );
    });
    await AuditService.log({ userId: user.id, action: "DISPUTE_RAISED", entityType: "PerformanceReviewDispute", entityId: id,
      newValues: { reviewId, originalRating: review.ratingValue, reason } }).catch(() => undefined);
    const hr = await hrUserIds();
    await notify(
      [...hr, review.reviewerId],
      "Rating disputed",
      `${name(user)} disputed the agreed rating of ${review.ratingValue} on "${review.title}". HR review is needed.`,
      reviewId,
      id
    );
    return this.get(id, user);
  }

  static async get(id: string, user: any) {
    const rows: any[] = await prisma.$queryRawUnsafe("SELECT * FROM performance_review_disputes WHERE id=?", id);
    if (!rows.length) throw new DisputeError("Dispute not found", 404);
    const review = await this.loadReview(rows[0].reviewId);
    await this.assertCanSee(review, user);
    const d = shape(rows[0]);
    // Mediation notes are HR working notes: the employee and manager see the decision, not the notes.
    if (!isHr(user)) delete d.mediationNote;
    return { ...d, review: { id: review.id, title: review.title, revieweeId: review.revieweeId, reviewerId: review.reviewerId, ratingValue: review.ratingValue } };
  }

  static async forReview(reviewId: string, user: any) {
    const review = await this.loadReview(reviewId);
    await this.assertCanSee(review, user);
    const rows: any[] = await prisma.$queryRawUnsafe("SELECT * FROM performance_review_disputes WHERE reviewId=? ORDER BY createdAt DESC", reviewId);
    const hr = isHr(user);
    return rows.map((r) => {
      const d = shape(r);
      if (!hr) delete d.mediationNote;
      return d;
    });
  }

  /** HR queue (organisation scope / admin). Others see disputes they raised or on reviews they manage. */
  static async list(user: any, status?: string) {
    const st = status && /^(OPEN|UPHELD|AMENDED)$/i.test(status) ? String(status).toUpperCase() : null;
    const hr = isHr(user);
    const where: string[] = [];
    const args: any[] = [];
    if (st) { where.push("d.status=?"); args.push(st); }
    if (!hr) { where.push("(d.raisedById=? OR r.reviewerId=?)"); args.push(user.id, user.id); }
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT d.*, r.title AS reviewTitle, r.revieweeId, r.reviewerId, r.ratingValue AS currentAgreedRating,
              CONCAT_WS(' ', u.firstName, u.lastName) AS raisedByName
         FROM performance_review_disputes d
         JOIN performance_reviews r ON r.id = d.reviewId
         LEFT JOIN users u ON u.id = d.raisedById
        ${where.length ? "WHERE " + where.join(" AND ") : ""}
        ORDER BY (d.status='OPEN') DESC, d.createdAt DESC
        LIMIT 500`,
      ...args
    );
    return rows.map((r) => {
      const d = shape(r);
      if (!hr) delete d.mediationNote;
      return d;
    });
  }

  static async resolve(id: string, user: any, body: any) {
    if (!isHr(user)) throw new DisputeError("Only HR can decide a rating dispute.", 403);
    const rows: any[] = await prisma.$queryRawUnsafe("SELECT * FROM performance_review_disputes WHERE id=?", id);
    if (!rows.length) throw new DisputeError("Dispute not found", 404);
    const d = rows[0];
    if (d.status !== "OPEN") throw new DisputeError("This dispute has already been decided.");
    const decision = String(body?.decision || "").toUpperCase();
    if (!["UPHOLD", "AMEND"].includes(decision)) throw new DisputeError("Choose a decision: uphold the rating or amend it.");
    const note = String(body?.decisionNote || "").trim();
    if (note.length < MIN_DECISION) throw new DisputeError(`Record the decision reasoning in at least ${MIN_DECISION} characters.`);
    const mediation = String(body?.mediationNote || "").trim() || null;
    let amended: number | null = null;
    if (decision === "AMEND") {
      amended = Number(body?.amendedRating);
      if (!Number.isInteger(amended) || amended < 1 || amended > 6) throw new DisputeError("The amended rating must be a whole number from 1 to 6.");
      if (amended === n(d.originalRating)) throw new DisputeError("The amended rating is the same as the original. Uphold the rating instead.");
    }
    const status = decision === "AMEND" ? "AMENDED" : "UPHELD";
    // PM-12-004: only the first of two simultaneous decisions applies; the other gets a conflict, not a silent success.
    const changed = await prisma.$executeRawUnsafe(
      "UPDATE performance_review_disputes SET status=?, decision=?, amendedRating=?, mediationNote=?, decisionNote=?, decidedById=?, decidedAt=UTC_TIMESTAMP(3) WHERE id=? AND status='OPEN'",
      status, decision, amended, mediation, note, user.id, id
    );
    if (!changed) throw new DisputeError("Someone decided this dispute a moment ago. Reload to see the decision.", 409);
    if (amended != null) {
      // Corrected outcome sits beside the original agreed rating, which stays untouched.
      await prisma.$executeRawUnsafe(
        "UPDATE performance_reviews SET calibratedRatingValue=?, calibrationReason=?, calibratedById=?, calibratedAt=UTC_TIMESTAMP(3) WHERE id=?",
        amended, `Dispute amendment: ${note}`, user.id, d.reviewId
      );
    }
    await AuditService.log({ userId: user.id, action: "DISPUTE_" + status, entityType: "PerformanceReviewDispute", entityId: id,
      oldValues: { status: "OPEN", rating: n(d.originalRating) }, newValues: { status, decision, amendedRating: amended, decisionNote: note, reviewId: d.reviewId } }).catch(() => undefined);
    const review = await this.loadReview(d.reviewId);
    const outcome = amended != null
      ? `HR amended the rating from ${n(d.originalRating)} to ${amended} (${rawRatingBandLabel(amended)}). The original signed rating stays on record.`
      : `HR upheld the agreed rating of ${n(d.originalRating)} (${rawRatingBandLabel(n(d.originalRating))}).`;
    await notify([review.revieweeId, review.reviewerId], "Rating dispute decided", `"${review.title}": ${outcome}`, d.reviewId, id);
    return this.get(id, user);
  }

  /** HR calibration (PM-09-007): a separate authorised adjustment; self, suggested and agreed ratings are untouched. */
  static async calibrate(reviewId: string, user: any, body: any) {
    if (!isHr(user)) throw new DisputeError("Only HR can calibrate a rating.", 403);
    const review = await this.loadReview(reviewId);
    if (review.ratingValue == null) throw new DisputeError("The manager has not agreed a rating yet, so there is nothing to calibrate.");
    const rating = Number(body?.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 6) throw new DisputeError("The calibrated rating must be a whole number from 1 to 6.");
    const reason = String(body?.reason || "").trim();
    if (reason.length < MIN_DECISION) throw new DisputeError(`Give the calibration reason in at least ${MIN_DECISION} characters.`);
    await prisma.$executeRawUnsafe(
      "UPDATE performance_reviews SET calibratedRatingValue=?, calibrationReason=?, calibratedById=?, calibratedAt=UTC_TIMESTAMP(3) WHERE id=?",
      rating, reason, user.id, reviewId
    );
    await AuditService.log({ userId: user.id, action: "RATING_CALIBRATION", entityType: "PerformanceReviewRating", entityId: reviewId,
      oldValues: { ratingValue: review.ratingValue }, newValues: { calibratedRatingValue: rating, reason } }).catch(() => undefined);
    await notify([review.revieweeId, review.reviewerId], "Rating calibrated", `HR calibrated the rating on "${review.title}" to ${rating} (${rawRatingBandLabel(rating)}).`, reviewId);
    return { reviewId, agreedRating: review.ratingValue, ...(await this.calibration(reviewId)), calibratedRatingLabel: rawRatingBandLabel(rating) };
  }
}
