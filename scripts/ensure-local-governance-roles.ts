import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

function assertLocalOnly() {
  const rawUrl = process.env.DATABASE_URL || "";
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase();
  const localHost = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (!localHost || process.env.NODE_ENV === "production" || process.env.LOCAL_SYNTHETIC_ONLY !== "1") {
    throw new Error("Refusing to create governance roles outside an explicitly local synthetic environment.");
  }
}

async function main() {
  assertLocalOnly();

  const roles = [
    {
      name: "Finance Owner",
      description: "Local synthetic owner role for authorized finance planning input and review.",
    },
    {
      name: "DevOps Recovery Owner",
      description: "Local synthetic owner role for backup, retention, RPO/RTO, and restore evidence governance.",
    },
  ];

  for (const role of roles) {
    const result = await prisma.role.upsert({
      where: { name: role.name },
      update: { description: role.description },
      create: {
        ...role,
        permissions: {},
        portfolioSettingsPermissions: {},
      },
      select: { id: true, name: true, description: true },
    });
    console.log(`${result.name}: ${result.id}`);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
