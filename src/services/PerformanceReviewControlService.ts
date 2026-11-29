// @ts-nocheck
/**
 * Review lifecycle controls (UAT workstream 08).
 *  - PM-08-003: on a review-cycle review the self-evaluation opens N days before the period ends (policy
 *    selfReviewOpenDaysBeforeEnd, default 7). Outside production a request may carry X-Perf-As-Of to act as a
 *    controlled test clock; production always uses the real date.
 *  - PM-08-005: an approved peer sees only the limited peer form; submitted peer feedback is locked; on a cycle review
 *    peer feedback closes at the cycle's peer-review deadline.
 *  - PM-08-006: each KPI in the review's scope carries its source-approval state (Unapproved Source / Approved by whom).
 *  - PM-08-009: HR sends a review back from calibration to the manager with a reason; the manager's original feedback
 *    and rating are kept, and the resubmission is recorded beside them.
 * Table perf_review_send_backs: migration 20261128101000_perf_review_send_backs.
 */
import { randomUUID } from "crypto";
import { prisma } from "../utils/database";
import AuditService from "./AuditService";
import { perfScopeOf, isPerfAdmin } from "./PerformanceScope";

export class ReviewControlError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) { super(message); this.statusCode = statusCode; }
}
const rows = (sql: string, ...p: any[]) => prisma.$queryRawUnsafe<any[]>(sql, ...p);
const exec = (sql: string, ...p: any[]) => prisma.$executeRawUnsafe(sql, ...p);
const ymd = (d: any) => new Date(d).toISOString().slice(0, 10);
const HR_ROLE = /^(admin|super admin|hr manager|system administrator)$/i;

