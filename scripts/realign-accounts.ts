/** Owner-authorized workbook correction. No adjustment journals or monetary edits.
 * Usage: ts-node --transpile-only scripts/realign-accounts.ts --dry-run|--execute|--verify
 *   --plan scripts/coa-workbook-plan.json --evidence /secure/backup/directory
 * --execute also requires --expected-hash from the target dry run and a verified backup marker.
 */
import { PrismaClient, Prisma } from '@prisma/client';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

type Row = Record<string, any>;
const args = process.argv.slice(2);
function arg(name: string, fallback = '') { const n=args.indexOf(name); return n<0?fallback:args[n+1]; }
const mode = args.includes('--execute')?'execute':args.includes('--rehearse')?'rehearse':args.includes('--verify')?'verify':'dry-run';
const plan = JSON.parse(fs.readFileSync(arg('--plan',path.join(__dirname,'coa-workbook-plan.json')),'utf8'));
const evidence = arg('--evidence');
const p = new PrismaClient();
const digest = (x:any) => createHash('sha256').update(JSON.stringify(x,(_,v)=>typeof v==='bigint'?v.toString():v)).digest('hex');
const ident = (s:string) => { if(!/^[a-zA-Z0-9_]+$/.test(s)) throw Error('Invalid schema identifier'); return '`'+s+'`'; };
const equal = (a:any,b:any) => digest(a)===digest(b);
function save(name:string,data:any) { if(evidence) { fs.mkdirSync(evidence,{recursive:true,mode:0o700}); fs.writeFileSync(path.join(evidence,name),JSON.stringify(data,(_,v)=>typeof v==='bigint'?v.toString():v,2),{mode:0o600}); } }
const byId = new Map<string,Row>(plan.mapping.map((m:Row)=>[m.id,m]));
const byCode = new Map<string,Row>(plan.mapping.map((m:Row)=>[m.before.accountNo,m]));
const canonical = (m:Row):Row => m.mergeIntoId?byId.get(m.mergeIntoId)!:m;
const idKey = /(?:account.*id|gl.*id|source_account_id)$/i;
const codeKey = /(?:account_?(?:no|code|number)|gl_code)$/i;
const nameKey = /^account_?name$/i;
const typeKey = /^account_?type$/i;
const codeTables = new Set(['budget_items','cap_table_gl_mappings','fundraising_campaign_gl_mappings','kpis','procurement_budgets','purchase_orders','sp_cash_journal_lines','tax_return_pack_ledger_snapshots','tax_return_pack_reconciliation_lines','entity_chart_of_accounts']);

function transform(value:any):any {
  if(Array.isArray(value)) return value.map(transform);
  if(!value || typeof value!=='object') return value;
  let match:Row|undefined;
  for(const [key,v] of Object.entries(value)) {
    if((idKey.test(key) || (key==='id' && ('accountNo' in value || 'account_no' in value))) && byId.has(String(v))) match=byId.get(String(v));
  }
  if(!match) for(const [key,v] of Object.entries(value)) if(codeKey.test(key) && byCode.has(String(v))) match=byCode.get(String(v));
  const result:Row={};
  for(const [key,v] of Object.entries(value)) {
    if(idKey.test(key) && byId.has(String(v))) result[key]=canonical(byId.get(String(v))!).id;
    else if(codeKey.test(key) && byCode.has(String(v))) { const code=canonical(byCode.get(String(v))!).after.accountNo; result[key]=typeof v==='number'?Number(code):code; }
    else if(match && nameKey.test(key)) result[key]=canonical(match).after.accountName;
    else if(match && typeKey.test(key)) result[key]=canonical(match).after.accountType;
    else if(match && /^financial_?statement$/i.test(key)) result[key]=canonical(match).after.financialStatement;
    else if(match && /^natural_?balance$/i.test(key)) result[key]=canonical(match).after.naturalBalance;
    else result[key]=transform(v);
  }
  return result;
}

