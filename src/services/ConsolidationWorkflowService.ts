// @ts-nocheck
import { createHash } from "node:crypto";
import { prisma } from "../utils/database";
import JournalEntryService from "./JournalEntryService";

const MATCH_EVENT = "CONSOLIDATION_MATCH";
const ELIMINATION_EVENT = "CONSOLIDATION_ELIMINATION";
const actorName = (user: any) => [user?.firstName, user?.lastName].filter(Boolean).join(" ") || user?.email || "Accounting user";
const hash = (value: string) => createHash("sha1").update(value).digest("hex").slice(0, 32);
const amount = (value: any) => Number(value || 0);

function addSigned(map: Map<string, any>, key: string, line: any) {
  const item = map.get(key) || { debit: 0, credit: 0, sourceReferences: new Set<string>() };
  item.debit += amount(line.debitAmount);
  item.credit += amount(line.creditAmount);
  item.sourceReferences.add(line.journalEntry.referenceNumber);
  map.set(key, item);
}

export class ConsolidationWorkflowService {
  private static async notifyPermissionHolders(permissionName: string, title: string, message: string, relatedEntity: string, relatedEntityId: string) {
    try {
      const roles = await prisma.role.findMany({ select: { id: true, permissions: true } });
      const roleIds = roles.filter((role) => Array.isArray(role.permissions) && role.permissions.some((permission) => permission?.name === permissionName && permission?.value === true)).map((role) => role.id);
      if (!roleIds.length) return;
      const users = await prisma.user.findMany({ where: { roleId: { in: roleIds }, status: "ACTIVE" }, select: { id: true } });
      if (!users.length) return;
      const { dispatchProcurementNotification } = await import("./ProcurementNotificationService");
      await dispatchProcurementNotification({ userIds: users.map((user) => user.id), title, message, type: "ACCOUNTING_CONSOLIDATION", relatedEntity, relatedEntityId, data: { path: "/accounting/reports?tab=group-consolidation" } });
    } catch { /* Notifications are a convenience; the persisted queue remains authoritative. */ }
  }

  private static async latestEvents(entityType: string, ids?: string[]) {
    const logs = await prisma.auditLog.findMany({
      where: { entityType, ...(ids ? { entityId: { in: ids } } : {}) },
      orderBy: { createdAt: "asc" },
      include: { user: { select: { firstName: true, lastName: true, email: true } } },
      take: 10000,
    });
    const latest = new Map<string, any>();
    for (const log of logs) {
      const data: any = log.newValues || {};
      if (data.snapshot) latest.set(log.entityId, { ...data.snapshot, updatedAt: log.createdAt, updatedBy: actorName(log.user) });
    }
    return latest;
  }

  private static async saveEvent(entityType: string, entityId: string, action: string, snapshot: any, user: any) {
    await prisma.auditLog.create({
      data: {
        userId: user.id,
        action,
        entityType,
        entityId,
        oldValues: null,
        newValues: { snapshot },
      },
    });
  }

