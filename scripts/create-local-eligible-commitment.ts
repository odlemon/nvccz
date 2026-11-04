/**
 * Create one idempotent local synthetic investor commitment for capital-call UAT.
 *
 * Safety:
 * - Requires LOCAL_SYNTHETIC_ONLY=1.
 * - Refuses non-loopback database hosts and non-development database names.
 * - Uses ClientService so normal validation and PENDING status rules apply.
 * - Never updates or promotes an existing commitment.
 */
import "dotenv/config";
import { URL } from "node:url";
import { prisma } from "../src/utils/database";
import { ClientService } from "../src/services/ClientService";

function required(name: string): string {
  const value = String(process.env[name] || "").trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function assertLocalDatabase(): void {
  if (process.env.LOCAL_SYNTHETIC_ONLY !== "1") {
    throw new Error("Refusing to run: set LOCAL_SYNTHETIC_ONLY=1 explicitly.");
  }

  const raw = required("DATABASE_URL");
  const parsed = new URL(raw);
  const host = parsed.hostname.toLowerCase();
  const database = parsed.pathname.replace(/^\//, "").toLowerCase();
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
  const developmentName = /(^|[_-])(dev|development|uat|test)([_-]|$)/.test(database);

  if (!loopback || !developmentName) {
    throw new Error("Refusing to run: DATABASE_URL is not a local development/UAT database.");
  }
}

async function main(): Promise<void> {
  assertLocalDatabase();

  const fundId = required("FUND_ID");
  const email = String(
    process.env.SYNTHETIC_EMAIL || "local-capital-call-investor@synthetic.uat"
  ).trim().toLowerCase();
  const legalName = String(
    process.env.SYNTHETIC_LEGAL_NAME || `Local Capital Call Investor ${new Date().toISOString().slice(0, 10)}`
  ).trim();
  const amount = Number(process.env.SYNTHETIC_AMOUNT || "100000");
  const effectiveDate = new Date(process.env.SYNTHETIC_EFFECTIVE_DATE || new Date().toISOString());

  if (!Number.isFinite(amount) || amount <= 0) throw new Error("SYNTHETIC_AMOUNT must be positive");
  if (Number.isNaN(effectiveDate.getTime())) throw new Error("SYNTHETIC_EFFECTIVE_DATE is invalid");

  const existing = await prisma.client.findUnique({
    where: { email },
    select: { id: true, investorId: true, legalName: true },
  });
  if (existing) {
    console.log(JSON.stringify({ action: "skipped", reason: "synthetic email already exists", clientId: existing.id }));
    return;
  }

  const result = await ClientService.createClient({
    type: "institutional",
    legalName,
    email,
    country: "Zimbabwe",
    status: "ACTIVE",
    fundId,
    amount,
    currency: process.env.SYNTHETIC_CURRENCY || "USD",
    effectiveDate,
    notes: "LOCAL SYNTHETIC UAT ONLY — capital-call eligibility test",
  });

  console.log(JSON.stringify({
    action: "created",
    clientId: result?.id,
    investorId: result?.investorId,
    commitmentId: result?.investmentCommitments?.[0]?.id,
    status: result?.investmentCommitments?.[0]?.status,
  }));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
