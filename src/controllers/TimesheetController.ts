// @ts-nocheck
import { Response } from "express";
import { AuthRequest } from "../middleware/authenticate";
import { TimesheetService } from "../services/TimesheetService";
import { TimesheetWorkspaceService, parseWeek } from "../services/TimesheetWorkspaceService";
import { orgDay } from "../services/timesheetRules";

const answer = (run: (req: AuthRequest) => Promise<any>) => async (req: AuthRequest, res: Response) => {
  try {
    res.json({ success: true, data: await run(req) });
  } catch (e: any) {
    res.status(e?.statusCode || 400).json({ success: false, message: e?.message || "The request failed", code: e?.code, count: e?.count });
  }
};

export class TimesheetController {
  view = answer((req) => TimesheetWorkspaceService.view(req.user!.id, req.params.weekEnding, req.query.userId ? String(req.query.userId) : null));
  options = answer((req) => TimesheetWorkspaceService.options(req.user!.id));
  queue = answer((req) => TimesheetWorkspaceService.teamWeeks(req.user!.id));
  saveCells = answer((req) => TimesheetWorkspaceService.saveCells(req.user!.id, req.params.weekEnding, req.body?.cells));
  copyPrevious = answer((req) => TimesheetWorkspaceService.copyPrevious(req.user!.id, req.params.weekEnding, req.body?.overwrite === true));
  updateTaskTime = answer((req) => TimesheetWorkspaceService.updateTaskTime(req.user!.id, req.params.entryId, req.body || {}));
  deleteTaskTime = answer((req) => TimesheetWorkspaceService.deleteTaskTime(req.user!.id, req.params.entryId));
  clarify = answer((req) => TimesheetWorkspaceService.decide(req.user!.id, req.params.id, "CLARIFICATION", req.body?.reason));
  reopen = answer((req) => TimesheetWorkspaceService.reopen(req.user!.id, req.params.id, req.body?.reason));

  async policy(_req: AuthRequest, res: Response) {
    res.json({ success: true, data: TimesheetService.policy() });
  }

  async audit(req: AuthRequest, res: Response) {
    try {
      const events = await TimesheetService.listAuditEvents(req.params.id, req.user!.id);
      res.json({ success: true, data: events });
    } catch (e: any) {
      res.status(e?.statusCode || 400).json({ success: false, message: e.message || "Failed to load timesheet audit" });
    }
  }

