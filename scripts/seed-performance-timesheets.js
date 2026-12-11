/**
 * Sample timesheets for LOCAL, UAT and DEV only: the current week and the previous 8 for an administrator, HR/M&E, a
 * department manager and at least 6 employees. Idempotent and additive: a person/week that already has a timesheet is
 * left alone. Every record it creates has an id starting "seedts-", which is also how it is removed.
 *
 *   node scripts/seed-performance-timesheets.js            add (or top up)
 *   node scripts/seed-performance-timesheets.js --remove   take out everything it added
 *
 * Reads DATABASE_URL from the environment (or ./.env). It REFUSES unless the database name is a known non-production
 * one; there is no override flag.
 */
try { require("dotenv").config(); } catch (_) { /* the container already has the environment */ }

const TAG = "seedts-";
const ALLOWED_DATABASES = /^(arcus_dev|nvccz_dev|[a-z0-9_]+_uat)$/;

function refuseUnlessSafe(env) {
  let url;
  try { url = new URL(env.DATABASE_URL); } catch (_) { return "DATABASE_URL is missing or unreadable."; }
  const database = url.pathname.replace(/^\//, "");
  if (!ALLOWED_DATABASES.test(database)) return `database "${database}" is not on the non-production list.`;
  if (/prod/i.test(url.hostname) || url.hostname === "102.217.49.126") return `database host "${url.hostname}" looks like production.`;
  if (String(env.APP_BRAND || "").toLowerCase() === "nvccz") return "APP_BRAND is the production brand.";
  const prodUrl = Object.entries(env).find(([k, v]) => /URL|HOST|ORIGIN/.test(k) && /nvccz\.online|102\.217\.49\.126/i.test(String(v)));
  if (prodUrl) return `${prodUrl[0]} points at production.`;
  return null;
}

const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const orgToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Harare", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const weekEndingOf = (day) => addDays(day, (7 - new Date(`${day}T00:00:00Z`).getUTCDay()) % 7);
const date = (day) => new Date(`${day}T00:00:00Z`);
// Harare is UTC+2 all year
const at = (day, hour, minute = 0) => new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10), hour - 2, minute));
const nameOf = (u) => [u.firstName, u.lastName].filter(Boolean).join(" ") || u.email;

async function remove(prisma) {
  const lines = await prisma.timesheetAuditEvent.findMany({ where: { id: { startsWith: `${TAG}line-` } }, select: { details: true } });
  for (const l of lines) await prisma.user.updateMany({ where: { id: l.details.userId, reportingManagerId: l.details.managerId }, data: { reportingManagerId: null } });
  const out = {};
  out.notifications = (await prisma.notification.deleteMany({ where: { OR: [{ id: { startsWith: TAG } }, { relatedEntity: "TIMESHEET", relatedEntityId: { startsWith: TAG } }] } })).count;
  out.timesheets = (await prisma.timesheet.deleteMany({ where: { id: { startsWith: TAG } } })).count;
  out.taskTime = await prisma.$executeRawUnsafe("DELETE FROM perf_task_time_entries WHERE id LIKE 'seedts-%' OR task_id LIKE 'seedts-%'");
  await prisma.$executeRawUnsafe("DELETE FROM perf_task_timers WHERE task_id LIKE 'seedts-%'");
  const used = await prisma.timesheetEntry.findMany({ where: { OR: [{ taskId: { startsWith: TAG } }, { projectId: { startsWith: TAG } }] }, select: { taskId: true, projectId: true } });
  out.tasks = (await prisma.task.deleteMany({ where: { id: { startsWith: TAG, notIn: used.map((u) => u.taskId).filter(Boolean) } } })).count;
  out.projects = (await prisma.project.deleteMany({ where: { id: { startsWith: TAG, notIn: used.map((u) => u.projectId) } } })).count;
  return out;
}

