import crypto from "crypto";
import { prisma } from "../src/utils/database";

const baseUrl = "http://127.0.0.1:3009/api/public/fundraising-kyc";

async function createInvitation() {
  const user = await prisma.user.findFirst({ select: { id: true } });
  const investor = await prisma.investorOrganisation.findFirst({ select: { id: true } });
  if (!user || !investor) throw new Error("Local synthetic fixtures are required");
  const token = crypto.randomBytes(32).toString("base64url");
  const kycCase = await prisma.fundraisingKycCase.create({
    data: { investorId: investor.id, createdById: user.id, ownerId: user.id, status: "OPEN", detailsJson: { synthetic: true } },
    select: { id: true },
  });
  await prisma.fundraisingKycInvitation.create({
    data: { caseId: kycCase.id, tokenHash: crypto.createHash("sha256").update(token).digest("hex"), expiresAt: new Date(Date.now() + 60 * 60 * 1000) },
  });
  return { caseId: kycCase.id, token };
}

async function request(token: string, path: string, init: RequestInit = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "X-Client-Application": "fundraising-kyc", ...(init.headers || {}) },
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function main() {
  const first = await createInvitation();
  const second = await createInvitation();
  const firstSession = await request(first.token, "/session/liveness", { method: "POST", body: "{}" });
  const firstId = firstSession.body?.data?.id;
  if (!firstId) throw new Error(`Unable to create first liveness session (${firstSession.status})`);
  await prisma.fundraisingKycLivenessSession.update({ where: { id: firstId }, data: { expiresAt: new Date(Date.now() - 1000) } });
  const expired = await request(first.token, `/session/liveness/${firstId}/complete`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ evidenceRef: "local://expired", challengeResponse: firstSession.body.data.challenge }),
  });
  const secondSession = await request(second.token, "/session/liveness", { method: "POST", body: "{}" });
  const crossCase = await request(first.token, `/session/liveness/${secondSession.body?.data?.id}/complete`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ evidenceRef: "local://cross-case", challengeResponse: secondSession.body?.data?.challenge }),
  });
  console.log(JSON.stringify({ expired: expired.status, crossCase: crossCase.status }));
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