  static async listIntercompanyMatches(startDate: Date, endDate: Date) {
    const entities = await prisma.forecastEntity.findMany({
      where: { isActive: true },
      select: { id: true, name: true, type: true, baseCurrency: true, isDefault: true },
      orderBy: [{ isDefault: "desc" }, { name: "asc" }],
    });
    const entityMap = new Map(entities.map((e) => [e.id, e]));
    const lines = await prisma.journalEntryLine.findMany({
      where: {
        journalEntry: {
          status: "POSTED",
          isEliminationEntry: false,
          forecastEntityId: { in: entities.map((e) => e.id) },
          transactionDate: { gte: startDate, lte: endDate },
        },
      },
      select: {
        debitAmount: true,
        creditAmount: true,
        recordedCurrency: { select: { code: true } },
        journalEntry: { select: { forecastEntityId: true, referenceNumber: true, currency: { select: { code: true } } } },
        chartOfAccount: { select: { accountNo: true, accountName: true } },
      },
    });
    const balances = new Map<string, any>();
    for (const line of lines) {
      const entityId = line.journalEntry.forecastEntityId;
      if (!entityId) continue;
      const currency = line.recordedCurrency?.code || line.journalEntry.currency.code;
      const key = `${entityId}|${line.chartOfAccount.accountNo}|${currency}`;
      addSigned(balances, key, line);
    }

    const byAccount = new Map<string, any[]>();
    for (const [key, balance] of balances) {
      const [entityId, accountNo, currency] = key.split("|");
      const entity = entityMap.get(entityId);
      if (!entity || Math.abs(balance.debit - balance.credit) < 0.005) continue;
      const groupKey = `${accountNo}|${currency}`;
      const rows = byAccount.get(groupKey) || [];
      rows.push({
        entityId,
        entityName: entity.name,
        entityType: entity.type,
        accountNo,
        currency,
        signedBalance: Number((balance.debit - balance.credit).toFixed(2)),
        sourceReferences: [...balance.sourceReferences].slice(0, 20),
      });
      byAccount.set(groupKey, rows);
    }

    const candidates: any[] = [];
    for (const [groupKey, rows] of byAccount) {
      if (rows.length < 2) continue;
      rows.sort((a, b) => a.entityName.localeCompare(b.entityName));
      const [accountNo, currency] = groupKey.split("|");
      for (let i = 0; i < rows.length; i++) for (let j = i + 1; j < rows.length; j++) {
        const left = rows[i]; const right = rows[j];
        const key = [left.entityId, right.entityId, accountNo, currency, startDate.toISOString().slice(0, 10), endDate.toISOString().slice(0, 10)].join("|");
        const id = hash(key);
        const discrepancy = Number((left.signedBalance + right.signedBalance).toFixed(2));
        candidates.push({
          id,
          left,
          right,
          discrepancy,
          suggestedStatus: Math.abs(discrepancy) <= 0.01 ? "REVIEW" : "EXCEPTION",
        });
      }
    }

    const events = await this.latestEvents(MATCH_EVENT, candidates.map((c) => c.id));
    return candidates.map((candidate) => ({
      ...candidate,
      ...(events.get(candidate.id) || { status: candidate.suggestedStatus, ownerUserId: null, ownerName: "Unassigned", comments: [], correctionRequested: false }),
    }));
  }

  static async updateIntercompanyMatch(id: string, input: any, user: any) {
    const endDate = new Date(`${String(input.asOfDate || "").slice(0, 10)}T23:59:59.999Z`);
    const startDate = new Date("1970-01-01T00:00:00.000Z");
    if (Number.isNaN(endDate.getTime())) throw new Error("Choose a valid balance sheet date.");
    const match = (await this.listIntercompanyMatches(startDate, endDate)).find((row) => row.id === id);
    if (!match) throw new Error("This intercompany candidate no longer exists in the selected period. Refresh the report.");
    const current = match.status ? match : { ...match, status: match.suggestedStatus, ownerUserId: null, ownerName: "Unassigned", comments: [], correctionRequested: false };
    const snapshot = { ...current };
    delete snapshot.left; delete snapshot.right; delete snapshot.suggestedStatus;
    if (input.status && ["MATCHED", "EXCEPTION", "REVIEW"].includes(input.status)) snapshot.status = input.status;
    if (input.assignToSelf) {
      snapshot.ownerUserId = user.id;
      snapshot.ownerName = actorName(user);
    } else if (input.ownerUserId !== undefined) {
      const owner = input.ownerUserId ? await prisma.user.findUnique({ where: { id: input.ownerUserId }, select: { id: true, firstName: true, lastName: true, email: true } }) : null;
      if (input.ownerUserId && !owner) throw new Error("The selected owner could not be found.");
      snapshot.ownerUserId = owner?.id || null;
      snapshot.ownerName = owner ? actorName(owner) : "Unassigned";
    }
    if (input.requestCorrection) {
      snapshot.correctionRequested = true;
      snapshot.status = "EXCEPTION";
    }
    const comment = String(input.comment || "").trim().slice(0, 2000);
    if (input.status === "MATCHED" && Math.abs(Number(match.discrepancy || 0)) > 0.01 && !comment) throw new Error("Add a comment explaining how the unmatched difference was resolved.");
    if (input.requestCorrection && !comment) throw new Error("Add a note describing the correction requested from the counterparty.");
    if (comment) snapshot.comments = [...(snapshot.comments || []), { author: actorName(user), text: comment, createdAt: new Date().toISOString() }];
    await this.saveEvent(MATCH_EVENT, id, input.requestCorrection ? "CORRECTION_REQUESTED" : "MATCH_UPDATED", snapshot, user);
    if (input.requestCorrection) {
      const entityIds = [match.left.entityId, match.right.entityId];
      const recipients = await prisma.forecastEntity.findMany({
        where: { id: { in: entityIds } },
        select: { name: true, portfolioCompany: { select: { userId: true } } },
      });
      const userIds = [...new Set([...recipients.map((entity) => entity.portfolioCompany?.userId), snapshot.ownerUserId].filter(Boolean))];
      if (userIds.length) {
        const { dispatchProcurementNotification } = await import("./ProcurementNotificationService");
        await dispatchProcurementNotification({
          userIds,
          title: "Intercompany balance correction requested",
          message: `${match.left.entityName} and ${match.right.entityName} have an account ${match.left.accountNo} difference to review: ${comment}`,
          type: "CONSOLIDATION_CORRECTION_REQUEST",
          relatedEntity: "ConsolidationMatch",
          relatedEntityId: id,
          data: { path: "/accounting/reports?tab=group-consolidation", accountNo: match.left.accountNo, periodStart: input.periodStart, periodEnd: input.periodEnd },
        }).catch(() => undefined);
      } else {
        await this.notifyPermissionHolders("manage_financial_reports", "Intercompany correction request", `${match.left.entityName} and ${match.right.entityName} need to resolve account ${match.left.accountNo}: ${comment}`, "ConsolidationMatch", id);
      }
    }
    return { ...match, ...snapshot };
  }