async function people(prisma) {
  const all = await prisma.user.findMany({ where: { status: "ACTIVE" }, orderBy: { createdAt: "asc" }, include: { role: true } });
  const byEmail = new Map(all.map((u) => [String(u.email).toLowerCase(), u]));
  const email = (e) => byEmail.get(`${e}.uat@example.org`) || null;
  const isTest = (u) => /uat|test/i.test(`${u.email} ${u.role?.name}`);
  const testFirst = [...all].sort((a, b) => Number(isTest(b)) - Number(isTest(a)));
  const reports = (id) => testFirst.filter((u) => u.reportingManagerId === id);
  const wanted = (v) => String(process.env[v] || "").split(",").map((s) => byEmail.get(s.trim().toLowerCase())).filter(Boolean);

  const admin = wanted("SEED_ADMIN_EMAIL")[0] || email("sysadmin") || testFirst.find((u) => /^(admin|system administrator)$/i.test(u.role?.name || ""));
  const hr = wanted("SEED_HR_EMAIL")[0] || email("hrme") || testFirst.find((u) => /(^|[^a-z])hr([^a-z]|$)|M&E/i.test(u.role?.name || ""));
  const manager = wanted("SEED_MANAGER_EMAIL")[0] || email("manager.m") || testFirst.filter((u) => ![admin?.id, hr?.id].includes(u.id) && reports(u.id).length).sort((a, b) => Number(isTest(b)) - Number(isTest(a)) || reports(b.id).length - reports(a.id).length)[0] || testFirst.find((u) => /manager/i.test(u.role?.name || "") && ![admin?.id, hr?.id].includes(u.id));
  if (!manager) throw new Error("No department manager found; set SEED_MANAGER_EMAIL.");
  const taken = new Set([admin?.id, hr?.id, manager.id].filter(Boolean));
  const employees = [];
  const take = (u) => { if (u && !taken.has(u.id) && employees.length < 6) { taken.add(u.id); employees.push(u); } };
  wanted("SEED_EMPLOYEE_EMAILS").forEach(take);
  ["employee.a", "employee.b", "peer", "analyst.a", "analyst.b", "employee.finance"].map(email).forEach(take);
  reports(manager.id).forEach(take);
  testFirst.filter((u) => isTest(u) && !/admin|executive|manager/i.test(u.role?.name || "")).forEach(take);
  testFirst.filter((u) => u.departmentId === manager.departmentId).forEach(take);
  testFirst.filter((u) => u.reportingManagerId).forEach(take);
  if (employees.length < 6) console.warn(`Only ${employees.length} employees found.`);
  return { all, admin, hr, manager, employees, extra: [email("finance.manager")].filter((u) => u && !taken.has(u.id)) };
}

async function projectsAndTasks(prisma, creatorId, teamIds) {
  const candidates = (await prisma.project.findMany({ where: { isActive: true, status: "ACTIVE", goalId: { not: null }, id: { not: { startsWith: TAG } } }, orderBy: { code: "asc" } }))
    .filter((p) => !/test|uat|zz-/i.test(p.name)).slice(0, 3);
  const ops = await prisma.project.upsert({ where: { id: `${TAG}prj-ops` }, update: {}, create: { id: `${TAG}prj-ops`, code: "SEED-OPS", name: "Internal Operations", status: "ACTIVE", projectType: "Internal", createdById: creatorId, description: "Sample project for timesheet data (not linked to a goal)." } });
  while (candidates.length < 3) {
    const n = candidates.length + 1;
    candidates.push(await prisma.project.upsert({ where: { id: `${TAG}prj-${n}` }, update: {}, create: { id: `${TAG}prj-${n}`, code: `SEED-${n}`, name: ["Enterprise performance programme", "Client delivery programme", "Systems improvement programme"][n - 1], status: "ACTIVE", createdById: creatorId } }));
  }
  const titles = ["Programme delivery and evidence", "Stakeholder reporting pack", "Process review and follow-up"];
  const work = [...candidates.map((p, i) => ({ project: p, title: titles[i] })), { project: ops, title: "Team meetings and administration" }];
  const tasks = [];
  for (let i = 0; i < work.length; i++) {
    const { project, title } = work[i];
    const id = `${TAG}task-${i + 1}`;
    const existing = await prisma.task.findUnique({ where: { id } });
    const team = [...new Set([...(Array.isArray(existing?.team) ? existing.team : []), ...teamIds])];
    const task = existing
      ? await prisma.task.update({ where: { id }, data: { team } })
      : await prisma.task.create({ data: { id, title, description: "Sample task for timesheet data.", projectId: project.id, goalId: project.goalId || null, team, stage: "in_progress", priority: "medium", date: date(addDays(orgToday(), 60)), createdBy: creatorId } });
    tasks.push(task);
  }
  return tasks;
}