/** The request's clock: the real date, or (outside production) the X-Perf-As-Of test clock. */
export function reviewClock(req: any): Date {
  const h = req?.headers?.["x-perf-as-of"];
  if (h && process.env.NODE_ENV !== "production") {
    const d = new Date(String(h));
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

async function actorUser(actor: any) {
  return actor?.id ? prisma.user.findUnique({ where: { id: actor.id }, include: { role: true } }) : null;
}
export async function isReviewHr(actor: any) {
  const u = await actorUser(actor);
  if (!u) return false;
  return perfScopeOf(actor?.role ? actor : u) === "organization" || isPerfAdmin(actor?.role ? actor : u) || HR_ROLE.test(String(u.role?.name || ""));
}

/** End date of a review period label: 2027-Q1, Q1 2027, 2027-03, 2027-H1, 2027. Null when it is not a period. */
export function periodLabelEnd(label: string): Date | null {
  const t = label.trim().toUpperCase();
  let m = t.match(/^(\d{4})[-\s]?Q([1-4])$/) || (t.match(/^Q([1-4])[-\s]?(\d{4})$/) ? (() => { const z = t.match(/^Q([1-4])[-\s]?(\d{4})$/)!; return [t, z[2], z[1]] as any; })() : null);
  if (m) return new Date(Date.UTC(+m[1], +m[2] * 3, 0));
  m = t.match(/^(\d{4})-H([12])$/); if (m) return new Date(Date.UTC(+m[1], +m[2] * 6, 0));
  m = t.match(/^(\d{4})-(\d{2})$/); if (m && +m[2] >= 1 && +m[2] <= 12) return new Date(Date.UTC(+m[1], +m[2], 0));
  m = t.match(/^(?:FY\s?)?(\d{4})$/); if (m) return new Date(Date.UTC(+m[1], 12, 0));
  return null;
}

export class PerformanceReviewControlService {
  // ------------------------------------------------------------------ self-evaluation window (PM-08-003)
  static async selfWindow(review: any, asOf: Date = new Date()) {
    // R1: the window applies to every review with a period: the cycle's period end when it has a cycle, else the
    // review's own end date, else the end of its period label (2027-Q1, 2027-03, 2027, "Q1 2027").
    let end: Date | null = null;
    if (review?.cycleId) {
      const c = await prisma.performanceReviewCycle.findUnique({ where: { id: review.cycleId }, select: { reviewPeriodEnd: true } });
      if (c?.reviewPeriodEnd) end = new Date(c.reviewPeriodEnd);
    }
    if (!end && review?.reviewEndDate) end = new Date(review.reviewEndDate);
    if (!end && review?.reviewPeriod) end = periodLabelEnd(String(review.reviewPeriod));
    if (!end || isNaN(end.getTime())) return { applies: false, open: true, opensAt: null, rule: null };
    const { PerformancePolicyService } = await import("./PerformancePolicyService");
    const days = Number((await PerformancePolicyService.resolve("selfReviewOpenDaysBeforeEnd", asOf)).value);
    const opens = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - days));
    return { applies: true, open: asOf.getTime() >= opens.getTime(), opensAt: ymd(opens), periodEnd: ymd(end), asOf: ymd(asOf), rule: `Self-evaluation opens ${days} day${days === 1 ? "" : "s"} before the review period ends` };
  }

  static async assertSelfWindow(reviewId: string, asOf: Date) {
    const review = await prisma.performanceReview.findUnique({ where: { id: reviewId }, select: { id: true, cycleId: true, reviewEndDate: true, reviewPeriod: true } });
    if (!review) return;
    const w = await PerformanceReviewControlService.selfWindow(review, asOf);
    if (w.applies && !w.open) throw new ReviewControlError(`The self-evaluation is not open yet. It opens on ${w.opensAt} (${w.rule.toLowerCase()}, period end ${w.periodEnd}).`, 409);
  }

  // ------------------------------------------------------------------ peer review (PM-08-005)
  static async isPeerOnly(review: any, actor: any) {
    if (!actor?.id || !review) return false;
    if ([review.revieweeId, review.reviewerId].includes(actor.id)) return false;
    if (await isReviewHr(actor)) return false;
    const lm = await prisma.employee.findFirst({ where: { userId: review.revieweeId }, select: { lineManagerUserId: true } });
    if (lm?.lineManagerUserId === actor.id) return false;
    const u = await prisma.user.findUnique({ where: { id: review.revieweeId }, select: { reportingManagerId: true } });
    if (u?.reportingManagerId === actor.id) return false;
    const n = await rows("SELECT id FROM performance_review_nominations WHERE reviewId=? AND nomineeUserId=? AND status='APPROVED' LIMIT 1", review.id, actor.id);
    return n.length > 0;
  }

  /** What an approved peer may see: the review identity and their own peer answer, nothing of the manager's. */
  static peerView(review: any, actor: any) {
    const mine = (review.reviewFeedback || []).filter((f: any) => f.feedbackProviderId === actor.id && String(f.feedbackProviderType).toUpperCase() === "PEER");
    return {
      id: review.id, title: review.title, reviewPeriod: review.reviewPeriod, reviewType: review.reviewType, stage: review.stage,
      reviewee: review.reviewee ? { id: review.reviewee.id, firstName: review.reviewee.firstName, lastName: review.reviewee.lastName } : null,
      criteria: review.criteria ?? null,
      peerForm: { limited: true, canSubmit: String(review.stage).toUpperCase() === "PEER_REVIEW" && !review.isLocked && !mine.some((f) => f.status === "SUBMITTED"), ratingScale: "1-4", myFeedback: mine.map((f) => ({ id: f.id, content: f.content, rating: f.rating, status: f.status, isAnonymous: f.isAnonymous, createdAt: f.createdAt })) }
    };
  }

  static async assertPeerWindow(review: any, asOf: Date = new Date()) {
    if (!review?.cycleId) return;
    const c = await prisma.performanceReviewCycle.findUnique({ where: { id: review.cycleId }, select: { peerReviewDeadline: true } });
    if (c?.peerReviewDeadline && asOf.getTime() > new Date(c.peerReviewDeadline).getTime() + 86400000 - 1) throw new ReviewControlError(`Peer feedback closed on ${ymd(c.peerReviewDeadline)}.`, 409);
  }

  // ------------------------------------------------------------------ source approval (PM-08-006)
  static async sourceApproval(review: any) {
    if (!review?.revieweeId) return [];
    const start = review.reviewStartDate ? new Date(review.reviewStartDate) : null;
    const end = review.reviewEndDate ? new Date(review.reviewEndDate) : null;
    const goals = await prisma.performanceGoal.findMany({
      where: { assignedToId: review.revieweeId, NOT: { status: { in: ["cancelled", "archived"] } }, ...(start && end ? { startDate: { lte: end }, endDate: { gte: start } } : {}) },
      select: { id: true, title: true, isPendingApproval: true, pendingActualValue: true, lastApprovedValue: true, dataSourceModule: true, lastSyncJobId: true }
    });
    const ids = goals.map((g) => g.id);
    const approvals = ids.length ? await prisma.auditLog.findMany({ where: { entityType: "PerformanceGoalSyncApproval", action: "APPROVE", entityId: { in: ids } }, orderBy: { createdAt: "desc" }, select: { entityId: true, userId: true, createdAt: true, newValues: true } }) : [];
    const uids = [...new Set(approvals.map((a) => a.userId).filter(Boolean))];
    const users = uids.length ? await prisma.user.findMany({ where: { id: { in: uids } }, select: { id: true, firstName: true, lastName: true } }) : [];
    const nm = new Map(users.map((u) => [u.id, [u.firstName, u.lastName].filter(Boolean).join(" ")]));
    const out: any[] = [];
    for (const g of goals) {
      const a = approvals.find((x) => x.entityId === g.id);
      if (g.isPendingApproval) out.push({ goalId: g.id, title: g.title, sourceStatus: "UNAPPROVED_SOURCE", label: "Unapproved Source", pendingValue: g.pendingActualValue == null ? null : Number(g.pendingActualValue) });
      else if (a) out.push({ goalId: g.id, title: g.title, sourceStatus: "APPROVED", label: "Approved", approvedById: a.userId, approvedByName: nm.get(a.userId) || null, approvedAt: a.createdAt, approvedValue: (a.newValues as any)?.approvedValue ?? null, evidence: (a.newValues as any)?.comment ?? null });
      else if (g.dataSourceModule || g.lastSyncJobId) out.push({ goalId: g.id, title: g.title, sourceStatus: "SOURCE", label: "Source data" });
    }
    return out;
  }

  // ------------------------------------------------------------------ send back from calibration (PM-08-009)
  static async sendBack(reviewId: string, body: any, actor: any) {
    if (!(await isReviewHr(actor))) throw new ReviewControlError("Only HR sends a review back from calibration.", 403);
    const r = await prisma.performanceReview.findUnique({ where: { id: reviewId } });
    if (!r) throw new ReviewControlError("Performance review not found.", 404);
    if (r.isLocked) throw new ReviewControlError("This review is locked; it cannot be sent back.", 409);
    const stage = String(r.stage || "").toUpperCase();
    if (stage !== "FINAL_REVIEW") throw new ReviewControlError("Only a review in HR calibration (after the manager review, before sign-off) can be sent back.", 409);
    if (r.employeeSignedOffAt || r.managerSignedOffAt) throw new ReviewControlError("Sign-off has started; the review can no longer be sent back.", 409);
    const reason = String(body?.reason || "").trim();
    if (reason.length < 20) throw new ReviewControlError("Explain what the manager must revise (at least 20 characters).");
    const src: any = (await rows("SELECT ratingOverrideReason FROM performance_reviews WHERE id=?", reviewId))[0] || {};
    const id = randomUUID();
    const moved = await exec("UPDATE performance_reviews SET stage='MANAGER_REVIEW', status='MANAGER_REVIEW', updatedAt=UTC_TIMESTAMP(3) WHERE id=? AND stage='FINAL_REVIEW' AND isLocked=0 AND employeeSignedOffAt IS NULL AND managerSignedOffAt IS NULL", reviewId);
    if (!moved) throw new ReviewControlError("The review changed while you were sending it back. Reload and try again.", 409);
    await exec("INSERT INTO perf_review_send_backs (id, review_id, reason, sent_by_id, sent_at, from_stage, prior_manager_feedback, prior_rating_value, prior_override_reason) VALUES (?,?,?,?,UTC_TIMESTAMP(3),?,?,?,?)", id, reviewId, reason.slice(0, 2000), actor.id, stage, r.managerFeedback ?? null, r.ratingValue ?? null, src.ratingOverrideReason ?? null);
    await AuditService.log({ userId: actor.id, action: "REVIEW_SENT_BACK", entityType: "PerformanceReview", entityId: reviewId, oldValues: { stage, managerFeedback: r.managerFeedback, ratingValue: r.ratingValue }, newValues: { stage: "MANAGER_REVIEW", reason, sendBackId: id } }).catch(() => undefined);
    await prisma.notification.create({ data: { userId: r.reviewerId, title: "Review sent back by HR", message: `HR returned "${r.title}" for revision: ${reason.slice(0, 300)}`, type: "PERFORMANCE_REVIEW", relatedEntity: "PerformanceReview", relatedEntityId: reviewId, data: { reviewId, sendBackId: id } } }).catch(() => undefined);
    return { reviewId, stage: "MANAGER_REVIEW", sendBacks: await PerformanceReviewControlService.sendBacks(reviewId) };
  }

  /** Called when the manager review is completed again: the resubmission is recorded beside the original. */
  static async markResubmitted(reviewId: string, actor: any) {
    const open = (await rows("SELECT * FROM perf_review_send_backs WHERE review_id=? AND resubmitted_at IS NULL ORDER BY sent_at DESC LIMIT 1", reviewId))[0];
    if (!open) return;
    const r = await prisma.performanceReview.findUnique({ where: { id: reviewId }, select: { managerFeedback: true, ratingValue: true } });
    await exec("UPDATE perf_review_send_backs SET resubmitted_at=UTC_TIMESTAMP(3), resubmitted_by_id=?, resubmitted_manager_feedback=?, resubmitted_rating_value=? WHERE id=?", actor?.id || null, r?.managerFeedback ?? null, r?.ratingValue ?? null, open.id);
    await AuditService.log({ userId: actor?.id || null, action: "REVIEW_RESUBMITTED", entityType: "PerformanceReview", entityId: reviewId, oldValues: { managerFeedback: open.prior_manager_feedback, ratingValue: open.prior_rating_value }, newValues: { managerFeedback: r?.managerFeedback, ratingValue: r?.ratingValue, sendBackId: open.id } }).catch(() => undefined);
  }

  static async sendBacks(reviewId: string) {
    const list = await rows("SELECT s.*, TRIM(CONCAT(COALESCE(a.firstName,''),' ',COALESCE(a.lastName,''))) AS sent_by_name, TRIM(CONCAT(COALESCE(b.firstName,''),' ',COALESCE(b.lastName,''))) AS resubmitted_by_name FROM perf_review_send_backs s LEFT JOIN users a ON a.id=s.sent_by_id LEFT JOIN users b ON b.id=s.resubmitted_by_id WHERE s.review_id=? ORDER BY s.sent_at ASC", reviewId);
    return list.map((s) => ({ id: s.id, reason: s.reason, sentById: s.sent_by_id, sentByName: s.sent_by_name || null, sentAt: s.sent_at, fromStage: s.from_stage, original: { managerFeedback: s.prior_manager_feedback, ratingValue: s.prior_rating_value == null ? null : Number(s.prior_rating_value), ratingOverrideReason: s.prior_override_reason }, resubmittedAt: s.resubmitted_at, resubmittedById: s.resubmitted_by_id, resubmittedByName: s.resubmitted_by_name || null, resubmitted: s.resubmitted_at ? { managerFeedback: s.resubmitted_manager_feedback, ratingValue: s.resubmitted_rating_value == null ? null : Number(s.resubmitted_rating_value) } : null }));
  }

  /** UAT PM-08-010: reconciliation of source corrections that arrived after the period's review was locked. */
  static async lateCorrections(actor: any) {
    if (!(await isReviewHr(actor))) throw new ReviewControlError("The reconciliation report is for HR and organisation-wide roles.", 403);
    const list = await rows("SELECT e.id, e.goal_id, e.source_system, e.external_event_id, e.source_period, e.source_value, e.value_before, e.reason, e.created_at, e.resolved_at, g.title AS goal_title, g.assignedToId AS reviewee_id FROM perf_connector_events e LEFT JOIN performance_goals g ON g.id=e.goal_id WHERE e.status='LATE_CORRECTION' ORDER BY e.created_at DESC LIMIT 500");
    return list.map((e) => ({ eventId: e.id, goalId: e.goal_id, goal: e.goal_title, revieweeId: e.reviewee_id, source: e.source_system, externalEventId: e.external_event_id, period: e.source_period, lockedActual: e.value_before == null ? null : Number(e.value_before), correctedSourceValue: e.source_value == null ? null : Number(e.source_value), difference: e.source_value == null || e.value_before == null ? null : Math.round((Number(e.source_value) - Number(e.value_before)) * 1000) / 1000, flag: "NEEDS_AUTHORISED_REVIEW", action: "Restatement decision required; the locked review is unchanged.", reason: e.reason, loggedAt: e.created_at }));
  }

  /** Extra fields on GET /performance-reviews/:id. */
  static async context(review: any, actor: any, asOf: Date = new Date()) {
    const stage = String(review.stage || "").toUpperCase();
    const [selfWindow, sourceApproval, sendBacks] = await Promise.all([
      PerformanceReviewControlService.selfWindow(review, asOf),
      PerformanceReviewControlService.sourceApproval(review),
      PerformanceReviewControlService.sendBacks(review.id)
    ]);
    const signed = review.employeeSignedOffAt || review.managerSignedOffAt;
    const phase = review.isLocked ? "LOCKED" : stage === "FINAL_REVIEW" ? (signed ? "SIGN_OFF" : "HR_CALIBRATION") : stage;
    return { selfWindow, sourceApproval, sendBacks, workflowPhase: phase, canSendBack: !review.isLocked && stage === "FINAL_REVIEW" && !signed && (await isReviewHr(actor)) };
  }
}
export default PerformanceReviewControlService;
