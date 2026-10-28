require('dotenv').config()
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()

const constraints = [
  ['portfolio_access_roles_global_role_id_fkey', 'ALTER TABLE `portfolio_access_roles` ADD CONSTRAINT `portfolio_access_roles_global_role_id_fkey` FOREIGN KEY (`global_role_id`) REFERENCES `roles`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION'],
  ['portfolio_access_roles_active_version_id_fkey', 'ALTER TABLE `portfolio_access_roles` ADD CONSTRAINT `portfolio_access_roles_active_version_id_fkey` FOREIGN KEY (`active_version_id`) REFERENCES `portfolio_policy_versions`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION'],
  ['portfolio_access_roles_draft_version_id_fkey', 'ALTER TABLE `portfolio_access_roles` ADD CONSTRAINT `portfolio_access_roles_draft_version_id_fkey` FOREIGN KEY (`draft_version_id`) REFERENCES `portfolio_policy_versions`(`id`) ON DELETE SET NULL ON UPDATE NO ACTION'],
  ['portfolio_policy_versions_subject_id_fkey', 'ALTER TABLE `portfolio_policy_versions` ADD CONSTRAINT `portfolio_policy_versions_subject_id_fkey` FOREIGN KEY (`subject_id`) REFERENCES `portfolio_access_roles`(`id`) ON DELETE NO ACTION ON UPDATE NO ACTION'],
  ['portfolio_role_assignments_user_id_fkey', 'ALTER TABLE `portfolio_role_assignments` ADD CONSTRAINT `portfolio_role_assignments_user_id_fkey` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE'],
  ['portfolio_role_assignments_subject_id_fkey', 'ALTER TABLE `portfolio_role_assignments` ADD CONSTRAINT `portfolio_role_assignments_subject_id_fkey` FOREIGN KEY (`subject_id`) REFERENCES `portfolio_access_roles`(`id`) ON DELETE CASCADE ON UPDATE CASCADE'],
]

;(async () => {
  const orphanChecks = [
    ['global role', 'SELECT COUNT(*) AS count FROM portfolio_access_roles r LEFT JOIN roles p ON p.id=r.global_role_id WHERE r.global_role_id IS NOT NULL AND p.id IS NULL'],
    ['active version', 'SELECT COUNT(*) AS count FROM portfolio_access_roles r LEFT JOIN portfolio_policy_versions v ON v.id=r.active_version_id WHERE r.active_version_id IS NOT NULL AND v.id IS NULL'],
    ['draft version', 'SELECT COUNT(*) AS count FROM portfolio_access_roles r LEFT JOIN portfolio_policy_versions v ON v.id=r.draft_version_id WHERE r.draft_version_id IS NOT NULL AND v.id IS NULL'],
    ['policy subject', 'SELECT COUNT(*) AS count FROM portfolio_policy_versions v LEFT JOIN portfolio_access_roles r ON r.id=v.subject_id WHERE r.id IS NULL'],
    ['assignment user', 'SELECT COUNT(*) AS count FROM portfolio_role_assignments a LEFT JOIN users u ON u.id=a.user_id WHERE u.id IS NULL'],
    ['assignment subject', 'SELECT COUNT(*) AS count FROM portfolio_role_assignments a LEFT JOIN portfolio_access_roles r ON r.id=a.subject_id WHERE r.id IS NULL'],
  ]
  for (const [label, sql] of orphanChecks) {
    const [row] = await prisma.$queryRawUnsafe(sql)
    if (Number(row.count) !== 0) throw new Error(`Cannot add ${label} foreign key: ${row.count} orphan rows`)
  }

  await prisma.$executeRawUnsafe('ALTER TABLE `portfolio_access_roles` MODIFY `description` VARCHAR(191) NULL, MODIFY `status` VARCHAR(191) NOT NULL DEFAULT \'enabled\'')
  await prisma.$executeRawUnsafe('ALTER TABLE `portfolio_policy_versions` MODIFY `catalogue_version` VARCHAR(191) NOT NULL, MODIFY `state` VARCHAR(191) NOT NULL DEFAULT \'draft\'')

  const existing = await prisma.$queryRawUnsafe("SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND CONSTRAINT_TYPE='FOREIGN KEY' AND TABLE_NAME IN ('portfolio_access_roles','portfolio_policy_versions','portfolio_role_assignments')")
  const names = new Set(existing.map((row) => row.CONSTRAINT_NAME))
  const added = []
  for (const [name, sql] of constraints) {
    if (names.has(name)) continue
    await prisma.$executeRawUnsafe(sql)
    added.push(name)
  }
  console.log(JSON.stringify({ ok: true, added }))
})()
  .finally(() => prisma.$disconnect())
  .catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
