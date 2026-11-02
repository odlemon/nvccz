import { Request, Response } from "express";
import { TaskLifecycleService } from "../services/TaskLifecycleService";

type TaskRequest = Request & { user: { id: string } };
const run = (fn: (req: TaskRequest) => Promise<unknown>) => async (req: Request, res: Response) => {
  try {
    const data = await fn(req as TaskRequest);
    return res.status(200).json({ success: true, data });
  } catch (error: unknown) {
    const problem = error instanceof Error ? error as Error & { statusCode?: number } : null;
    return res.status(problem?.statusCode || 400).json({ success: false, message: problem?.message || "Task action failed" });
  }
};

export const TaskLifecycleController = {
  priorities: run(() => TaskLifecycleService.priorities()),
  subtasks: run((req) => TaskLifecycleService.listSubtasks(req.params.id, req.user.id)),
  addSubtask: run((req) => TaskLifecycleService.addSubtask(req.params.id, req.user.id, req.body?.title)),
  updateSubtask: run((req) => TaskLifecycleService.updateSubtask(req.params.id, req.params.subtaskId, req.user.id, req.body?.completed)),
  deleteSubtask: run((req) => TaskLifecycleService.deleteSubtask(req.params.id, req.params.subtaskId, req.user.id)),
  dependencies: run((req) => TaskLifecycleService.listDependencies(req.params.id, req.user.id)),
  addDependency: run((req) => TaskLifecycleService.addDependency(req.params.id, String(req.body?.dependencyId || ""), req.user.id)),
  removeDependency: run((req) => TaskLifecycleService.removeDependency(req.params.id, req.params.dependencyId, req.user.id)),
  share: run((req) => TaskLifecycleService.share(req.params.id, req.user.id, req.body?.userIds)),
  duplicate: run((req) => TaskLifecycleService.duplicate(req.params.id, req.user.id)),
  archive: run((req) => TaskLifecycleService.archive(req.params.id, req.user.id)),
};
