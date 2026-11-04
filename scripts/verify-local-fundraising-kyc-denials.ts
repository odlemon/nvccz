import crypto from "crypto";
import { prisma } from "../src/utils/database";

const hash = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const makeToken = () => crypto.randomBytes(32).toString("base64url");

async function createInvite(userId: string, investorId: string, expiresAt: Date, revokedAt?: Date) {
  const kycCase = await prisma.fundraisingKycCase.create({ data: { investorId, createdById: userId, ownerId: userId, status: "OPEN", detailsJson: { synthetic: true } } });
  const token = makeToken();
  await prisma.fundraisingKycInvitation.create({ data: { caseId: kycCase.id, tokenHash: hash(token), expiresAt, revokedAt } });
  return { token, caseId: kycCase.id };
}

async function main() {
  const user = await prisma.user.findFirst({ select: { id: true } });
  const investor = await prisma.investorOrganisation.findFirst({ select: { id: true } });
  if (!user || !investor) throw new Error("Synthetic local fixtures are required");
  const expired = await createInvite(user.id, investor.id, new Date(Date.now() - 1000));
  const revoked = await createInvite(user.id, investor.id, new Date(Date.now() + 3600000), new Date());
  const valid = await createInvite(user.id, investor.id, new Date(Date.now() + 3600000));
  const other = await createInvite(user.id, investor.id, new Date(Date.now() + 3600000));
  const expiredResponse = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/session", { headers: { Authorization: `Bearer ${expired.token}` } });
  const revokedResponse = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/session", { headers: { Authorization: `Bearer ${revoked.token}` } });
  const invalidResponse = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/session", { headers: { Authorization: "Bearer invalid-local-token" } });
  const form = new FormData(); form.append("category", "identity_document"); form.append("file", new Blob(["cross-case test"], { type: "application/pdf" }), "cross-case.pdf");
  const upload = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/session/documents", { method: "POST", headers: { Authorization: `Bearer ${valid.token}` }, body: form });
  const uploaded = await upload.json();
  const crossCase = await fetch(`http://127.0.0.1:3009/api/public/fundraising-kyc/session/documents/${uploaded.data?.id}`, { headers: { Authorization: `Bearer ${other.token}` } });
  console.log(JSON.stringify({ expired: expiredResponse.status, revoked: revokedResponse.status, invalid: invalidResponse.status, upload: upload.status, crossCase: crossCase.status }));
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
