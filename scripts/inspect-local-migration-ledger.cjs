require('dotenv').config()
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()

;(async () => {
  const migrations = await prisma.$queryRawUnsafe(
    'SELECT migration_name, started_at, finished_at, rolled_back_at, applied_steps_count, LEFT(logs, 180) AS logs FROM _prisma_migrations ORDER BY started_at',
  )
  const foreignKeys = await prisma.$queryRawUnsafe(
    "SELECT TABLE_NAME, CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'portfolio_%' AND CONSTRAINT_TYPE = 'FOREIGN KEY' ORDER BY TABLE_NAME, CONSTRAINT_NAME",
  )
  console.log(JSON.stringify({ migrations, foreignKeys }, (_key, value) => typeof value === 'bigint' ? Number(value) : value, 2))
})()
  .finally(() => prisma.$disconnect())
  .catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
