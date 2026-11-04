require('dotenv').config()
const jwt = require('jsonwebtoken')
const { prisma } = require('../dist/utils/database')
const API = process.env.PORTFOLIO_RBAC_TEST_API || 'http://127.0.0.1:3019/api'
const tokenFor = u => jwt.sign({ userId: u.id, tokenVersion: u.tokenVersion || 0 }, process.env.JWT_SECRET, { expiresIn: '15m' })
const request = async (path, token, init = {}) => { const r = await fetch(`${API}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) } }); return { status: r.status, body: await r.json().catch(() => ({})) } }
const assert = (ok, message) => { if (!ok) throw new Error(message) }
(async () => {
  let subjectId
  try {
    const admin = await prisma.user.findFirst({ where: { role: { name: 'admin' } }, include: { role: true } })
    const subject = await prisma.user.findFirst({ where: { role: { name: { not: 'admin' } } }, include: { role: true } })
    assert(admin && subject, 'An admin and non-admin local test user are required')
    const adminToken = tokenFor(admin), subjectToken = tokenFor(subject)
    const catalog = await request('/roles/rbac/portfolio/catalog', adminToken)
    assert(catalog.status === 200, `catalog returned ${catalog.status}`)
    const permissions = Object.fromEntries(catalog.body.data.resources.flatMap(r => r.permissions.map(k => [k, k === 'portfolio.dashboard.view'])))
    const created = await request('/roles/rbac/portfolio/roles', adminToken, { method: 'POST', body: JSON.stringify({ name: `__RBAC_REGRESSION__${Date.now()}`, permissions }) })
    assert(created.status === 201 && created.body.data?.id, `role create returned ${created.status}`); subjectId = created.body.data.id
    const roles = await request('/roles/rbac/portfolio/roles', adminToken), role = roles.body.data.find(r => r.id === subjectId)
    const activated = await request(`/roles/rbac/portfolio/roles/${subjectId}/activate`, adminToken, { method: 'POST', body: JSON.stringify({ expectedRevision: role.revision }) })
    assert(activated.status === 200, `activation returned ${activated.status}`)
    const assigned = await request(`/roles/rbac/portfolio/assignments/${subject.id}`, adminToken, { method: 'PUT', body: JSON.stringify({ subjectId }) }); assert(assigned.status === 200, `assignment returned ${assigned.status}`)
    const effective = await request('/roles/rbac/portfolio/effective', subjectToken)
    assert(effective.status === 200 && effective.body.data.source === 'configured', 'configured policy did not resolve')
    assert(effective.body.data.permissions['portfolio.dashboard.view'] === true, 'allow missing'); assert(effective.body.data.permissions['portfolio.funds.view'] === false, 'deny missing')
    const deniedRoute = await request('/funds', subjectToken)
    assert(deniedRoute.status === 403 && deniedRoute.body.code === 'PORTFOLIO_PERMISSION_DENIED', `fund route denial returned ${deniedRoute.status}`)
    const current = (await request('/roles/rbac/portfolio/roles', adminToken)).body.data.find(r => r.id === subjectId)
    const disabled = await request(`/roles/rbac/portfolio/roles/${subjectId}/disable`, adminToken, { method: 'POST', body: JSON.stringify({ expectedRevision: current.revision }) })
    assert(disabled.status === 200, `disable returned ${disabled.status}`)
    const legacy = await request('/roles/rbac/portfolio/effective', subjectToken)
    assert(legacy.status === 200 && legacy.body.data.source === 'legacy', 'disabled policy did not return to legacy fallback')
    const restored = await request(`/roles/rbac/portfolio/roles/${subjectId}/restore`, adminToken, { method: 'POST', body: JSON.stringify({ expectedRevision: current.revision + 1 }) })
    assert(restored.status === 200, `restore returned ${restored.status}`)
    const restoredAccess = await request('/roles/rbac/portfolio/effective', subjectToken)
    assert(restoredAccess.status === 200 && restoredAccess.body.data.source === 'configured', 'restored policy did not become active')
    console.log(JSON.stringify({ ok: true, checks: ['catalog', 'create', 'activate', 'assign', 'effective', 'explicit-deny', 'route-403', 'disable-legacy-fallback', 'restore'] }))
  } finally { if (subjectId) { await prisma.portfolioRoleAssignment.deleteMany({ where: { subjectId } }); await prisma.portfolioPolicyVersion.deleteMany({ where: { subjectId } }); await prisma.portfolioAccessRole.delete({ where: { id: subjectId } }).catch(() => undefined) } await prisma.$disconnect() }
})().catch(e => { console.error(e.message); process.exitCode = 1 })
