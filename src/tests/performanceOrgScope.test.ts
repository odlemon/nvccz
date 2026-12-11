import express from "express";
import request from "supertest";

let mockActor: any;
const mockList = jest.fn();
const mockHier = jest.fn();
const mockProfile = jest.fn();
const mockSetReporting = jest.fn();
jest.mock("../middleware/authenticate", () => ({ authenticate: (req: any, _res: any, next: any) => { req.user = { id: "me" }; next(); } }));
jest.mock("../middleware/methodGuard", () => ({ methodGuard: () => (_req: any, _res: any, next: any) => next() }));
jest.mock("../services/PerformanceScope", () => ({
  perfActor: async () => mockActor,
  perfScopeOf: () => (mockActor?.org ? "organization" : mockActor?.scope),
  personInScope: async (a: any, id: string) => a.org || id === a.id || (a.peers || []).includes(id)
}));
jest.mock("../services/PerformanceOrgService", () => ({
  PerformanceOrgService: {
    listDepartments: (...a: any[]) => mockList(...a), hierarchy: (...a: any[]) => mockHier(...a), profile: (...a: any[]) => mockProfile(...a),
    setReporting: (...a: any[]) => mockSetReporting(...a), createDepartment: jest.fn(), updateDepartment: jest.fn()
  }
}));
import router from "../routes/performanceOrgRoutes";

const app = express(); app.use(express.json()); app.use("/org", router);
const depts = [{ id: "d1", name: "Finance" }, { id: "d2", name: "Sales" }];
beforeEach(() => { jest.clearAllMocks(); mockList.mockResolvedValue(depts); mockHier.mockResolvedValue({ total: 0, roots: [] }); });

describe("Performance org routes respect data scope (G1-24, G1-26)", () => {
  test("department head sees only their department", async () => {
    mockActor = { id: "me", org: false, isAdmin: false, scope: "department", departmentId: "d1", departmentName: "Finance" };
    const r = await request(app).get("/org/departments");
    expect(r.body.data.map((d: any) => d.id)).toEqual(["d1"]);
  });
  test("organisation scope sees every department", async () => {
    mockActor = { id: "me", org: true, isAdmin: false, scope: "organization" };
    const r = await request(app).get("/org/departments");
    expect(r.body.data).toHaveLength(2);
  });
  test("hierarchy is forced to the caller's department and refuses another", async () => {
    mockActor = { id: "me", org: false, isAdmin: false, scope: "department", departmentId: "d1", departmentName: "Finance" };
    await request(app).get("/org/hierarchy");
    expect(mockHier).toHaveBeenCalledWith({ departmentId: "d1" });
    const r = await request(app).get("/org/hierarchy?departmentId=d2");
    expect(r.status).toBe(403);
  });
  test("profile of someone outside scope is refused", async () => {
    mockActor = { id: "me", org: false, isAdmin: false, scope: "department", departmentId: "d1", departmentName: "Finance", peers: ["p1"] };
    expect((await request(app).get("/org/people/other")).status).toBe(403);
    mockProfile.mockResolvedValue({ id: "p1" });
    expect((await request(app).get("/org/people/p1")).status).toBe(200);
  });
  test("nobody changes their own reporting line; out-of-scope people are refused", async () => {
    mockActor = { id: "me", org: false, isAdmin: false, scope: "department", departmentId: "d1", departmentName: "Finance", peers: ["p1"] };
    expect((await request(app).put("/org/people/me/reporting").send({})).status).toBe(403);
    expect((await request(app).put("/org/people/zzz/reporting").send({})).status).toBe(403);
    mockSetReporting.mockResolvedValue({});
    expect((await request(app).put("/org/people/p1/reporting").send({})).status).toBe(200);
  });
});
