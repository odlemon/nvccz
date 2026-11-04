require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

(async () => {
  const result = await prisma.eventGuest.updateMany({
    where: { invitationToken: process.env.LOCAL_EVENT_TEST_INVITATION_TOKEN },
    data: { openedAt: null, lastOpenedAt: null, openCount: 0 },
  });
  console.log(`reset=${result.count}`);
  await prisma.$disconnect();
})().catch(async (error) => {
  console.error(error.message);
  await prisma.$disconnect();
  process.exit(1);
});
