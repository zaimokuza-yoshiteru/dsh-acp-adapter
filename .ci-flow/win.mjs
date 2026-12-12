import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
const root=process.argv[2], prefix=path.join(root,'official')
fs.mkdirSync(prefix,{recursive:true})
const registry=JSON.parse(fs.readFileSync('assets/registry/registry.json')).agents
const routes={}, status={}
const npm=path.join(path.dirname(process.execPath),'node_modules','npm','bin','npm-cli.js')
function nodeCli(id,name,ver,args) {
 const dest=path.join(prefix,id)
 fs.mkdirSync(dest,{recursive:true})
 execFileSync(process.execPath,[npm,'install','--prefix',dest,'--no-audit','--no-fund',name+'@'+ver],{stdio:'inherit',timeout:300000})
 const pkg=path.join(dest,'node_modules',...name.split('/'))
 const m=JSON.parse(fs.readFileSync(path.join(pkg,'package.json')))
 const entry=typeof m.bin==='string'?m.bin:Object.values(m.bin)[0]
 return {command:process.execPath,args:[path.resolve(pkg,entry),...args],version:m.version}
}
async function native(id,agent,args) {
 const row=registry.find(x=>x.id===agent), bin=row.distribution.binary['windows-x86_64']
 const dest=path.join(prefix,id);fs.mkdirSync(dest,{recursive:true})
 const res=await fetch(bin.archive,{signal:AbortSignal.timeout(180000)});assert.ok(res.ok)
 const data=Buffer.from(await res.arrayBuffer());assert.equal(crypto.createHash('sha256').update(data).digest('hex'),bin.sha256)
 const zip=path.join(dest,'dist.zip');fs.writeFileSync(zip,data);execFileSync('tar.exe',['-xf',zip,'-C',dest],{timeout:60000})
 return {command:path.resolve(dest,bin.cmd),args,version:row.version}
}

import {devinCredentialsPath,writeDevinLiveCredentials,devinLiveEnvironment} from '../scripts/devin-live-auth.ts'
import {userInfo} from 'node:os'
const token=process.env.WINDSURF_API_KEY
delete process.env.WINDSURF_API_KEY
const route=process.env.FLOW_AGENT
const tempHome=process.env.USERPROFILE
const env={HOME:tempHome,USERPROFILE:tempHome,APPDATA:process.env.APPDATA,LOCALAPPDATA:process.env.LOCALAPPDATA,PATH:process.env.PATH}
const options={
 claude:['anthropic',null],codex:['responses',null],codebuddy:['codebuddy','review-local'],opencode:['openai','probe/model'],antigravity:['gemini',null],devin:[null,'swe-2-flash-medium']
}
const [providerKind,model]=options[route]
let cli,dispose
try{
 if(route==='devin'){
  const user=userInfo()
  Object.assign(env,devinLiveEnvironment(root,{username:user.username,home:user.homedir,appData:process.env.APPDATA}))
  dispose=await writeDevinLiveCredentials(devinCredentialsPath(process.platform,tempHome,env),token)
  cli={command:process.env.FLOW_DEVIN_EXE,args:['acp','--process-model','in-process'],version:'3000.14.30821'}
  const proc=await import('node:child_process')
  const quote=proc.spawnSync(cli.command,['models','list','--format','json','--process-model','in-process'],{encoding:'utf8',timeout:60000,env:{...process.env,...env}})
  if(quote.status!==0)throw Error('Could not check model price')
  let parsed
  try{parsed=JSON.parse(quote.stdout)}catch{throw Error('Invalid model price response')}
  const found=parsed.families.flatMap(f=>f.variants).filter(v=>v.model_uid===model)
  if(found.length!==1||!(found[0].cost_tier==='Free'&&!found[0].cost_summary))throw Error('Required free model unavailable')
 }else if(route==='antigravity'){
  cli={command:process.env.FLOW_AGY_EXE,args:['acp','--disable-telemetry','--log-file','NUL'],version:'1.5.30'}
 }else if(route==='opencode'){
  fs.writeFileSync(path.join(prefix,'package.json'),JSON.stringify({private:true,allowScripts:{'@opencode/cli@2.4.5':true}}))
  execFileSync(process.execPath,[npm,'install','--prefix',prefix,'--no-audit','--no-fund','--strict-allow-scripts','@opencode/cli@2.4.5'],{stdio:'inherit',timeout:240000})
  cli={command:path.join(prefix,'node_modules/@opencode/cli/bin/opencode.exe'),args:['acp'],version:'2.4.5'}
 }else if(route==='claude')cli=await native('claude','claude-acp',[])
 else if(route==='codebuddy')cli=nodeCli('codebuddy','@tencent-ai/codebuddy-code','2.185.0',['--acp','--model',model])
 else if(route==='codex')cli=nodeCli('codex','@agentclientprotocol/codex-acp','2.7.0',[])
 const sha=crypto.createHash('sha256').update(fs.readFileSync(cli.command===process.execPath?cli.args[0]:cli.command)).digest('hex')
 const cfg={...cli,route,model,providerKind,env,tempHome,sha,turns:100,source:path.resolve('.ci-flow'),artifact:process.cwd(),out:path.resolve('results/receipt.json'),free:route==='devin',runtime:route==='opencode'?undefined:route}
 process.env.FLOW_CONFIG=path.join(root,'config.json')
 fs.writeFileSync(process.env.FLOW_CONFIG,JSON.stringify(cfg))
 execFileSync(process.execPath,['h/node_modules/vitest/vitest.mjs','run','--config','test/e2e/vitest.config.mjs','--reporter=verbose','test/e2e/flow.e2e.ts'],{stdio:'inherit',timeout:2600000})
}finally{await dispose?.()}
