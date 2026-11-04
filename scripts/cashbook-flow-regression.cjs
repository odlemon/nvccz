// Local-only HTTP regression. Keeps audit history and voids/archives its own fixtures.
require('dotenv').config();
const assert = require('node:assert/strict');
const { PrismaClient } = require('@prisma/client');
const db = new URL(process.env.DATABASE_URL);
assert(['127.0.0.1', 'localhost', '::1'].includes(db.hostname), 'This regression only runs on a local database.');
const API = process.env.CASHBOOK_TEST_API || 'http://127.0.0.1:3019/api';
assert(['127.0.0.1', 'localhost'].includes(new URL(API).hostname), 'Local API required.');
const p = new PrismaClient();
const tag = `CASHFLOW-UAT-${Date.now()}`;
const banks = [], people = {}, invoices = [], checks = [];
let token;
async function call(method, route, body) {
  const r = await fetch(API + route, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const j = await r.json();
  return { status: r.status, data: j.data === undefined ? j : j.data, body: j };
}
function check(name, valid, detail = '') { assert(valid, `${name}: ${detail}`); checks.push(name); console.log('PASS ' + name); }
async function ok(method, route, body) { const r = await call(method, route, body); assert(r.status < 300 && r.body.success !== false, `${route}: ${r.status} ${r.body.message} ${JSON.stringify(r.body.error || '')}`); return r.data; }
async function denied(name, route, body) { const r = await call('POST', route, body); check(name, r.status === 400, JSON.stringify(r.body)); }
const entryOf = (r) => r.transaction || r;
async function balanced(id) {
  const e = await p.cashbookEntry.findUnique({ where: { id }, include: { journalEntry: { include: { journalEntryLines: true } } } });
  check(`${e.reference} posted with balanced journal`, e.status === 'POSTED' && e.journalEntry?.status === 'POSTED' && Math.abs(e.journalEntry.journalEntryLines.reduce((s, l) => s + Number(l.debitAmount) - Number(l.creditAmount), 0)) < 0.005);
  return e;
}
(async () => {
  try {
    const login = await ok('POST', '/auth/login', { email: process.env.CASHBOOK_TEST_EMAIL || 'perf.sysadmin@nts.local', password: process.env.CASHBOOK_TEST_PASSWORD || 'admin123' });
    token = login.token;
    assert(token, 'No login token');
    const userId = login.user.id;
    const currencies = await ok('GET', '/accounting/currencies');
    const currency = currencies.find((c) => c.code === 'USD'); assert(currency);
    const coa = await ok('GET', '/accounting/chart-of-accounts');
    const account = (no) => { const a = coa.find((a) => a.accountNo === no); assert(a, `Missing GL ${no}`); return a.id; };
    for (const n of ['A', 'B']) banks.push(await ok('POST', '/cashbook/banks', { name: `${tag} ${n}`, accountNumber: `${tag}-${n}`, currencyId: currency.id }));
    people.customer = await p.customer.create({ data: { name: `${tag} Customer` } });
    people.vendor = await p.vendor.create({ data: { name: `${tag} Vendor` } });
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Harare', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const base = { bankId: banks[0].id, transactionDate: date, description: tag, amount: 1, reference: tag, vatCode: 'EXEMPT' };
    await denied('Vendor is rejected on standard receipts', '/cashbook/receipts', { ...base, counterpartyType: 'SUPPLIER', vendorId: people.vendor.id });
    await denied('Customer is rejected on standard payments', '/cashbook/payments', { ...base, counterpartyType: 'CUSTOMER', customerId: people.customer.id });
    await denied('Unknown counterparty type is rejected', '/cashbook/receipts', { ...base, counterpartyType: 'OTHER' });
    await denied('Typed text cannot become a customer ID', '/cashbook/receipts', { ...base, counterpartyType: 'CUSTOMER', customerId: 'Not a customer record' });
    await denied('Mixed counterparty IDs are rejected', '/cashbook/receipts', { ...base, counterpartyType: 'CUSTOMER', customerId: people.customer.id, vendorId: people.vendor.id });
    for (const amount of [-1, 0, '1not-a-number', 'Infinity']) await denied(`Invalid amount ${amount} rejected`, '/cashbook/receipts', { ...base, amount, counterpartyType: 'GL', glAccountId: account('4110') });
    await denied('Invalid date rejected', '/cashbook/receipts', { ...base, transactionDate: 'not-a-date', counterpartyType: 'GL', glAccountId: account('4110') });
    await denied('Future date rejected', '/cashbook/receipts', { ...base, transactionDate: '2099-01-01', counterpartyType: 'GL', glAccountId: account('4110') });
    await denied('Bank GL must use Transfer', '/cashbook/receipts', { ...base, counterpartyType: 'GL', glAccountId: banks[1].glAccountId });
    await p.customer.update({ where: { id: people.customer.id }, data: { isActive: false } });
    await denied('Inactive customer rejected', '/cashbook/receipts', { ...base, counterpartyType: 'CUSTOMER', customerId: people.customer.id });
    await p.customer.update({ where: { id: people.customer.id }, data: { isActive: true } });
    await p.bank.update({ where: { id: banks[0].id }, data: { isActive: false } });
    await denied('Inactive bank rejected', '/cashbook/receipts', { ...base, counterpartyType: 'GL', glAccountId: account('4110') });
    await p.bank.update({ where: { id: banks[0].id }, data: { isActive: true } });
    const rc = entryOf(await ok('POST', '/cashbook/receipts', { ...base, amount: 50, reference: tag + '-GL-R', counterpartyType: 'GL', glAccountId: account('4110') }));
    await balanced(rc.id);
    const py = entryOf(await ok('POST', '/cashbook/payments', { ...base, amount: 5, reference: tag + '-GL-P', counterpartyType: 'GL', glAccountId: account('5090') }));
    await balanced(py.id);
    for (const supplier of [false, true]) {
      const inv = await p.invoice.create({ data: { customerId: people.customer.id, ...(supplier ? { vendorId: people.vendor.id } : {}), amount: supplier ? 8.66 : 10, vatAmount: supplier ? 1.34 : 0, totalAmount: 10, outstandingAmount: 10, paidAmount: 0, currencyId: currency.id, transactionDate: new Date(date), description: tag, invoiceNumber: `${tag}-${supplier ? 'V' : 'C'}`, status: 'SENT', createdById: userId } });
      invoices.push(inv.id);
      const e = entryOf(await ok('POST', supplier ? '/cashbook/payments' : '/cashbook/receipts', { ...base, amount: 10, reference: tag + (supplier ? '-V-P' : '-C-R'), counterpartyType: supplier ? 'SUPPLIER' : 'CUSTOMER', ...(supplier ? { vendorId: people.vendor.id } : { customerId: people.customer.id }) }));
      check(`${supplier ? 'Vendor payment waits for allocation' : 'Customer receipt posts immediately'}`, e.status === (supplier ? 'PENDING' : 'POSTED'));
      if (supplier) await denied('Unallocated vendor payment cannot be posted', `/cashbook/transactions/${e.id}/post`, {});
      const open = await ok('GET', `/cashbook/open-items/${supplier ? 'suppliers/' + people.vendor.id : 'customers/' + people.customer.id}`);
      check('Correct invoice available for allocation', open.some((i) => i.id === inv.id));
      await denied('Negative allocation rejected', `/cashbook/open-items/match/${e.id}`, { allocations: [{ openItemId: inv.id, allocatedAmount: -1 }] });
      await denied('Duplicate invoice rows rejected', `/cashbook/open-items/match/${e.id}`, { allocations: [{ openItemId: inv.id, allocatedAmount: 1 }, { openItemId: inv.id, allocatedAmount: 1 }] });
      await denied('Invalid multi-invoice request rolls back', `/cashbook/open-items/match/${e.id}`, { allocations: [{ openItemId: inv.id, allocatedAmount: 1 }, { openItemId: 'zz-missing-invoice', allocatedAmount: 1 }] });
      check('Failed batch leaves invoice and allocations unchanged', (await p.paymentAllocation.count({ where: { cashbookEntryId: e.id } })) === 0 && Number((await p.invoice.findUnique({ where: { id: inv.id } })).paidAmount) === 0);
      if (supplier) await denied('Vendor payment cannot allocate customer invoice', `/cashbook/open-items/match/${e.id}`, { allocations: [{ openItemId: invoices[0], allocatedAmount: 1 }] });
      await denied('Over-allocation rejected', `/cashbook/open-items/match/${e.id}`, { allocations: [{ openItemId: inv.id, allocatedAmount: 11 }] });
      await ok('POST', `/cashbook/open-items/match/${e.id}`, { allocations: [{ openItemId: inv.id, allocatedAmount: 10 }] });
      const paid = await p.invoice.findUnique({ where: { id: inv.id } });
      check('Allocation marks invoice paid with zero outstanding', paid.status === 'PAID' && Number(paid.outstandingAmount) === 0 && Number(paid.paidAmount) === 10);
      await denied('Duplicate allocation cannot overpay', `/cashbook/open-items/match/${e.id}`, { allocations: [{ openItemId: inv.id, allocatedAmount: 10 }] });
      if (supplier) {
        const posted = await ok('POST', `/cashbook/transactions/${e.id}/post`, {});
        check('Post response contains current POSTED status', posted.transaction.status === 'POSTED');
        await denied('Posted payment cannot be posted twice', `/cashbook/transactions/${e.id}/post`, {});
      }
      const booked = await balanced(e.id);
      if (supplier) check('Vendor settlement debits AP in full without duplicate VAT', booked.journalEntry.journalEntryLines.some((l) => l.chartOfAccountId === account('2000') && Number(l.debitAmount) === 10) && booked.journalEntry.journalEntryLines.length === 2);
    }
    const transfer = { fromBankId: banks[0].id, toBankId: banks[1].id, amount: 3, transferDate: date, description: tag + ' transfer', reference: tag + '-TR' };
    await denied('Same-account transfer rejected', '/cashbook/transfers', { ...transfer, toBankId: banks[0].id });
    await denied('Malformed transfer amount rejected', '/cashbook/transfers', { ...transfer, amount: '3junk' });
    await denied('Invalid transfer date rejected', '/cashbook/transfers', { ...transfer, transferDate: 'not-a-date' });
    const differentCurrencyBank = (await ok('GET', '/cashbook/banks')).find((b) => b.currencyId !== currency.id);
    if (differentCurrencyBank) await denied('Cross-currency transfer rejected', '/cashbook/transfers', { ...transfer, toBankId: differentCurrencyBank.id });
    await ok('POST', '/cashbook/transfers', transfer);
    const pos = await ok('GET', '/cashbook/position');
    const a = pos.find((b) => b.bank.id === banks[0].id), b = pos.find((b) => b.bank.id === banks[1].id);
    check('Receipt/payment/transfer balances agree with GL', a.cashbookBalance === 42 && b.cashbookBalance === 3 && a.difference === 0 && b.difference === 0, JSON.stringify([a, b]));
    const entries = await ok('GET', `/cashbook/entries?search=${encodeURIComponent(tag)}&limit=50`);
    check('Register returns all six created entries without date/status filters', entries.entries.length === 6, JSON.stringify(entries.pagination));
    console.log(`${checks.length} checks passed.`);
  } finally {
    if (banks.length) {
      const entries = await p.cashbookEntry.findMany({ where: { bankId: { in: banks.map((b) => b.id) }, status: 'POSTED' }, select: { id: true } });
      for (const e of entries) await ok('PUT', `/cashbook/entries/${e.id}/void`, { reason: tag + ' test cleanup' });
      await p.bank.updateMany({ where: { id: { in: banks.map((b) => b.id) } }, data: { isActive: false } });
    }
    if (invoices.length) await p.invoice.updateMany({ where: { id: { in: invoices } }, data: { isActive: false } });
    if (people.customer) await p.customer.update({ where: { id: people.customer.id }, data: { isActive: false } });
    if (people.vendor) await p.vendor.update({ where: { id: people.vendor.id }, data: { isActive: false } });
    console.log('Test entries voided and test accounts/people/invoices archived; audit history retained.');
    await p.$disconnect();
  }
})().catch((e) => { console.error(e.message); process.exitCode = 1; });
