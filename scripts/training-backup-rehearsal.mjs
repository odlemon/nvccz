import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

// Rehearse recovery on a separate, local, named-pipe-only MySQL instance.
// Never restore into the application's database or expose the recovery server on TCP.
const url = new URL(process.env.DATABASE_URL || '')
if (!['127.0.0.1','localhost'].includes(url.hostname) || !/dev|test|uat/i.test(url.pathname)) throw new Error('Local test database required')
const bin = process.env.TRAINING_MYSQL_BIN || 'C:/Program Files/MySQL/MySQL Server 8.4/bin'
const tag = new Date().toISOString().replace(/[:.]/g,'-')
const base = path.join(process.env.LOCALAPPDATA, 'MatanhoTrainingRecovery',tag)
const datadir = path.join(base,'mysql')
const dump = path.join(base,'training-backup.sql')
const pipe = `MatanhoTraining-${Date.now()}`
const database = decodeURIComponent(url.pathname.slice(1))
if (!/^[a-zA-Z0-9_]+$/.test(database)) throw new Error('Unexpected database name')
await fs.mkdir(datadir,{recursive:true})
// The backup includes authentication hashes: restrict the whole recovery directory to this Windows user.
const who = execFileSync('whoami',[],{encoding:'utf8',windowsHide:true}).trim()
execFileSync('icacls',[base,'/inheritance:r','/grant:r',`${who}:(OI)(CI)F`],{stdio:'ignore',windowsHide:true})
const sourceEnv = {...process.env,MYSQL_PWD:decodeURIComponent(url.password)}
const sourceArgs = ['--no-defaults','--protocol=TCP',`--host=${url.hostname}`,`--port=${url.port||3306}`,`--user=${decodeURIComponent(url.username)}`]
const recoveryArgs = ['--no-defaults','--protocol=PIPE',`--socket=${pipe}`,'--user=root']
const prisma = new PrismaClient()
let recovery
const started=Date.now()
try {
  const tables = await prisma.$queryRawUnsafe('SELECT TABLE_NAME AS name FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = "BASE TABLE"')
  const selected=tables.map(t=>t.name).filter(n=>/^(users|roles|funds|clients|Client|applications|investment_commitments|InvestmentCommitment|planning_models|journal_entries|news_articles)$/i.test(n))
  if(selected.length<4) throw new Error('Too few core tables for meaningful recovery check')
  const counts={}
  for(const name of selected) {
    const rows=await prisma.$queryRawUnsafe(`SELECT COUNT(*) AS n FROM \`${name}\``)
    counts[name]=Number(rows[0].n)
  }
  execFileSync(path.join(bin,'mysqldump.exe'),[...sourceArgs,'--single-transaction','--no-tablespaces','--set-gtid-purged=OFF','--column-statistics=0',`--result-file=${dump}`,database],{env:sourceEnv,stdio:'pipe',windowsHide:true,maxBuffer:1024*1024})
  execFileSync(path.join(bin,'mysqld.exe'),['--no-defaults',`--basedir=${path.dirname(bin)}`,`--datadir=${datadir}`,'--initialize-insecure'],{stdio:'pipe',windowsHide:true,timeout:90000})
  recovery=spawn(path.join(bin,'mysqld.exe'),['--no-defaults',`--basedir=${path.dirname(bin)}`,`--datadir=${datadir}`,'--skip-networking','--enable-named-pipe',`--socket=${pipe}`,'--mysqlx=OFF','--skip-log-bin'],{stdio:'ignore',windowsHide:true})
  let ready=false
  for(let i=0;i<60;i++) {
    try {execFileSync(path.join(bin,'mysqladmin.exe'),[...recoveryArgs,'ping'],{stdio:'ignore',windowsHide:true});ready=true;break} catch {}
    await new Promise(r=>setTimeout(r,500))
  }
  if(!ready) throw new Error('Isolated recovery MySQL did not become ready')
  execFileSync(path.join(bin,'mysql.exe'),[...recoveryArgs,'-e',`CREATE DATABASE \`${database}\``],{stdio:'pipe',windowsHide:true})
  await new Promise((resolve,reject)=>{
    const child=spawn(path.join(bin,'mysql.exe'),[...recoveryArgs,database],{stdio:['pipe','ignore','pipe'],windowsHide:true})
    let error='';child.stderr.on('data',b=>{error+=b.toString()})
    const stream=createReadStream(dump);stream.on('error',reject);stream.pipe(child.stdin)
    child.on('error',reject);child.on('exit',code=>code===0?resolve():reject(new Error(`Restore exited ${code}: ${error.slice(0,200)}`)))
  })
  const restored={}
  for(const name of selected) {
    const value=execFileSync(path.join(bin,'mysql.exe'),[...recoveryArgs,'--batch','--skip-column-names',database,'-e',`SELECT COUNT(*) FROM \`${name}\``],{encoding:'utf8',windowsHide:true})
    restored[name]=Number(value.trim())
  }
  const restoredTables=Number(execFileSync(path.join(bin,'mysql.exe'),[...recoveryArgs,'--batch','--skip-column-names','-e',`SELECT COUNT(*) FROM information_schema.tables WHERE TABLE_SCHEMA='${database}' AND TABLE_TYPE='BASE TABLE'`],{encoding:'utf8',windowsHide:true}).trim())
  const verified=selected.every(n=>counts[n]===restored[n])&&restoredTables===tables.length
  const bytes=await fs.readFile(dump)
  const report={testedAt:new Date().toISOString(),sourceHost:url.hostname,sourceDatabase:database,backupPath:dump,backupBytes:bytes.length,sha256:crypto.createHash('sha256').update(bytes).digest('hex'),isolatedTransport:'Windows named pipe; TCP disabled',sourceTableCount:tables.length,restoredTableCount:restoredTables,sourceCounts:counts,restoredCounts:restored,verified,durationSeconds:Math.round((Date.now()-started)/1000),recoveryDataDirectory:datadir}
  await fs.writeFile(path.join(base,'recovery-report.json'),JSON.stringify(report,null,2))
  console.log(JSON.stringify(report,null,2))
  if(!verified) process.exitCode=1
} catch(e) {
  console.error('Recovery rehearsal failed:',e.message)
  process.exitCode=1
} finally {
  if(recovery) {
    try{execFileSync(path.join(bin,'mysqladmin.exe'),[...recoveryArgs,'shutdown'],{stdio:'ignore',windowsHide:true})}catch{recovery.kill()}
  }
  await prisma.$disconnect()
}
