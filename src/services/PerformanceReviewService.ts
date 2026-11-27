// @ts-nocheck
import { prisma } from "../utils/database";
import { Decimal } from "@prisma/client/runtime/library";
import AuditService from "./AuditService";
import { resolveReviewWorkflowStatus, validateManagerScaleInteger } from "./performanceBackendSupport";
import { isCEO, isHRLeader, isSysAdmin, computeRawRating, rawRatingBandLabel, computeGoalProgress } from "./performanceScorecardSupport";
import { EmailNotificationService } from "./EmailNotificationService";
import { renderPerformanceReviewPdf } from "./performanceDocumentRenderer";
import { perfScopeOf, isPerfAdmin } from "./PerformanceScope";

/** HR / exec / admin may manage reviews across departments. */
/** Organisation-wide reach over reviews: the caller's role carries the organisation data scope (Performance → Access). */
export function canBypassPerformanceDepartmentGate(user: any): boolean {
  return perfScopeOf(user) === "organization";
}

/** True when both users belong to the same dept (FK or matching dept name / userDepartment). */
function usersSharePerformanceDepartment(a: any, b: any): boolean {
  if (!a || !b) return false;
  const idA = a.departmentId ? String(a.departmentId).trim() : "";
  const idB = b.departmentId ? String(b.departmentId).trim() : "";
  if (idA && idB && idA === idB) return true;

  const nameSet = (u: any) => {
    const s = new Set<string>();
    if (u.userDepartment) s.add(String(u.userDepartment).trim().toLowerCase());
    if (u.department?.name) s.add(String(u.department.name).trim().toLowerCase());
    return s;
  };
  const na = nameSet(a);
  const nb = nameSet(b);
  for (const x of na) {
    if (nb.has(x)) return true;
  }
  return false;
}

function reviewOverlapsCycleWindow(review: any, cycle: any): boolean {
  const cStart = new Date(cycle.reviewPeriodStart).getTime();
  const cEnd = new Date(cycle.reviewPeriodEnd).getTime();
  const rStart = review.reviewStartDate
    ? new Date(review.reviewStartDate).getTime()
    : new Date(review.createdAt).getTime();
  let rEnd: number;
  if (review.reviewEndDate) {
    rEnd = new Date(review.reviewEndDate).getTime();
  } else if (review.dueDate) {
    rEnd = new Date(review.dueDate).getTime();
  } else {
    rEnd = cEnd;
  }
  return rStart <= cEnd && rEnd >= cStart;
}

/** True when the reviewee has not meaningfully started self-assessment yet. */
function selfAssessmentNotStarted(review: any): boolean {
  if (review.selfFeedback != null && String(review.selfFeedback).trim().length > 0) {
    return false;
  }
  for (const field of ["strengths", "achievements", "goals", "areasForImprovement", "developmentPlan"]) {
    const v = review[field];
    if (v != null && String(v).trim().length > 0) {
      return false;
    }
  }
  const scores = review.scores;
  if (
    Array.isArray(scores) &&
    scores.some((s: any) => s != null && s.selfRating != null && String(s.selfRating).trim() !== "")
  ) {
    return false;
  }
  return true;
}

/** Reviewee shape for list/detail/create/update — single department field for clients. */
const PERFORMANCE_REVIEW_REVIEWEE_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  userDepartment: true,
  employee: { select: { lineManagerUserId: true } }
} as const;

export interface CreatePerformanceReviewRequest {
  reviewType: string;
  reviewPeriod: string;
  title: string;
  description?: string;
  revieweeId: string;
  /** Set by controller from JWT when omitted on create. */
  reviewerId: string;
  stakeholderId?: string;
  reviewStartDate?: string;
  reviewEndDate?: string;
  dueDate?: string;
  cycleId?: string;
  criteria?: any[];
  scores?: any[];
  strengths?: string;
  areasForImprovement?: string;
  achievements?: string;
  goals?: string;
  developmentPlan?: string;
  managerFeedback?: string;
  selfFeedback?: string;
  peerFeedback?: string;
  stakeholderFeedback?: string;
  actionItems?: any[];
  nextReviewDate?: string;
}

export interface UpdatePerformanceReviewRequest {
  reviewType?: string;
  reviewPeriod?: string;
  title?: string;
  description?: string;
  reviewerId?: string;
  stakeholderId?: string;
  status?: string;
  stage?: string;
  reviewStartDate?: string;
  reviewEndDate?: string;
  dueDate?: string;
  completedDate?: string;
  criteria?: any[];
  scores?: any[];
  overallScore?: number;
  ratingValue?: number;
  rating?: string;
  strengths?: string;
  areasForImprovement?: string;
  achievements?: string;
  goals?: string;
  developmentPlan?: string;
  managerFeedback?: string;
  selfFeedback?: string;
  peerFeedback?: string;
  stakeholderFeedback?: string;
  actionItems?: any[];
  nextReviewDate?: string;
}

export interface CreatePerformanceReviewFeedbackRequest {
  reviewId: string;
  feedbackProviderId: string;
  feedbackProviderType: string;
  feedbackType: string;
  content: string;
  rating?: number;
  isPrivate?: boolean;
  isAnonymous?: boolean;
}

export interface UpdatePerformanceReviewFeedbackRequest {
  feedbackType?: string;
  content?: string;
  rating?: number;
  isPrivate?: boolean;
  isAnonymous?: boolean;
  status?: string;
}

export class PerformanceReviewService {
  private static async getReviewWorkflowSnapshot(reviewId: string) {
    const rows: any[] = await prisma.$queryRawUnsafe(
      "SELECT `reviewMeetingAt`, `employeeSignedOffAt`, `managerSignedOffAt` FROM `performance_reviews` WHERE `id` = ? LIMIT 1",
      reviewId
    );
    const nominations: any[] = await prisma.$queryRawUnsafe(
      "SELECT n.`id`, n.`nomineeUserId`, n.`status`, n.`decisionById`, n.`decisionAt`, n.`createdAt`, u.`firstName`, u.`lastName`, u.`email` FROM `performance_review_nominations` n JOIN `users` u ON u.`id`=n.`nomineeUserId` WHERE n.`reviewId`=? ORDER BY n.`createdAt` ASC",
      reviewId
    );
    const row = rows[0] || {};
    return {
      reviewMeetingAt: row.reviewMeetingAt ?? null,
      employeeSignedOffAt: row.employeeSignedOffAt ?? null,
      managerSignedOffAt: row.managerSignedOffAt ?? null,
      peerNominations: nominations.map((n) => ({
        id: n.id, nomineeUserId: n.nomineeUserId,
        nominee: { id: n.nomineeUserId, name: `${n.firstName || ""} ${n.lastName || ""}`.trim(), email: n.email },
        status: n.status, decisionById: n.decisionById, decisionAt: n.decisionAt, createdAt: n.createdAt,
      })),
    };
  }

  private static async withReviewWorkflow<T extends any>(review: T): Promise<T> {
    if (!review) return review;
    return Object.assign(review, await this.getReviewWorkflowSnapshot(String((review as any).id)));
  }

  private static async isApprovedPeer(reviewId: string, userId: string): Promise<boolean> {
    const rows: any[] = await prisma.$queryRawUnsafe(
      "SELECT `id` FROM `performance_review_nominations` WHERE `reviewId`=? AND `nomineeUserId`=? AND `status`='APPROVED' LIMIT 1",
      reviewId, userId
    );
    return rows.length > 0;
  }

