// Document Vault: content whitelist, upload checks by content, print blocks and who may see a vault document.
import { sanitizeHtml, checkUpload, toBlocks, templateHtml, documentPdf, MAX_UPLOAD_BYTES } from "../services/PerformanceVaultContent";
import { documentVisible, documentWritable } from "../services/PerformanceScope";

describe("vault authored content", () => {
  it("drops scripts, attributes and unknown tags", () => {
    const out = sanitizeHtml('<h2 onclick="x()">T</h2><script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:1">link</a><p style="a">ok</p> 1 < 2');
    expect(out).toBe("<h2>T</h2>link<p>ok</p> 1 &lt; 2");
  });
  it("turns content into headings, list items and tables for print", () => {
    expect(toBlocks("<h1>A</h1><ul><li>one</li></ul><table><tr><th>K</th></tr><tr><td>v &amp; w</td></tr></table>")).toEqual([
      { kind: "h1", text: "A" }, { kind: "li", text: "one" }, { kind: "table", rows: [["K"], ["v & w"]] }
    ]);
  });
  it("prefills templates and escapes the title", async () => {
    const html = templateHtml("contract", { title: "<b>x</b>", owner: "O", department: "D", date: "2026-01-01", companyGoals: [["Grow", "Financial"]] });
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).toContain("Grow");
    const pdf = await documentPdf({ title: "T", meta: [["Version", "v1"]], html, footer: "CONTROLLED COPY" });
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  });
});

describe("vault uploads", () => {
  const f = (originalname: string, buffer: Buffer) => ({ originalname, buffer, mimetype: "application/pdf" });
  it("checks the file's own bytes, type, size and name", () => {
    expect(checkUpload(f("a.pdf", Buffer.from("%PDF-1.4"))).error).toBeNull();
    expect(checkUpload(f("a.pdf", Buffer.from("hello"))).error).toMatch(/not a PDF/);
    expect(checkUpload(f("a.exe", Buffer.from("MZ"))).error).toMatch(/Allowed file types/);
    expect(checkUpload(f("a.txt", Buffer.alloc(0))).error).toMatch(/not empty/);
    expect(checkUpload(f("a.txt", Buffer.alloc(MAX_UPLOAD_BYTES + 1, 97))).error).toMatch(/15 MB/);
    expect(checkUpload(f("..\\..\\a.txt", Buffer.from("x"))).name).toBe("a.txt");
  });
});

describe("vault access", () => {
  const self: any = { id: "me", scope: "self", org: false, isAdmin: false, departmentId: "d1" };
  const org: any = { ...self, id: "org", scope: "organization", org: true };
  it("limits a self-scope reader to their own and approved all-staff documents", () => {
    expect(documentVisible(self, { ownerId: "x", audience: "All staff", status: "draft" })).toBe(false);
    expect(documentVisible(self, { ownerId: "x", audience: "All staff", status: "approved" })).toBe(true);
    expect(documentVisible(self, { ownerId: "me", audience: "Board", status: "draft" })).toBe(true);
    expect(documentWritable(self, { ownerId: "x", audience: "All staff" })).toBe(false);
  });
  it("keeps owner-only documents from organisation roles", () => {
    expect(documentVisible(org, { ownerId: "x", audience: "Owner only" })).toBe(false);
    expect(documentVisible(org, { ownerId: "x", audience: "Board" })).toBe(true);
  });
});
