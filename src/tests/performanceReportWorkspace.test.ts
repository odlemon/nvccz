// Performance Reports: schedule arithmetic, reader scope, document rendering and the once-per-period schedule run.
import { prisma } from "../utils/database";
import { PerformanceReportService } from "../services/PerformanceReportService";
import { ReportWorkspace, advance, classificationOf, formatsOf, readerOf, scopeOf } from "../services/PerformanceReportWorkspace";
import { resolvePeriod, human } from "../services/PerformancePackBuilder";
import { REPORT_FILE_FORMATS, renderFile, renderHtml } from "../services/PerformanceReportDocument";

const model = {
  title: "Quarterly pack", reference: "RPT-001", category: "Executive", classification: "Confidential", version: "v1",
  period: "Q4 FY2026", audience: "Board", scope: "Organisation", preparedBy: "Tester", generatedAt: new Date("2026-12-10T10:00:00Z"),
  sections: [
    { title: "KPI performance", text: "Narrative", kpis: [["Score", "70%"], ["Missing", null]], chart: { title: "By department", xLabel: "Department", yLabel: "Score", items: [["Finance", 66.2]] }, table: { columns: ["KPI", "Actual"], rows: [["Revenue", 12], ["Margin", NaN]] } },
    { title: "Risks", pageBreak: true, table: { columns: ["Risk"], rows: [] } },
  ],
};

describe("report schedule dates", () => {
  const prev = new Date("2026-01-15T08:00:00Z");
  it("moves whole intervals past now and keeps the time of day", () => {
    expect(advance("weekly", prev, prev).toISOString()).toBe("2026-01-22T08:00:00.000Z");
    expect(advance("monthly", prev, new Date("2026-03-20T00:00:00Z")).toISOString()).toBe("2026-04-15T08:00:00.000Z");
    expect(advance("quarterly", prev, prev).toISOString()).toBe("2026-04-15T08:00:00.000Z");
  });
  it("resolves reporting periods", () => {
    const now = new Date("2026-02-10T00:00:00Z");
    expect(resolvePeriod("previous_quarter", now)).toEqual({ label: "Q4 FY2025", from: "2025-10-01", to: "2025-12-31" });
    expect(resolvePeriod("current_quarter", now).to).toBe("2026-03-31");
    expect(resolvePeriod("all", now).from).toBeUndefined();
  });
});

describe("report definitions", () => {
  it("derives formats, scope and classification", () => {
    expect(formatsOf({ format: "CSV" })).toEqual(["CSV", "PDF"]);
    expect(formatsOf({ filters: { formats: ["PPTX"] } })).toEqual(["PPTX"]);
    expect(scopeOf({ filters: { department: "Finance" } })).toEqual(["Finance"]);
    expect(scopeOf({ filters: {} })).toBeNull();
    expect(classificationOf("Compliance")).toBe("Restricted");
    expect(human("IN_PROGRESS")).toBe("In progress");
  });
  it("refuses a reader with no analytics access", () => {
    expect(readerOf(null, null)).toBe(false);
    expect(readerOf({ id: "x", role: { name: "employee" }, permissions: [] }, null)).toBe(false);
  });
});

describe("report documents", () => {
  it("renders every listed format", async () => {
    for (const format of REPORT_FILE_FORMATS) {
      const buf = await renderFile(format, model);
      expect(buf.length).toBeGreaterThan(100);
      if (format === "PDF") expect(buf.subarray(0, 4).toString()).toBe("%PDF");
      if (format === "XLSX" || format === "PPTX") expect(buf.subarray(0, 2).toString()).toBe("PK");
      if (format === "CSV") {
        expect(buf.toString()).toContain("Revenue");
        expect(buf.toString()).not.toMatch(/NaN|undefined/);
      }
    }
  }, 60000);
  it("never prints NaN or undefined and explains empty tables", () => {
    const html = renderHtml(model).replace(/data:image[^"]+/g, "");
    expect(html).not.toMatch(/NaN|undefined/);
    expect(html).toContain("No records match");
  });
});

describe("due schedules", () => {
  const schedule = { id: "s1", definitionId: "d1", frequency: "weekly", nextRunAt: new Date("2026-12-01T08:00:00Z"), recipientIds: ["u1"] };
  const arrange = (claimed: boolean) => {
    // the shared test setup mocks Prisma without this model
    const update = jest.fn().mockResolvedValue({});
    (prisma as any).performanceReportSchedule = { findMany: jest.fn().mockResolvedValue([schedule]), update };
    jest.spyOn(ReportWorkspace, "claim").mockResolvedValue(claimed);
    jest.spyOn(ReportWorkspace, "scheduleMeta").mockResolvedValue(new Map([["s1", { publicationControl: "approval" }]]));
    const generate = jest.spyOn(PerformanceReportService, "generate").mockResolvedValue({ status: "pending_publication" } as any);
    return { update, generate };
  };
  const now = new Date("2026-12-02T00:00:00Z");
  it("generates a claimed period once, honouring approval", async () => {
    const { update, generate } = arrange(true);
    expect(await PerformanceReportService.runDue(now)).toEqual({ due: 1, ran: 1, failed: 0, skipped: 0 });
    expect(generate).toHaveBeenCalledWith("d1", null, "schedule", expect.objectContaining({ approval: true, recipients: ["u1"] }));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ nextRunAt: new Date("2026-12-08T08:00:00Z") }) }));
  });
  it("sends nothing for a period already claimed", async () => {
    const { generate } = arrange(false);
    expect(await PerformanceReportService.runDue(now)).toEqual({ due: 1, ran: 0, failed: 0, skipped: 1 });
    expect(generate).not.toHaveBeenCalled();
  });
});
