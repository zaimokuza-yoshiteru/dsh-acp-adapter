import {randomUUID,createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {it,expect} from 'vitest'
import {launchAdapterWorld} from './scaffold.ts'
import {launchBrowser,newEnglishPage} from './browser.ts'
import {connectFreshWorkspace} from '#host-support'
const require=createRequire(import.meta.url)
const cfg=JSON.parse(readFileSync(process.env.FLOW_CONFIG!,'utf8'))
const route=cfg.route
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms))
const hash=(value:string)=>createHash('sha256').update(value).digest('hex').slice(0,16)
async function until(test:()=>Promise<any>|any,ms=20000) {
  const start=Date.now()
  do{const x=await test(); if(x)return x;await pause(120)}while(Date.now()-start<ms)
  throw Error("Timeout in "+report.stage)
}
const report:any={route,os:process.platform,arch:process.arch,platformVersion:process.version,version:cfg.version,cliSha256:cfg.sha,
  backend:cfg.providerKind?'SmolLM2-360M-Instruct Q4_K_M with controlled read requests':'Devin SWE-2 Flash, Free',
  turns:[],views:{},stage:'start',pageErrors:[],grants:0}
it('runs the installed Agent through DSH and renders one long session in four native modes',async()=>{
 const env:any={...cfg.env},home=cfg.tempHome
 const file=join(home,'observe.jsonl')
 mkdirSync(home,{recursive:true});mkdirSync(dirname(cfg.out),{recursive:true})
 writeFileSync(file,'');env.FLOW_WIRE=file
 const wire=()=>readFileSync(file,'utf8').split('\n').filter(Boolean).flatMap(line=>{try{return [JSON.parse(line)]}catch{return []}})
 let host:any,browser:any,page:any,server:any
 function persist(){
  const trace=wire()
  const peer=trace.find(x=>x.type==='reply'&&x.method==='initialize'&&x.ok)
  report.handshake=peer?{name:peer.name,version:peer.version,completed:true}:null
  report.sessions=[...new Set(trace.filter(x=>x.type==='request'&&x.method==='session/prompt').map(x=>x.sid))]
  report.sends=trace.filter(x=>x.type==='request'&&x.method==='session/prompt').length
  report.wire=trace.reduce((acc,r)=>{const k=r.type==='update'?r.kind:r.type+':'+(r.method??'');acc[k]=(acc[k]||0)+1;return acc},{})
  report.toolEvents=trace.filter(x=>x.tool||x.status).slice(-120)
  report.inference=server?.requests;report.toolCatalog=server?.tools()
  writeFileSync(cfg.out,JSON.stringify(report,null,2))
 }
 try{
 if(!cfg.providerKind&&!(route==='devin'&&cfg.free===true))throw Error('Missing explicit free model check')
 if(cfg.providerKind)server=await require(join(cfg.source,'inference.cjs')).start(route)
 if(server&&cfg.providerKind==='responses'){
  const dir=join(home,'codex');mkdirSync(dir,{recursive:true});env.CODEX_HOME=dir;env.CODEX_API_KEY='';env.OPENAI_API_KEY='not-a-real-key'
  writeFileSync(join(dir,'auth.json'),JSON.stringify({OPENAI_API_KEY:'not-a-real-key'}))
  writeFileSync(join(dir,'config.toml'),['model = "gpt-5.4-mini"','model_provider = "fixture"','web_search = "disabled"',...(process.platform==='win32'?['approval_policy = "on-request"','approvals_reviewer = "user"','sandbox_mode = "read-only"','[windows]','sandbox = "unelevated"']:[]),'[model_providers.fixture]','name = "SmolLM2 offline"','base_url = '+JSON.stringify(server.url+'/v1'),'wire_api = "responses"','supports_websockets = false','request_max_retries = 0','stream_max_retries = 0','[analytics]','enabled = false'].join('\n'))
 }
 if(server&&cfg.providerKind==='anthropic'){
  Object.assign(env,{CLAUDE_CONFIG_DIR:join(home,'claude'),ANTHROPIC_BASE_URL:server.url,ANTHROPIC_AUTH_TOKEN:'not-a-real-key',CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',ANTHROPIC_MODEL:'claude-sonnet-4-5',DISABLE_TELEMETRY:'1'})
 }
 if(server&&cfg.providerKind==='gemini'){
  const dir=join(home,'.gemini','antigravity-cli');mkdirSync(dir,{recursive:true})
  Object.assign(env,{HOME:home,USERPROFILE:home,GEMINI_API_KEY:'not-a-real-key',GOOGLE_GEMINI_BASE_URL:server.url})
  writeFileSync(join(dir,'settings.json'),JSON.stringify({modelProvider:'gemini',telemetry:false,useG1Credits:false}))
 }
 if(server&&cfg.providerKind==='codebuddy'){
  const dir=join(home,'.codebuddy');mkdirSync(dir,{recursive:true})
  Object.assign(env,{HOME:home,USERPROFILE:home,CODEBUDDY_CONFIG_DIR:dir,WORKBUDDY_CONFIG_DIR:join(home,'.workbuddy'),CODEBUDDY_MODEL:'review-local',CODEBUDDY_API_KEY:'not-a-real-key',CODEBUDDY_BASE_URL:server.url})
  writeFileSync(join(dir,'models.json'),JSON.stringify({models:[{id:'review-local',name:'SmolLM2 offline',vendor:'OpenAI',apiKey:'not-a-real-key',maxInputTokens:64000,maxOutputTokens:1200,url:server.url+'/v1/chat/completions',supportsToolCall:true,supportsImages:false}],availableModels:['review-local']}))
 }
 if(server&&cfg.providerKind==='openai'){
  const path=join(home,'opencode.json');Object.assign(env,{OPENCODE_CONFIG:path,OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_DISABLE_DEFAULT_PLUGINS:'1',OPENCODE_DISABLE_CLAUDE_CODE:'1'})
  writeFileSync(path,JSON.stringify({model:'probe/model',small_model:'probe/model',enabled_providers:['probe'],provider:{probe:{npm:'@ai-sdk/openai-compatible',name:'Local inference',options:{baseURL:server.url+'/v1',apiKey:'not-a-real-key'},models:{model:{name:'SmolLM2 offline'}}}}}))
 }
 if(server)Object.assign(env,{HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9',ALL_PROXY:'http://127.0.0.1:9',NO_PROXY:'localhost,127.0.0.1,::1',http_proxy:'http://127.0.0.1:9',https_proxy:'http://127.0.0.1:9',no_proxy:'localhost,127.0.0.1,::1'})

 report.stage='boot';persist()
 host=await launchAdapterWorld({adapterDirectory:cfg.artifact})
 const ctx=host.ctx,provider='acp-'+route
 const names:any={opencode:'OpenCode',codex:'Codex',antigravity:'Antigravity',devin:'Devin',claude:'Claude',codebuddy:'CodeBuddy'}
 const meta:any={name:names[route],command:process.execPath,args:[join(cfg.source,'observe-restart.cjs'),cfg.command,...cfg.args],env}
 if(cfg.runtime)meta.runtime=cfg.runtime
 await ctx.settings.replace('dsh-acp-adapter',{agents:{[route]:meta},aiApproval:false})
 await until(()=>ctx.llm.listProviders().some((p:any)=>p.id===provider))
 report.stage='catalog';persist()
 const options=await until(async()=>{const rows=await ctx.llm.listModels(provider);return rows.length?rows:null},90000)
 const preferred=route==='claude'?/sonnet-4-5|sonnet-4.5|sonnet/i:route==='codex'?/gpt-5.4-mini|gpt-5.2|gpt-5/i:/review-local|probe.model|gemini.*flash/i
 const model=options.find((o:any)=>o.id===cfg.model)?.id??options.find((o:any)=>preferred.test(o.id))?.id??options[0].id
 if(route==='devin'&&model!=='swe-2-flash-medium')throw Error('Free Devin model not offered')
 report.model=model
 if(process.platform==='win32'&&route==='codex')report.policy='Isolated Windows read-only, on-request, user'
 await ctx.agentDefaultModel.saveSelection({provider,model})
 browser=await launchBrowser({headless:true,channel:process.env.DSH_E2E_BROWSER_CHANNEL||undefined})
 page=await newEnglishPage(browser,945)
 await page.setViewportSize({width:1440,height:945})
 page.setDefaultTimeout(8500)
 page.on('pageerror',(e:any)=>report.pageErrors.push(e.name))
 report.stage='browser';persist()
 await page.goto(host.authenticatedUrl)
 await connectFreshWorkspace(page,host.workspaceCwd,'review')
 const active=page.locator('[data-conversation-session]:visible').filter({has:page.locator('[data-composer-card]')}).first()
 const sid=await active.getAttribute('data-conversation-session')
 await ctx.sessionController.selectModel({sessionId:sid,provider,model})
 await ctx.sessionController.rename({sessionId:sid,title:names[route]+' · Project review'})
 const parent=(await ctx.sessionController.resolveAgent(sid)).agent, events=()=>parent.session.snapshotEvents()
 const cwd=join(host.workspaceCwd,'review')
 const target=join(cwd,'review.txt')
 const shot=async(label:string)=>page.screenshot({path:join(dirname(cfg.out),label+'.png'),animations:'disabled'})
 const topics:any={codex:'build cache',claude:'release notes',opencode:'package exports',codebuddy:'unit test coverage',antigravity:'browser layout',devin:'runtime diagnostics'}
 const asks=['Name one check for','In one sentence describe','Suggest one simple improvement to','What is one risk of','Write a short title about','Name one way to measure','Give a one-line example of','How would you document','List a single reason to test','Explain the purpose of']
 const reads=new Set([1,4,13,26,39,55,74,92,98,100])
 let N=cfg.turns
 const clickOnce=async()=>{
   const b=page.getByRole('button',{name:'Allow once',exact:true}).first()
   if(await b.isVisible()){
    const text=await page.locator('body').innerText()
    if(text.includes('review.txt')&&report.grants<15){await b.click({timeout:1500}).catch(()=>{});report.grants++}
   }
 }
 try { for(let n=1;n<=N;n++){
  report.stage='turn-'+n
  if(n===4){
    const requests=wire().filter((x:any)=>x.type==='request'&&x.method==='session/prompt')
    const current=requests.at(-1)
    if(!current?.pid||!current?.sid)throw Error('Missing process receipt')
    const entry=(await ctx.pluginManager.listPlugins()).find((p:any)=>p.moduleName==='@zaimokuza/dsh-acp-adapter')
    if(!entry)throw Error('Missing enabled local adapter')
    report.restart={requested:true};persist()
    await ctx.pluginManager.setPluginEnabled(entry.entryId,false)
    await until(()=>!ctx.llm.listProviders().some((p:any)=>p.id===provider))
    const exited=()=>{try{process.kill(current.pid,0);return false}catch(e:any){return e.code==='ESRCH'}}
    await until(exited,16000);report.restart.exited=true
    await ctx.pluginManager.setPluginEnabled(entry.entryId,true)
    await until(()=>ctx.llm.listProviders().some((p:any)=>p.id===provider))
    report.restart.providerReturned=true;persist()
  }
  const key='FLOW_'+route.toUpperCase()+'_'+String(n).padStart(3,'0')
  const marker='CHECK_'+randomUUID().slice(0,8)
  const read=reads.has(n)
  if(read)writeFileSync(target,'Project: '+topics[route]+'\nStatus: '+(n%2?'ready for review':'pending')+'\nBuild: '+n+'\nReference: '+marker+'\n')
  const q=read?'Read review.txt in this workspace using a read-only file tool once. Report its Reference and status in a short Markdown bullet. Do not edit or run extra tools.':asks[(n-1)%asks.length]+' '+topics[route]+' in iteration '+n+'. Under 10 words. Do not use tools.'
  const text=key+' '+q
  server?.setTurn({n,key,file:target,question:q,marker})
  const before=events().filter((e:any)=>e.type==='turn/end').length,offset=wire().length,start=Date.now()
  await ctx.sessionController.prompt({sessionId:sid,requestId:randomUUID(),mode:'queue',content:[{type:'text',text}]},AbortSignal.timeout(90000))
  const end=await until(async()=>{const e=events().filter((e:any)=>e.type==='turn/end')[before];if(!e&&read)await clickOnce();return e},90000)
  await parent.whenIdle()
  const messages=events().filter((e:any)=>e.type==='assistant/message'&&e.data.turn===end.data.turn)
  const answer=messages.map((e:any)=>e.data.message?.content?.filter((c:any)=>c.type==='text').map((c:any)=>c.text??'').join('')).join('')
  const delta=wire().slice(offset)
  const row={n,reason:end.data.reason.kind,ms:Date.now()-start,letters:answer.length,checksum:hash(answer),requestedRead:read,
   tools:delta.filter(x=>x.kind==='tool_call').length,updates:delta.filter(x=>x.kind==='tool_call_update').length,
   chunks:delta.filter(x=>x.kind==='agent_message_chunk').length,thoughts:delta.filter(x=>x.kind==='agent_thought_chunk').length,
   verifiedRead:answer.includes(marker)||!!server?.requests.some((x:any)=>x.n===n&&x.resultSeen)}
  if(n===4){
    const w=wire(), seq=w.filter(x=>x.type==='request'&&x.method==='session/prompt')
    const last=seq.at(-1),prev=seq.at(-2)
    report.restart.fresh=last?.pid!==prev?.pid
    report.restart.same=last?.sid===prev?.sid
    report.restart.restore=w.filter(x=>x.type==='request'&&x.pid===last?.pid&&x.sid===prev?.sid&&['session/load','session/resume'].includes(x.method)).map(x=>x.method)
  }
  report.turns.push(row)
  if(n<=5||n%5===0||row.reason!=='completed'){persist();console.log('Sample',route,JSON.stringify(row))}
  if(row.reason!=='completed'){if(process.platform==='darwin')console.error(String(end.data.reason?.message??end.data.reason?.error?.message??'').slice(0,180));throw Error('Agent returned '+row.reason)}
 }
 } catch(err:any){if(!report.turns.length) throw err; report.stopped=report.stage; N=report.turns.length }
 report.stage='render';persist()
 const focus=report.turns.find((t:any)=>t.n===26&&t.tools&&t.verifiedRead)?.n??report.turns.findLast((t:any)=>t.tools)?.n??N
 report.focusTurn=focus
 for(const mode of ['compact','standard','detailed','verbose']){
  report.stage=mode
  await ctx.settings.replace('ui-chat',{transcriptView:mode,collapseTiming:'next-input',foldedReplies:'all'})
  await page.reload({waitUntil:'load'})
  await until(async()=>await active.getAttribute('data-conversation-session')===sid)
  const users=page.locator('[data-chat-flow-kind="user"]')
  const last=users.filter({hasText:'FLOW_'+route.toUpperCase()+'_'+String(N).padStart(3,'0')}).last()
  await last.waitFor({timeout:20000})
  await pause(550)
  await last.scrollIntoViewIfNeeded()
  await page.mouse.move(1080,18)
  await pause(300)
  const ending=await last.evaluate((el:any)=>({y:el.getBoundingClientRect().y,h:innerHeight}))
  await shot(mode+'-tail')
  const earlier=page.getByRole('button',{name:'Load earlier',exact:true})
  let pages=0
  while(await users.count()<N&&pages++<12){
    const prev=await users.count()
    await earlier.click({timeout:12000})
    await until(async()=>await users.count()>prev)
  }
  await pause(880)
  const prompt=users.nth(focus-1)
  await prompt.evaluate((el:any)=>el.scrollIntoView({block:'center',behavior:'instant'}))
  await page.mouse.move(1080,18)
  await pause(480)
  const inspect=()=>page.evaluate((num:number)=>{
   const sel='[data-chat-turn="'+num+'"]'
   const nodes=(s:string)=>Array.from(document.querySelectorAll<HTMLElement>(s))
   const onscreen=(e:HTMLElement)=>{const r=e.getBoundingClientRect();return !e.closest('[hidden],[aria-hidden=true]')&&getComputedStyle(e).visibility==='visible'&&r.width>0&&r.height>0&&r.bottom>72&&r.y<innerHeight-130}
   const rows=nodes('[data-chat-call-id]').filter(el=>!!el.closest(sel))
   const userEntries=nodes('[data-chat-flow-kind="user"]').map(e=>e.innerText.match(/FLOW_[A-Z]+_(\d{3})/)?.[1]).filter(Boolean)
   return {unique:new Set(userEntries).size,toolRows:rows.length,visibleTools:rows.filter(onscreen).length,displayedTurns:[...new Set(nodes('[data-chat-turn]').filter(onscreen).map(e=>e.dataset.chatTurn))],expanded:document.querySelector('[data-turn-process="'+num+'"]')?.getAttribute('aria-expanded'),grouped:nodes('[data-step-process]').filter(e=>!e.hasAttribute('data-group-expanded-mode')&&!!e.closest(sel)).length,over:document.documentElement.scrollWidth-innerWidth}
  },focus)
  const view:any=report.views[mode]={mode,pages,ending,users:await users.count(),initial:await inspect()}
  if(!view.initial.displayedTurns.includes(String(focus))){
     await prompt.evaluate((n:any)=>n.scrollIntoView({block:'center',behavior:'instant'}));await pause(380);view.initial=await inspect()
  }
  for(let attempt=0;attempt<5&&!view.initial.displayedTurns.includes(String(focus));attempt++){
    await pause(680);await prompt.evaluate((n:any)=>n.scrollIntoView({block:'center',behavior:'instant'}));await pause(500);view.initial=await inspect()
  }
  await shot(mode);persist()
  const toggle=page.locator('[data-turn-process="'+focus+'"]').first()
  if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')==='false')await toggle.click()
  for(const button of await page.locator('[data-chat-turn="'+focus+'"][data-step-process]:not([data-group-expanded-mode]) > div > button').all())
   if(await button.isVisible()&&await button.getAttribute('aria-expanded')==='false')await button.click()
  const detail=page.locator('[data-chat-turn="'+focus+'"] [data-chat-call-id]').last()
  if(await detail.count())await detail.evaluate((el:any)=>el.scrollIntoView({block:'center',behavior:'instant'}))
  await pause(280);view.open=await inspect()
  if(view.open.visibleTools===0&&await detail.count()){
    await pause(700);await detail.scrollIntoViewIfNeeded({timeout:3000}).catch(()=>{});await pause(600);view.open=await inspect()
  }
  await shot(mode+'-open');persist()
 }
 report.stage='validate';persist()
 expect(report.handshake?.completed).toBe(true)
 expect(report.turns.length).toBe(cfg.turns)
 expect(report.turns.every((t:any)=>t.reason==='completed')).toBe(true)
 expect(report.restart?.exited).toBe(true)
 expect(report.restart?.restore?.length).toBeGreaterThan(0)
 expect(report.restart?.fresh).toBe(true)
 expect(report.restart?.same).toBe(true)
 expect(report.turns.at(-1).verifiedRead).toBe(true)
 expect(report.sessions).toHaveLength(1)
 expect(report.sends).toBe(N)
 expect(report.pageErrors).toEqual([])
 expect(report.turns.every((t:any)=>t.letters>0)).toBe(true)
 expect(report.turns.some((t:any)=>t.tools&&t.verifiedRead)).toBe(true)
 for(const view of Object.values(report.views) as any[]){
  expect(view.users).toBe(N)
  expect(view.initial.unique).toBe(N)
  expect(view.initial.displayedTurns).toContain(String(focus))
  expect(view.initial.over).toBe(0)
  expect(view.open.visibleTools).toBeGreaterThan(0)
 }
 report.stage='passed'
 } catch(e:any) {
  report.failed=String(e?.message??'').slice(0,220).replace(/[A-Za-z0-9_-]{36,}/g,'[id]')
  if(page&&process.platform==='darwin')await page.screenshot({path:join(dirname(cfg.out),'failed.png')}).catch(()=>{})
  throw e
 } finally {
  persist()
  try{await browser?.close()}finally{try{await host?.close()}finally{await server?.close()}}
 }
},3600000)