async function state(db:any) {
  const accounts:Row[]=await db.chartOfAccounts.findMany({orderBy:{id:'asc'}});
  // Full journal/line fingerprints include identifiers, amounts, dates, currencies,
  // status and descriptions. Values never enter stdout.
  const lines:Row[]=await db.$queryRawUnsafe('SELECT * FROM journal_entry_lines ORDER BY id');
  const journals:Row[]=await db.$queryRawUnsafe('SELECT * FROM journal_entries ORDER BY id');
  const totals=await db.$queryRawUnsafe('SELECT j.status,j.currencyId,COALESCE(l.recorded_currency_id,j.currencyId) AS effectiveCurrency,COUNT(*) AS lineCount,CAST(SUM(l.debitAmount) AS CHAR) AS debit,CAST(SUM(l.creditAmount) AS CHAR) AS credit FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journalEntryId GROUP BY j.status,j.currencyId,COALESCE(l.recorded_currency_id,j.currencyId) ORDER BY j.status,j.currencyId,effectiveCurrency');
  const accountTotals=await db.$queryRawUnsafe('SELECT l.chartOfAccountId,j.status,COALESCE(l.recorded_currency_id,j.currencyId) AS effectiveCurrency,COUNT(*) AS lineCount,CAST(SUM(l.debitAmount) AS CHAR) AS debit,CAST(SUM(l.creditAmount) AS CHAR) AS credit FROM journal_entry_lines l JOIN journal_entries j ON j.id=l.journalEntryId GROUP BY l.chartOfAccountId,j.status,COALESCE(l.recorded_currency_id,j.currencyId) ORDER BY l.chartOfAccountId,j.status,effectiveCurrency');
  return {accounts,totals,accountTotals,lines,journals,journalHash:digest(journals),lineHash:digest(lines)};
}

async function dependencies(db:any) {
  const columns:Row[]=await db.$queryRawUnsafe("SELECT TABLE_NAME AS t,COLUMN_NAME AS c,DATA_TYPE AS dtype,COLUMN_KEY AS ckey FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME,ORDINAL_POSITION");
  const tables=new Map<string,Row[]>();
  for(const c of columns) { if(!tables.has(c.t)) tables.set(c.t,[]); tables.get(c.t)!.push(c); }
  const patches:Row[]=[]; const inventory:Row[]=[]; const unsupported:Row[]=[];
  for(const [table,cols] of tables) {
    if(table==='chart_of_accounts') continue;
    const selected=cols.filter(c=>c.dtype==='json' || /text/.test(c.dtype) || (/(?:char)/.test(c.dtype) && (idKey.test(c.c)||codeTables.has(table))));
    if(!selected.length) continue;
    const keys=cols.filter(c=>c.ckey==='PRI').map(c=>c.c);
    const names=Array.from(new Set([...keys,...selected.map(c=>c.c)]));
    const rows:Row[]=await db.$queryRawUnsafe(`SELECT ${names.map(ident).join(',')} FROM ${ident(table)}${keys.length?' ORDER BY '+keys.map(ident).join(','):''}`);
    let changed=0,refs=0,jsonRefs=0;
    for(const row of rows) {
      const changes:Row={};
      const rowCode=selected.find(c=>codeKey.test(c.c)&&byCode.has(String(row[c.c])));
      const rowId=selected.find(c=>idKey.test(c.c)&&byId.has(String(row[c.c])));
      const mapped=rowId?byId.get(String(row[rowId.c])):rowCode?byCode.get(String(row[rowCode.c])):undefined;
      for(const col of selected) {
        const old=row[col.c]; if(old==null) continue;
        let next=old;
        if(idKey.test(col.c) && byId.has(String(old))) { refs++; next=canonical(byId.get(String(old))!).id; }
        else if(codeTables.has(table) && codeKey.test(col.c) && byCode.has(String(old))) { refs++; next=canonical(byCode.get(String(old))!).after.accountNo; }
        else if(codeTables.has(table) && mapped && nameKey.test(col.c)) next=canonical(mapped).after.accountName;
        else if(codeTables.has(table) && mapped && typeKey.test(col.c)) next=canonical(mapped).after.accountType;
        else if(codeTables.has(table) && mapped && col.c==='financial_statement') next=canonical(mapped).after.financialStatement;
        else if(codeTables.has(table) && mapped && col.c==='natural_balance') next=canonical(mapped).after.naturalBalance;
        else if(col.dtype==='json' || /text/.test(col.dtype)) {
          let decoded=old;
          if(typeof decoded==='string') {
            try { decoded=JSON.parse(decoded); } catch { continue; }
          }
          const revised=transform(decoded);
          if(!equal(decoded,revised)) { jsonRefs++; next=JSON.stringify(revised); }
        }
        if(!equal(old,next)) changes[col.c]={before:old,after:next,dtype:col.dtype};
      }
      if(Object.keys(changes).length) {
        changed++;
        if(!keys.length || keys.some(k=>changes[k])) unsupported.push({table,reason:'Affected primary key needs explicit mapping'});
        else patches.push({table,key:Object.fromEntries(keys.map(k=>[k,row[k]])),changes});
      }
    }
    inventory.push({table,rowsInspected:rows.length,accountReferences:refs,jsonChanges:jsonRefs,rowsToChange:changed});
  }
  return {patches,inventory,unsupported};
}

