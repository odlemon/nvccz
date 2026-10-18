import crypto from "crypto";
import { prisma } from "../src/utils/database";

const api = "http://127.0.0.1:3009/api/public/fundraising-kyc";
const tokenFor = (token: string) => ({ Authorization: `Bearer ${token}` });

async function createFixture() {
  const user = await prisma.user.findFirst({ select: { id: true } });
  const investor = await prisma.investorOrganisation.findFirst({ select: { id: true } });
  if (!user || !investor) throw new Error("Local synthetic fixtures are required");
  const token = crypto.randomBytes(32).toString("base64url");
  const row = await prisma.fundraisingKycCase.create({ data: { investorId: investor.id, createdById: user.id, ownerId: user.id, status: "OPEN", detailsJson: { synthetic: true } } });
  await prisma.fundraisingKycInvitation.create({ data: { caseId: row.id, tokenHash: crypto.createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 3600000) } });
  return { token, caseId: row.id };
}

async function upload(token: string, mime: string, name: string, content: string | Uint8Array) {
  const form = new FormData();
  form.append("category", "identity_document");
  form.append("file", new Blob([content], { type: mime }), name);
  return fetch(`${api}/session/documents`, { method: "POST", headers: tokenFor(token), body: form });
}

async function main() {
  const first = await createFixture();
  const second = await createFixture();
  const unsupported = await upload(first.token, "text/plain", "unsupported.txt", "synthetic");
  const oversized = await upload(first.token, "application/pdf", "oversized.pdf", new Uint8Array(15 * 1024 * 1024 + 1));
  const valid = await upload(first.token, "application/pdf", "valid.pdf", "synthetic pdf evidence");
  const documentId = (await valid.json()).data?.id;
  const crossCase = await fetch(`${api}/session/documents/${documentId}`, { headers: tokenFor(second.token) });
  console.log(JSON.stringify({ unsupportedMime: unsupported.status, oversized: oversized.status, valid: valid.status, crossCase: crossCase.status, firstCaseId: first.caseId, secondCaseId: second.caseId }));
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
