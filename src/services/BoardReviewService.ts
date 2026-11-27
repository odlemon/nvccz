//@ts-nocheck
import { createHash } from "crypto";
import { portfolioPortalUrl } from "../utils/portfolioEmailBranding";
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

import { prisma } from '../utils/database';
import { UserService } from './UserService';
import { EmailNotificationService } from './EmailNotificationService';
import { FirebaseStorageService } from './FirebaseStorageService';
import { InvestmentMemoWorkflowService } from './investmentMemo/InvestmentMemoWorkflowService';
import { InvestmentMemoProvisionService } from './investmentMemo/InvestmentMemoProvisionService';
import { getFundIcPolicy } from './portfolio/portfolioStageAExtras';
import { computeDecision, isComplete } from './portfolio/icVotePolicy';

// Roles created in Portfolio Settings derive their code from the role name, so the Investment Committee names are
// listed too. Extra codes can be added per environment with BOARD_VOTING_EXTRA_ROLE_CODES (comma separated).
const BOARD_VOTING_ROLE_CODES = [
  "BOARD_CHAIR", "BOARD_MEMBER", "INV_COMM_MEM", "CIO",
  "INVESTMENT_COMMITTEE_MEMBER", "INVESTMENT_COMMITTEE_CHAIR", "IC_MEMBER", "IC_CHAIR",
  ...String(process.env.BOARD_VOTING_EXTRA_ROLE_CODES || "").split(",").map((c) => c.trim().toUpperCase()).filter(Boolean),
];

type BoardVoteChoice = "APPROVE" | "REJECT" | "ABSTAIN";

interface InternalBoardVoteSummary {
  boardReview: any;
  votes: Array<{
    id: string;
    userId: string;
    userName: string;
    vote: BoardVoteChoice;
    comment?: string | null;
    votingPower: number;
    createdAt: Date;
    updatedAt: Date;
  }>;
  approvePower: number;
  rejectPower: number;
  abstainPower: number;
  totalConfiguredPower: number;
  totalCastPower: number;
  remainingPower: number;
  majorityDecision: BoardVoteChoice | "TIE" | null;
  isVotingComplete: boolean;
  policy: { quorumYesCount: number; approvalThresholdPct: number };
}

interface PublicBoardVoteSummary {
  boardStatus: string;
  /** False until vote invites are sent (immediate create notify) or CIO Call to Vote (deferred flow). */
  votingOpen: boolean;
  /** True when this user may POST a vote (open, in progress, and they have not voted). */
  canVote: boolean;
  /** Requester is an IC member with voting power (may vote when open). */
  eligible: boolean;
  policy: { quorumYesCount: number; approvalThresholdPct: number };
  abstainPower?: number | null;
  approvePower: number | null;
  rejectPower: number | null;
  remainingPower: number | null;
  totalConfiguredPower: number | null;
  totalCastPower: number | null;
  majorityDecision: BoardVoteChoice | "TIE" | null;
  isVotingComplete: boolean;
  votesVisible: boolean;
  votes: Array<{
    id: string;
    userId: string;
    userName: string;
    vote: BoardVoteChoice;
    comment?: string | null;
    votingPower: number;
    createdAt: Date;
  }>;
  userVote?: {
    vote: BoardVoteChoice;
    comment?: string | null;
    votingPower: number;
    createdAt: Date;
  } | null;
}

/** Create board review + first IM upload — only IDs and file; narrative/decision fields use `PUT` after. */
export interface CreateBoardReviewRequest {
  applicationId: string;
  reviewerId: string;
  /** Final IM file — required (multipart field `document`). */
  memorandumFile: { buffer: Buffer; originalname: string };
}

export interface UpdateBoardReviewRequest {
  investmentApproved?: boolean;
  investmentRejected?: boolean;
  conditionalApproval?: boolean;
  recommendationReport?: string;
  additionalInformation?: string;
  decisionReason?: string;
  conditions?: string;
  nextSteps?: string;
  overallScore?: number;
  finalComments?: string;
}

export interface BoardReviewWithRelations {
  id: string;
  applicationId: string;
  reviewerId: string;
  investmentApproved: boolean;
  investmentRejected: boolean;
  conditionalApproval: boolean;
  recommendationReport?: string;
  additionalInformation?: string;
  decisionReason?: string;
  conditions?: string;
  nextSteps?: string;
  overallScore?: number;
  finalComments?: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
  completedAt?: Date;
  imDocumentUrl?: string | null;
  imDocumentFileName?: string | null;
  imStatus?: string;
  voteInviteSentAt?: Date | null;
  requiresExplicitVoteOpen?: boolean;
  reviewer: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
  };
  application: {
    id: string;
    businessName: string;
    applicantName: string;
    applicantEmail: string;
    currentStage: string;
    requestedAmount: any;
    dealReference?: string | null;
  };
}

export class BoardReviewService {
  private static isBoardVotingRole(roleCode?: string | null): boolean {
    return !!roleCode && BOARD_VOTING_ROLE_CODES.includes(roleCode);
  }

  private static normalizeVoteInput(vote: string): BoardVoteChoice {
    const normalized = (vote || "").toUpperCase();
    if (normalized !== "APPROVE" && normalized !== "REJECT" && normalized !== "ABSTAIN") {
      throw new Error("Invalid vote. Vote must be APPROVE, REJECT or ABSTAIN");
    }
    return normalized as BoardVoteChoice;
  }

  /** Strict eligibility: IC role, not disabled, voting power > 0. */
  private static async getEligibleMembers() {
    const rows = await prisma.user.findMany({
      where: {
        roleCode: { in: BOARD_VOTING_ROLE_CODES },
        boardVotingDisabled: false,
        votingPower: { gt: 0 }
      },
      select: { id: true, firstName: true, lastName: true, roleCode: true, votingPower: true }
    });
    return rows.map((m: any) => ({ ...m, votingPower: Number(m.votingPower) }));
  }