  async week(req: AuthRequest, res: Response) {
    try {
      const data = await TimesheetService.getWeekSummary(req.user!.id, req.params.weekEnding);
      res.json({ success: true, data });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message || "Failed to load the selected week" });
    }
  }

  async saveEmptyDraft(req: AuthRequest, res: Response) {
    try {
      if (parseWeek(req.params.weekEnding) > parseWeek(orgDay(new Date()))) {
        res.status(400).json({ success: false, message: "Time cannot be recorded for a future date." });
        return;
      }
      const data = await TimesheetService.saveEmptyDraft(req.user!.id, req.params.weekEnding);
      res.json({ success: true, message: "Timesheet draft saved", data });
    } catch (e: any) {
      res.status(e?.statusCode || 400).json({ success: false, message: e.message || "Failed to save timesheet draft" });
    }
  }

  async mine(req: AuthRequest, res: Response) {
    try {
      const timesheets = await TimesheetService.listTimesheetsForUser(req.user!.id);
      res.json({ success: true, data: timesheets });
    } catch (e: any) {
      res.status(500).json({ success: false, message: e.message || "Failed to list timesheets" });
    }
  }

  async pendingApproval(req: AuthRequest, res: Response) {
    try {
      const timesheets = await TimesheetService.listPendingApproval(req.user!.id);
      res.json({ success: true, data: timesheets });
    } catch (e: any) {
      res.status(500).json({ success: false, message: e.message || "Failed to list pending timesheets" });
    }
  }

  /** A manager's team, every status — see TimesheetService.listForManager for the scoping rule. */
  async team(req: AuthRequest, res: Response) {
    try {
      const timesheets = await TimesheetService.listForManager(req.user!.id);
      res.json({ success: true, data: timesheets });
    } catch (e: any) {
      res.status(500).json({ success: false, message: e.message || "Failed to list team timesheets" });
    }
  }

  /** Upsert an entry on the current user's timesheet for :weekEnding, creating it if needed. */
  async upsertEntry(req: AuthRequest, res: Response) {
    try {
      const { weekEnding } = req.params;
      const { projectId, date, hours, billable, notes, taskId, source } = req.body || {};
      if (!projectId || !date || hours == null) {
        res.status(400).json({ success: false, message: "projectId, date and hours are required" });
        return;
      }
      // Refused before the sheet is created, so a rejected entry leaves no empty future week behind.
      if (String(date).slice(0, 10) > orgDay(new Date())) {
        res.status(400).json({ success: false, message: "Time cannot be recorded for a future date." });
        return;
      }
      const timesheet = await TimesheetService.getOrCreateTimesheet(req.user!.id, parseWeek(weekEnding));
      const entry = await TimesheetService.upsertEntry(timesheet.id, {
        projectId,
        date,
        hours,
        billable,
        notes,
        taskId,
        source: source === "TIMER" ? "TIMER" : "MANUAL",
      }, req.user!.id);
      res.json({ success: true, message: "Entry saved", data: { timesheetId: timesheet.id, entry } });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message || "Failed to save entry" });
    }
  }

  /** Self-service only — owner must match the caller, checked here before the state transition. */
  async submit(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params;
      const timesheet = await TimesheetService.getTimesheetById(id);
      if (!timesheet) {
        res.status(404).json({ success: false, message: "Timesheet not found" });
        return;
      }
      if (timesheet.userId !== req.user!.id) {
        res.status(403).json({ success: false, message: "You can only submit your own timesheet" });
        return;
      }
      const updated = await TimesheetService.submitTimesheet(id, req.user!.id, req.body?.reason);
      res.json({ success: true, message: "Timesheet submitted for approval", data: updated });
    } catch (e: any) {
      res.status(e?.statusCode || 400).json({ success: false, message: e.message || "Failed to submit timesheet", code: e?.code });
    }
  }

  async deleteEntry(req: AuthRequest, res: Response) {
    try {
      const out = await TimesheetService.deleteEntry(req.params.entryId, req.user!.id);
      res.json({ success: true, data: out });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message || "Failed to delete entry" });
    }
  }

  async updateEntry(req: AuthRequest, res: Response) {
    try {
      const { projectId, date, hours, billable, notes, taskId, source } = req.body || {};
      if (!projectId || !date || hours == null) {
        res.status(400).json({ success: false, message: "projectId, date and hours are required" });
        return;
      }
      const entry = await TimesheetService.updateEntry(req.params.entryId, req.user!.id, {
        projectId, date, hours, billable, notes, taskId, source: source === "TIMER" ? "TIMER" : undefined,
      });
      res.json({ success: true, message: "Entry updated", data: entry });
    } catch (e: any) {
      res.status(e?.statusCode || 400).json({ success: false, message: e.message || "Failed to update entry" });
    }
  }

  async approve(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params;
      const updated = await TimesheetService.approveTimesheet(id, req.user!.id, req.body?.comment);
      res.json({ success: true, message: "Timesheet approved", data: updated });
    } catch (e: any) {
      res.status(e?.statusCode || 400).json({ success: false, message: e.message || "Failed to approve timesheet" });
    }
  }

  async returnTimesheet(req: AuthRequest, res: Response) {
    try {
      const { id } = req.params;
      const updated = await TimesheetService.returnTimesheet(id, req.user!.id, req.body?.reason);
      res.json({ success: true, message: "Timesheet returned to employee", data: updated });
    } catch (e: any) {
      res.status(e?.statusCode || 400).json({ success: false, message: e.message || "Failed to return timesheet" });
    }
  }

  async messageApprover(req: AuthRequest, res: Response) {
    try {
      const notification = await TimesheetService.sendMessageToApprover(req.params.id, req.user!.id, req.body?.recipientId, req.body?.message);
      res.json({ success: true, message: "Message sent to the approver", data: notification });
    } catch (e: unknown) {
      const problem = e instanceof Error ? e as Error & { statusCode?: number } : null;
      res.status(problem?.statusCode || 400).json({ success: false, message: problem?.message || "Failed to send message" });
    }
  }
}

export const timesheetController = new TimesheetController();
