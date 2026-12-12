// Offline inference for the native agents' provider transports. No ACP messages are
// generated here. Only the agent chooses how its private tool events map to ACP.
const http=require('node:http'),path=require('node:path'),fs=require('node:fs'),crypto=require('node:crypto')
const {pathToFileURL}=require('node:url')
const {createRequire}=require('node:module')
const digest='2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2'
const toolIds = new Set([1,4,13,26,39,55,74,92,98,100])
function pick(tools, file) {
  const list=tools.flatMap(t=>t.functionDeclarations??t.function_declarations??[t.function??t])
  for (const name of ['Read','read','read_file','view_file','ReadFile','readFile','view','read_text_file','file_read','exec_command','shell_command','shell']) {
    const tool=list.find(t=>t.name===name)
    if (!tool)continue
    const schema=tool.input_schema??tool.parameters??tool.parametersJsonSchema??tool.parameters_json_schema??{}
    const props=schema.properties??{}
    const key=['file_path','filePath','path','AbsolutePath','absolute_path','target_file','file','TargetFile','FilePath','Path'].find(k=>props[k])
    if (key)return {name,args:{[key]:file}}
    const cmd=process.platform==='win32'?'Get-Content review.txt':'cat review.txt'
    if(name==='exec_command')return {name,args:{cmd}}
    if(name==='shell_command')return {name,args:{command:cmd}}
    if(name==='shell')return {name,args:{command:process.platform==='win32'?['powershell','-NoProfile','-Command',cmd]:['cat','review.txt']}}
  }
  return undefined
}
async function engine() {
 const r=process.env.FLOW_MODEL_ROOT
 const modelPath=path.join(r,'local.gguf')
 if(crypto.createHash('sha256').update(fs.readFileSync(modelPath)).digest('hex')!==digest)throw Error('Model digest mismatch')
 const m=createRequire(path.join(r,'package.json')).resolve('node-llama-cpp')
 const {getLlama,LlamaChatSession}=await import(pathToFileURL(m).href)
 const llama=await getLlama({gpu:process.platform==='darwin'?'metal':false,build:'never',progressLogs:false})
 const weights=await llama.loadModel({modelPath})
 const context=await weights.createContext({contextSize:1536,threads:4})
 let queue=Promise.resolve()
 return {close:async()=>{
    await queue
    await context.dispose()
    await weights.dispose()
    await llama.dispose()
   }, infer(prompt,budget) {
   const request = queue.then(async()=>{
    const seq=context.getSequence(), session=new LlamaChatSession({contextSequence:seq})
    try {
      const output=await session.prompt(prompt,{temperature:0.35,maxTokens:budget})
      if(!output.trim())throw Error('empty model output')
      return output.trim()
    } finally {session.dispose({disposeSequence:false});await seq.dispose()}
   })
   queue=request.catch(()=>{})
   return request
 }}
}
exports.start=async function(route) {
 const llm=await engine()
 let state={n:0,question:'Select a short title for the session.',read:false}, idx=0
 const requests=[],toolsSeen=new Set()
 async function respond(req,res){
   let raw='';for await(const chunk of req) raw+=chunk
   const q=state,body=JSON.parse(raw||'{}'),p=req.url.split('?')[0],model=body.model??'local'
   const done=x=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(x))}
   if(p.endsWith('count_tokens'))return done({input_tokens:Math.ceil(raw.length/4)})
   if(p.endsWith('countTokens'))return done({totalTokens:Math.ceil(raw.length/4)})
   if(req.method!=='POST')return done(p.includes('v1beta')?{models:[{name:'models/gemini-3-flash',supportedGenerationMethods:['generateContent']}]}:{object:'list',data:[{id:'model',object:'model'}]})
   const kind=p.includes('messages')?'anthropic':p.includes('responses')?'responses':p.includes('chat/completions')?'chat':/generateContent/i.test(p)?'gemini':'other'
   if(kind==='other'){res.writeHead(404);return res.end()}
   const i=++idx
   const tools=body.tools??[]
   for(const t of tools.flatMap(t=>t.functionDeclarations??t.function_declarations??[t.function??t]))if(typeof t.name==='string')toolsSeen.add(t.name)
   const requestTask=raw.includes(q.key)
   const entry={n:q.n,kind,task:requestTask,tools:tools.length,resultSeen:!!q.marker&&raw.includes(q.marker)}
   requests.push(entry)
   const tool=toolIds.has(q.n)&&!q.read&&requestTask?pick(tools,q.file):undefined
   if(tool){q.read=true;entry.call=tool.name}
   const uid='call_local_'+i
   let text=''
   if(!tool){
     const fromModelInput=raw.match(/FLOW_[A-Z]+_\d{3} [^"\\\n]{3,210}/g)
     const question=fromModelInput?.findLast(x=>x.includes(q.key))??q.question
     const context=entry.resultSeen?'The read-only report includes '+q.marker+'. ':''
     text=await llm.infer('Give a short, useful answer. '+context+question,q.read?45:18)
     entry.modelOutputHash=crypto.createHash('sha256').update(text).digest('hex').slice(0,16)
   }
   let reply,events=[]
   if(kind==='anthropic'){
    const block=tool?{type:'tool_use',id:uid,name:tool.name,input:tool.args}:{type:'text',text}
    const msg={id:'msg_'+i,model,type:'message',role:'assistant',content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:10,output_tokens:0}}
    const stop=tool?'tool_use':'end_turn'
    reply={...msg,content:[block],stop_reason:stop}
    events=[['message_start',{message:msg}],['content_block_start',{index:0,content_block:tool?{...block,input:{}}:{type:'text',text:''}}],['content_block_delta',{index:0,delta:tool?{type:'input_json_delta',partial_json:JSON.stringify(tool.args)}:{type:'text_delta',text}}],['content_block_stop',{index:0}],['message_delta',{delta:{stop_reason:stop,stop_sequence:null},usage:{output_tokens:Math.ceil(text.length/4)+1}}],['message_stop',{}]]
   }else if(kind==='responses'){
    const part={type:'output_text',text,annotations:[]}
    const item=tool?{type:'function_call',id:'fc_'+i,name:tool.name,call_id:uid,arguments:JSON.stringify(tool.args),status:'completed'}:{type:'message',id:'msg_'+i,role:'assistant',status:'completed',content:[part]}
    reply={id:'resp_'+i,object:'response',created_at:Math.floor(Date.now()/1000),model,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:5,total_tokens:15}}
    const delta=tool?[['response.function_call_arguments.delta',{item_id:item.id,output_index:0,delta:item.arguments}],['response.function_call_arguments.done',{item_id:item.id,output_index:0,arguments:item.arguments}]]:[['response.content_part.added',{output_index:0,content_index:0,part:{...part,text:''}}],['response.output_text.delta',{output_index:0,content_index:0,item_id:item.id,delta:text}],['response.output_text.done',{output_index:0,content_index:0,item_id:item.id,text}],['response.content_part.done',{output_index:0,content_index:0,item_id:item.id,part}]]
    events=[['response.created',{response:{...reply,status:'in_progress',output:[]}}],['response.output_item.added',{output_index:0,item:{...item,status:'in_progress',...(tool?{arguments:''}:{content:[]})}}],...delta,['response.output_item.done',{output_index:0,item}],['response.completed',{response:reply}]]
   }else if(kind==='gemini'){
    const part=tool?{functionCall:{name:tool.name,args:tool.args}}:{text}
    reply={candidates:[{content:{role:'model',parts:[part]},finishReason:'STOP',index:0}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:5,totalTokenCount:15},modelVersion:'gemini-3-flash',responseId:'local'+i}
    if(p.includes('streamGenerateContent')){res.writeHead(200,{'Content-Type':'text/event-stream'});return res.end('data: '+JSON.stringify(reply)+'\n\n')}
    return done(reply)
   }else{
    const base={id:'chat_'+i,created:Math.floor(Date.now()/1000),model,object:'chat.completion.chunk'}
    const fn=tool?{id:uid,type:'function',function:{name:tool.name,arguments:JSON.stringify(tool.args)}}:null
    const stop=tool?'tool_calls':'stop'
    const block=fn?{tool_calls:[fn]}:{content:text}
    reply={...base,object:'chat.completion',choices:[{index:0,message:{role:'assistant',...block},finish_reason:stop}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15}}
    if(body.stream){res.writeHead(200,{'Content-Type':'text/event-stream'});for(const choice of [{index:0,delta:{role:'assistant',...(fn?{tool_calls:[{index:0,...fn}]}:block)},finish_reason:null},{index:0,delta:{},finish_reason:stop}])res.write('data: '+JSON.stringify({...base,choices:[choice]})+'\n\n');return res.end('data: [DONE]\n\n')}
   }
   if(!body.stream)return done(reply)
   res.writeHead(200,{'Content-Type':'text/event-stream'})
   events.forEach(([type,data],j)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data,...(kind==='responses'?{sequence_number:j+1}:{})})+'\n\n'));res.end()
 }
 const server=http.createServer((req,res)=>respond(req,res).catch(e=>{console.error('Local inference failure',e.message.slice(0,100));res.writeHead(500);res.end()}))
 await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
 return {url:'http://127.0.0.1:'+server.address().port,requests, tools:()=>[...toolsSeen],setTurn:v=>{state={...v,read:false}},async close(){server.closeAllConnections();await new Promise(r=>server.close(r));await llm.close()}}
}
