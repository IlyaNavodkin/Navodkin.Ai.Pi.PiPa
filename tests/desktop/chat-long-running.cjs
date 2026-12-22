// Real Electron and Pi SDK, fixture provider only. Each of the three operations
// streams for over six minutes concurrently, without contacting a paid provider.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mkdir,mkdtemp,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {_electron}=require('playwright-core');
const {createPiFixture}=require('../../spikes/pi/r04.cjs');
const {oldText,oldMarker,recentText,summaryText,nextText,verifyProjectedContext}=require('../../spikes/pi/compact.cjs');

const repo=resolve(__dirname,'../..');
const durationMs=370_000;

async function main(){
  const root=await mkdtemp(join(tmpdir(),'pipa-long-running-'));
  const project=join(root,'project');
  let fixture,app;
  try{
    await mkdir(project);
    fixture=await createPiFixture(root,{compaction:{enabled:true,reserveTokens:1024,keepRecentTokens:32}});
    app=await _electron.launch({executablePath:require('electron'),cwd:repo,args:[repo],env:{...fixture.environment,PIPA_PROFILE_DIR:join(root,'profile')}});
    const page=await require('./workflow-window.cjs')(app);
    page.setDefaultTimeout(15000);
    const errors=[];page.on('pageerror',error=>errors.push(error.message));
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]});},project);
    const button=name=>page.getByRole('button',{name,exact:true});
    await button('Открыть папку').click();await button('Новый чат').click();
    await page.getByRole('heading',{name:'Чат 1',exact:true}).waitFor();
    const ask=request=>page.evaluate(request=>window.piPa.request(request),request);
    const snapshot=id=>ask({type:'snapshot',conversationId:id});
    const first=(await ask({type:'snapshot'})).conversations[0];
    const manual=await ask({type:'conversation.create',projectId:first.projectId});
    const automatic=await ask({type:'conversation.create',projectId:first.projectId});
    const send=(chat,text)=>ask({type:'turn.send',conversationId:chat.id,requestId:randomUUID(),message:text});
    const status=async(chat,turnId,expected)=>page.waitForFunction(async({chatId,turnId,expected})=>{
      const state=await window.piPa.request({type:'snapshot',conversationId:chatId});
      return state.turns.find(turn=>turn.id===turnId)?.status===expected;
    },{chatId:chat.id,turnId,expected});
    const select=async chat=>{
      const row=page.locator(`[data-chat-id="${chat.id}"] .chat-button`);
      await row.click();await row.and(page.locator('[aria-current=true]')).waitFor();
    };
    const caption=()=>page.locator('.pp-activity-strip');
    let index=0;
    const nextCall=()=>fixture.waitFor(++index);
    async function completed(chat,message,reply,input=4000){
      const turn=await send(chat,message),call=await nextCall();
      assert.equal(call.users.at(-1),message);
      call.reply(reply,{input,output:100});await status(chat,turn.id,'succeeded');
    }

    await completed(manual,oldText,'Manual old');
    await completed(manual,recentText,'Manual recent');
    await completed(automatic,oldText,'Automatic old');

    const long=await send(first,'Long running fixture');
    const longCall=await nextCall();longCall.delta('Started ');
    const queued=await send(first,'Queued after long turn');
    await status(first,queued.id,'queued');
    await select(first);await caption().getByText('Пишет ответ…',{exact:true}).waitFor();

    const compact=await ask({type:'conversation.compact',conversationId:manual.id,requestId:randomUUID()});
    const manualCall=await nextCall();
    assert.ok(manualCall.context.some(item=>item.text.includes(oldMarker)));
    await select(manual);await caption().getByText('Pi сжимает контекст…',{exact:true}).waitFor();

    const auto=await send(automatic,recentText),recent=await nextCall();
    recent.reply('Automatic recent',{input:7500,output:100});
    const autoCall=await nextCall();
    assert.ok(autoCall.context.some(item=>item.text.includes(oldMarker)));
    await select(automatic);
    try{await caption().getByText('Pi сжимает контекст…',{exact:true}).waitFor();}
    catch(error){
      const state=(await snapshot(automatic.id)).turns.find(item=>item.id===auto.id);
      console.error('Automatic compaction status:',state?.status,state?.activity?.execution,await caption().allTextContents());
      throw error;
    }
    console.log('All three long operations started.');

    const started=performance.now();
    let lastReport=0;
    while(performance.now()-started<durationMs){
      await delay(Math.min(10_000,Math.max(1,durationMs-(performance.now()-started))));
      longCall.delta('progress ');manualCall.delta(' ');autoCall.delta(' ');
      const elapsed=Math.floor((performance.now()-started)/1000);
      if(elapsed-lastReport>=60||elapsed>=370){
        for(const [chat,turn] of [[first,long],[manual,compact],[automatic,auto]]){
          const observed=(await snapshot(chat.id)).turns.find(item=>item.id===turn.id);
          assert.equal(observed.status,'running',`Stopped at ${elapsed}s: ${observed.error}`);
          assert.notEqual(observed.activity?.execution?.checking,true,'Worker lost health checks');
        }
        lastReport=elapsed;
        console.log(`${elapsed}s: prompt, manual compaction and automatic compaction still running`);
      }
    }
    assert.ok(performance.now()-started>360_000);
    await select(automatic);
    await page.getByText(/Pi на связи. Последняя активность:/).waitFor();
    longCall.reply('Long final',{input:5,output:100});
    manualCall.reply(summaryText);autoCall.reply(summaryText);
    await status(first,long.id,'succeeded');await status(manual,compact.id,'succeeded');await status(automatic,auto.id,'succeeded');
    const next=await nextCall();assert.equal(next.users.at(-1),'Queued after long turn');next.reply('Queued final');
    await status(first,queued.id,'succeeded');
    for(const chat of [manual,automatic]){
      const turn=await send(chat,nextText),call=await nextCall();
      verifyProjectedContext(call);call.reply('Compacted context confirmed');await status(chat,turn.id,'succeeded');
    }
    for(const [chat,turn] of [[first,long],[manual,compact],[automatic,auto]]){
      const saved=(await snapshot(chat.id)).turns.find(item=>item.id===turn.id);
      assert.equal(saved.activity?.execution,undefined);
    }
    assert.deepEqual(errors,[]);
    console.log('All three operations completed after more than six minutes; queue and new compacted requests succeeded.');
  }finally{
    try{await app?.close();}finally{await fixture?.close();await rm(root,{recursive:true,force:true,maxRetries:3});}
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
