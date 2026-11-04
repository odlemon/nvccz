require('dotenv').config()
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()

;(async () => {
  const rows = await prisma.auditLog.findMany({
    where: { action: { in: ['PORTFOLIO_ROLE_ASSIGNED', 'PORTFOLIO_ROLE_UNASSIGNED'] } },
    orderBy: { createdAt: 'desc' },
    take: 30,
    select: { action: true, entityId: true, userId: true, oldValues: true, newValues: true, createdAt: true },
  })
  const activeAssignments = await prisma.portfolioRoleAssignment.findMany({
    include: { subject: { select: { name: true } }, user: { select: { email: true } } },
  })
  console.log(JSON.stringify({ rows, activeAssignments }, null, 2))
})()
  .finally(() => prisma.$disconnect())
  .catch((error) => { console.error(error.message); process.exitCode = 1 })