  static async importTrialBalance(input: any, user: any) {
    const entity = await prisma.forecastEntity.findFirst({ where: { id: input.entityId, isActive: true }, select: { id: true, name: true } });
    if (!entity) throw new Error("Choose an active consolidation entity.");
    const date = new Date(`${String(input.transactionDate || "").slice(0, 10)}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime()) || date > new Date()) throw new Error("Choose a valid transaction date that is not in the future.");
    const referenceNumber = String(input.referenceNumber || "").trim().slice(0, 100);
    const currencyId = String(input.currencyId || "").trim();
    if (!referenceNumber || !currencyId) throw new Error("Reference and currency are required.");
    const currency = await prisma.currency.findFirst({ where: { id: currencyId, isActive: true }, select: { id: true, code: true } });
    if (!currency) throw new Error("Choose an active currency for the trial balance.");
    const rows = Array.isArray(input.lines) ? input.lines : [];
    if (!rows.length || rows.length > 500) throw new Error("A trial balance must contain between 1 and 500 account rows.");
    const accountNos = rows.map((r) => String(r.accountNo || "").trim());
    if (accountNos.some((no) => !no) || new Set(accountNos).size !== accountNos.length) throw new Error("Every account code must be present and unique.");
    const accounts = await prisma.chartOfAccounts.findMany({ where: { accountNo: { in: accountNos }, isActive: true }, select: { id: true, accountNo: true, accountName: true } });
    const accountMap = new Map(accounts.map((a) => [a.accountNo, a]));
    const missing = accountNos.filter((no) => !accountMap.has(no));
    if (missing.length) throw new Error(`These account codes are not active in the chart of accounts: ${missing.join(", ")}`);
    const pendingImport = await prisma.journalEntry.findFirst({
      where: { forecastEntityId: entity.id, status: "PENDING", transactionDate: { gte: date, lt: new Date(date.getTime() + 24 * 60 * 60 * 1000) }, description: { startsWith: `Imported trial balance adjustment - ${entity.name}` } },
      select: { referenceNumber: true },
    });
    if (pendingImport) throw new Error(`Trial balance ${pendingImport.referenceNumber} is still awaiting approval. Approve or discard it before importing another snapshot.`);
    const targetBalances = new Map<string, number>();
    const journalLinesByCode = new Map<string, any>();
    rows.forEach((row) => {
      const debit = Number(row.debit || 0); const credit = Number(row.credit || 0);
      if (!Number.isFinite(debit) || !Number.isFinite(credit) || debit < 0 || credit < 0 || (debit > 0 && credit > 0)) throw new Error(`Enter a non-negative debit or credit for account ${row.accountNo}.`);
      const accountNo = String(row.accountNo).trim();
      targetBalances.set(accountNo, debit - credit);
      journalLinesByCode.set(accountNo, { chartOfAccountId: accountMap.get(accountNo).id, description: String(row.description || `Trial balance adjustment for ${entity.name}`).slice(0, 500) });
    });
    const currentLines = await prisma.journalEntryLine.findMany({
      where: { journalEntry: { forecastEntityId: entity.id, status: "POSTED", isEliminationEntry: false, transactionDate: { lte: date } } },
      select: { debitAmount: true, creditAmount: true, recordedCurrency: { select: { code: true } }, journalEntry: { select: { currency: { select: { code: true } } } }, chartOfAccount: { select: { id: true, accountNo: true, isActive: true } } },
    });
    const currentBalances = new Map<string, number>();
    for (const line of currentLines) {
      const lineCurrency = line.recordedCurrency?.code || line.journalEntry.currency.code;
      if (String(lineCurrency).toUpperCase() !== String(currency.code).toUpperCase()) throw new Error(`This entity already has posted activity in ${lineCurrency}. Import a trial balance in that entity's existing ledger currency or reconcile the multi-currency activity first.`);
      const accountNo = line.chartOfAccount.accountNo;
      if (!line.chartOfAccount.isActive) throw new Error(`Account ${accountNo} is inactive and cannot be adjusted by this trial balance import.`);
      currentBalances.set(accountNo, (currentBalances.get(accountNo) || 0) + amount(line.debitAmount) - amount(line.creditAmount));
      if (!journalLinesByCode.has(accountNo)) journalLinesByCode.set(accountNo, { chartOfAccountId: line.chartOfAccount.id, description: `Trial balance adjustment for ${entity.name}` });
    }
    const journalLines = [...new Set([...targetBalances.keys(), ...currentBalances.keys()])].map((accountNo) => {
      const difference = Number(((targetBalances.get(accountNo) || 0) - (currentBalances.get(accountNo) || 0)).toFixed(2));
      const account = journalLinesByCode.get(accountNo);
      return { chartOfAccountId: account.chartOfAccountId, debitAmount: difference > 0 ? difference : 0, creditAmount: difference < 0 ? Math.abs(difference) : 0, description: account.description };
    }).filter((line) => line.debitAmount || line.creditAmount);
    if (journalLines.length < 2) throw new Error("This trial balance matches the entity's posted balances; no adjustment journal is needed.");
    const debits = journalLines.reduce((sum, row) => sum + row.debitAmount, 0);
    const credits = journalLines.reduce((sum, row) => sum + row.creditAmount, 0);
    if (Math.abs(debits - credits) > 0.01) throw new Error(`Trial balance does not balance. Debits ${debits.toFixed(2)}, credits ${credits.toFixed(2)}.`);
    const created = await JournalEntryService.createManualJournalEntry({
      transactionDate: date,
      referenceNumber,
      description: `Imported trial balance adjustment - ${entity.name}`,
      currencyId,
      forecastEntityId: entity.id,
      journalEntryLines: journalLines,
      createdById: user.id,
    });
    return { entityName: entity.name, status: "PENDING", journal: created.journalEntry };
  }