function plannedAccounts(before:Row[]) {
  if(before.length!==plan.mapping.length) throw Error('COA count differs from inspected baseline');
  for(const m of plan.mapping) {
    const row=before.find(a=>a.id===m.id); if(!row) throw Error('Missing inspected account '+m.before.accountNo);
    for(const [key,value] of Object.entries(m.before)) {
      if(String(row[key]??'NULL')!==String(value??'NULL')) throw Error('Unexpected account state '+m.before.accountNo+' '+key);
    }
  }
  const planned:Row[]=plan.mapping.map((m:Row)=>({id:m.id,...m.after}));
  for(const w of plan.workbook) if(!planned.some(a=>a.accountNo===w.accountNo&&a.isActive)) planned.push({id:'coa_wb_'+digest({sha:plan.sourceSha256,code:w.accountNo}).slice(0,24),...w,isActive:true});
  if(new Set(planned.map(a=>a.accountNo)).size!==planned.length) throw Error('Nonunique final codes');
  const idByNo=new Map(planned.map(a=>[a.accountNo,a.id]));
  return planned.map(a=>{ const {parentNo,source,...fields}=a; if(parentNo&&!idByNo.has(parentNo)) throw Error('Missing parent '+parentNo); return {...fields,parentId:parentNo?idByNo.get(parentNo):null}; });
}

function verifyFinancial(before:Row,after:Row) {
  if(!equal(before.totals,after.totals)) throw Error('Currency/status debit-credit totals changed');
  if(before.journalHash!==after.journalHash) throw Error('Journal headers changed');
  const expected=before.lines.map((l:Row)=>({...l,chartOfAccountId:byId.has(l.chartOfAccountId)?canonical(byId.get(l.chartOfAccountId)!).id:l.chartOfAccountId}));
  if(digest(expected)!==after.lineHash) throw Error('Journal lines changed beyond explicit account mapping');
}

async function verifyAccounts(db:any,expected:Row[]) {
  const actual:Row[]=await db.chartOfAccounts.findMany();
  if(actual.length!==expected.length) throw Error('Final account count mismatch');
  for(const e of expected) { const a=actual.find(x=>x.id===e.id); if(!a) throw Error('Missing final account '+e.accountNo); for(const [k,v] of Object.entries(e)) if(!equal(a[k],v)) throw Error('Account mismatch '+e.accountNo+' '+k); }
  const orphan:Row[]=await db.$queryRawUnsafe('SELECT COUNT(*) AS n FROM journal_entry_lines l LEFT JOIN chart_of_accounts a ON a.id=l.chartOfAccountId LEFT JOIN journal_entries j ON j.id=l.journalEntryId WHERE a.id IS NULL OR j.id IS NULL');
  if(Number(orphan[0].n)) throw Error('Orphan ledger references');
  for(const a of actual) { const seen=new Set([a.id]); let parent=a.parentId; while(parent) {if(seen.has(parent)) throw Error('Hierarchy cycle'); seen.add(parent);const found=actual.find(x=>x.id===parent);if(!found) throw Error('Orphan parent');parent=found.parentId;} }
}