  private static async calculateVoteSummary(boardReviewId: string): Promise<InternalBoardVoteSummary> {
    const boardReview = await prisma.boardReview.findUnique({
      where: { id: boardReviewId }
    });

    if (!boardReview) {
      throw new Error("Board review not found");
    }

    const boardReviewVoteDelegate = (prisma as any).boardReviewVote;

    const votesPromise = boardReviewVoteDelegate
      ? boardReviewVoteDelegate.findMany({
          where: { boardReviewId },
          orderBy: { createdAt: 'asc' },
          include: {
            user: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                roleCode: true
              }
            }
          }
        })
      : prisma.$queryRaw`
          SELECT v.id,
                 v.userId,
                 v.vote,
                 v.comment,
                 v.votingPower,
                 v.createdAt,
                 v.updatedAt,
                 u.firstName,
                 u.lastName,
                 u.roleCode
            FROM board_review_votes v
            LEFT JOIN users u ON u.id = v.userId
           WHERE v.boardReviewId = ${boardReviewId}
           ORDER BY v.createdAt ASC
        `;

    const eligibleMembers = await this.getEligibleMembers();
    const allMembers = await UserService.getBoardVotingMembers();
    const memberIndex = new Map(allMembers.map(member => [member.id, member]));
    const appRow = await prisma.application.findUnique({
      where: { id: boardReview.applicationId },
      select: { fundId: true }
    });
    const policy = await getFundIcPolicy(appRow?.fundId ?? null);

    const fetchedVotes = await votesPromise;
    // A decided review keeps the tally it was decided on: votes recorded after completedAt are not counted.
    const frozenAt = boardReview.status === "COMPLETED" && boardReview.completedAt ? new Date(boardReview.completedAt).getTime() : null;
    const rawVotes = Array.isArray(fetchedVotes) && frozenAt != null
      ? fetchedVotes.filter((v: any) => new Date(v.createdAt).getTime() <= frozenAt)
      : fetchedVotes;
    const votes = Array.isArray(rawVotes)
      ? rawVotes.map((vote: any) => {
          const member = memberIndex.get(vote.userId);
          const firstName = member?.firstName ?? vote.user?.firstName ?? vote.firstName ?? '';
          const lastName = member?.lastName ?? vote.user?.lastName ?? vote.lastName ?? '';
          return {
            id: vote.id,
            userId: vote.userId,
            userName: `${firstName} ${lastName}`.trim(),
            vote: vote.vote as BoardVoteChoice,
            comment: vote.comment ?? null,
            votingPower: Number(vote.votingPower),
            createdAt: vote.createdAt,
            updatedAt: vote.updatedAt,
            roleCode: member?.roleCode ?? vote.user?.roleCode ?? vote.roleCode ?? null
          };
        })
      : [];

    const totalConfiguredPower = eligibleMembers.reduce((sum, member) => sum + Number(member.votingPower || 0), 0);

    let approvePower = 0;
    let rejectPower = 0;
    let abstainPower = 0;
    let totalCastPower = 0;

    votes.forEach(vote => {
      totalCastPower += vote.votingPower;
      if (vote.vote === "APPROVE") {
        approvePower += vote.votingPower;
      } else if (vote.vote === "ABSTAIN") {
        abstainPower += vote.votingPower;
      } else {
        rejectPower += vote.votingPower;
      }
    });

    const remainingPower = Math.max(0, totalConfiguredPower - totalCastPower);
    const majorityDecision = computeDecision(approvePower, rejectPower, abstainPower, policy.approvalThresholdPct) as any;
    const isVotingComplete = isComplete(totalConfiguredPower, remainingPower);

    return {
      boardReview,
      votes,
      approvePower,
      rejectPower,
      abstainPower,
      totalConfiguredPower,
      totalCastPower,
      remainingPower,
      majorityDecision,
      isVotingComplete,
      policy,
      eligibleUserIds: new Set(eligibleMembers.map((m: any) => m.id))
    } as any;
  }

  static async submitVote(
    applicationId: string,
    voterId: string,
    vote: string,
    comment?: string
  ): Promise<PublicBoardVoteSummary> {
    const normalizedVote = this.normalizeVoteInput(vote);
    if (normalizedVote === "APPROVE") {
      const trimmed = String(comment ?? "").trim();
      if (!trimmed) {
        throw new Error("Comment is required when voting to approve");
      }
    }

    const boardReview = await prisma.boardReview.findUnique({
      where: { applicationId },
      select: {
        id: true,
        status: true,
        completedAt: true,
        requiresExplicitVoteOpen: true,
        voteInviteSentAt: true,
        application: { select: { boardDecision: true } }
      }
    });

    if (!boardReview) {
      throw new Error("Board review not found");
    }

    // Once the IC decision is made the tally is frozen: a later vote is refused (409), never added to it.
    if (boardReview.status === "COMPLETED" || boardReview.completedAt || (boardReview as any).application?.boardDecision) {
      const err: any = new Error("The IC decision has been made; voting is closed and the tally is final");
      err.statusCode = 409;
      err.code = "IC_DECISION_FINAL";
      throw err;
    }

    if (boardReview.status !== "IN_PROGRESS") {
      throw new Error("Voting is closed for this board review");
    }

    if (
      boardReview.requiresExplicitVoteOpen &&
      !boardReview.voteInviteSentAt
    ) {
      throw new Error(
        "Voting is not open yet. Upload the final Investment Memorandum, then trigger Call to Vote."
      );
    }

    const voter = await prisma.user.findUnique({
      where: { id: voterId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        userDepartment: true,
        roleCode: true,
        votingPower: true,
        boardVotingDisabled: true
      }
    });

    if (!voter) {
      throw new Error("Voter not found");
    }

    // Strict eligibility: only Investment Committee members with voting power may vote.
    if (!this.isBoardVotingRole(voter.roleCode) || voter.boardVotingDisabled) {
      throw new Error("You are not authorized to vote on this board review");
    }

    const effectiveVotingPower = voter.votingPower != null ? Number(voter.votingPower) : 0;
    if (!effectiveVotingPower || effectiveVotingPower <= 0) {
      throw new Error("Voting power is not configured for this user. Please contact an administrator.");
    }

    const boardReviewVoteDelegate = (prisma as any).boardReviewVote;

    let existingVote = null;
    if (boardReviewVoteDelegate) {
      existingVote = await boardReviewVoteDelegate.findUnique({
        where: {
          boardReviewId_userId: {
            boardReviewId: boardReview.id,
            userId: voterId
          }
        }
      });
    } else {
      const rawExisting = await prisma.$queryRaw`
        SELECT id
          FROM board_review_votes
         WHERE boardReviewId = ${boardReview.id}
           AND userId = ${voterId}
         LIMIT 1
      `;
      existingVote = Array.isArray(rawExisting) && rawExisting.length > 0 ? rawExisting[0] : null;
    }

    if (existingVote) {
      throw new Error("You have already voted on this board review");
    }

    if (boardReviewVoteDelegate) {
      await boardReviewVoteDelegate.create({
        data: {
          boardReviewId: boardReview.id,
          userId: voterId,
          vote: normalizedVote,
          comment,
          votingPower: effectiveVotingPower
        }
      });
    } else {
      const id = randomUUID();
      await prisma.$executeRaw`
        INSERT INTO board_review_votes (id, boardReviewId, userId, vote, comment, votingPower, createdAt, updatedAt)
        VALUES (${id}, ${boardReview.id}, ${voterId}, ${normalizedVote}, ${comment ?? null}, ${effectiveVotingPower}, NOW(), NOW())
      `;
    }

    await prisma.auditLog.create({
      data: {
        userId: voterId,
        action: "BOARD_VOTE_CAST",
        entityType: "BoardReview",
        entityId: boardReview.id,
        newValues: { applicationId, vote: normalizedVote, votingPower: effectiveVotingPower }
      }
    }).catch(() => undefined);

    let summary = await this.calculateVoteSummary(boardReview.id);
    const quorumYes = Number(summary.policy?.quorumYesCount ?? 3);
    if (
      quorumYes > 0 &&
      summary.boardReview.status === "IN_PROGRESS" &&
      summary.majorityDecision === "APPROVE"
    ) {
      const yesCount = summary.votes.filter((v) => v.vote === "APPROVE").length;
      if (yesCount >= quorumYes) {
        await this.completeBoardReview(applicationId, { allowQuorumEarlyApproval: true }).catch(
          (e: any) => {
            console.error("Board auto-finalize after quorum failed", e?.message || e);
          }
        );
        summary = await this.calculateVoteSummary(boardReview.id);
      }
    }
    return this.buildPublicVoteSummary(summary, voterId);
  }

  static async getVoteSummary(
    applicationId: string,
    requestingUserId?: string
  ): Promise<PublicBoardVoteSummary> {
    const boardReview = await prisma.boardReview.findUnique({
      where: { applicationId },
      select: {
        id: true,
        status: true
      }
    });

    if (!boardReview) {
      const application = await prisma.application.findUnique({
        where: { id: applicationId },
        select: { currentStage: true }
      });

      if (!application) {
        throw new Error("Application not found");
      }

      if (application.currentStage === "UNDER_BOARD_REVIEW") {
        const members = await this.getEligibleMembers();
        const totalConfiguredPower = members.reduce((sum, member) => sum + Number(member.votingPower || 0), 0);
        const appFund = await prisma.application.findUnique({ where: { id: applicationId }, select: { fundId: true } });
        const placeholderPolicy = await getFundIcPolicy(appFund?.fundId ?? null);

        const placeholderSummary: InternalBoardVoteSummary = {
          boardReview: {
            status: "IN_PROGRESS",
            requiresExplicitVoteOpen: false,
            voteInviteSentAt: null
          },
          votes: [],
          approvePower: 0,
          rejectPower: 0,
          abstainPower: 0,
          totalConfiguredPower,
          totalCastPower: 0,
          remainingPower: totalConfiguredPower,
          majorityDecision: null,
          isVotingComplete: false,
          policy: placeholderPolicy,
          eligibleUserIds: new Set(members.map((m: any) => m.id))
        } as any;

        return this.buildPublicVoteSummary(placeholderSummary, requestingUserId);
      }

      throw new Error("Board review not found");
    }

    const summary = await this.calculateVoteSummary(boardReview.id);
    return this.buildPublicVoteSummary(summary, requestingUserId);
  }

  private static isVotingOpenForBoardReview(boardReview: {
    requiresExplicitVoteOpen?: boolean | null;
    voteInviteSentAt?: Date | null;
    status?: string | null;
  }): boolean {
    // A decided review is closed to votes (submitVote answers 409); the summary must not say voting is open.
    if (boardReview.status === "COMPLETED") return false;
    const requiresOpen = Boolean(boardReview.requiresExplicitVoteOpen);
    if (!requiresOpen) {
      return true;
    }
    return boardReview.voteInviteSentAt != null;
  }

  private static buildPublicVoteSummary(
    summary: InternalBoardVoteSummary,
    requestingUserId?: string | null
  ): PublicBoardVoteSummary {
    const boardStatus = summary.boardReview.status;
    const votesVisible = boardStatus === "COMPLETED";
    const votingOpen = BoardReviewService.isVotingOpenForBoardReview(summary.boardReview as any);
    const userVoteRow = requestingUserId
      ? summary.votes.find((vote) => vote.userId === requestingUserId) ?? null
      : null;
    const userVotePayload = userVoteRow
      ? {
          vote: userVoteRow.vote,
          comment: userVoteRow.comment,
          votingPower: userVoteRow.votingPower,
          createdAt: userVoteRow.createdAt
        }
      : null;
    const eligible = Boolean(
      requestingUserId && (summary as any).eligibleUserIds && (summary as any).eligibleUserIds.has(requestingUserId)
    );
    const canVote =
      boardStatus === "IN_PROGRESS" && votingOpen && !userVoteRow && eligible;

    const progress = {
      votesCast: summary.votes.length,
      eligibleMembers: (summary as any).eligibleUserIds ? (summary as any).eligibleUserIds.size : null,
      quorumRequired: summary.policy?.quorumYesCount ?? null,
      result: boardStatus === "COMPLETED" ? "Final" : "Pending"
    };
    if (!votesVisible) {
      return {
        progress,
        boardStatus,
        votingOpen,
        canVote,
        eligible,
        policy: summary.policy,
        approvePower: null,
        rejectPower: null,
        remainingPower: null,
        totalConfiguredPower: null,
        totalCastPower: null,
        majorityDecision: null,
        isVotingComplete: false,
        votesVisible: false,
        votes: [],
        userVote: userVotePayload
      };
    }

    const visibleVotes = summary.votes;

    return {
      progress,
      boardStatus,
      votingOpen,
      canVote: false,
      eligible,
      policy: summary.policy,
      abstainPower: summary.abstainPower,
      approvePower: summary.approvePower,
      rejectPower: summary.rejectPower,
      remainingPower: summary.remainingPower,
      totalConfiguredPower: summary.totalConfiguredPower,
      totalCastPower: summary.totalCastPower,
      majorityDecision: summary.majorityDecision,
      isVotingComplete: summary.isVotingComplete,
      votesVisible: true,
      votes: visibleVotes.map((vote) => ({
        id: vote.id,
        userId: vote.userId,
        userName: vote.userName,
        vote: vote.vote,
        comment: vote.comment,
        votingPower: vote.votingPower,
        createdAt: vote.createdAt
      })),
      userVote: userVotePayload
    };
  }

  private static async autoCompleteBoardReview(
    boardReviewId: string,
    applicationId: string,
    summary: InternalBoardVoteSummary
  ) {
    const updatedReview = await prisma.boardReview.update({
      where: { id: boardReviewId },
      data: {
        status: "COMPLETED",
        completedAt: new Date()
      },
      include: {
        application: {
          select: {
            id: true,
            businessName: true,
            applicantName: true,
            applicantEmail: true
          }
        }
      }
    });

    summary.boardReview.status = updatedReview.status;

    const boardMembers = await UserService.getBoardVotingMembers();
    const votePayload = summary.votes.map(vote => ({
      voterName: vote.userName,
      vote: vote.vote,
      comment: vote.comment,
      votingPower: vote.votingPower
    }));

    void Promise.all(
      boardMembers.map((member) =>
        EmailNotificationService.sendBoardVoteResultsEmail({
          recipientName: `${member.firstName} ${member.lastName}`.trim(),
          recipientEmail: member.email,
          businessName: updatedReview.application.businessName,
          applicationId: updatedReview.application.id,
          approvePower: summary.approvePower,
          rejectPower: summary.rejectPower,
          majorityDecision: summary.majorityDecision ?? "TIE",
          votes: votePayload
        }).catch((error) => {
          console.error("Error sending board vote results email", error);
        })
      )
    );
  }

  /**
   * Create board review in one step: persist row, upload final IM, set READY_FOR_VOTE, open voting, email IC members.
   */
  static async createBoardReview(params: CreateBoardReviewRequest): Promise<BoardReviewWithRelations> {
    try {
      if (!params.memorandumFile?.buffer?.length) {
        throw new Error("Investment memorandum file is required (multipart field `document`)");
      }

      const application = await prisma.application.findUnique({
        where: { id: params.applicationId }
      });

      if (!application) {
        throw new Error("Application not found");
      }

      if (application.currentStage !== "UNDER_BOARD_REVIEW") {
        throw new Error(
          "Application must be in UNDER_BOARD_REVIEW stage to create board review. Current stage: " +
            application.currentStage
        );
      }

      const existingReview = await prisma.boardReview.findUnique({
        where: { applicationId: params.applicationId }
      });

      if (existingReview) {
        throw new Error(
          "A board review already exists for this application. Only one board review is allowed per application."
        );
      }

      const reviewInclude = {
        reviewer: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true
          }
        },
        application: {
          select: {
            id: true,
            businessName: true,
            applicantName: true,
            applicantEmail: true,
            currentStage: true,
            requestedAmount: true,
            dealReference: true
          }
        }
      };

      const created = await prisma.$transaction(async (tx) => {
        const row = await tx.boardReview.create({
          data: {
            applicationId: params.applicationId,
            reviewerId: params.reviewerId,
            investmentApproved: false,
            investmentRejected: false,
            conditionalApproval: false,
            status: "IN_PROGRESS",
            requiresExplicitVoteOpen: true,
            voteInviteSentAt: null
          },
          include: reviewInclude
        });

        await tx.application.update({
          where: { id: params.applicationId },
          data: {
            updatedAt: new Date()
          }
        });

        return row;
      });

      let downloadURL: string;
      try {
        const up = await FirebaseStorageService.uploadBoardReviewInvestmentMemorandum(
          params.memorandumFile.buffer,
          params.applicationId,
          created.id,
          params.memorandumFile.originalname
        );
        downloadURL = up.downloadURL;
      } catch (uploadErr: any) {
        await prisma.boardReview.delete({ where: { id: created.id } }).catch(() => {});
        throw new Error(
          `Failed to upload investment memorandum: ${uploadErr?.message || uploadErr}`
        );
      }

      const boardReviewWithRelations = await prisma.$transaction(async (tx) => {
        const updated = await tx.boardReview.update({
          where: { id: created.id },
          data: {
            imDocumentUrl: downloadURL,
            imDocumentFileName: params.memorandumFile.originalname,
            imStatus: "READY_FOR_VOTE",
            voteInviteSentAt: new Date(),
            requiresExplicitVoteOpen: false,
            updatedAt: new Date()
          },
          include: reviewInclude
        });

        await tx.auditLog.create({
          data: {
            userId: params.reviewerId,
            action: "BOARD_IM_UPLOADED",
            entityType: "BoardReview",
            entityId: created.id,
            newValues: {
              applicationId: params.applicationId,
              fileName: params.memorandumFile.originalname,
              source: "create_board_review",
              version: 1,
              sha256: createHash("sha256").update(params.memorandumFile.buffer).digest("hex"),
              sizeBytes: params.memorandumFile.buffer.length
            }
          }
        });

        await tx.auditLog.create({
          data: {
            userId: params.reviewerId,
            action: "BOARD_CALL_TO_VOTE",
            entityType: "BoardReview",
            entityId: created.id,
            newValues: { applicationId: params.applicationId, imStatus: "READY_FOR_VOTE", source: "create_board_review" }
          }
        });

        return updated;
      });

      const snapshot = boardReviewWithRelations;
      const voteUrl = BoardReviewService.boardVoteListingsUrl();
      void UserService.getActiveBoardVotingMembers()
        .then((boardMembers) => {
          return Promise.all(
            boardMembers.map((member) =>
              EmailNotificationService.sendBoardVoteRequestEmail({
                recipientName: `${member.firstName} ${member.lastName}`.trim(),
                recipientEmail: member.email,
                businessName: snapshot?.application?.businessName || "Application",
                dealReference: snapshot?.application?.dealReference ?? null,
                voteUrl
              }).catch((err) =>
                console.error("Board vote request email failed", member.email, err?.message || err)
              )
            )
          );
        })
        .catch((notificationError) => {
          console.error("Failed to load board members or send vote request emails:", notificationError);
        });

      return boardReviewWithRelations as BoardReviewWithRelations;
    } catch (error: any) {
      throw new Error(`Failed to create board review: ${error.message}`);
    }
  }

  /**
   * Get board review by application ID
   */
  static async getBoardReviewByApplicationId(applicationId: string): Promise<BoardReviewWithRelations | null> {
    try {
      const boardReview = await prisma.boardReview.findUnique({
        where: { applicationId },
        include: {
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          application: {
            select: {
              id: true,
              businessName: true,
              applicantName: true,
              applicantEmail: true,
              currentStage: true,
              requestedAmount: true
            }
          }
        }
      });

      return boardReview;
    } catch (error: any) {
      throw new Error(`Failed to get board review: ${error.message}`);
    }
  }

  static async recordImReplaceAttempt(applicationId: string, boardReviewId: string, actorUserId?: string): Promise<void> {
    if (!actorUserId) return;
    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        action: "BOARD_IM_REPLACE_DENIED",
        entityType: "BoardReview",
        entityId: boardReviewId,
        newValues: { applicationId, reason: "Final investment memorandum is immutable" }
      }
    });
  }

  private static async assertCanViewInvestmentMemorandum(actorUserId: string): Promise<void> {
    const strictBoard = process.env.NVCCZ_STRICT_BOARD_VOTE === "true";
    if (!strictBoard) {
      return;
    }
    const user = await prisma.user.findUnique({
      where: { id: actorUserId },
      include: { role: true }
    });
    if (!user) {
      throw new Error("User not found");
    }
    const roleName = (user.role?.name || "").toLowerCase().replace(/\s+/g, "_");
    if (roleName === "admin" || roleName === "fund_manager") {
      return;
    }
    if (user.userDepartment === "Investments" && BoardReviewService.isBoardVotingRole(user.roleCode)) {
      return;
    }
    throw new Error("Not authorized to access the Investment Memorandum.");
  }

  /** Frontend URL for board members to open the applications list (vote CTA in emails). */
  private static boardVoteListingsUrl(): string {
    return portfolioPortalUrl("staff", "/portfolio/deals");
  }

  private static async writeInvestmentMemorandumToReview(
    br: { id: string },
    applicationId: string,
    file: { buffer: Buffer; originalname: string },
    actorUserId: string
  ): Promise<BoardReviewWithRelations> {
    const { downloadURL } = await FirebaseStorageService.uploadBoardReviewInvestmentMemorandum(
      file.buffer,
      applicationId,
      br.id,
      file.originalname
    );

    const updated = await prisma.boardReview.update({
      where: { applicationId },
      data: {
        imDocumentUrl: downloadURL,
        imDocumentFileName: file.originalname,
        updatedAt: new Date()
      },
      include: {
        reviewer: {
          select: { id: true, firstName: true, lastName: true, email: true }
        },
        application: {
          select: {
            id: true,
            businessName: true,
            applicantName: true,
            applicantEmail: true,
            currentStage: true,
            requestedAmount: true
          }
        }
      }
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        action: "BOARD_IM_UPLOADED",
        entityType: "BoardReview",
        entityId: br.id,
        newValues: { applicationId, fileName: file.originalname }
      }
    });

    return updated as BoardReviewWithRelations;
  }

  /**
   * IM upload + call to vote. **No narrative/decision fields** — use `updateBoardReview` (PUT) after the IM is stored.
   * Optional `resendNotifications` to re-email IC when repeating call-to-vote.
   */
  static async uploadInvestmentMemorandumAndCallToVote(
    applicationId: string,
    file: { buffer: Buffer; originalname: string },
    actorUserId: string,
    options: { resendNotifications?: boolean } = {}
  ): Promise<{ boardReview: BoardReviewWithRelations; createdNew: boolean }> {
    void file;
    void actorUserId;
    void options;
    const err: any = new Error(
      "Legacy investment memorandum upload is deprecated. Use /api/investment-memos to compose, submit, and CIO-approve the structured memo, then POST /api/board-reviews/:applicationId/call-to-vote."
    );
    err.statusCode = 409;
    throw err;
  }

  /**
   * Step 3.1 — CIO uploads final IM only (no Call to Vote). Prefer
   * {@link uploadInvestmentMemorandumAndCallToVote} for the normal one-step flow.
   */
  static async uploadInvestmentMemorandum(
    applicationId: string,
    file: { buffer: Buffer; originalname: string },
    actorUserId: string
  ): Promise<BoardReviewWithRelations> {
    const br = await prisma.boardReview.findUnique({ where: { applicationId } });
    if (!br) {
      throw new Error("Board review not found for this application");
    }
    if (br.status !== "IN_PROGRESS") {
      throw new Error("Cannot upload IM — board review is not in progress");
    }

    return BoardReviewService.writeInvestmentMemorandumToReview(br, applicationId, file, actorUserId);
  }

  /**
   * Step 3.1 — Open voting: set IM to Ready for Vote, email IC members, audit.
   * Requires final IM URL. Idempotent unless `resendNotifications` is true.
   */
  static async callToVote(
    applicationId: string,
    actorUserId: string,
    options?: { resendNotifications?: boolean }
  ): Promise<BoardReviewWithRelations> {
    const br = await prisma.boardReview.findUnique({
      where: { applicationId },
      include: {
        application: {
          select: {
            id: true,
            businessName: true,
            applicantName: true,
            applicantEmail: true,
            currentStage: true,
            requestedAmount: true,
            dealReference: true
          }
        }
      }
    });

    if (!br) {
      throw new Error("Board review not found for this application");
    }
    if (br.status !== "IN_PROGRESS") {
      throw new Error("Call to Vote is only available while the board review is in progress");
    }

    await InvestmentMemoWorkflowService.assertApprovedForCallToVote(applicationId);

    const resend = Boolean(options?.resendNotifications);
    if (br.imStatus === "READY_FOR_VOTE" && !resend) {
      const existing = await prisma.boardReview.findUnique({
        where: { applicationId },
        include: {
          reviewer: {
            select: { id: true, firstName: true, lastName: true, email: true }
          },
          application: {
            select: {
              id: true,
              businessName: true,
              applicantName: true,
              applicantEmail: true,
              currentStage: true,
              requestedAmount: true,
              dealReference: true
            }
          }
        }
      });
      return existing as BoardReviewWithRelations;
    }

    const shouldSendEmails = resend || !br.voteInviteSentAt;

    const updated = await prisma.boardReview.update({
      where: { applicationId },
      data: {
        imStatus: "READY_FOR_VOTE",
        voteInviteSentAt: br.voteInviteSentAt || new Date(),
        requiresExplicitVoteOpen: false,
        updatedAt: new Date()
      },
      include: {
        reviewer: {
          select: { id: true, firstName: true, lastName: true, email: true }
        },
        application: {
          select: {
            id: true,
            businessName: true,
            applicantName: true,
            applicantEmail: true,
            currentStage: true,
            requestedAmount: true,
            dealReference: true
          }
        }
      }
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        action: "BOARD_CALL_TO_VOTE",
        entityType: "BoardReview",
        entityId: br.id,
        newValues: { applicationId, imStatus: "READY_FOR_VOTE" }
      }
    });

    if (shouldSendEmails) {
      const invitePayload = {
        businessName: updated.application?.businessName || "Application",
        dealReference: updated.application?.dealReference ?? null
      };
      const voteUrl = BoardReviewService.boardVoteListingsUrl();
      void UserService.getActiveBoardVotingMembers()
        .then((boardMembers) => {
          return Promise.all(
            boardMembers.map((member) =>
              EmailNotificationService.sendBoardVoteRequestEmail({
                recipientName: `${member.firstName} ${member.lastName}`.trim(),
                recipientEmail: member.email,
                businessName: invitePayload.businessName,
                dealReference: invitePayload.dealReference,
                voteUrl
              }).catch((err) =>
                console.error("Call-to-vote email failed", member.email, err?.message || err)
              )
            )
          );
        })
        .catch((notificationError) => {
          console.error("Failed to send board vote request emails (call to vote):", notificationError);
        });
    }

    await InvestmentMemoWorkflowService.lockOnCallToVote(applicationId, actorUserId);

    return updated as BoardReviewWithRelations;
  }

  /**
   * Audit-logged access to IM URL (for IC / fund office).
   */
  static async getInvestmentMemorandumAccess(
    applicationId: string,
    actorUserId: string
  ): Promise<{
    applicationId: string;
    imDocumentUrl: string | null;
    imDocumentFileName: string | null;
    imStatus: string;
    businessName: string | null;
  }> {
    await BoardReviewService.assertCanViewInvestmentMemorandum(actorUserId);

    const br = await prisma.boardReview.findUnique({
      where: { applicationId },
      include: {
        application: { select: { businessName: true } }
      }
    });
    if (!br) {
      throw new Error("Board review not found for this application");
    }

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        action: "BOARD_IM_VIEWED",
        entityType: "BoardReview",
        entityId: br.id,
        newValues: { applicationId }
      }
    });

    const uploadEvent = await prisma.auditLog.findFirst({
      where: { entityType: "BoardReview", entityId: br.id, action: "BOARD_IM_UPLOADED" },
      orderBy: { createdAt: "asc" },
      include: { user: { select: { firstName: true, lastName: true } } }
    } as any);
    const meta: any = (uploadEvent as any)?.newValues || {};
    const uploader: any = (uploadEvent as any)?.user;
    return {
      applicationId,
      imDocumentUrl: br.imDocumentUrl ?? null,
      imDocumentFileName: br.imDocumentFileName ?? null,
      imStatus: br.imStatus || "NONE",
      businessName: br.application?.businessName ?? null,
      version: meta.version ?? 1,
      sha256: meta.sha256 ?? null,
      uploadedBy: uploader ? `${uploader.firstName} ${uploader.lastName}`.trim() : null,
      uploadedAt: (uploadEvent as any)?.createdAt ?? null,
      locked: true
    } as any;
  }

  /**
   * Update board review
   */
  static async updateBoardReview(applicationId: string, params: UpdateBoardReviewRequest): Promise<BoardReviewWithRelations> {
    try {
      const boardReview = await prisma.boardReview.findUnique({
        where: { applicationId }
      });

      if (!boardReview) {
        throw new Error("Board review not found");
      }

      if (boardReview.status === "COMPLETED") {
        throw new Error("Cannot update completed board review");
      }

      // Decision flags require voting to complete; narrative fields are edited via investment memo module.
      const voteSummary = await this.calculateVoteSummary(boardReview.id);
      const updatingDecision =
        params.investmentApproved !== undefined ||
        params.investmentRejected !== undefined ||
        params.conditionalApproval !== undefined;
      if (updatingDecision && !voteSummary.isVotingComplete) {
        throw new Error(
          "Cannot set board decision before voting completes. All board members must submit their votes first."
        );
      }

      // Handle decision flags update - ensure only one is true at a time
      let investmentApproved = boardReview.investmentApproved;
      let investmentRejected = boardReview.investmentRejected;
      let conditionalApproval = boardReview.conditionalApproval;

      // Check if any decision flags are being updated
      if (params.investmentApproved !== undefined || params.investmentRejected !== undefined || params.conditionalApproval !== undefined) {
        // If any decision flag is provided, update them
        // When setting one to true, automatically set others to false
        if (params.investmentApproved === true) {
          investmentApproved = true;
          investmentRejected = false;
          conditionalApproval = false;
        } else if (params.investmentRejected === true) {
          investmentApproved = false;
          investmentRejected = true;
          conditionalApproval = false;
        } else if (params.conditionalApproval === true) {
          investmentApproved = false;
          investmentRejected = false;
          conditionalApproval = true;
        } else {
          // If setting to false without providing another decision, keep existing values
          // Only update the specific flag that was provided
          if (params.investmentApproved !== undefined) {
            investmentApproved = Boolean(params.investmentApproved);
          }
          if (params.investmentRejected !== undefined) {
            investmentRejected = Boolean(params.investmentRejected);
          }
          if (params.conditionalApproval !== undefined) {
            conditionalApproval = Boolean(params.conditionalApproval);
          }
        }

        // Validate that exactly one decision option is selected
        const decisionOptions = [investmentApproved, investmentRejected, conditionalApproval];
        const selectedOptions = decisionOptions.filter(option => option);
        if (selectedOptions.length !== 1) {
          throw new Error("Exactly one decision option must be selected: Investment Approved, Investment Rejected, or Conditional Approval");
        }
      } else {
        // No decision flags provided in update - check if all are false and default to approved
        const allDecisionsFalse = !investmentApproved && !investmentRejected && !conditionalApproval;
        if (allDecisionsFalse) {
          console.log("No decision flags provided and all are false, defaulting to APPROVED");
          investmentApproved = true;
          investmentRejected = false;
          conditionalApproval = false;
        }
        // Otherwise keep existing values
      }

             // Update the board review
       const updatedBoardReview = await prisma.boardReview.update({
         where: { applicationId },
         data: {
           investmentApproved,
           investmentRejected,
           conditionalApproval,
           recommendationReport: params.recommendationReport !== undefined ? params.recommendationReport : boardReview.recommendationReport,
           additionalInformation: params.additionalInformation !== undefined ? params.additionalInformation : boardReview.additionalInformation,
           decisionReason: params.decisionReason !== undefined ? params.decisionReason : boardReview.decisionReason,
           conditions: params.conditions !== undefined ? params.conditions : boardReview.conditions,
           nextSteps: params.nextSteps !== undefined ? params.nextSteps : boardReview.nextSteps,
           overallScore: params.overallScore !== undefined ? params.overallScore : boardReview.overallScore,
           finalComments: params.finalComments !== undefined ? params.finalComments : boardReview.finalComments,
           updatedAt: new Date()
         },
        include: {
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          application: {
            select: {
              id: true,
              businessName: true,
              applicantName: true,
              applicantEmail: true,
              currentStage: true,
              requestedAmount: true
            }
          }
        }
      });

      return updatedBoardReview;
    } catch (error: any) {
      throw new Error(`Failed to update board review: ${error.message}`);
    }
  }

  /**
   * Complete board review and update application stage
   */
  static async completeBoardReview(
    applicationId: string,
    options?: { allowQuorumEarlyApproval?: boolean }
  ): Promise<BoardReviewWithRelations> {
    try {
      const boardReview = await prisma.boardReview.findUnique({
        where: { applicationId },
        include: {
          application: true
        }
      });

      if (!boardReview) {
        throw new Error("Board review not found");
      }

      if (boardReview.status === "COMPLETED") {
        throw new Error("Board review is already completed");
      }

      const voteSummary = await this.calculateVoteSummary(boardReview.id);
      const votingCompleteEnough = voteSummary.isVotingComplete;

      if (options?.allowQuorumEarlyApproval) {
        if (voteSummary.majorityDecision !== "APPROVE") {
          throw new Error("Quorum early approval requires an APPROVE majority.");
        }
      } else if (!votingCompleteEnough) {
        const approving = voteSummary.votes.filter((v: any) => v.vote === "APPROVE").length;
        const needed = Number(voteSummary.policy?.quorumYesCount ?? 3);
        // Early approval is normally applied as the deciding vote is cast. When the quorum was reached some other way (the
        // fund's quorum was lowered after votes were cast, or the automatic finalise failed), Finalise was refused with a
        // message saying the condition it states had been met ("2 of 2 required approving votes").
        const quorumMet = needed > 0 && approving >= needed && voteSummary.majorityDecision === "APPROVE";
        if (!quorumMet) throw new Error(
          `Quorum not reached: ${approving} of ${needed} required approving votes, and ${voteSummary.votes.length} of ${voteSummary.eligibleUserIds?.size ?? "all"} eligible members have voted. The review stays in IC review until every member has voted or ${needed} members approve.`
        );
      }

      if (!voteSummary.majorityDecision || voteSummary.majorityDecision === "TIE") {
        throw new Error("Voting did not produce a clear majority. Please resolve tie votes before finalizing.");
      }

      const investmentApproved = voteSummary.majorityDecision === "APPROVE";
      const investmentRejected = voteSummary.majorityDecision === "REJECT";
      const conditionalApproval = false;

      const boardDecision = investmentApproved ? "BOARD_APPROVED" : "BOARD_REJECTED";
      // New workflow: board review comes after term sheet, so approved applications go directly to INVESTMENT_IMPLEMENTATION
      // User and portfolio company were already created during due diligence completion
      const nextStage = investmentApproved ? "INVESTMENT_IMPLEMENTATION" : "REJECTED";

      // Update board review status
      const updatedBoardReview = await prisma.boardReview.update({
        where: { applicationId },
        data: {
          investmentApproved,
          investmentRejected,
          conditionalApproval,
          status: "COMPLETED",
          completedAt: new Date(),
          updatedAt: new Date()
        },
        include: {
          reviewer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true
            }
          },
          application: {
            select: {
              id: true,
              businessName: true,
              applicantName: true,
              applicantEmail: true,
              applicantPhone: true,
              applicantAddress: true,
              currentStage: true,
              requestedAmount: true,
              industry: true,
              foundingDate: true,
              businessDescription: true,
              businessStage: true
            }
          }
        }
      });

      await prisma.auditLog.create({
        data: {
          userId: (boardReview as any).reviewerId,
          action: "BOARD_REVIEW_COMPLETED",
          entityType: "BoardReview",
          entityId: boardReview.id,
          newValues: {
            applicationId,
            outcome: investmentApproved ? "APPROVED" : "REJECTED",
            approvePower: voteSummary.approvePower,
            rejectPower: voteSummary.rejectPower,
            abstainPower: voteSummary.abstainPower
          }
        }
      }).catch(() => undefined);

      // Update application stage
      const updatedApplication = await prisma.application.update({
        where: { id: applicationId },
        data: {
          currentStage: nextStage,
          boardDecision: boardDecision,
          updatedAt: new Date()
        }
      });

      console.log(`Application ${applicationId} stage updated from ${boardReview.application.currentStage} to ${nextStage}`);
      await BoardReviewService.syncCompanyStatusForDeal(applicationId, investmentApproved);

      // Note: User and portfolio company are NOT created here anymore
      // They are created during due diligence completion (new workflow)

      // Create notification for the applicant
      const notificationMessage = nextStage === 'INVESTMENT_IMPLEMENTATION'
        ? `The board has made a decision on your application. Decision: ${boardDecision}. ${boardReview.decisionReason || ''} Your application has been approved! The investment implementation process will now begin.`
        : `The board has made a decision on your application. Decision: ${boardDecision}. ${boardReview.decisionReason || ''}`;

      await prisma.applicationNotification.create({
        data: {
          applicationId,
          recipientEmail: boardReview.application.applicantEmail,
          recipientPhone: boardReview.application.applicantPhone,
          notificationType: "BOARD_DECISION",
          title: `Board Decision: ${boardDecision}`,
          message: notificationMessage
        }
      });

      const applicant = updatedBoardReview.application;
      if (investmentApproved) {
        void EmailNotificationService.sendInvestmentDecisionEmail({
          applicantName: applicant.applicantName,
          applicantEmail: applicant.applicantEmail,
          businessName: applicant.businessName,
          applicationId: applicationId,
          currentStage: "BOARD_APPROVED"
        })
          .then(() =>
            console.log("Board approval email sent successfully", {
              applicationId: applicationId,
              applicantEmail: applicant.applicantEmail
            })
          )
          .catch((emailError: any) =>
            console.error("Failed to send board decision email to applicant", {
              applicationId,
              error: emailError?.message
            })
          );
      } else {
        void EmailNotificationService.sendApplicationRejectedEmail({
          applicantName: applicant.applicantName,
          applicantEmail: applicant.applicantEmail,
          businessName: applicant.businessName,
          applicationId: applicationId,
          currentStage: "BOARD_REJECTED"
        })
          .then(() =>
            console.log("Board rejection email sent successfully", {
              applicationId: applicationId,
              applicantEmail: applicant.applicantEmail
            })
          )
          .catch((emailError: any) =>
            console.error("Failed to send board decision email to applicant", {
              applicationId,
              error: emailError?.message
            })
          );
      }

      const votesForEmail = voteSummary.votes.map((vote) => ({
        voterName: vote.userName,
        vote: vote.vote,
        comment: vote.comment,
        votingPower: vote.votingPower
      }));
      void UserService.getActiveBoardVotingMembers()
        .then((boardMembers) =>
          Promise.all(
            boardMembers.map((member) =>
              EmailNotificationService.sendBoardVoteResultsEmail({
                recipientName: `${member.firstName} ${member.lastName}`.trim(),
                recipientEmail: member.email,
                businessName: applicant.businessName,
                applicationId,
                approvePower: voteSummary.approvePower,
                rejectPower: voteSummary.rejectPower,
                majorityDecision: voteSummary.majorityDecision,
                votes: votesForEmail
              }).catch((err) =>
                console.error("Board vote results email failed", member.email, err?.message || err)
              )
            )
          )
        )
        .catch((notificationError) => {
          console.error("Failed to send board vote results emails:", notificationError);
        });

      return updatedBoardReview;
    } catch (error: any) {
      throw error instanceof Error ? error : new Error(String(error?.message || error));
    }
  }

  /**
   * Get all board reviews (for admin/fund manager access)
   */
  static async getAllBoardReviews(
    page: number = 1,
    limit: number = 10,
    status?: string
  ): Promise<{ boardReviews: BoardReviewWithRelations[]; total: number; page: number; totalPages: number }> {
    try {
      const skip = (page - 1) * limit;
      
      const where: any = {};
      if (status) where.status = status;

      const [boardReviews, total] = await Promise.all([
        prisma.boardReview.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            reviewer: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            },
            application: {
              select: {
                id: true,
                businessName: true,
                applicantName: true,
                applicantEmail: true,
                currentStage: true,
                requestedAmount: true
              }
            }
          }
        }),
        prisma.boardReview.count({ where })
      ]);

      return {
        boardReviews,
        total,
        page,
        totalPages: Math.ceil(total / limit)
      };
    } catch (error: any) {
      throw new Error(`Failed to get board reviews: ${error.message}`);
    }
  }

  /**
   * Get board reviews by reviewer ID
   */
  static async getBoardReviewsByReviewer(
    reviewerId: string,
    page: number = 1,
    limit: number = 10
  ): Promise<{ boardReviews: BoardReviewWithRelations[]; total: number; page: number; totalPages: number }> {
    try {
      const skip = (page - 1) * limit;

      const [boardReviews, total] = await Promise.all([
        prisma.boardReview.findMany({
          where: { reviewerId },
          skip,
          take: limit,
          orderBy: { createdAt: 'desc' },
          include: {
            reviewer: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true
              }
            },
            application: {
              select: {
                id: true,
                businessName: true,
                applicantName: true,
                applicantEmail: true,
                currentStage: true,
                requestedAmount: true
              }
            }
          }
        }),
        prisma.boardReview.count({ where: { reviewerId } })
      ]);

      return {
        boardReviews,
        total,
        page,
        totalPages: Math.ceil(total / limit)
      };
    } catch (error: any) {
      throw new Error(`Failed to get board reviews by reviewer: ${error.message}`);
    }
  }

  static readonly APPROVED_DEAL_STAGES = new Set(["BOARD_APPROVED", "INVESTMENT_IMPLEMENTATION", "DISBURSED", "PORTFOLIO", "EXITED"]);

  /**
   * Keep the company record in step with the board decision: approved deal -> APPROVED portfolio company,
   * rejected deal -> REJECTED (kept for audit, hidden from portfolio lists, no reporting reminders).
   */
  static async syncCompanyStatusForDeal(applicationId: string, approved: boolean): Promise<void> {
    try {
      const app: any[] = (await prisma.$queryRawUnsafe("SELECT applicantEmail FROM applications WHERE id = ?", applicationId)) as any[];
      const email = app[0]?.applicantEmail || "";
      const to = approved ? "APPROVED" : "REJECTED";
      const from = approved ? "('PROSPECT','PENDING')" : "('PROSPECT','PENDING','APPROVED')";
      // Never downgrade a company that already holds a disbursement.
      const guard = approved ? "" : " AND NOT EXISTS (SELECT 1 FROM investment_implementations ii JOIN fund_disbursements d ON d.investmentImplementationId = ii.id WHERE ii.portfolioCompanyId = portfolio_companies.id AND d.status = 'DISBURSED')";
      await prisma.$executeRawUnsafe(
        `UPDATE portfolio_companies SET status = ?, updatedAt = NOW(3) WHERE (initialDealId = ? OR (initialDealId IS NULL AND LOWER(contactEmail) = LOWER(?))) AND status IN ${from}${guard}`,
        to, applicationId, email,
      );
    } catch (e: any) {
      console.error("Could not sync company status with the board decision", { applicationId, error: e?.message });
    }
  }

  /**
   * Create user account and portfolio company from application data
   */
  static async createUserAndPortfolioCompany(application: any): Promise<void> {
    try {
      let tempPassword: string | undefined = undefined;
      let user;
      
      // Check if user already exists
      user = await prisma.user.findUnique({
        where: { email: application.applicantEmail }
      });

      // Check if portfolio company already exists for this user
      if (user) {
        console.log(`User with email ${application.applicantEmail} already exists (ID: ${user.id})`);
        const existingCompany = await prisma.portfolioCompany.findFirst({
          where: { 
            userId: user.id,
            contactEmail: application.applicantEmail
          }
        });
        
        if (existingCompany) {
          console.log(`Portfolio company already exists for user ${user.id}, skipping company creation`);
          return;
        }
        
        // User exists but no portfolio company - we'll create it below
        console.log(`User exists but no portfolio company found, creating portfolio company...`);
      } else {
        // User doesn't exist - create user first
        console.log(`Creating new user account for ${application.applicantEmail}...`);
        
        // Generate a secure temporary password
        tempPassword = Math.random().toString(36).slice(-8) + Math.random().toString(36).slice(-8).toUpperCase();
        
        // Hash password
        const bcrypt = require('bcryptjs');
        const hashedPassword = await bcrypt.hash(tempPassword, 12);

        // Get applicant role (create if doesn't exist)
        let applicantRole = await prisma.role.findUnique({
          where: { name: "applicant" }
        });

        if (!applicantRole) {
          applicantRole = await prisma.role.create({
            data: {
              name: "applicant",
              description: "Applicant user role - can create and manage company profiles",
              permissions: {
                "portfolio_company": ["read", "write"],
                "profile": ["read", "write"],
                "applications": ["read", "write"],
                "term_sheets": ["read", "write"]
              }
            }
          });
        }

        // Create user account
        user = await prisma.user.create({
          data: {
            firstName: application.applicantName.split(' ')[0] || application.applicantName,
            lastName: application.applicantName.split(' ').slice(1).join(' ') || '',
            email: application.applicantEmail,
            password: hashedPassword,
            roleId: applicantRole.id
          }
        });
        
        console.log(`Created user account: ${user.id}`);
      }

      // Create portfolio company
      const portfolioCompany = await prisma.portfolioCompany.create({
        data: {
          userId: user.id,
          name: application.businessName,
          registrationNumber: `REG-${Date.now()}`, // Generate a temporary registration number
          industry: application.industry,
          foundingDate: application.foundingDate || new Date(),
          address: application.applicantAddress,
          website: null,
          description: application.businessDescription,
          logoUrl: null,
          // Pre-approval prospect: the applicant needs the investee portal to sign the term sheet, but the
          // company only becomes an APPROVED portfolio company when the board approves the deal.
          status: BoardReviewService.APPROVED_DEAL_STAGES.has(String(application.currentStage || "")) ? "APPROVED" : "PROSPECT",
          companySize: application.businessStage === 'STARTUP' ? 'SMALL' : 
                      application.businessStage === 'OPERATIONAL' ? 'MEDIUM' : 'SMALL',
          employeeCount: null,
          annualRevenue: null,
          // Was always "SEED", so a Series A applicant showed as Seed on the company record and in the investee portal.
          fundingStage: (() => {
            const raw = String(application.businessStage || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");
            return ["SEED", "SERIES_A", "SERIES_B", "SERIES_C", "GROWTH", "BUYOUT", "PRE_SEED"].includes(raw) ? raw : "SEED";
          })(),
          contactPerson: application.applicantName,
          contactPhone: application.applicantPhone,
          contactEmail: application.applicantEmail,
          socialMedia: {}
        }
      });

      // Link the investee record to the deal it came from (registration number is completed later by the portfolio team).
      try {
        await prisma.$executeRawUnsafe("UPDATE portfolio_companies SET initialDealId = ? WHERE id = ?", application.id, portfolioCompany.id);
      } catch (linkError: any) {
        console.error(`Could not link portfolio company to its originating deal: ${linkError.message}`);
      }

      console.log(`Created user account and portfolio company for application ${application.id}`);
      console.log(`User ID: ${user.id}, Portfolio Company ID: ${portfolioCompany.id}`);
      if (tempPassword) {
        console.log("Temporary password generated and sent to the applicant by email (value not logged).");
      }

      // Send investment approved and account created email (only if user was just created)
      if (tempPassword) {
        try {
          const { EmailNotificationService } = await import('../services/EmailNotificationService');
          await EmailNotificationService.sendInvestmentApprovedAccountCreatedEmail({
            applicantName: application.applicantName,
            applicantEmail: application.applicantEmail,
            businessName: application.businessName,
            applicationId: application.id,
            currentStage: 'TERM_SHEET',
            tempPassword: tempPassword
          });
          console.log("Applicant portal credentials email sent successfully", {
            applicationId: application.id,
            applicantEmail: application.applicantEmail
          });
        } catch (emailError) {
          console.error("Failed to send applicant portal credentials email", {
            applicationId: application.id,
            error: emailError.message
          });
          // Don't fail the account creation if email fails
        }

        // Create notification about account creation (credentials are emailed only)
        await prisma.applicationNotification.create({
          data: {
            applicationId: application.id,
            recipientEmail: application.applicantEmail,
            recipientPhone: application.applicantPhone,
            notificationType: "ACCOUNT_CREATED",
            title: "Account Created",
            message:
              "Your portal account has been created. Check your email for your login email and temporary password, then sign in to continue with your term sheet."
          }
        });
      } else {
        console.log(`User ${user.id} already existed, skipping email notification`);
      }

    } catch (error: any) {
      console.error(`Failed to create user and portfolio company: ${error.message}`);
      throw new Error(`Failed to create user and portfolio company: ${error.message}`);
    }
  }
}