  static async submitElimination(input: any, user: any) {
    const date = new Date(`${String(input.transactionDate || "").slice(0, 10)}T00:00:00.000Z`);
    const currencyId = String(input.currencyId || "").trim();
    const referenceNumber = String(input.referenceNumber || "").trim().slice(0, 100);
    const description = String(input.description || "").trim().slice(0, 500);
    const sourceEntities = Array.isArray(input.sourceEntities) ? input.sourceEntities.map(String) : [];
    const evidence = Array.isArray(input.evidence) ? input.evidence.map((x) => String(x).trim()).filter(Boolean).slice(0, 20) : [];
    const sourceInvoiceReferences = Array.isArray(input.sourceInvoiceReferences) ? input.sourceInvoiceReferences.map((x) => String(x).trim()).filter(Boolean).slice(0, 20) : [];
    const rows = Array.isArray(input.lines) ? input.lines : [];
    const fxImpact = Number(input.fxImpact || 0);
    if (Number.isNaN(date.getTime()) || date > new Date() || !currencyId || !referenceNumber || !description) throw new Error("Date, reference, description, and journal currency are required.");
    const currency = await prisma.currency.findFirst({ where: { id: currencyId, isActive: true }, select: { id: true } });
    if (!currency) throw new Error("Choose an active currency for the elimination journal.");
    if (new Set(sourceEntities).size < 2 || evidence.length === 0 || sourceInvoiceReferences.length === 0 || rows.length < 2) throw new Error("Select two different source entities, provide source invoice references and evidence, and enter at least two journal lines.");
    if (rows.length > 50) throw new Error("An elimination journal cannot contain more than 50 lines.");
    if (!Number.isFinite(fxImpact)) throw new Error("Enter a valid FX impact amount.");
    const entities = await prisma.forecastEntity.findMany({ where: { id: { in: sourceEntities }, isActive: true }, select: { id: true, name: true } });
    if (entities.length !== new Set(sourceEntities).size) throw new Error("One or more source entities are unavailable.");
    const accountNos = rows.map((row) => String(row.accountNo || "").trim());
    if (new Set(accountNos).size < 2) throw new Error("Use at least two different reciprocal account codes.");
    const accounts = await prisma.chartOfAccounts.findMany({ where: { accountNo: { in: accountNos }, isActive: true }, select: { id: true, accountNo: true, accountName: true } });
    const accountMap = new Map(accounts.map((account) => [account.accountNo, account]));
    if (accountNos.some((no) => !accountMap.has(no))) throw new Error("Each elimination line must use an active chart-of-accounts code.");
    const lines = rows.map((row) => ({
      chartOfAccountId: accountMap.get(String(row.accountNo).trim()).id,
      debitAmount: Number(row.debit || 0),
      creditAmount: Number(row.credit || 0),
      description: String(row.description || description).slice(0, 500),
    }));
    if (lines.some((row) => !Number.isFinite(row.debitAmount) || !Number.isFinite(row.creditAmount) || row.debitAmount < 0 || row.creditAmount < 0 || (row.debitAmount > 0 && row.creditAmount > 0))) throw new Error("Each journal line must have a valid debit or credit, not both.");
    const debitTotal = lines.reduce((sum, row) => sum + row.debitAmount, 0);
    const creditTotal = lines.reduce((sum, row) => sum + row.creditAmount, 0);
    if (debitTotal <= 0 || Math.abs(debitTotal - creditTotal) > 0.01) throw new Error("The elimination journal must have equal, non-zero debits and credits.");
    const journal = await JournalEntryService.createManualJournalEntry({
      transactionDate: date, referenceNumber, description, currencyId, journalEntryLines: lines,
      createdById: user.id, isEliminationEntry: true,
    });
    const journalId = journal.journalEntry.id;
    const snapshot = {
      journalEntryId: journalId,
      referenceNumber,
      description,
      transactionDate: date.toISOString(),
      sourceEntities: entities.map((entity) => entity.name),
      sourceInvoiceReferences,
      reciprocalAccounts: [...new Set(accountNos)],
      fxImpact,
      evidence,
      comments: [{ author: actorName(user), text: String(input.comment || "Elimination prepared for review.").slice(0, 2000), createdAt: new Date().toISOString() }],
      preparerId: user.id,
      preparerName: actorName(user),
      reviewerId: null,
      reviewerName: null,
      approverId: null,
      approverName: null,
      status: "AWAITING_REVIEW",
    };
    await this.saveEvent(ELIMINATION_EVENT, journalId, "ELIMINATION_PREPARED", snapshot, user);
    await this.notifyPermissionHolders("manage_financial_reports", "Elimination journal awaiting review", `${referenceNumber} is ready for independent review.`, "ConsolidationElimination", journalId);
    return snapshot;
  }

