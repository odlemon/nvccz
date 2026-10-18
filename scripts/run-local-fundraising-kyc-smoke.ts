import crypto from "crypto";
import fs from "fs";
import { prisma } from "../src/utils/database";

async function main() {
  const user = await prisma.user.findFirst({ select: { id: true } });
  const investor = await prisma.investorOrganisation.findFirst({ select: { id: true } });
  if (!user || !investor) throw new Error("Local synthetic staff/investor fixtures are required");

  const kycCase = await prisma.fundraisingKycCase.create({
    data: {
      investorId: investor.id,
      createdById: user.id,
      ownerId: user.id,
      status: "OPEN",
      detailsJson: { synthetic: true, identity: { legalName: "Synthetic KYC Applicant" } },
    },
  });
  const token = crypto.randomBytes(32).toString("base64url");
  await prisma.fundraisingKycInvitation.create({
    data: {
      caseId: kycCase.id,
      tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });

  const headers = { Authorization: `Bearer ${token}` };
  const session = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/session", { headers });
  const draft = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/session", {
    method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ details: { synthetic: true, identity: { legalName: "Synthetic KYC Applicant", email: "synthetic@example.invalid" } } }),
  });
  const form = new FormData();
  form.append("category", "identity_document");
  form.append("file", new Blob(["synthetic local KYC evidence"], { type: "application/pdf" }), "synthetic-identity.pdf");
  const upload = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/session/documents", { method: "POST", headers, body: form });
  const submit = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/submit", {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ details: { synthetic: true, identity: { legalName: "Synthetic KYC Applicant" }, declarations: { informationAccurate: true } } }),
  });
  const denied = await fetch("http://127.0.0.1:3009/api/public/fundraising-kyc/session", { headers: { Authorization: "Bearer invalid-local-token" } });
  const stored = await prisma.fundraisingKycCase.findUnique({ where: { id: kycCase.id }, select: { status: true } });
  console.log(JSON.stringify({ session: session.status, draft: draft.status, upload: upload.status, submit: submit.status, invalidToken: denied.status, storedStatus: stored?.status }));
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
