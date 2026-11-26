jest.mock("../../src/services/ProcurementRbacService", () => ({ ProcurementRbacService: {} }));
import { procurementRouteRequirement } from "../../src/middleware/procurementRbac";

const anyOf = (method: string, path: string) => {
  const r: any = procurementRouteRequirement(method, path);
  return r && r.any ? r.any : null;
};

describe("Procurement route requirements", () => {
  it("lets a requester read the budget lines their form checks against, but not change them", () => {
    expect(anyOf("GET", "/budgets")).toEqual(expect.arrayContaining(["procurement.requisitions.view", "procurement.plans.view"]));
    expect(anyOf("POST", "/budgets")).toEqual(expect.arrayContaining(["procurement.plans.manage"]));
    expect(anyOf("POST", "/budgets")).not.toContain("procurement.requisitions.view");
  });

  it("sends the finance hand-off through an invoice approver, not an invoice editor", () => {
    const need = anyOf("POST", "/invoices/abc123/finance-handoff");
    expect(need).toEqual(expect.arrayContaining(["procurement.invoices.approve", "procurement.invoices.manage"]));
    expect(need).not.toContain("procurement.invoices.view");
  });

  it("lets invoice managers and intake staff run, read and flag a match", () => {
    for (const verb of ["match", "read", "flag"]) {
      expect(anyOf("POST", `/invoices/abc123/${verb}`)).toEqual(expect.arrayContaining(["procurement.invoices.manage", "procurement.intake.manage"]));
    }
  });

  it("fails closed for a path it does not know", () => {
    expect(procurementRouteRequirement("GET", "/no-such-route")).toBeNull();
  });
});