async function main() {
  const target:Row[]=await p.$queryRawUnsafe('SELECT DATABASE() AS db,@@hostname AS host');
  if(target[0].db!==plan.expectedDatabase) throw Error('Target database mismatch');
  if(target[0].host!=='76266d61f7d4') throw Error('Target MySQL instance mismatch');
  if(mode==='verify') {
    if(!evidence) throw Error('--evidence required');
    const before=JSON.parse(fs.readFileSync(path.join(evidence,'before.json'),'utf8'));
    const final=JSON.parse(fs.readFileSync(path.join(evidence,'expected-accounts.json'),'utf8'));
    const after=await state(p); verifyFinancial(before,after); await verifyAccounts(p,final);
    save('independent-verification.json',{target,verifiedAt:new Date(),totals:after.totals,accountTotals:after.accountTotals,accounts:after.accounts.length,journalHash:after.journalHash,lineHash:after.lineHash});
    console.log(JSON.stringify({mode,verified:true,accounts:after.accounts.length,totals:after.totals},(_,v)=>typeof v==='bigint'?v.toString():v,2));return;
  }
  const before=await state(p); const expected=plannedAccounts(before.accounts); const dep=await dependencies(p);
  const hash=digest({accounts:before.accounts,lines:before.lines,journals:before.journals,patches:dep.patches,expected});
  const accountChanges=expected.filter(e=>{const a=before.accounts.find((a:Row)=>a.id===e.id);return !a||Object.keys(e).some(k=>!equal(e[k],a[k]));});
  const report={mode,target,workbookAccounts:plan.workbook.length,accountRowsToCreate:expected.filter(e=>!byId.has(e.id)).length,accountRowsToUpdate:accountChanges.filter(e=>byId.has(e.id)).length,accounts:plan.mapping.map((m:Row)=>({id:m.id,before:m.before.accountNo+' '+m.before.accountName,after:m.after.accountNo+' '+m.after.accountName,action:m.action,journalLines:m.journalLines})),tables:dep.inventory,unsupported:dep.unsupported,expectedHash:hash,totals:before.totals};
  save(mode==='dry-run'?'dry-run.json':'execute-preflight.json',report);
  console.log(JSON.stringify(report,(_,v)=>typeof v==='bigint'?v.toString():v,2));
  if(mode==='dry-run') return;
  if(dep.unsupported.length) throw Error('Unsupported dependencies require explicit resolution');
  if(!evidence || !fs.existsSync(path.join(evidence,'BACKUP_VERIFIED'))) throw Error('Verified backup marker required');
  if(arg('--expected-hash')!==hash) throw Error('State differs from dry run');
  if(fs.existsSync(path.join(evidence,'committed.json'))) throw Error('Already committed; use --verify');
  save('before.json',before);save('expected-accounts.json',expected);save('dependency-patches.json',dep.patches);
  const changedTables:Record<string,number>={};
  const rollbackRehearsal=new Error('ROLLBACK_REHEARSAL');
  try { await p.$transaction(async tx=>{
    await tx.$queryRawUnsafe('SELECT id FROM chart_of_accounts ORDER BY id FOR UPDATE');
    await tx.$queryRawUnsafe('SELECT id FROM journal_entries ORDER BY id FOR UPDATE');
    await tx.$queryRawUnsafe('SELECT id FROM journal_entry_lines ORDER BY id FOR UPDATE');
    const locked=await state(tx); const liveDeps=await dependencies(tx);
    if(digest({accounts:locked.accounts,lines:locked.lines,journals:locked.journals,patches:liveDeps.patches,expected})!==hash) throw Error('Concurrent change since dry run');
    for(const e of expected) { const old=before.accounts.find((a:Row)=>a.id===e.id); if(old&&old.accountNo!==e.accountNo) await tx.chartOfAccounts.update({where:{id:e.id},data:{accountNo:'TMP_WB_'+digest(e.id).slice(0,24)}}); }
    for(const e of expected) {
      if(byId.has(e.id)) { if(accountChanges.some(c=>c.id===e.id)) {const {id,...data}=e;await tx.chartOfAccounts.update({where:{id},data});changedTables.chart_of_accounts=(changedTables.chart_of_accounts||0)+1;} }
      else {const {parentId,...data}=e;await tx.chartOfAccounts.create({data:{...data,parentId:null} as any});changedTables.chart_of_accounts=(changedTables.chart_of_accounts||0)+1;}
    }
    for(const e of expected) if(!byId.has(e.id)&&e.parentId) await tx.chartOfAccounts.update({where:{id:e.id},data:{parentId:e.parentId}});
    for(const patch of dep.patches) {
      const columns=Object.keys(patch.changes); const keys=Object.keys(patch.key);
      const sql=`UPDATE ${ident(patch.table)} SET ${columns.map(c=>ident(c)+'=?').join(',')} WHERE ${keys.map(k=>ident(k)+' <=> ?').join(' AND ')} AND ${columns.map(c=>ident(c)+(patch.changes[c].dtype==='json'?' <=> CAST(? AS JSON)':' <=> ?')).join(' AND ')}`;
      const count=await tx.$executeRawUnsafe(sql,...columns.map(c=>patch.changes[c].after),...keys.map(k=>patch.key[k]),...columns.map(c=>typeof patch.changes[c].before==='object'?JSON.stringify(patch.changes[c].before):patch.changes[c].before));
      if(count!==1) throw Error('Dependency changed concurrently: '+patch.table);
      changedTables[patch.table]=(changedTables[patch.table]||0)+1;
    }
    await verifyAccounts(tx,expected); const after=await state(tx);verifyFinancial(before,after);
    if(mode==='rehearse') throw rollbackRehearsal;
  },{isolationLevel:Prisma.TransactionIsolationLevel.Serializable,maxWait:30000,timeout:300000});
  } catch(error) { if(error!==rollbackRehearsal) throw error; }
  if(mode==='rehearse') {
    const restored=await state(p);
    if(!equal(before,restored)) throw Error('Rehearsal did not restore exact original state');
    save('rehearsal.json',{rolledBack:true,verified:true,changedTables,hash});
    console.log(JSON.stringify({rolledBack:true,verified:true,changedTables}));return;
  }
  const after=await state(p);verifyFinancial(before,after);await verifyAccounts(p,expected);
  save('after.json',after);save('committed.json',{committed:true,target,at:new Date(),changedTables,totals:after.totals,hash});
  console.log(JSON.stringify({committed:true,changedTables,totals:after.totals},(_,v)=>typeof v==='bigint'?v.toString():v,2));
}
main().catch(e=>{console.error(e instanceof Error?e.message:'Correction failed');process.exitCode=1;}).finally(()=>p.$disconnect());
