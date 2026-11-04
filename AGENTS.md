# NVCCZ / Arcus backend — repository instructions

Read and apply [ENGINEERING_OPERATING_POLICY.md](ENGINEERING_OPERATING_POLICY.md) for full engineering ownership, autonomous local blocker resolution, real API/browser verification, continued execution, progress tracking, session handoff, and evidence-based completion.

- Architecture context and task handoff are in the sibling frontend repository `../nvccz-new/docs/ai-context/PROJECT_CONTEXT.md`, `../nvccz-new/SESSION_HANDOFF.md`, and `../nvccz-new/DEPLOYMENT_PROGRESS.md`. Read them before task work.
- Trace routes to controllers, services, and `prisma/schema.prisma`; confirm the live implementation before editing. Run backend package validation here.
- Preserve unrelated uncommitted work. Never discard changes or destructively reset databases without explicit authorization.
- Keep credentials, environment values, tokens, private records, and secrets out of source, logs, screenshots, commits, and reports.
- Production discovery is read-only. No production migration or seed. Operational changes, deployment, pushes, DNS/TLS/firewall/SSH changes, and unrelated shared-server changes require the authorization applicable to the active task.
- Use synthetic data and the intended local/UAT portal for browser verification. Test correct roles, success/error feedback, refresh/retrieval, persistence, and denied actions.
- Do not stop at a plan or a fixed dependency. Continue until the authorized objective is verified or a concrete external dependency requires the user's decision. Never label incomplete or unverified work complete.
- Explicit task-specific restrictions and higher-priority instructions take precedence over general operating authority.
