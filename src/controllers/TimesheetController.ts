// @ts-nocheck
import { Response } from "express";
import { AuthRequest } from "../middleware/authenticate";
import { TimesheetService } from "../services/TimesheetService";

export class TimesheetController {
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
      const timesheet = await TimesheetService.getOrCreateTimesheet(req.user!.id, weekEnding);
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
      const updated = await TimesheetService.submitTimesheet(id, req.user!.id);
      res.json({ success: true, message: "Timesheet submitted for approval", data: updated });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message || "Failed to submit timesheet" });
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
      const updated = await TimesheetService.approveTimesheet(id, req.user!.id);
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
