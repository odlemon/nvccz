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
import { rawRatingBandLabel, ratingOffScaleMessage } from "./performanceScorecardSupport";
import AuditService from "./AuditService";
import { PerformanceReviewLifecycleService } from "./PerformanceReviewLifecycleService";

const MIN_REASON = 30;
const MIN_DECISION = 20;

/** PM-13-003: the HR owner of a new dispute: the configured assignee when still an active HR user, else the HR user with the fewest open disputes. */
async function pickDisputeHr(): Promise<string | null> {
  const hr = await hrUserIds();
  if (!hr.length) return null;
  const { PerformanceSettingsService } = await import("./PerformanceSettingsService");
  const configured = await PerformanceSettingsService.get("notifications.disputeHrAssigneeId").catch(() => undefined);
  if (typeof configured === "string" && hr.includes(configured)) return configured;
  const load: any[] = await prisma.$queryRawUnsafe("SELECT assignedHrId, COUNT(*) AS n FROM performance_review_disputes WHERE status='OPEN' AND assignedHrId IS NOT NULL GROUP BY assignedHrId");
  const m = new Map(load.map((r) => [String(r.assignedHrId), Number(r.n)]));
  return [...hr].sort((a, b) => (m.get(a) || 0) - (m.get(b) || 0) || a.localeCompare(b))[0];
}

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