  static async listEliminations() {
    const events = await this.latestEvents(ELIMINATION_EVENT);
    const ids = [...events.keys()];
    if (!ids.length) return [];
    const journals = await prisma.journalEntry.findMany({
      where: { id: { in: ids }, isEliminationEntry: true },
      select: { id: true, status: true, totalAmount: true, currency: { select: { code: true } } },
    });
    const journalMap = new Map(journals.map((journal) => [journal.id, journal]));
    return [...events.entries()].map(([id, event]) => {
      const journal = journalMap.get(id);
      const actualStatus = journal?.status === "POSTED" ? "POSTED" : journal?.status === "VOID" ? "VOID" : event.status;
      return { ...event, status: actualStatus, journalStatus: journal?.status || "MISSING", totalAmount: amount(journal?.totalAmount), currencyCode: journal?.currency?.code || "" };
    }).sort((a, b) => b.transactionDate.localeCompare(a.transactionDate));
  }

  static async transitionElimination(journalEntryId: string, action: string, comment: string, user: any, userPermissions: any[] = []) {
    const workflow = (await this.listEliminations()).find((row) => row.journalEntryId === journalEntryId);
    if (!workflow) throw new Error("Elimination workflow not found.");
    const note = String(comment || "").trim().slice(0, 2000);
    if (!note && action !== "APPROVE") throw new Error("Add a comment for this review action.");
    if (workflow.status === "POSTED" || workflow.status === "REJECTED") throw new Error("This elimination workflow is already closed.");
    const current = { ...workflow, comments: [...(workflow.comments || [])] };
    if (action === "RETURN") {
      if (user.id === workflow.preparerId) throw new Error("The preparer cannot return their own elimination.");
      current.status = "RETURNED";
      current.reviewerId = user.id; current.reviewerName = actorName(user);
    } else if (action === "RESUBMIT") {
      if (user.id !== workflow.preparerId || workflow.status !== "RETURNED") throw new Error("Only the preparer can resubmit a returned elimination.");
      current.status = "AWAITING_REVIEW";
      current.reviewerId = null; current.reviewerName = null;
      current.approverId = null; current.approverName = null;
    } else if (action === "REVIEW") {
      if (user.id === workflow.preparerId) throw new Error("The preparer cannot review their own elimination.");
      if (!["AWAITING_REVIEW", "RETURNED"].includes(workflow.status)) throw new Error("This elimination is not awaiting reviewer action.");
      current.status = "AWAITING_APPROVAL";
      current.reviewerId = user.id; current.reviewerName = actorName(user);
    } else if (action === "APPROVE") {
      if (workflow.status !== "AWAITING_APPROVAL" || !workflow.reviewerId) throw new Error("A reviewer must complete their review before approval.");
      if (user.id === workflow.preparerId || user.id === workflow.reviewerId) throw new Error("The approver must be different from the preparer and reviewer.");
      const journal = await prisma.journalEntry.findUnique({ where: { id: journalEntryId }, select: { createdById: true, status: true } });
      if (!journal || journal.status !== "PENDING") throw new Error("The elimination journal is no longer pending.");
      await JournalEntryService.postJournalEntry(journalEntryId, user.id, { user, userPermissions });
      current.status = "POSTED";
      current.approverId = user.id; current.approverName = actorName(user);
    } else throw new Error("Unknown elimination workflow action.");
    if (note) current.comments.push({ author: actorName(user), text: note, createdAt: new Date().toISOString() });
    await this.saveEvent(ELIMINATION_EVENT, journalEntryId, `ELIMINATION_${action}`, current, user);
    if (action === "REVIEW") await this.notifyPermissionHolders("manage_ledger", "Elimination journal awaiting approval", `${workflow.referenceNumber} completed independent review and awaits approval.`, "ConsolidationElimination", journalEntryId);
    if (action === "RETURN" && workflow.preparerId) {
      const { dispatchProcurementNotification } = await import("./ProcurementNotificationService");
      await dispatchProcurementNotification({ userIds: [workflow.preparerId], title: "Elimination journal returned", message: `${workflow.referenceNumber} was returned: ${note}`, type: "ACCOUNTING_CONSOLIDATION", relatedEntity: "ConsolidationElimination", relatedEntityId: journalEntryId, data: { path: "/accounting/reports?tab=group-consolidation" } }).catch(() => undefined);
    }
    return current;
  }
}
