// Capture method counts and shapes at the stdio boundary. Never save payloads.
const fs = require('node:fs')
const {spawn} = require('node:child_process')
const {Transform} = require('node:stream')
const {createHash} = require('node:crypto')
const pending = new Map()
const log = row => fs.appendFileSync(process.env.FLOW_WIRE,JSON.stringify(row)+'\n')
const short = value => value && createHash('sha256').update(value).digest('hex').slice(0,12)
const child = spawn(process.argv[2],process.argv.slice(3),{stdio:'pipe',windowsHide:true})
log({type:'spawn',pid:child.pid})
function observe(tx) {
 let tail = ''
 return new Transform({transform(bytes,enc,cb){
   const lines=(tail+bytes.toString()).split('\n')
   tail=lines.pop()
   for(const line of lines){
     try{
       const m=JSON.parse(line), p=m.params??{}, v=m.result??{}
       if(tx&&m.method&&m.id!=null){
         pending.set(m.id,m.method)
         log({type:'request',pid:child.pid,method:m.method,sid:short(p.sessionId)})
       } else if(!tx&&m.id!=null&&!m.method&&pending.has(m.id)){
         const method=pending.get(m.id);pending.delete(m.id)
         log({type:'reply',method,ok:!m.error,sid:short(v.sessionId),stop:v.stopReason,
          ...(method==='initialize'?{name:v.agentInfo?.name,version:v.agentInfo?.version}:{}),code:m.error?.code})
       } else if(!tx&&m.method==='session/update'){
         const u=p.update??{}
         log({type:'update',kind:u.sessionUpdate,tool:u.kind,status:u.status,id:short(u.toolCallId),
            content:u.content?.type,bytes:Buffer.byteLength(u.content?.text??'')})
       }else if(!tx&&m.method) log({type:'agentRequest',method:m.method})
     }catch{}
   }
   cb(null,bytes)
 }})
}
process.stdin.pipe(observe(true)).pipe(child.stdin)
child.stdout.pipe(observe(false)).pipe(process.stdout)
child.stderr.resume()
child.stdin.on('error',()=>{})
child.on('error',e=>{log({type:'error',code:e.code});process.stdin.destroy();process.exitCode=1})
child.on('exit',(code,signal)=>{log({type:'exit',code,signal});process.stdin.destroy();process.exitCode=code??1})
for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.on(sig,()=>child.kill(sig))