/** HR recipients: active users whose role is HR (HR as its own word: "HR Manager", "HR/M&E Manager", "Head of HR", "Human Resources"). DEF-026. */
export async function hrUserIds(): Promise<string[]> {
  const rows = await prisma.user.findMany({
    where: { status: "ACTIVE", OR: [{ role: { name: { contains: "HR" } } }, { role: { name: { contains: "Human Resources" } } }, { roleCode: { contains: "HR" } }] },
    select: { id: true, roleCode: true, role: { select: { name: true } } },
    take: 500,
  }).catch(() => [] as any[]);
  const isHrRole = (x: any) => /(^|[^a-z])hr([^a-z]|$)|human resources/i.test(`${x.role?.name || ""} ${x.roleCode || ""}`);
  return rows.filter(isHrRole).map((u: any) => u.id);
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
      select: { id: true, title: true, revieweeId: true, reviewerId: true, ratingValue: true, calibratedRatingValue: true, isLocked: true, stage: true } as any,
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
    // the rating the employee actually holds is the HR-calibrated one when there is one (the agreed rating stays on record)
    const heldRating = (review as any).calibratedRatingValue ?? review.ratingValue;
    const reason = String(body?.reason || "").trim();
    if (reason.length < MIN_REASON) throw new DisputeError(`Explain why you disagree, in at least ${MIN_REASON} characters.`);
    const id = randomUUID();
    const evidence = String(body?.evidence || "").trim() || null;
    // PM-12-004: lock the review row so two simultaneous submissions cannot both open a dispute.
    const assignedHrId = await pickDisputeHr();
    await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe("SELECT id FROM performance_reviews WHERE id=? FOR UPDATE", reviewId);
      const open: any[] = await tx.$queryRawUnsafe("SELECT id FROM performance_review_disputes WHERE reviewId=? AND status='OPEN' LIMIT 1", reviewId);
      if (open.length) throw new DisputeError("This review already has an open dispute with HR.");
      await tx.$executeRawUnsafe(
        "INSERT INTO performance_review_disputes (id, reviewId, raisedById, reason, evidence, status, originalRating, assignedHrId, createdAt, updatedAt) VALUES (?,?,?,?,?,'OPEN',?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))",
        id, reviewId, user.id, reason, evidence, heldRating, assignedHrId
      );
    });
    await AuditService.log({ userId: user.id, action: "DISPUTE_RAISED", entityType: "PerformanceReviewDispute", entityId: id,
      newValues: { reviewId, originalRating: heldRating, reason } }).catch(() => undefined);
    // PM-13-003: link-only alert to the HR owner assigned to this case and the line manager. It carries neither the rating
    // nor the employee's reason, so nothing sensitive sits in the notification feed; the case itself shows them to authorised HR.
    try {
      const { PerformanceNotificationCentre } = await import("./PerformanceNotificationCentre");
      await PerformanceNotificationCentre.send({
        userIds: [assignedHrId, review.reviewerId], category: "REVIEW_DISPUTE", dedupeKey: `DISPUTE:${id}`,
        title: "Rating dispute raised", message: `${name(user)} raised a dispute on "${review.title}". Open the case to review it.`,
        path: `/performance/reviews?review=${reviewId}`, relatedEntity: "PerformanceReview", relatedEntityId: reviewId, data: { reviewId, disputeId: id },
      });
    } catch (e: any) {
      console.warn("[performance-disputes] alert failed", e?.message);
    }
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
      { const off = ratingOffScaleMessage(amended, "The amended rating"); if (off) throw new DisputeError(off.replace("must be whole numbers", "must be a whole number")); }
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
    let correction: any = null;
    if (amended != null) correction = await this.createCorrectedVersion(d.reviewId, id, user, n(d.originalRating), amended, note);
    await AuditService.log({ userId: user.id, action: "DISPUTE_" + status, entityType: "PerformanceReviewDispute", entityId: id,
      oldValues: { status: "OPEN", rating: n(d.originalRating) }, newValues: { status, decision, amendedRating: amended, decisionNote: note, reviewId: d.reviewId, correctedVersion: correction?.versionNo ?? null } }).catch(() => undefined);
    const review = await this.loadReview(d.reviewId);
    const outcome = amended != null
      ? `HR amended the rating from ${n(d.originalRating)} to ${amended} (${rawRatingBandLabel(amended)}). The original signed rating stays on record.`
      : `HR upheld the agreed rating of ${n(d.originalRating)} (${rawRatingBandLabel(n(d.originalRating))}).`;
    await notify([review.revieweeId, review.reviewerId], "Rating dispute decided", `"${review.title}": ${outcome}`, d.reviewId, id);
    return this.get(id, user);
  }

  /**
   * PM-09-004: an authorised amendment creates a corrected review version (v2, v3, ...) linked to the original. The original
   * signed record stays exactly as it was: its FINALISED history snapshot (immutable, hash-checked) is referenced by id and hash,
   * and the corrected version gets its own history snapshot after the calibrated rating is stored.
   */
  static async createCorrectedVersion(reviewId: string, disputeId: string, user: any, prior: number | null, corrected: number, reason: string) {
    const orig: any[] = await prisma.$queryRawUnsafe("SELECT id, snapshot_hash FROM perf_review_history WHERE review_id=? AND event IN ('FINALISED','FINALIZED') ORDER BY created_at ASC LIMIT 1", reviewId).catch(() => []);
    const cnt: any[] = await prisma.$queryRawUnsafe("SELECT COUNT(*) c FROM perf_review_corrections WHERE review_id=?", reviewId);
    const versionNo = Number(cnt[0]?.c || 0) + 2; // the signed original is version 1
    const snap = await PerformanceReviewLifecycleService.snapshot(reviewId, "CORRECTED_VERSION", user.id).catch(() => null);
    const id = randomUUID();
    await prisma.$executeRawUnsafe(
      "INSERT INTO perf_review_corrections (id, review_id, dispute_id, version_no, prior_rating, corrected_rating, reason, original_snapshot_id, original_snapshot_hash, corrected_snapshot_id, created_by_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))",
      id, reviewId, disputeId, versionNo, prior, corrected, reason.slice(0, 2000), orig[0]?.id || null, orig[0]?.snapshot_hash || null, snap?.id || null, user.id
    );
    await AuditService.log({ userId: user.id, action: "REVIEW_CORRECTED_VERSION", entityType: "PerformanceReview", entityId: reviewId,
      oldValues: { version: 1, rating: prior, snapshotId: orig[0]?.id || null }, newValues: { versionNo, rating: corrected, disputeId, originalSnapshotId: orig[0]?.id || null } }).catch(() => undefined);
    return { id, versionNo };
  }

  /** Corrected versions of a review with the link to the original signed snapshot. Mediation notes are never part of this record. */
  static async corrections(reviewId: string, user: any) {
    const review = await this.loadReview(reviewId);
    await this.assertCanSee(review, user);
    const rows: any[] = await prisma.$queryRawUnsafe(
      `SELECT c.*, CONCAT_WS(' ', u.firstName, u.lastName) createdByName FROM perf_review_corrections c LEFT JOIN users u ON u.id=c.created_by_id WHERE c.review_id=? ORDER BY c.version_no`, reviewId);
    const orig: any[] = await prisma.$queryRawUnsafe("SELECT id, version, snapshot_hash, created_at, snapshot FROM perf_review_history WHERE review_id=? AND event IN ('FINALISED','FINALIZED') ORDER BY created_at ASC LIMIT 1", reviewId).catch(() => []);
    const o = orig[0] ? (typeof orig[0].snapshot === "string" ? JSON.parse(orig[0].snapshot) : orig[0].snapshot) : null;
    return {
      original: o ? { versionNo: 1, snapshotId: orig[0].id, snapshotHash: orig[0].snapshot_hash, signedAt: orig[0].created_at, rating: o.ratings?.agreed ?? null, ratingLabel: rawRatingBandLabel(o.ratings?.agreed ?? null), immutable: true } : null,
      corrections: rows.map((c) => ({ id: c.id, versionNo: Number(c.version_no), disputeId: c.dispute_id, priorRating: n(c.prior_rating), correctedRating: n(c.corrected_rating), correctedRatingLabel: rawRatingBandLabel(n(c.corrected_rating)), reason: c.reason,
        originalSnapshotId: c.original_snapshot_id, originalSnapshotHash: c.original_snapshot_hash, correctedSnapshotId: c.corrected_snapshot_id, createdBy: c.createdByName || null, createdAt: c.created_at })),
    };
  }

  /** HR calibration (PM-09-007): a separate authorised adjustment; self, suggested and agreed ratings are untouched. */
  static async calibrate(reviewId: string, user: any, body: any) {
    if (!isHr(user)) throw new DisputeError("Only HR can calibrate a rating.", 403);
    const review = await this.loadReview(reviewId);
    if (Number(review.isLocked)) throw new DisputeError("This review is finalized and read-only. Use the dispute process to challenge a rating.", 409);
    if (String(review.stage || "").toUpperCase() !== "FINAL_REVIEW") throw new DisputeError("A rating can be calibrated once the manager has sent the review to calibration.", 409);
    if (review.ratingValue == null) throw new DisputeError("The manager has not agreed a rating yet, so there is nothing to calibrate.", 409);
    const rating = Number(body?.rating);
    { const off = ratingOffScaleMessage(rating, "The calibrated rating"); if (off) throw new DisputeError(off.replace("must be whole numbers", "must be a whole number")); }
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
