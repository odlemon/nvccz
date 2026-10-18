import crypto from "crypto";
import { prisma } from "../src/utils/database";

async function main() {
  const user = await prisma.user.findFirst({ select: { id: true } });
  const investor = await prisma.investorOrganisation.findFirst({ select: { id: true } });
  if (!user || !investor) throw new Error("Local synthetic fixtures are required");
  const token = crypto.randomBytes(32).toString("base64url");
  const kycCase = await prisma.fundraisingKycCase.create({
    data: {
      investorId: investor.id,
      createdById: user.id,
      ownerId: user.id,
      status: "OPEN",
      detailsJson: { synthetic: true, identity: { legalName: "Synthetic Browser Applicant" } },
    },
  });
  await prisma.fundraisingKycInvitation.create({
    data: {
      caseId: kycCase.id,
      tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  process.stdout.write(JSON.stringify({ caseId: kycCase.id, token }));
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; }).finally(() => prisma.$disconnect());
