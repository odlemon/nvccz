# Balanced Scorecard Contract Process - Local UAT Record

Date: 2026-10-31  
Scope: Performance frontend/backend worktrees and shared local development database. No migrations, commits, pushes, or deploys.

## Plan

1. Read Performance BSC, contract and task-flow requirements; inspect current schema and seeded records.
2. Reuse the active synthetic Finance employee and Finance department; set up linked annual contracts for all four levels.
3. Complete the employee's task in an authenticated session and inspect the Employee, Department, CEO and Board scorecards.
4. Exercise a straight KPI and a reverse KPI; verify contract detail and export in the browser.
5. Record implementation changes, observed evidence and limitations.

## Requirements checked

The BSC requirements describe Board -> CEO -> Department -> Employee parent objectives. Employee progress can be task-linked; Department progress rolls up from employee goals/tasks. CEO and Board objectives use approved KPIs and weighted A1-D scorecard sections. Straight KPIs reward higher actuals, while reverse KPIs reward actuals below their cap. Contract objective weights total 100%.

## Implementation changes

- Contract details now return parent-goal, KPI, reverse-KPI, actual, target and progress data needed by the contract page and scorecard.
- Saving contract objectives persists `parentGoalId`, validates immediate hierarchy level and matching annual contract dates, and verifies CEO KPI IDs match their Board parent.
- Linked company KPI reverse-scoring is inherited into contract goals. Saving objectives refreshes parent roll-ups.
- Zero actual on a reverse KPI is treated as no recorded performance (0% achievement), matching contract progress calculation.
- The individual-goal conversion route no longer includes an extra `/individual-goals` path segment. Conversion is idempotent when a task is already linked.
- Employee task-based objective saves trigger task conversion when no task exists.
- Employee task completion API updates roll up through linked Employee -> Department -> CEO -> Board objectives.
- The contract PDF filename now names its type and employee/department/CEO/Board subject.
- The task-list live projection now resolves the linked goal title from API goals and marks linked performance tasks as associated, in both task metadata stores. The post-edit browser rerun did not complete, so this final display fix is not certified visually.

## Local test records

Titles include `BSC UAT 2026-10-31`. The existing active synthetic Finance employee and CEO account were reused, as were the Finance department and its 2026 contract. No new login account or department was needed. Test records remain in the shared local database for review.

- Employee contract: one task-completion objective, target 1, weight 100%, parented to Finance objective.
- Finance Department 2026 contract: one objective, target 1, weight 100%, parented to CEO Revenue objective.
- CEO 2026 contract: straight Revenue KPI (actual/target 1/1) and reverse Cost Control KPI (actual/cap 80/100), each weight 50%, linked to Board objectives.
- Board 2026 contract: corresponding straight and reverse KPI objectives, each weight 50%.
- One synthetic Finance deliverable task is linked to the employee objective and marked completed. A first task fixture was mistakenly associated directly with the Department goal, then corrected to the Employee objective before final progress reads. No unrelated data was changed.

## Milestone evidence

| Level | Result | Evidence |
|---|---|---|
| Employee | Verified | Browser employee session showed the synthetic task. Authenticated employee action updated its stage to completed. API contract detail: 1 task, 1 completed, actual 1/1, 100%. |
| Department | Verified | Finance contract detail: actual 1/1, 100%, completed. The Finance detail screen displayed the live progress. Department PDF downloaded successfully. |
| CEO | Verified | CEO detail: Revenue 1/1, 100% straight KPI; Cost Control 80/100, 100% reverse-KPI achievement. Objectives link to the matching Board KPIs. Weights total 100%. |
| Board | Verified | Board contract detail shows both linked KPI objectives at 100% achievement and total objective weight 100%. Parent roll-up follows the CEO objectives. |

Authenticated-browser steps used the local staff login and Playwright-only API routing from the frontend to `127.0.0.1:3009`; no server configuration was changed for the successful checks. The browser opened the Finance contract without navigating away, showed the 100% objective, and downloaded `performance-contract-department-finance-2026.pdf` (52,054 bytes; `%PDF-1.3`; no download failure).

## Check results and limitations

- API: local login, contract registry/details, task list/stage, individual-goal conversion, progress and roll-up reads returned successful responses. Conversion retry left task count at one (idempotent).
- Frontend `node --check` for the runtime and `git diff --check` passed.
- Backend `npx tsc --noEmit` stops with TS2688 because the installed workspace lacks the `superagent` type definition. No backend whole-project typecheck can be claimed.
- Frontend whole-project typecheck has pre-existing errors outside this task (Funding, investment, Payroll, Accounting, bank statement and scorecard PDF modules). A filter for the touched contract/runtime action types printed no diagnostics, but the whole frontend check exits 2.
- No database migration was needed or applied.
- During the last task-list label check, API port 3009 briefly became unbound, then the existing listeners appeared again. A subsequent authenticated browser rerun returned an empty task body after hydration instead of a usable task list. The final task-list label patch therefore remains unverified visually, while all four progress milestones, the Employee task, the Finance detail and Department PDF export were verified before this transient. No server was restarted or substituted from another checkout.
- The test employee/department/CEO/Board contracts, goals, task and synthetic KPI remain in the shared local database. No cleanup was performed.