  static async nominateReviewPeers(reviewId: string, nomineeUserIds: string[], actor: { id: string }) {
    const review = await prisma.performanceReview.findUnique({ where: { id: reviewId } });
    if (!review) throw new Error("Performance review not found.");
    if (review.revieweeId !== actor.id) throw new Error("Only the employee under review may nominate peers.");
    if (review.isLocked || !["SELF_REVIEW", "SELF_ASSESSMENT"].includes(String(review.stage).toUpperCase())) throw new Error("Peer nominations are closed for this review.");
    const ids = [...new Set((nomineeUserIds || []).map((id) => String(id).trim()).filter(Boolean))];
    if (ids.length < 3 || ids.length > 5) throw new Error("Nominate between 3 and 5 peers.");
    if (ids.includes(review.revieweeId)) throw new Error("You cannot nominate yourself as a peer reviewer.");
    const found = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true } });
    if (found.length !== ids.length) throw new Error("One or more selected peer accounts no longer exist.");
    const current: any[] = await prisma.$queryRawUnsafe("SELECT `nomineeUserId` FROM `performance_review_nominations` WHERE `reviewId`=?", reviewId);
    if (current.length) throw new Error("Peer nominations have already been submitted for this review.");
    for (const nomineeId of ids) {
      const id = require("node:crypto").randomUUID().replace(/-/g, "");
      await prisma.$executeRawUnsafe("INSERT INTO `performance_review_nominations` (`id`,`reviewId`,`nominatedById`,`nomineeUserId`,`status`,`createdAt`,`updatedAt`) VALUES (?,?,?,?, 'PENDING_APPROVAL', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))", id, reviewId, actor.id, nomineeId);
    }
    await prisma.notification.create({ data: { userId: review.reviewerId, title: "Peer nominations need review", message: "An employee submitted peer reviewer nominations for approval.", type: "PERFORMANCE_REVIEW", relatedEntity: "PerformanceReview", relatedEntityId: reviewId, data: { reviewId } } });
    return this.getReviewWorkflowSnapshot(reviewId);
  }

  static async decideReviewPeerNomination(nominationId: string, decision: "APPROVED" | "REJECTED", actor: { id: string }) {
    const rows: any[] = await prisma.$queryRawUnsafe(
      "SELECT n.`id`, n.`reviewId`, n.`nomineeUserId`, n.`status`, r.`revieweeId`, r.`reviewerId`, r.`stage`, r.`isLocked` FROM `performance_review_nominations` n JOIN `performance_reviews` r ON r.`id`=n.`reviewId` WHERE n.`id`=? LIMIT 1",
      nominationId
    );
    const n = rows[0];
    if (!n) throw new Error("Peer nomination not found.");
    if (n.isLocked || String(n.stage).toUpperCase() !== "PEER_REVIEW") throw new Error("Peer nominations can only be decided during the peer review stage.");
    const actorUser = await this.loadActorForRules(actor);
    const lineManager = await prisma.employee.findFirst({ where: { userId: n.revieweeId }, select: { lineManagerUserId: true } });
    const isManager = actor.id === n.reviewerId || actor.id === lineManager?.lineManagerUserId;
    if (!isManager && !canBypassPerformanceDepartmentGate(actorUser)) throw new Error("Only the assigned manager or HR leadership may approve peer nominations.");
    if (n.status !== "PENDING_APPROVAL") throw new Error("This peer nomination has already been decided.");
    await prisma.$executeRawUnsafe("UPDATE `performance_review_nominations` SET `status`=?, `decisionById`=?, `decisionAt`=UTC_TIMESTAMP(3), `updatedAt`=UTC_TIMESTAMP(3) WHERE `id`=? AND `status`='PENDING_APPROVAL'", decision, actor.id, nominationId);
    await prisma.notification.create({ data: { userId: n.nomineeUserId, title: decision === "APPROVED" ? "Peer review assigned" : "Peer nomination declined", message: decision === "APPROVED" ? "You have been approved to provide feedback on a performance review." : "Your peer review nomination was not approved.", type: "PERFORMANCE_REVIEW", relatedEntity: "PerformanceReview", relatedEntityId: n.reviewId, data: { reviewId: n.reviewId } } });
    await prisma.notification.create({ data: { userId: n.revieweeId, title: decision === "APPROVED" ? "Peer reviewer approved" : "Choose another peer reviewer", message: decision === "APPROVED" ? "A nominated peer reviewer was approved." : "A nominated peer reviewer was declined. Contact your manager about the next step.", type: "PERFORMANCE_REVIEW", relatedEntity: "PerformanceReview", relatedEntityId: n.reviewId, data: { reviewId: n.reviewId } } });
    return this.getReviewWorkflowSnapshot(n.reviewId);
  }

  static async recordReviewMeeting(reviewId: string, meetingAt: string, actor: { id: string }) {
    const review: any = await this.getReviewWithAccessContext(reviewId);
    if (!review) throw new Error("Performance review not found.");
    await this.assertPerformanceReviewAccess(review, actor);
    if (review.isLocked || String(review.stage).toUpperCase() !== "FINAL_REVIEW") throw new Error("Record the review meeting after the manager review is complete and before finalization.");
    const actorUser = await this.loadActorForRules(actor);
    const lineManagerId = review.reviewee?.employee?.lineManagerUserId;
    if (!canBypassPerformanceDepartmentGate(actorUser) && actor.id !== review.reviewerId && actor.id !== lineManagerId) throw new Error("Only the assigned manager or HR leadership may record the review meeting.");
    const date = new Date(meetingAt);
    if (!meetingAt || Number.isNaN(date.getTime())) throw new Error("Choose a valid review meeting date and time.");
    await prisma.$executeRawUnsafe("UPDATE `performance_reviews` SET `reviewMeetingAt`=?, `updatedAt`=UTC_TIMESTAMP(3) WHERE `id`=?", date, reviewId);
    return this.withReviewWorkflow(await prisma.performanceReview.findUnique({ where: { id: reviewId } }));
  }

  static async signOffPerformanceReview(reviewId: string, actor: { id: string }) {
    const review: any = await this.getReviewWithAccessContext(reviewId);
    if (!review) throw new Error("Performance review not found.");
    await this.assertPerformanceReviewAccess(review, actor);
    if (review.isLocked || String(review.stage).toUpperCase() !== "FINAL_REVIEW") throw new Error("Sign-off is available after the review meeting and before finalization.");
    const workflow = await this.getReviewWorkflowSnapshot(reviewId);
    if (!workflow.reviewMeetingAt) throw new Error("Record the review meeting before either sign-off.");
    const actorUser = await this.loadActorForRules(actor);
    const lineManagerId = review.reviewee?.employee?.lineManagerUserId;
    const isEmployee = actor.id === review.revieweeId;
    const isManager = actor.id === review.reviewerId || actor.id === lineManagerId;
    if (!isEmployee && !isManager) throw new Error("Only the employee or assigned line manager may sign off this review.");
    const column = isEmployee ? "employeeSignedOffAt" : "managerSignedOffAt";
    const columnSql = isEmployee ? "employeeSignedOffAt" : "managerSignedOffAt";
    // UAT PM-08-008: a second signature by the same party is refused rather than silently ignored.
    if (isEmployee ? workflow.employeeSignedOffAt : workflow.managerSignedOffAt) throw new Error(`You have already signed off this review as the ${isEmployee ? "employee" : "manager"}.`);
    // PM-12-004: the conditional write makes simultaneous sign-offs resolve to one; the others get the duplicate message.
    const signed = await prisma.$executeRawUnsafe(`UPDATE performance_reviews SET ${columnSql}=UTC_TIMESTAMP(3), updatedAt=UTC_TIMESTAMP(3) WHERE id=? AND ${columnSql} IS NULL AND isLocked=0`, reviewId);
    if (!signed) throw new Error(`You have already signed off this review as the ${isEmployee ? "employee" : "manager"}.`);
    // PM-14-008: each sign-off is audited with the party that signed.
    await AuditService.log({
      userId: actor.id,
      action: isEmployee ? "EMPLOYEE_SIGN_OFF" : "MANAGER_SIGN_OFF",
      entityType: "PerformanceReview",
      entityId: reviewId,
      newValues: { party: isEmployee ? "employee" : "manager", stage: review.stage, reviewMeetingAt: workflow.reviewMeetingAt ?? null }
    }).catch((e: any) => console.warn("[performance-reviews] sign-off audit failed", e?.message));
    return this.withReviewWorkflow(await prisma.performanceReview.findUnique({ where: { id: reviewId } }));
  }

  // ===== PERFORMANCE REVIEW CRUD OPERATIONS =====

  private static async getReviewWithAccessContext(reviewId: string) {
    return prisma.performanceReview.findUnique({
      where: { id: reviewId },
      include: {
        reviewee: {
          include: {
            role: true,
            department: true,
            employee: true
          }
        },
        reviewer: {
          include: {
            role: true
          }
        },
        reviewFeedback: true
      }
    });
  }

  /**
   * Reviewee always sees their review. Assigned reviewer always sees their review (cross-department external evaluators).
   * Line manager only if same department as reviewee.
   * CEO, HR lead, sysadmin, and role `admin` may access any review.
   */
  private static async assertPerformanceReviewAccess(review: any, actorRef: { id: string }) {
    const actor = await prisma.user.findUnique({
      where: { id: actorRef.id },
      include: { department: true, role: true, employee: true }
    });
    if (!actor) {
      throw new Error("Access denied: user not found.");
    }

    if (canBypassPerformanceDepartmentGate(actor)) {
      return;
    }

    const isOwner = review.revieweeId === actor.id;
    if (isOwner) {
      return;
    }

    if (review.reviewerId === actor.id) {
      return;
    }

    if (await this.isApprovedPeer(review.id, actor.id)) return;

    const isDirectManager = review.reviewee?.employee?.lineManagerUserId === actor.id;

    if (isDirectManager) {
      if (usersSharePerformanceDepartment(review.reviewee, actor)) {
        return;
      }
      throw new Error(
        "Access denied: you must be in the same department as the reviewee to access this performance review."
      );
    }

    throw new Error("Access denied: you are not permitted to access this performance review.");
  }

  private static async assertPerformanceReviewAccessByReviewId(reviewId: string, actorRef: { id: string }) {
    const review = await prisma.performanceReview.findUnique({
      where: { id: reviewId },
      include: {
        reviewee: { include: { department: true, employee: true } },
        reviewer: { include: { department: true } }
      }
    });
    if (!review) {
      throw new Error(`Performance review with ID ${reviewId} not found`);
    }
    await this.assertPerformanceReviewAccess(review, actorRef);
  }

  private static async loadActorForRules(actorRef: { id: string }) {
    const actor = await prisma.user.findUnique({ where: { id: actorRef.id }, include: { department: true, role: true, employee: true } });
    if (!actor) throw new Error("Access denied: user not found.");
    return actor;
  }

  /** What has to be true before a review may leave its current stage, and who may move it. */
  private static async assertStageReady(review: any, actorRef: { id: string }) {
    const actor = await this.loadActorForRules(actorRef);
    const bypass = canBypassPerformanceDepartmentGate(actor);
    const stage = String(review.stage || "").toUpperCase();
    const has = (v: any) => String(v ?? "").trim().length > 0;
    const rated = review.ratingValue != null || review.overallScore != null;
    if (stage === "SELF_REVIEW" || stage === "SELF_ASSESSMENT") {
      if (actor.id !== review.revieweeId && !bypass) throw new Error("Only the person being reviewed submits the self-assessment.");
      if (!has(review.selfFeedback)) throw new Error("The self-assessment is empty. The reviewee must write it before it goes to the manager.");
    } else if (stage === "MANAGER_REVIEW") {
      if (actor.id === review.revieweeId && !bypass) throw new Error("You cannot complete the manager review of your own performance review.");
      const lineManagerId = review.reviewee?.employee?.lineManagerUserId;
      if (!bypass && actor.id !== review.reviewerId && actor.id !== lineManagerId) throw new Error("Only the assigned reviewer, line manager or HR leadership may complete the manager review.");
      if (!has(review.managerFeedback)) throw new Error("Write the manager feedback before completing the manager review.");
      if (String(review.managerFeedback).trim().length < 50) throw new Error("Manager feedback must contain at least 50 characters before submission.");
      if (!rated) throw new Error("Give the review a rating before completing the manager review.");
      const rating = Number(review.ratingValue ?? review.overallScore);
      if (!Number.isInteger(rating) || rating < 1 || rating > 6) throw new Error("Review ratings must be whole numbers from 1 to 6.");
      if ((rating === 1 || rating === 6) && String(review.managerFeedback).trim().length < 200) throw new Error(`A rating of ${rating} needs a written justification of at least 200 characters in the manager feedback.`);
    } else if (stage === "PEER_REVIEW") {
      const lineManager = await prisma.employee.findFirst({ where: { userId: review.revieweeId }, select: { lineManagerUserId: true } });
      if (!bypass && actor.id !== review.reviewerId && actor.id !== lineManager?.lineManagerUserId) throw new Error("Only the assigned manager or HR leadership may move a peer review forward.");
      const nominations: any[] = await prisma.$queryRawUnsafe("SELECT `nomineeUserId`,`status` FROM `performance_review_nominations` WHERE `reviewId`=?", review.id);
      const approved = nominations.filter((n) => n.status === "APPROVED");
      if (approved.length < 3 || approved.length > 5 || nominations.some((n) => n.status === "PENDING_APPROVAL")) throw new Error("Approve 3 to 5 peer nominations and decide every nomination before moving to HR moderation.");
      const providerIds = approved.map((n) => n.nomineeUserId);
      const submitted = providerIds.length ? await prisma.performanceReviewFeedback.findMany({ where: { reviewId: review.id, feedbackProviderId: { in: providerIds }, feedbackProviderType: "PEER", status: "SUBMITTED" }, select: { feedbackProviderId: true } }) : [];
      if (new Set(submitted.map((x: any) => x.feedbackProviderId)).size !== approved.length) throw new Error("Wait for every approved peer to submit feedback before moving the review forward.");
    }
  }

  /** Finalizing needs all three parts on the record, and never by the person being reviewed. */
  private static async assertFinalizePrerequisites(review: any, actorRef: { id: string }) {
    const actor = await this.loadActorForRules(actorRef);
    const bypass = canBypassPerformanceDepartmentGate(actor);
    const has = (v: any) => String(v ?? "").trim().length > 0;
    if (actor.id === review.revieweeId && !bypass) throw new Error("You cannot finalize your own performance review.");
    if (!has(review.selfFeedback)) throw new Error("The review has no self-assessment. It cannot be finalized without one.");
    if (!has(review.managerFeedback)) throw new Error("The review has no manager feedback. It cannot be finalized without it.");
    if (review.ratingValue == null && review.overallScore == null) throw new Error("The review has no rating. It cannot be finalized without one.");
    const workflow = await this.getReviewWorkflowSnapshot(String(review.id));
    if (!workflow.reviewMeetingAt) throw new Error("Record the review meeting before finalizing.");
    if (!workflow.employeeSignedOffAt || !workflow.managerSignedOffAt) throw new Error("Both the employee and manager must sign off before finalizing.");
  }

  /** The reviewee writes their own self-assessment while the review sits at the self-review stage. */
  static async saveSelfAssessment(id: string, body: any, actorRef: { id: string }) {
    const review = await prisma.performanceReview.findUnique({ where: { id } });
    if (!review) throw new Error(`Performance review with ID ${id} not found`);
    if (review.revieweeId !== actorRef.id) throw new Error("Only the person being reviewed can write the self-assessment.");
    if (review.isLocked) throw new Error("This review has been finalised and is locked.");
    const stage = String(review.stage || "").toUpperCase();
    if (stage !== "SELF_REVIEW" && stage !== "SELF_ASSESSMENT") throw new Error("The self-assessment is closed. The review has moved on to the manager.");
    const data: any = {};
    for (const k of ["selfFeedback", "achievements", "strengths", "areasForImprovement", "developmentPlan"]) {
      if (body && body[k] !== undefined) {
        const value = String(body[k] ?? "").trim();
        if (value && value.length < 50) throw new Error(`${k} must contain at least 50 characters when provided.`);
        data[k] = value || null;
      }
    }
    // UAT PM-05-017: the reviewee's own 1-6 rating, kept apart from the manager's agreed rating.
    let selfRating: number | undefined;
    if (body && body.selfRatingValue !== undefined && body.selfRatingValue !== null && body.selfRatingValue !== "") {
      selfRating = Number(body.selfRatingValue);
      if (!Number.isInteger(selfRating) || selfRating < 1 || selfRating > 6) throw new Error("The self rating must be a whole number from 1 to 6.");
    }
    if (!Object.keys(data).length && selfRating === undefined) throw new Error("Nothing to save.");
    if (selfRating !== undefined) await this.setRatingSources(id, { selfRatingValue: selfRating });
    const saved = Object.keys(data).length ? await prisma.performanceReview.update({ where: { id }, data }) : review;
    return { ...saved, ...(await this.ratingSources(id)) };
  }

  /** After general access checks: finalize only for line manager or HR/exec/admin bypass. */
  private static async assertFinalizePerformanceReviewPermission(review: any, actorRef: { id: string }) {
    const actor = await prisma.user.findUnique({
      where: { id: actorRef.id },
      include: { department: true, role: true, employee: true }
    });
    if (!actor) {
      throw new Error("Access denied: user not found.");
    }
    if (canBypassPerformanceDepartmentGate(actor)) {
      return;
    }
    const lineManagerId = review.reviewee?.employee?.lineManagerUserId;
    if (lineManagerId && actor.id === lineManagerId) {
      return;
    }
    throw new Error(
      "Access denied: only the reviewee's line manager or HR leadership may finalize this performance review."
    );
  }

  static async createPerformanceReview(request: CreatePerformanceReviewRequest, actor?: { id: string }) {
    try {
      const revieweeId = request.revieweeId != null ? String(request.revieweeId).trim() : "";
      const reviewerId = request.reviewerId != null ? String(request.reviewerId).trim() : "";
      if (!revieweeId) {
        throw new Error("revieweeId is required — use the user's id from GET /api/users (JSON key: revieweeId).");
      }
      if (!reviewerId) {
        throw new Error(
          "reviewerId is required — omit it on POST and the API uses the logged-in user, or pass reviewerId explicitly."
        );
      }
      if (!String(request.reviewType || "").trim()) {
        throw new Error("reviewType is required.");
      }
      if (!String(request.reviewPeriod || "").trim()) {
        throw new Error("reviewPeriod is required.");
      }
      if (!String(request.title || "").trim()) {
        throw new Error("title is required.");
      }
      request.revieweeId = revieweeId;
      request.reviewerId = reviewerId;

      if (actor?.id && actor.id === revieweeId) {
        throw new Error("You cannot create a performance review that targets you as the reviewee.");
      }

      // Validate reviewee exists
      const reviewee = await prisma.user.findUnique({
        where: { id: revieweeId },
        include: { department: true }
      });

      if (!reviewee) {
        throw new Error(`User with ID ${request.revieweeId} not found`);
      }

      // Validate reviewer exists
      const reviewer = await prisma.user.findUnique({
        where: { id: reviewerId },
        include: { department: true }
      });

      if (!reviewer) {
        throw new Error(`User with ID ${request.reviewerId} not found`);
      }

      // Validate stakeholder if provided
      if (request.stakeholderId) {
        const stakeholder = await prisma.stakeholder.findUnique({
          where: { id: request.stakeholderId }
        });

        if (!stakeholder) {
          throw new Error(`Stakeholder with ID ${request.stakeholderId} not found`);
        }
      }

      if (request.cycleId) {
        const cycle = await prisma.performanceReviewCycle.findUnique({ where: { id: request.cycleId } });
        if (!cycle || !cycle.isActive) throw new Error("Choose an active review cycle.");
        const availableTypes = Array.isArray(cycle.availableReviewTypes) ? cycle.availableReviewTypes.map((v: any) => String(v).toLowerCase()) : [];
        if (availableTypes.length && !availableTypes.some((v: string) => v.includes(String(request.reviewType).toLowerCase()))) throw new Error("This review type is not enabled for the selected cycle.");
      }

      const performanceReview = await prisma.performanceReview.create({
        data: {
          reviewType: request.reviewType,
          reviewPeriod: request.reviewPeriod,
          title: request.title,
          description: request.description,
          revieweeId: request.revieweeId,
          reviewerId: request.reviewerId,
          stakeholderId: request.stakeholderId,
          reviewStartDate: request.reviewStartDate ? new Date(request.reviewStartDate) : null,
          reviewEndDate: request.reviewEndDate ? new Date(request.reviewEndDate) : null,
          dueDate: request.dueDate ? new Date(request.dueDate) : null,
          cycleId: request.cycleId || null,
          criteria: request.criteria || [],
          scores: request.scores ?? [],
          strengths: request.strengths,
          areasForImprovement: request.areasForImprovement,
          achievements: request.achievements,
          goals: request.goals,
          developmentPlan: request.developmentPlan,
          managerFeedback: request.managerFeedback,
          selfFeedback: request.selfFeedback,
          peerFeedback: request.peerFeedback,
          stakeholderFeedback: request.stakeholderFeedback,
          actionItems: request.actionItems || [],
          nextReviewDate: request.nextReviewDate ? new Date(request.nextReviewDate) : null,
          status: "PENDING",
          stage: "SELF_REVIEW",
          documentStatus: "DRAFT"
        },
        include: {
          reviewee: {
            select: PERFORMANCE_REVIEW_REVIEWEE_SELECT
          },
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          stakeholder: {
            select: {
              id: true,
              stakeholderId: true,
              legalName: true,
              email: true
            }
          },
          reviewFeedback: {
            include: {
              feedbackProvider: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          }
        }
      });

      // PM-14-008: review creation is audited like rating changes and finalization.
      if (actor?.id) {
        await AuditService.log({
          userId: actor.id,
          action: "CREATE",
          entityType: "PerformanceReview",
          entityId: performanceReview.id,
          newValues: { revieweeId: performanceReview.revieweeId, reviewerId: performanceReview.reviewerId, reviewType: performanceReview.reviewType, reviewPeriod: performanceReview.reviewPeriod, stage: performanceReview.stage, status: performanceReview.status }
        }).catch((e: any) => console.warn("[performance-reviews] create audit failed", e?.message));
      }

      return performanceReview;
    } catch (error) {
      throw new Error(`Failed to create performance review: ${error.message}`);
    }
  }

  static async getAllPerformanceReviews(page: number = 1, limit: number = 10, filters?: any, actor?: { id: string }) {
    try {
      const skip = (page - 1) * limit;
      
      const where: any = {};
      
      if (filters?.reviewType) {
        where.reviewType = filters.reviewType;
      }
      
      if (filters?.status) {
        where.status = filters.status;
      }
      
      if (filters?.stage) {
        where.stage = filters.stage;
      }
      
      if (filters?.revieweeId) {
        where.revieweeId = filters.revieweeId;
      }
      
      if (filters?.reviewerId) {
        where.reviewerId = filters.reviewerId;
      }
      
      if (filters?.reviewPeriod) {
        where.reviewPeriod = filters.reviewPeriod;
      }
      
      if (filters?.search) {
        where.OR = [
          { title: { contains: filters.search, mode: 'insensitive' } },
          { description: { contains: filters.search, mode: 'insensitive' } }
        ];
      }

      if (actor?.id) {
        const gateUser = await prisma.user.findUnique({
          where: { id: actor.id },
          include: { role: true, department: true, employee: true }
        });
        if (gateUser && !canBypassPerformanceDepartmentGate(gateUser)) {
          const nominated: any[] = await prisma.$queryRawUnsafe("SELECT `reviewId` FROM `performance_review_nominations` WHERE `nomineeUserId`=? AND `status`='APPROVED'", actor.id);
          const accessClause = {
            OR: [
              { revieweeId: actor.id },
              { reviewerId: actor.id },
              { reviewee: { employee: { lineManagerUserId: actor.id } } },
              ...(nominated.length ? [{ id: { in: nominated.map((n) => String(n.reviewId)) } }] : [])
            ]
          };
          const previous = { ...where };
          Object.keys(where).forEach((k) => delete (where as any)[k]);
          where.AND = [previous, accessClause];
        }
      }

      const [reviews, total] = await Promise.all([
        prisma.performanceReview.findMany({
          where,
          skip,
          take: limit,
          include: {
            reviewee: {
              select: PERFORMANCE_REVIEW_REVIEWEE_SELECT
            },
            reviewer: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            },
            stakeholder: {
              select: {
                id: true,
                stakeholderId: true,
                legalName: true,
                email: true
              }
            },
            reviewFeedback: {
              take: 3,
              include: {
                feedbackProvider: {
                  select: {
                    id: true,
                    firstName: true,
                    lastName: true,
                    email: true
                  }
                }
              }
            }
          },
          orderBy: { createdAt: 'desc' }
        }),
        prisma.performanceReview.count({ where })
      ]);

      return {
        reviews: await Promise.all(reviews.map((review: any) => this.withReviewWorkflow(Array.isArray(review?.reviewFeedback) ? { ...review, reviewFeedback: this.redactConfidentialFeedback(review.reviewFeedback, review, actor) } : review))),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit)
        }
      };
    } catch (error) {
      throw new Error(`Failed to get performance reviews: ${error.message}`);
    }
  }

  /** Self, suggested and override-reason columns (UAT PM-05-017/021). Raw SQL so it works before the Prisma client is regenerated. */
  static async ratingSources(id: string): Promise<{ selfRatingValue: number | null; suggestedRatingValue: number | null; ratingOverrideReason: string | null }> {
    const rows: any[] = await prisma.$queryRawUnsafe("SELECT `selfRatingValue`,`suggestedRatingValue`,`ratingOverrideReason` FROM `performance_reviews` WHERE `id`=?", id);
    const r = rows[0] || {};
    const n = (v: any) => (v == null ? null : Number(v));
    return { selfRatingValue: n(r.selfRatingValue), suggestedRatingValue: n(r.suggestedRatingValue), ratingOverrideReason: r.ratingOverrideReason ?? null };
  }

  static async setRatingSources(id: string, patch: Partial<{ selfRatingValue: number | null; suggestedRatingValue: number | null; ratingOverrideReason: string | null }>) {
    const keys = Object.keys(patch).filter((k) => ["selfRatingValue", "suggestedRatingValue", "ratingOverrideReason"].includes(k));
    if (!keys.length) return;
    await prisma.$executeRawUnsafe(`UPDATE \`performance_reviews\` SET ${keys.map((k) => `\`${k}\`=?`).join(",")} WHERE \`id\`=?`, ...keys.map((k) => (patch as any)[k]), id);
  }

  /**
   * UAT PM-09-009 confidential peer feedback. Private feedback is for the manager and HR: the reviewee never sees it.
   * Anonymous feedback hides who wrote it from everyone except HR (organisation scope or performance admin).
   * The author always sees their own entry.
   */
  static redactConfidentialFeedback(rows: any[], review: any, actor: any) {
    const viewerId = actor?.id;
    const hr = perfScopeOf(actor) === "organization" || isPerfAdmin(actor);
    const isReviewee = viewerId && viewerId === review?.revieweeId;
    return rows
      .filter((f) => !(isReviewee && f.isPrivate && f.feedbackProviderId !== viewerId))
      .map((f) => {
        if (!f.isAnonymous || hr || f.feedbackProviderId === viewerId) return f;
        const { feedbackProvider, feedbackProviderId, ...rest } = f;
        return { ...rest, feedbackProviderId: null, feedbackProvider: null, providerLabel: "Anonymous peer" };
      });
  }

  static async getPerformanceReviewById(id: string, actor: { id: string }) {
    try {
      await this.assertPerformanceReviewAccessByReviewId(id, actor);

      const review = await prisma.performanceReview.findUnique({
        where: { id },
        include: {
          reviewee: {
            select: PERFORMANCE_REVIEW_REVIEWEE_SELECT
          },
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          stakeholder: {
            select: {
              id: true,
              stakeholderId: true,
              legalName: true,
              email: true
            }
          },
          reviewFeedback: {
            include: {
              feedbackProvider: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          }
        }
      });

      if (!review) {
        throw new Error(`Performance review with ID ${id} not found`);
      }

      const sources: any = await this.ratingSources(id);
      // PM-09-007: HR calibration / amended dispute outcome sits beside the agreed rating; the final rating prefers it.
      try {
        const { PerformanceReviewDisputeService } = await import("./PerformanceReviewDisputeService");
        const cal = await PerformanceReviewDisputeService.calibration(id);
        const finalRating = cal.calibratedRatingValue ?? (review as any)?.ratingValue ?? null;
        Object.assign(sources, cal, { calibratedRatingLabel: rawRatingBandLabel(cal.calibratedRatingValue), finalRatingValue: finalRating, finalRatingLabel: rawRatingBandLabel(finalRating) });
      } catch (e: any) { console.warn("[performance-reviews] calibration read failed", e?.message); }
      if (review && Array.isArray((review as any).reviewFeedback)) {
        (review as any).reviewFeedback = this.redactConfidentialFeedback((review as any).reviewFeedback, review, actor);
      }
      return this.withReviewWorkflow({ ...review, ...sources, suggestedRatingLabel: rawRatingBandLabel(sources.suggestedRatingValue), selfRatingLabel: rawRatingBandLabel(sources.selfRatingValue), ratingLabel: rawRatingBandLabel(review.ratingValue) });
    } catch (error) {
      throw new Error(`Failed to get performance review: ${error.message}`);
    }
  }

  static async updatePerformanceReview(
    id: string,
    request: UpdatePerformanceReviewRequest,
    actor: { id: string }
  ) {
    try {
      await this.assertPerformanceReviewAccessByReviewId(id, actor);
      // Not a Prisma-client field until regeneration; handled through ratingSources()/setRatingSources().
      const ratingOverrideReasonInput = (request as any).ratingOverrideReason;
      delete (request as any).ratingOverrideReason;

      const existingReview = await prisma.performanceReview.findUnique({
        where: { id }
      });

      if (!existingReview) {
        throw new Error(`Performance review with ID ${id} not found`);
      }

      if (existingReview.isLocked) {
        throw new Error("This review has been finalised and is locked.");
      }

      // Stage, status and who writes what are governed by the workflow, not by a plain edit.
      {
        const editor = await this.loadActorForRules(actor);
        const bypass = canBypassPerformanceDepartmentGate(editor);
        const sent = (k: string) => (request as any)[k] !== undefined;
        const selfStage = ["SELF_REVIEW", "SELF_ASSESSMENT"].includes(String(existingReview.stage || "").toUpperCase());
        if (sent("stage") || sent("status")) throw new Error("A review's stage and status change only through the workflow (submit the self-assessment, complete the manager review, finalize).");
        if (["selfFeedback", "achievements", "areasForImprovement"].some(sent)) throw new Error("The self-assessment is written through the reviewee-only self-assessment workflow.");
        if (["managerFeedback", "ratingValue", "overallScore", "rating", "strengths", "developmentPlan"].some(sent)) {
          if (editor.id === existingReview.revieweeId && !bypass) throw new Error("You cannot write the manager feedback or rating on your own review.");
          if (selfStage) throw new Error("The manager review has not started. The self-assessment is still open.");
          const detailed = await prisma.performanceReview.findUnique({ where: { id }, include: { reviewee: { include: { employee: true } } } });
          const lineManagerId = detailed?.reviewee?.employee?.lineManagerUserId;
          if (!bypass && editor.id !== existingReview.reviewerId && editor.id !== lineManagerId) throw new Error("Only the assigned reviewer, line manager or HR leadership may write manager feedback and ratings.");
          if (!bypass && String(existingReview.stage || "").toUpperCase() !== "MANAGER_REVIEW") throw new Error("Manager feedback and ratings may only be changed during the manager review stage.");
          if (sent("managerFeedback") && String(request.managerFeedback ?? "").trim() && String(request.managerFeedback).trim().length < 50) throw new Error("Manager feedback must contain at least 50 characters.");
          const ratingValue = request.ratingValue ?? request.overallScore;
          if (ratingValue !== undefined && ratingValue !== null) {
            const numericRating = Number(ratingValue);
            // Client six-point raw scale (UAT D01): 1 Nothing was accomplished … 6 Clearly exceeds beyond variance.
            if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 6) throw new Error("Review ratings must be whole numbers from 1 to 6.");
            // Extreme ratings need documented rationale (UAT PM-05-014/015, decision D10: 200-character minimum from the source pack).
            if (numericRating === 1 || numericRating === 6) {
              const rationale = String((sent("managerFeedback") ? request.managerFeedback : existingReview.managerFeedback) ?? "").trim();
              if (rationale.length < 200) throw new Error(`A rating of ${numericRating} needs a written justification of at least 200 characters in the manager feedback.`);
            }
            // UAT PM-05-021: an agreed rating that departs from the KPI-suggested rating needs a recorded reason.
            const sources = await this.ratingSources(id);
            const overrideReason = String(ratingOverrideReasonInput ?? "").trim();
            if (sources.suggestedRatingValue != null && numericRating !== sources.suggestedRatingValue) {
              if (overrideReason.length < 20) throw new Error(`The agreed rating (${numericRating}) differs from the suggested rating (${sources.suggestedRatingValue}) calculated from KPI results. Give an override reason of at least 20 characters.`);
              await this.setRatingSources(id, { ratingOverrideReason: overrideReason });
            } else {
              await this.setRatingSources(id, { ratingOverrideReason: null });
            }
          }
        }
      }

      // Validate reviewer if provided
      if (request.reviewerId) {
        const reviewer = await prisma.user.findUnique({
          where: { id: request.reviewerId }
        });

        if (!reviewer) {
          throw new Error(`User with ID ${request.reviewerId} not found`);
        }
      }

      // Validate stakeholder if provided
      if (request.stakeholderId) {
        const stakeholder = await prisma.stakeholder.findUnique({
          where: { id: request.stakeholderId }
        });

        if (!stakeholder) {
          throw new Error(`Stakeholder with ID ${request.stakeholderId} not found`);
        }
      }

      const updateData: any = { ...request };
      
      if (request.reviewStartDate) {
        updateData.reviewStartDate = new Date(request.reviewStartDate);
      }
      
      if (request.reviewEndDate) {
        updateData.reviewEndDate = new Date(request.reviewEndDate);
      }
      
      if (request.dueDate) {
        updateData.dueDate = new Date(request.dueDate);
      }
      
      if (request.completedDate) {
        updateData.completedDate = new Date(request.completedDate);
      }
      
      if (request.nextReviewDate) {
        updateData.nextReviewDate = new Date(request.nextReviewDate);
      }
      
      if (request.overallScore !== undefined) {
        updateData.overallScore = request.overallScore ? new Decimal(request.overallScore) : null;
      }

      if (request.stage || request.status) {
        const workflow = resolveReviewWorkflowStatus({
          currentStatus: request.status || existingReview.status,
          currentStage: request.stage || existingReview.stage,
          hasExternalStakeholder: Boolean(existingReview.stakeholderId)
        });
        updateData.status = workflow.status;
        updateData.stage = workflow.stage;
      }

      const review = await prisma.performanceReview.update({
        where: { id },
        data: updateData,
        include: {
          reviewee: {
            select: PERFORMANCE_REVIEW_REVIEWEE_SELECT
          },
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          stakeholder: {
            select: {
              id: true,
              stakeholderId: true,
              legalName: true,
              email: true
            }
          },
          reviewFeedback: {
            include: {
              feedbackProvider: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          }
        }
      });
      // UAT PM-12-001: an agreed-rating change is audited with before/after, the KPI suggestion and the override reason.
      if (request.ratingValue !== undefined && Number(request.ratingValue) !== Number(existingReview.ratingValue)) {
        const src: any = await this.ratingSources(id).catch(() => ({}));
        await AuditService.log({
          userId: actor.id,
          action: "RATING_CHANGE",
          entityType: "PerformanceReviewRating",
          entityId: id,
          oldValues: { ratingValue: existingReview.ratingValue },
          newValues: {
            ratingValue: review.ratingValue,
            suggestedRatingValue: src.suggestedRatingValue ?? null,
            ratingOverrideReason: src.ratingOverrideReason ?? null,
            policy: "Client six-point scale; ratings 1 and 6 need a 200-character justification; a rating that differs from the KPI suggestion needs an override reason",
          },
        }).catch((e: any) => console.warn("[performance-reviews] rating audit failed", e?.message));
      }

      return review && Array.isArray((review as any).reviewFeedback) ? { ...review, reviewFeedback: this.redactConfidentialFeedback((review as any).reviewFeedback, review, actor) } : review;
    } catch (error) {
      throw new Error(`Failed to update performance review: ${error.message}`);
    }
  }

  /**
   * Moves the review forward one workflow step using the current `stage` only
   * (e.g. SELF_REVIEW → MANAGER_REVIEW → FINAL_REVIEW). No body required.
   * After FINAL_REVIEW, use finalize (PDF lock), not this method.
   */
  static async completeCurrentPerformanceReviewStage(id: string, actor: { id: string }) {
    try {
      await this.assertPerformanceReviewAccessByReviewId(id, actor);

      const existing = await prisma.performanceReview.findUnique({
        where: { id }
      });

      if (!existing) {
        throw new Error(`Performance review with ID ${id} not found`);
      }

      if (existing.isLocked) {
        throw new Error("This review has been finalised and is locked.");
      }

      const stageNorm = String(existing.stage || "").toUpperCase();
      const statusNorm = String(existing.status || "").toUpperCase();
      if (stageNorm === "FINALIZED" || statusNorm === "FINALIZED") {
        throw new Error("This review is already finalized.");
      }
      await this.assertStageReady(existing, actor);

      const workflow = resolveReviewWorkflowStatus({
        currentStatus: existing.status,
        currentStage: existing.stage,
        hasExternalStakeholder: Boolean(existing.stakeholderId)
      });

      const nextStage = String(workflow.stage || "").toUpperCase();
      const nextStatus = String(workflow.status || "").toUpperCase();
      if (nextStage === stageNorm && nextStatus === statusNorm) {
        throw new Error(
          "No further stage to advance to from here. When the final review content is ready, use POST /api/performance-reviews/{id}/finalize."
        );
      }

      const review = await prisma.performanceReview.update({
        where: { id },
        data: {
          status: workflow.status,
          stage: workflow.stage
        },
        include: {
          reviewee: {
            select: PERFORMANCE_REVIEW_REVIEWEE_SELECT
          },
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          stakeholder: {
            select: {
              id: true,
              stakeholderId: true,
              legalName: true,
              email: true
            }
          },
          reviewFeedback: {
            include: {
              feedbackProvider: {
                select: {
                  id: true,
                  firstName: true,
                  lastName: true,
                  email: true
                }
              }
            }
          }
        }
      });

      return review && Array.isArray((review as any).reviewFeedback) ? { ...review, reviewFeedback: this.redactConfidentialFeedback((review as any).reviewFeedback, review, actor) } : review;
    } catch (error) {
      throw new Error(`Failed to advance performance review stage: ${error.message}`);
    }
  }

  static async deletePerformanceReview(id: string, actor: { id: string }) {
    try {
      await this.assertPerformanceReviewAccessByReviewId(id, actor);

      const existingReview = await prisma.performanceReview.findUnique({
        where: { id }
      });

      if (!existingReview) {
        throw new Error(`Performance review with ID ${id} not found`);
      }

      await prisma.performanceReview.delete({
        where: { id }
      });

      return { message: "Performance review deleted successfully" };
    } catch (error) {
      throw new Error(`Failed to delete performance review: ${error.message}`);
    }
  }

  // ===== PERFORMANCE REVIEW FEEDBACK OPERATIONS =====

  static async createPerformanceReviewFeedback(request: CreatePerformanceReviewFeedbackRequest) {
    try {
      // Validate review exists
      const review = await prisma.performanceReview.findUnique({
        where: { id: request.reviewId }
      });

      if (!review) {
        throw new Error(`Performance review with ID ${request.reviewId} not found`);
      }

      // Validate feedback provider exists
      const feedbackProvider = await prisma.user.findUnique({
        where: { id: request.feedbackProviderId }
      });

      if (!feedbackProvider) {
        throw new Error(`User with ID ${request.feedbackProviderId} not found`);
      }

      if (String(request.content || "").trim().length < 50) throw new Error("Review feedback must contain at least 50 characters.");
      if (request.rating != null && (!Number.isInteger(Number(request.rating)) || Number(request.rating) < 1 || Number(request.rating) > 6)) throw new Error("Review ratings must be whole numbers from 1 to 6.");

      if (String(request.feedbackProviderType || "").toUpperCase() === "MANAGER") {
        if (request.feedbackProviderId !== review.reviewerId) throw new Error("Only the assigned reviewer may submit manager feedback.");
        if (String(review.stage).toUpperCase() !== "MANAGER_REVIEW") throw new Error("Manager feedback is only available during the manager review stage.");
        const r = validateManagerScaleInteger(request.rating);
        if (!r.valid) {
          throw new Error(r.message);
        }
      }
      if (String(request.feedbackProviderType || "").toUpperCase() === "SELF") {
        if (request.feedbackProviderId !== review.revieweeId) throw new Error("Only the person being reviewed may submit self feedback.");
        if (!["SELF_REVIEW", "SELF_ASSESSMENT"].includes(String(review.stage).toUpperCase())) throw new Error("Self feedback is only available during the self-review stage.");
      }
      if (String(request.feedbackProviderType || "").toUpperCase() === "PEER") {
        if (String(review.stage).toUpperCase() !== "PEER_REVIEW" || !(await this.isApprovedPeer(review.id, request.feedbackProviderId))) throw new Error("Only an approved peer may submit feedback during the peer review stage.");
      }

      const feedback = await prisma.performanceReviewFeedback.create({
        data: {
          reviewId: request.reviewId,
          feedbackProviderId: request.feedbackProviderId,
          feedbackProviderType: request.feedbackProviderType,
          feedbackType: request.feedbackType,
          content: request.content,
          rating: request.rating,
          isPrivate: request.isPrivate || false,
          isAnonymous: request.isAnonymous || false
        },
        include: {
          review: {
            select: {
              id: true,
              title: true,
              reviewType: true,
              reviewPeriod: true
            }
          },
          feedbackProvider: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          }
        }
      });

      return feedback;
    } catch (error) {
      throw new Error(`Failed to create performance review feedback: ${error.message}`);
    }
  }

  static async updatePerformanceReviewFeedback(id: string, request: UpdatePerformanceReviewFeedbackRequest) {
    try {
      const existingFeedback = await prisma.performanceReviewFeedback.findUnique({
        where: { id }
      });

      if (!existingFeedback) {
        throw new Error(`Performance review feedback with ID ${id} not found`);
      }

      const providerType = String(existingFeedback.feedbackProviderType || "").toUpperCase();
      if (providerType === "MANAGER" && request.rating !== undefined) {
        const r = validateManagerScaleInteger(request.rating);
        if (!r.valid) {
          throw new Error(r.message);
        }
      }

      const feedback = await prisma.performanceReviewFeedback.update({
        where: { id },
        data: request,
        include: {
          review: {
            select: {
              id: true,
              title: true,
              reviewType: true,
              reviewPeriod: true
            }
          },
          feedbackProvider: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          }
        }
      });

      return feedback;
    } catch (error) {
      throw new Error(`Failed to update performance review feedback: ${error.message}`);
    }
  }

  static async deletePerformanceReviewFeedback(id: string) {
    try {
      const existingFeedback = await prisma.performanceReviewFeedback.findUnique({
        where: { id }
      });

      if (!existingFeedback) {
        throw new Error(`Performance review feedback with ID ${id} not found`);
      }

      await prisma.performanceReviewFeedback.delete({
        where: { id }
      });

      return { message: "Performance review feedback deleted successfully" };
    } catch (error) {
      throw new Error(`Failed to delete performance review feedback: ${error.message}`);
    }
  }

  // ===== PERFORMANCE REVIEW ANALYTICS =====

  static async getPerformanceReviewAnalytics() {
    try {
      const [
        totalReviews,
        reviewsByType,
        reviewsByStatus,
        reviewsByStage,
        completionRates,
        averageScores
      ] = await Promise.all([
        prisma.performanceReview.count(),
        
        prisma.performanceReview.groupBy({
          by: ['reviewType'],
          _count: { reviewType: true }
        }),
        
        prisma.performanceReview.groupBy({
          by: ['status'],
          _count: { status: true }
        }),
        
        prisma.performanceReview.groupBy({
          by: ['stage'],
          _count: { stage: true }
        }),
        
        prisma.performanceReview.groupBy({
          by: ['reviewType'],
          _count: { reviewType: true },
          where: {
            status: 'COMPLETED'
          }
        }),
        
        prisma.performanceReview.aggregate({
          _avg: { overallScore: true },
          _min: { overallScore: true },
          _max: { overallScore: true }
        })
      ]);

      // Calculate completion rates
      const completionRateByType = reviewsByType.map(typeGroup => {
        const completed = completionRates.find(c => c.reviewType === typeGroup.reviewType);
        const completionRate = typeGroup._count.reviewType > 0 
          ? ((completed?._count.reviewType || 0) / typeGroup._count.reviewType) * 100 
          : 0;
        
        return {
          reviewType: typeGroup.reviewType,
          total: typeGroup._count.reviewType,
          completed: completed?._count.reviewType || 0,
          completionRate: Number(completionRate.toFixed(2))
        };
      });

      return {
        totalReviews,
        reviewsByType: reviewsByType.map(item => ({
          reviewType: item.reviewType,
          count: item._count.reviewType
        })),
        reviewsByStatus: reviewsByStatus.map(item => ({
          status: item.status,
          count: item._count.status
        })),
        reviewsByStage: reviewsByStage.map(item => ({
          stage: item.stage,
          count: item._count.stage
        })),
        completionRateByType,
        averageScores: {
          average: averageScores._avg.overallScore ? Number(averageScores._avg.overallScore.toFixed(2)) : null,
          minimum: averageScores._min.overallScore ? Number(averageScores._min.overallScore.toFixed(2)) : null,
          maximum: averageScores._max.overallScore ? Number(averageScores._max.overallScore.toFixed(2)) : null
        }
      };
    } catch (error) {
      throw new Error(`Failed to get performance review analytics: ${error.message}`);
    }
  }

  // ===== PERFORMANCE REVIEW COMPLETION TRACKING =====

  static async getPerformanceReviewCompletionRates() {
    try {
      const reviews = await prisma.performanceReview.findMany({
        include: {
          reviewee: {
            select: PERFORMANCE_REVIEW_REVIEWEE_SELECT
          },
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true
            }
          }
        }
      });

      // Group by department and calculate completion rates
      const departmentStats = reviews.reduce((acc, review) => {
        const departmentId = review.reviewee.userDepartment || "no-department";
        const departmentName = review.reviewee.userDepartment || "No Department";
        
        if (!acc[departmentId]) {
          acc[departmentId] = {
            departmentId,
            departmentName,
            total: 0,
            completed: 0,
            inProgress: 0,
            overdue: 0
          };
        }
        
        acc[departmentId].total++;
        
        if (review.status === 'COMPLETED') {
          acc[departmentId].completed++;
        } else if (review.status === 'IN_PROGRESS') {
          acc[departmentId].inProgress++;
        } else if (review.dueDate && new Date() > new Date(review.dueDate)) {
          acc[departmentId].overdue++;
        }
        
        return acc;
      }, {} as Record<string, any>);

      // Calculate completion rates
      const departmentCompletionRates = Object.values(departmentStats).map((dept: any) => ({
        ...dept,
        completionRate: dept.total > 0 ? Number(((dept.completed / dept.total) * 100).toFixed(2)) : 0
      }));

      return departmentCompletionRates;
    } catch (error) {
      throw new Error(`Failed to get performance review completion rates: ${error.message}`);
    }
  }

  /**
   * HR "company-wide" cycle run: does **not** bulk-create reviews or tasks.
   * Finds **existing** manager-created reviews (another user is reviewer) where the
   * reviewee is an **active Employee**, the review **overlaps the cycle window**,
   * is still at **self-assessment stage**, **not locked**, and the reviewee has
   * **not started** self-assessment — then sends **email** to those reviewees.
   * On success, optionally emails the **assigned reviewer** (manager) and linked **stakeholder** (external contact) for awareness.
   * Reviews with `cycleId` null are linked to this cycle after a successful email
   * (and `dueDate` set from the cycle if missing).
   */
  static async initiateCycleForAllEmployees(cycleId: string, initiatedById: string) {
    try {
      const cycle = await prisma.performanceReviewCycle.findUnique({
        where: { id: cycleId }
      });

      if (!cycle) {
        throw new Error("Review cycle not found");
      }

      const candidates = await prisma.performanceReview.findMany({
        where: {
          isLocked: false,
          stage: { in: ["SELF_REVIEW", "SELF_ASSESSMENT"] },
          OR: [{ cycleId: null }, { cycleId: cycleId }]
        },
        include: {
          reviewee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          stakeholder: {
            select: {
              id: true,
              legalName: true,
              email: true
            }
          }
        }
      });

      const activeEmployeeUserIds = new Set(
        (
          await prisma.employee.findMany({
            where: { isActive: true, terminated: false },
            select: { userId: true }
          })
        ).map((e) => e.userId)
      );

      let emailsSent = 0;
      let emailsFailed = 0;
      let reviewerEmailsSent = 0;
      let stakeholderEmailsSent = 0;
      let skippedIneligible = 0;
      const errors: string[] = [];

      for (const review of candidates) {
        if (review.cycleId != null && review.cycleId !== cycleId) {
          skippedIneligible += 1;
          continue;
        }
        if (review.reviewerId === review.revieweeId) {
          skippedIneligible += 1;
          continue;
        }
        if (!activeEmployeeUserIds.has(review.revieweeId)) {
          skippedIneligible += 1;
          continue;
        }
        if (!reviewOverlapsCycleWindow(review, cycle)) {
          skippedIneligible += 1;
          continue;
        }
        if (!selfAssessmentNotStarted(review)) {
          skippedIneligible += 1;
          continue;
        }

        const email = review.reviewee?.email?.trim();
        if (!email) {
          emailsFailed += 1;
          errors.push(`Review ${review.id}: reviewee has no email`);
          continue;
        }

        const name =
          `${review.reviewee.firstName || ""} ${review.reviewee.lastName || ""}`.trim() || "Colleague";
        const deadline = new Date(cycle.selfAssessmentDeadline);
        const selfAssessmentDeadlineDisplay = deadline.toLocaleDateString("en-GB", {
          day: "numeric",
          month: "short",
          year: "numeric"
        });

        try {
          await EmailNotificationService.sendPerformanceReviewSelfAssessmentReminderEmail({
            revieweeName: name,
            revieweeEmail: email,
            reviewTitle: review.title,
            reviewPeriod: review.reviewPeriod,
            cycleTitle: cycle.title,
            selfAssessmentDeadlineDisplay,
            reviewId: review.id
          });
          emailsSent += 1;

          if (review.cycleId == null) {
            await prisma.performanceReview.update({
              where: { id: review.id },
              data: {
                cycleId,
                dueDate: review.dueDate ?? cycle.selfAssessmentDeadline
              }
            });
          }

          try {
            const sentRv = await EmailNotificationService.sendPerformanceReviewCycleReviewerAwarenessEmail({
              reviewerName:
                `${review.reviewer?.firstName || ""} ${review.reviewer?.lastName || ""}`.trim() || "Reviewer",
              reviewerEmail: String(review.reviewer?.email || "").trim(),
              revieweeName: name,
              reviewTitle: review.title,
              reviewPeriod: review.reviewPeriod,
              cycleTitle: cycle.title,
              reviewId: review.id
            });
            if (sentRv) reviewerEmailsSent += 1;
          } catch (e: any) {
            errors.push(`Review ${review.id} reviewer notice: ${e?.message || String(e)}`);
          }

          try {
            const sentSh = await EmailNotificationService.sendPerformanceReviewCycleStakeholderAwarenessEmail({
              stakeholderName: String(review.stakeholder?.legalName || "").trim() || "Stakeholder",
              stakeholderEmail: String(review.stakeholder?.email || "").trim(),
              revieweeName: name,
              reviewTitle: review.title,
              reviewPeriod: review.reviewPeriod,
              cycleTitle: cycle.title,
              reviewId: review.id
            });
            if (sentSh) stakeholderEmailsSent += 1;
          } catch (e: any) {
            errors.push(`Review ${review.id} stakeholder notice: ${e?.message || String(e)}`);
          }
        } catch (e: any) {
          emailsFailed += 1;
          errors.push(`Review ${review.id}: ${e?.message || String(e)}`);
        }
      }

      const result = {
        cycleId,
        emailsSent,
        emailsFailed,
        reviewerEmailsSent,
        stakeholderEmailsSent,
        skippedIneligible,
        candidatesConsidered: candidates.length,
        activeEmployeesWithLogin: activeEmployeeUserIds.size,
        ...(errors.length > 0 ? { errors: errors.slice(0, 25) } : {})
      };

      await AuditService.log({
        userId: initiatedById,
        action: "PERFORMANCE_REVIEW_CYCLE_REMINDERS",
        entityType: "PerformanceReviewCycle",
        entityId: cycleId,
        newValues: {
          emailsSent,
          emailsFailed,
          reviewerEmailsSent,
          stakeholderEmailsSent,
          skippedIneligible,
          candidatesConsidered: candidates.length
        }
      });

      return result;
    } catch (error) {
      throw new Error(`Failed to initiate review cycle: ${error.message}`);
    }
  }

  private static async reviewGoalScopeWhere(revieweeId: string, periodStart: Date, periodEnd: Date) {
    const excluded = { NOT: { status: { in: ["cancelled", "CANCELLED", "archived", "ARCHIVED", "deleted"] } } };
    const contracts = await prisma.performanceContract.findMany({
      where: { contractType: "EMPLOYEE", subjectUserId: revieweeId, periodStart: { lte: periodEnd }, periodEnd: { gte: periodStart }, status: { notIn: ["CLOSED", "ARCHIVED", "CANCELLED"] } },
      orderBy: [{ updatedAt: "desc" }],
      select: { id: true, status: true }
    });
    const contract = contracts.find((c) => c.status === "ACTIVE") || contracts[0];
    if (contract) {
      const n = await prisma.performanceGoal.count({ where: { performanceContractId: contract.id, ...excluded } });
      if (n > 0) return { contractId: contract.id, where: { performanceContractId: contract.id, ...excluded } };
    }
    return { contractId: null, where: { assignedToId: revieweeId, startDate: { lte: periodEnd }, endDate: { gte: periodStart }, ...excluded } };
  }

  static async autopopulateQuantitativeSnapshot(reviewId: string, actor: { id: string }) {
    try {
      await this.assertPerformanceReviewAccessByReviewId(reviewId, actor);

      const review = await prisma.performanceReview.findUnique({
        where: { id: reviewId }
      });

      if (!review) {
        throw new Error("Performance review not found");
      }

      const periodStart = review.reviewStartDate || new Date(`${review.reviewPeriod}-01-01`);
      const periodEnd = review.reviewEndDate || review.dueDate || new Date();

      // PM-14-008: only goals in scope for this reviewee and period - the objectives of the employee's
      // contract covering the period when one exists - and never cancelled/archived goals.
      const goalScope = await this.reviewGoalScopeWhere(review.revieweeId, periodStart, periodEnd);
      const goals = await prisma.performanceGoal.findMany({ where: goalScope.where, orderBy: { title: "asc" } });
      const [tasks] = await Promise.all([
        prisma.task.findMany({
          where: {
            isTrashed: false,
            team: {
              array_contains: review.revieweeId
            },
            date: {
              lte: periodEnd
            },
            ...(goalScope.contractId ? { goalId: { in: goals.map((g) => g.id) } } : {})
          },
          orderBy: {
            title: "asc"
          }
        })
      ]);

      const snapshot = {
        goals: goals.map((goal) => ({
          goalId: goal.id,
          title: goal.title,
          // Achievement from target/actual and KPI direction (same formula as the scorecards); stored progress only as fallback.
          progressPercentage: (goal.preciseTargetValue ?? goal.targetValue) != null && (goal.preciseCurrentValue ?? goal.currentValue) != null
            ? computeGoalProgress({ actualValue: goal.preciseCurrentValue ?? goal.currentValue, targetValue: goal.preciseTargetValue ?? goal.targetValue, isReverseKpi: goal.isReverseKpi }).progressPct
            : goal.progressPercentage ? Number(goal.progressPercentage) : 0,
          currentValue: goal.preciseCurrentValue ?? goal.currentValue,
          targetValue: goal.preciseTargetValue ?? goal.targetValue,
          weight: (goal as any).scorecardWeight != null ? Number((goal as any).scorecardWeight) : null
        })),
        tasks: tasks.map((task) => ({
          taskId: task.id,
          title: task.title,
          stage: task.stage,
          linkedGoalId: task.goalId
        })),
        generatedAt: new Date().toISOString()
      };

      // UAT PM-05-021: weighted raw 1-6 rating suggested from the reviewee's KPI results (only goals with a target and a recorded actual).
      const rated = goals
        .map((goal: any) => {
          const target = goal.preciseTargetValue ?? goal.targetValue;
          const actual = goal.preciseCurrentValue ?? goal.currentValue;
          if (target == null || actual == null) return null;
          const raw = computeRawRating({ actualValue: actual, targetValue: target, allowableVariance: goal.allowableVariance, isReverseKpi: goal.isReverseKpi });
          const weight = Number(goal.scorecardWeight ?? 0) > 0 ? Number(goal.scorecardWeight) : 1;
          return { raw, weight };
        })
        .filter(Boolean) as { raw: number; weight: number }[];
      const totalWeight = rated.reduce((a, x) => a + x.weight, 0);
      const suggested = rated.length && totalWeight > 0 ? Math.min(6, Math.max(1, Math.round(rated.reduce((a, x) => a + x.raw * x.weight, 0) / totalWeight))) : null;
      (snapshot as any).suggestedRating = suggested;
      (snapshot as any).suggestedRatingLabel = rawRatingBandLabel(suggested);
      (snapshot as any).ratedGoalCount = rated.length;
      await this.setRatingSources(reviewId, { suggestedRatingValue: suggested });

      const updated = await prisma.performanceReview.update({
        where: { id: reviewId },
        data: {
          quantitativeSnapshot: snapshot
        }
      });

      return {
        reviewId: updated.id,
        quantitativeSnapshot: snapshot
      };
    } catch (error) {
      throw new Error(`Failed to auto-populate quantitative review data: ${error.message}`);
    }
  }

  static async finalizePerformanceReview(reviewId: string, actor: any) {
    try {
      const review = await this.getReviewWithAccessContext(reviewId);

      if (!review) {
        throw new Error("Performance review not found");
      }

      if (review.isLocked) {
        return review;
      }

      await this.assertPerformanceReviewAccess(review, actor);
      await this.assertFinalizePerformanceReviewPermission(review, actor);
      await this.assertFinalizePrerequisites(review, actor);

      // Six-point client scale with every rating source shown separately (UAT PM-05-016/017/021, PM-08-007 frozen snapshot).
      const sources = await this.ratingSources(reviewId);
      // Plain ASCII separators: the PDF standard font cannot encode en dashes or middle dots (they printed as "?").
      const pdfSafe = (t: any) => String(t ?? "").replace(/[–—]/g, "-").replace(/·/g, "-");
      const scaleLine = (label: string, v: number | null) => `${label}: ${v == null ? "Not rated" : `${v} - ${pdfSafe(rawRatingBandLabel(v))}`}`;
      const snap: any = review.quantitativeSnapshot || {};
      const kpiLines = Array.isArray(snap.goals) && snap.goals.length
        ? snap.goals.map((g: any) => `${pdfSafe(g.title)}: weight ${g.weight ?? g.scorecardWeight ?? "-"}, target ${g.targetValue ?? "-"}, actual ${g.currentValue ?? "-"}, achievement ${g.progressPercentage != null ? `${Number(g.progressPercentage).toFixed(2)}%` : "-"}`)
        : ["No KPI results were captured for this review."];
      const sections = [
        {
          heading: "Ratings (client six-point scale)",
          lines: [
            scaleLine("Self rating", sources.selfRatingValue),
            scaleLine("Suggested from KPI results", sources.suggestedRatingValue),
            scaleLine("Agreed rating", review.ratingValue ?? null),
            ...(sources.ratingOverrideReason ? [`Override reason: ${sources.ratingOverrideReason}`] : [])
          ]
        },
        {
          heading: "Qualitative Feedback",
          lines: [
            `Self Feedback: ${review.selfFeedback || "N/A"}`,
            `Manager Feedback: ${review.managerFeedback || "N/A"}`,
            `Peer Feedback: ${review.peerFeedback || "N/A"}`,
            `Stakeholder / External Feedback: ${review.stakeholderFeedback || "N/A"}`
          ]
        },
        {
          heading: "KPI results",
          lines: [...kpiLines, ...(snap.generatedAt ? [`Captured ${String(snap.generatedAt).slice(0, 10)}`] : [])]
        },
        // UAT PM-11-001: the signed PDF names its signatories and when each signed.
        await (async () => {
          const wf: any = await this.getReviewWorkflowSnapshot(reviewId).catch(() => ({}));
          const finaliser = await prisma.user.findUnique({ where: { id: actor.id }, select: { firstName: true, lastName: true } }).catch(() => null);
          const who = (u: any) => [u?.firstName, u?.lastName].filter(Boolean).join(" ") || "-";
          const when = (d: any) => (d ? new Date(d).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "Not signed");
          const cal: any = await prisma.$queryRawUnsafe("SELECT calibratedRatingValue, calibrationReason FROM performance_reviews WHERE id=?", reviewId).then((r: any[]) => r[0] || {}).catch(() => ({}));
          return {
            heading: "Sign-off",
            lines: [
              `Review meeting: ${when(wf.reviewMeetingAt)}`,
              `Employee: ${pdfSafe(who(review.reviewee))} - signed ${when(wf.employeeSignedOffAt)}`,
              `Manager: ${pdfSafe(who(review.reviewer))} - signed ${when(wf.managerSignedOffAt)}`,
              `Finalised by: ${pdfSafe(who(finaliser))} - ${when(new Date())}`,
              ...(cal.calibratedRatingValue != null ? [`HR final rating: ${cal.calibratedRatingValue} - ${pdfSafe(rawRatingBandLabel(Number(cal.calibratedRatingValue)))} (${pdfSafe(cal.calibrationReason)})`] : []),
            ],
          };
        })()
      ];
      for (const sec of sections as any[]) sec.lines = sec.lines.map(pdfSafe);

      const subjectName = `${review.reviewee.firstName || ""} ${review.reviewee.lastName || ""}`.trim();
      const documentPayload = {
        documentTitle: "Performance Review",
        subjectName,
        reviewPeriod: review.reviewPeriod,
        reviewId: review.id,
        generatedAt: new Date().toISOString(),
        sections
      };

      const workflow = resolveReviewWorkflowStatus({
        currentStatus: review.status,
        currentStage: review.stage,
        finalize: true,
        hasExternalStakeholder: Boolean(review.stakeholderId)
      });

      const pdfPath = await renderPerformanceReviewPdf({
        documentTitle: documentPayload.documentTitle,
        subjectName: documentPayload.subjectName,
        reviewPeriod: documentPayload.reviewPeriod,
        sections: documentPayload.sections
      });

      // PM-12-004: claim the lock atomically so two simultaneous finalizations produce one signed snapshot.
      const claimed = await prisma.$executeRawUnsafe("UPDATE performance_reviews SET isLocked=1 WHERE id=? AND isLocked=0", review.id);
      if (!claimed) throw new Error("This review is already finalized: someone finalised it a moment ago.");
      const updated = await prisma.performanceReview.update({
        where: { id: review.id },
        data: {
          status: workflow.status,
          stage: workflow.stage,
          documentPath: pdfPath,
          documentStatus: "FINAL",
          documentPayload,
          isLocked: true,
          lockedAt: new Date(),
          finalizedAt: new Date(),
          finalizedById: actor.id
        }
      });

      await AuditService.log({
        userId: actor.id,
        action: "FINALIZE",
        entityType: "PerformanceReview",
        entityId: updated.id,
        oldValues: {
          status: review.status,
          stage: review.stage,
          isLocked: review.isLocked
        },
        newValues: {
          status: updated.status,
          stage: updated.stage,
          documentPath: updated.documentPath,
          hasDocumentPayload: Boolean(updated.documentPayload),
          isLocked: updated.isLocked
        }
      });

      return updated;
    } catch (error) {
      throw new Error(`Failed to finalize performance review: ${error.message}`);
    }
  }

  static async getPerformanceReviewDocument(reviewId: string, actor: any) {
    try {
      const review = await this.getReviewWithAccessContext(reviewId);

      if (!review) {
        throw new Error("Performance review not found");
      }

      await this.assertPerformanceReviewAccess(review, actor);

      const payload = review.documentPayload;
      const hasPayload =
        payload != null && typeof payload === "object" && Object.keys(payload as object).length > 0;
      if (!review.documentPath && !hasPayload) {
        throw new Error("This review does not have document data yet. Finalize the review first.");
      }

      return {
        reviewId: review.id,
        documentPath: review.documentPath ?? null,
        documentPayload: hasPayload ? review.documentPayload : null,
        documentStatus: review.documentStatus,
        archived: review.documentStatus === "ARCHIVED" || review.status === "ARCHIVED"
      };
    } catch (error) {
      throw new Error(`Failed to retrieve performance review document: ${error.message}`);
    }
  }

  static async getDepartmentRatingDistribution(
    departmentName: string | null | undefined,
    reviewPeriod?: string,
    options?: { organizationWide?: boolean; actor?: { id: string } }
  ) {
    try {
      const orgWide = Boolean(options?.organizationWide);
      const dept = String(departmentName || "").trim();
      if (!orgWide && !dept) {
        throw new Error("departmentName is required unless organizationWide is true");
      }

      if (orgWide) {
        const actor = options?.actor;
        if (!actor?.id) {
          throw new Error("Authentication required for organization-wide rating distribution.");
        }
        const gateUser = await prisma.user.findUnique({
          where: { id: actor.id },
          include: { role: true, department: true, employee: true }
        });
        if (!gateUser || !canBypassPerformanceDepartmentGate(gateUser)) {
          throw new Error(
            "Organization-wide rating distribution is restricted to HR leadership or administrators."
          );
        }
      }

      const reviews = await prisma.performanceReview.findMany({
        where: {
          ...(reviewPeriod ? { reviewPeriod } : {}),
          ...(orgWide
            ? {}
            : {
                reviewee: {
                  OR: [{ department: { name: dept } }, { userDepartment: dept }]
                }
              })
        },
        include: {
          reviewee: {
            include: {
              department: true
            }
          }
        }
      });

      const buckets = [1, 2, 3, 4, 5, 6].map((value) => ({
        rating: value,
        count: 0
      }));

      for (const review of reviews) {
        const ratingValue = Number(review.ratingValue || 0);
        const bucket = buckets.find((item) => item.rating === ratingValue);
        if (bucket) {
          bucket.count += 1;
        }
      }

      return {
        organizationWide: orgWide,
        departmentName: orgWide ? null : dept,
        reviewPeriod: reviewPeriod || null,
        totalReviews: reviews.length,
        distribution: buckets
      };
    } catch (error) {
      throw new Error(`Failed to get rating distribution: ${error.message}`);
    }
  }
}
