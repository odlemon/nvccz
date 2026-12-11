// @ts-nocheck
jest.mock("../utils/database", () => ({ prisma: { kPI: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn() }, auditLog: {} } }));
jest.mock("../services/AuditService", () => ({ __esModule: true, default: { log: jest.fn() } }));
jest.mock("../services/PerformanceKpiScope", () => ({
  loadKpiCtx: jest.fn(async (_u, o) => ({ visibleIds: new Set(o.kpiRows.map((k) => k.id)), pillars: [] })),
  metaOf: (k) => k?.performanceMetadata || {}, perfCan: () => true, peopleByIds: jest.fn(async () => new Map()), allowedActions: jest.fn(), kpiGovernable: jest.fn(), approverRule: jest.fn(), perfActor: jest.fn()
}));

import { prisma } from "../utils/database";
import { attainmentThresholds, configErrors, nextCopyCode, normaliseConfig, thresholdValues } from "../services/performanceKpiConfigRules";
import { PerformanceKpiConfigService, assertKpiAssignable } from "../services/PerformanceKpiConfigService";
import { PerformanceKpiRegistryService } from "../services/PerformanceKpiRegistryService";

const body = (over = {}) => ({ code: "AB", name: "n", pillarId: "p", description: "d", direction: "higher", targetValue: 95, warningValue: 85, criticalValue: 75, performanceMetadata: { linkedObjectiveId: "g" }, ...over });

describe("KPI configuration rules", () => {
  it("reports every missing field at once", () => {
    const fields = configErrors({ performanceMetadata: { calculationMethod: "Custom formula" } }).map((e) => e.field);
    expect(fields).toEqual(expect.arrayContaining(["code", "name", "pillarId", "linkedObjectiveId", "description", "targetValue", "warningValue", "criticalValue", "formula"]));
  });
  it("checks threshold order by direction", () => {
    expect(configErrors(body())).toEqual([]);
    expect(configErrors(body({ warningValue: 99 })).map((e) => e.field)).toContain("warningValue");
    expect(configErrors(body({ direction: "lower" })).length).toBeGreaterThan(0);
    expect(configErrors(body({ direction: "lower", targetValue: 5, warningValue: 7, criticalValue: 10 }))).toEqual([]);
    expect(configErrors(body({ direction: "band", targetValue: 100, warningValue: 5, criticalValue: 10 }))).toEqual([]);
  });
  it("converts thresholds to attainment percentages and back", () => {
    expect(attainmentThresholds("lower", 5, 8, 10)).toEqual({ amber: 62.5, red: 50 });
    const saved = normaliseConfig(body());
    expect(thresholdValues({ targetValue: 95, amberThreshold: saved.amberThreshold, redThreshold: saved.redThreshold, performanceMetadata: saved.performanceMetadata })).toEqual({ warning: 85, critical: 75 });
    // another screen changed the stored columns: they win over the typed values
    expect(thresholdValues({ targetValue: 100, amberThreshold: 90, redThreshold: 70, performanceMetadata: { warningValue: 85, criticalValue: 75 } })).toEqual({ warning: 90, critical: 70 });
  });
  it("treats an unchanged save of an approved KPI as not material", () => {
    const cur = { targetValue: "95", amberThreshold: "89.4737", performanceMetadata: { formula: "a", rounding: 1 } };
    expect(PerformanceKpiRegistryService.isMaterialChange(cur, { targetValue: 95, amberThreshold: 89.4737, performanceMetadata: { rounding: 1, formula: "a", evidenceType: "x" } })).toBe(false);
    expect(PerformanceKpiRegistryService.isMaterialChange(cur, { targetValue: 96 })).toBe(true);
    expect(PerformanceKpiRegistryService.isMaterialChange(cur, { performanceMetadata: { formula: "b", rounding: 1 } })).toBe(true);
  });
});

describe("duplicate and deactivate", () => {
  it("finds a free copy code", () => {
    expect(nextCopyCode("ABC", new Set())).toBe("ABC-COPY");
    expect(nextCopyCode("ABC", new Set(["ABC-COPY", "ABC-COPY-2"]))).toBe("ABC-COPY-3");
    expect(nextCopyCode("X".repeat(80), new Set()).length).toBe(80);
  });
  it("creates one draft for a double click", async () => {
    prisma.kPI.findUnique.mockResolvedValue({ id: "k1", name: "Rev", code: "REV", approvalStatus: "approved", isActive: true });
    prisma.kPI.findFirst.mockResolvedValue(null);
    prisma.kPI.findMany.mockResolvedValue([]);
    prisma.kPI.create.mockImplementation(async ({ data }) => ({ id: "k2", ...data }));
    const [a, b] = await Promise.all([PerformanceKpiConfigService.duplicate({ id: "u" }, "k1"), PerformanceKpiConfigService.duplicate({ id: "u" }, "k1")]);
    expect(a).toEqual({ id: "k2", code: "REV-COPY" });
    expect(b).toEqual(a);
    expect(prisma.kPI.create).toHaveBeenCalledTimes(1);
    expect(prisma.kPI.create.mock.calls[0][0].data).toMatchObject({ approvalStatus: "draft", isActive: false });
  });
  it("refuses a new assignment of a deactivated KPI", async () => {
    prisma.kPI.findUnique.mockResolvedValue({ name: "Rev", performanceMetadata: { deactivated: true } });
    await expect(assertKpiAssignable("k1")).rejects.toThrow("deactivated");
    prisma.kPI.findUnique.mockResolvedValue({ name: "Rev", performanceMetadata: {} });
    await expect(assertKpiAssignable("k1")).resolves.toBeUndefined();
  });
});