async function seed(prisma) {
  const P = await people(prisma);
  const everyone = [P.admin, P.hr, P.manager, ...P.employees, ...P.extra].filter(Boolean).filter((u, i, a) => a.findIndex((x) => x.id === u.id) === i);
  const tasks = await projectsAndTasks(prisma, (P.admin || P.manager).id, everyone.map((u) => u.id));
  const today = orgToday();
  const current = weekEndingOf(today);

  // employees without a line manager report to the sample manager (recorded, and undone by --remove)
  const newLines = [];
  for (const u of P.employees) if (!u.reportingManagerId) { await prisma.user.update({ where: { id: u.id }, data: { reportingManagerId: P.manager.id } }); u.reportingManagerId = P.manager.id; newLines.push(u.id); }

  const approverOf = (u) => P.all.find((x) => x.id === u.reportingManagerId)
    || P.all.find((x) => x.id !== u.id && x.departmentId && x.departmentId === u.departmentId && ["HEAD", "HOD"].includes(x.departmentRole))
    || (P.admin && P.admin.id !== u.id ? P.admin : P.hr || P.manager);

  let sheets = 0, entries = 0;
  for (let pi = 0; pi < everyone.length; pi++) {
    const user = everyone[pi];
    const ei = P.employees.findIndex((u) => u.id === user.id);
    const approver = approverOf(user);
    for (let w = 8; w >= 0; w--) {
      const weekEnding = addDays(current, -7 * w);
      if (await prisma.timesheet.findUnique({ where: { userId_weekEnding: { userId: user.id, weekEnding: date(weekEnding) } } })) continue;
      const id = `${TAG}${user.id}-${weekEnding}`;
      let status = "APPROVED";
      if (w === 0) status = "DRAFT";
      else if (w === 1) status = ei >= 0 ? ["SUBMITTED", "SUBMITTED", "SUBMITTED", "CLARIFICATION", "RETURNED", "APPROVED"][ei] : user.id === P.hr?.id || user.id === P.admin?.id ? "SUBMITTED" : "APPROVED";
      const short = (w === 3 && ei === 1) || (w === 5 && ei === 2) || (w === 1 && ei === 3) || (w === 6 && pi === 0);
      const overtime = w === 2 && ei === 0;

      const days = [0, 1, 2, 3, 4].map((n) => addDays(weekEnding, -6 + n)).filter((d) => d <= today);
      const sheetLines = [], timerLines = [];
      days.forEach((day, di) => {
        let total = overtime ? 9 - (di === 4 ? 1 : 0) : short ? (di === 4 ? 4 : 8) : 8;
        if (w === 0 && day === today) total = 4;
        const main = tasks[(pi + w + (di > 2 ? 1 : 0)) % 3];
        const second = di % 3 === 2 ? tasks[3] : tasks[(pi + w + 2) % 3];
        const secondHours = total >= 8 ? 2 + (di % 2) * 0.5 : 1.5;
        sheetLines.push({ id: `${TAG}e-${user.id}-${day}-a`, timesheetId: id, projectId: main.projectId, taskId: main.id, date: date(day), hours: total - secondHours, entrySource: "MANUAL", notes: di === 0 ? "Planned deliverables for the week" : null, createdAt: at(day, 17, 10) });
        // every other day the second block was timed
        if (di % 2 === 0) timerLines.push({ id: `${TAG}t-${user.id}-${day}`, task: second, day, minutes: secondHours * 60, startedAt: at(day, 8, 30), note: second === tasks[3] ? "Weekly team meeting" : "Timed working session" });
        else sheetLines.push({ id: `${TAG}e-${user.id}-${day}-b`, timesheetId: id, projectId: second.projectId, taskId: second.id, date: date(day), hours: secondHours, entrySource: "MANUAL", notes: second === tasks[3] ? "Team meeting and admin" : "Follow-up actions", createdAt: at(day, 17, 20) });
      });
      const total = sheetLines.reduce((a, l) => a + l.hours, 0) + timerLines.reduce((a, l) => a + l.minutes / 60, 0);
      const lastDay = days.length ? days[days.length - 1] : weekEnding;
      const submittedAt = status === "DRAFT" ? null : at(lastDay, 17, 30);
      const decidedAt = ["APPROVED", "RETURNED", "CLARIFICATION"].includes(status) ? at(addDays(weekEnding, 1), 9, 15) : null;
      const comment = status === "RETURNED" ? "The Friday hours are booked to the wrong project. Please correct and resubmit." : status === "CLARIFICATION" ? "Friday shows a half day. Was this leave? Please add a note." : null;
      const reason = status !== "DRAFT" && total < 40 ? "Half day of approved leave on Friday." : null;

      await prisma.timesheet.create({ data: { id, userId: user.id, weekEnding: date(weekEnding), status, submittedAt, approvedAt: decidedAt, approvedById: decidedAt ? approver.id : null, returnReason: comment, createdAt: at(addDays(weekEnding, -6), 8) } });
      if (sheetLines.length) await prisma.timesheetEntry.createMany({ data: sheetLines });
      for (const t of timerLines) await prisma.$executeRawUnsafe("INSERT IGNORE INTO perf_task_time_entries (id, task_id, user_id, goal_id, entry_date, minutes, note, created_at, updated_at, updated_by_id, started_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)", t.id, t.task.id, user.id, t.task.goalId || null, t.day, t.minutes, t.note, at(t.day, 12), at(t.day, 12), user.id, t.startedAt);
      const events = [["DRAFT_SAVED", user, "Saved the weekly draft", at(days[0] || weekEnding, 17), null]];
      if (submittedAt) events.push(["SUBMITTED", user, `Submitted ${total} hours to ${nameOf(approver)}`, submittedAt, { totalHours: total, approverId: approver.id, reason }]);
      if (status === "SUBMITTED" && w === 1) events.push(["MESSAGE_SENT", user, `Sent message to ${nameOf(approver)}`, new Date(+submittedAt + 600000), { recipientId: approver.id, message: "My timesheet is ready for review. Please let me know if any entries need clarification." }]);
      if (decidedAt) events.push([status === "CLARIFICATION" ? "CLARIFICATION_REQUESTED" : status, approver, status === "APPROVED" ? "Approved timesheet" : `${status === "RETURNED" ? "Rejected timesheet" : "Asked for clarification"}: ${comment}`, decidedAt, { employeeId: user.id, comment }]);
      await prisma.timesheetAuditEvent.createMany({ data: events.map(([action, actor, description, createdAt, details], n) => ({ id: `${TAG}a-${user.id}-${weekEnding}-${n}`, timesheetId: id, actorId: actor.id, actorName: nameOf(actor), action, description: description.slice(0, 500), details: details || undefined, createdAt })) });
      if (newLines.includes(user.id)) { await prisma.timesheetAuditEvent.create({ data: { id: `${TAG}line-${user.id}`, timesheetId: id, actorId: null, actorName: "Sample data", action: "SAMPLE_DATA", description: "Line manager set for sample data", details: { userId: user.id, managerId: P.manager.id } } }); newLines.splice(newLines.indexOf(user.id), 1); }
      if (w === 1 && status !== "APPROVED") {
        const toApprover = status === "SUBMITTED";
        await prisma.notification.create({ data: { id: `${TAG}n-${user.id}-${weekEnding}`, userId: toApprover ? approver.id : user.id, title: toApprover ? `Timesheet from ${nameOf(user)} is waiting for you` : status === "RETURNED" ? "Your timesheet was rejected" : "Your timesheet needs clarification", message: `Week ending ${weekEnding}.${comment ? ` ${comment}` : ""}`, type: toApprover ? "TIMESHEET_SUBMITTED" : "TIMESHEET_DECISION", relatedEntity: "TIMESHEET", relatedEntityId: id, data: { timesheetId: id, path: `/performance/timesheets?week=${weekEnding}${toApprover ? `&user=${user.id}` : ""}` } } }).catch(() => undefined);
      }
      sheets++; entries += sheetLines.length + timerLines.length;
    }
  }
  return { people: everyone.map((u) => u.email), projects: [...new Set(tasks.map((t) => t.projectId))], sheets, entries };
}

async function main() {
  const refusal = refuseUnlessSafe(process.env);
  if (refusal) { console.error(`REFUSED: ${refusal}`); process.exit(2); }
  const { PrismaClient } = require("@prisma/client");
  const prisma = new PrismaClient();
  try {
    console.log(process.argv.includes("--remove") ? { removed: await remove(prisma) } : await seed(prisma));
  } finally { await prisma.$disconnect(); }
}

module.exports = { refuseUnlessSafe };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
