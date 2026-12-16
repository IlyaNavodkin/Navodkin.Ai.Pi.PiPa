// Run after a full Electron build. The provider is an isolated localhost fixture;
// it returns only text and never requests a tool action or uses a real credential.
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { _electron } = require('playwright-core');
const { createPiFixture, fixtureModels } = require('../../spikes/pi/r04.cjs');

const repo=resolve(__dirname,'../..');
const instructions='Preserve this synthetic operator instruction.';
const design=(page,command)=>page.evaluate(command=>window.piPa.request(command),command);
const modeGroup=page=>page.getByRole('group',{name:'Доступ Pi в чате',exact:true});
async function openModes(page){
  if(!await modeGroup(page).isVisible())await page.locator('.pipa-mode-chooser > summary').click();
  await modeGroup(page).waitFor();
}
async function switchMode(page,mode){
  await openModes(page);
  await modeGroup(page).getByRole('button',{name:mode,exact:true}).click();
}
async function waitMode(page,mode) {
  await page.locator('.pipa-mode-chooser summary .pp-mode-dot[data-mode='+mode.toLowerCase()+']').waitFor();
  await page.waitForFunction(mode=>document.querySelector('[role="group"].chat-mode button[aria-pressed="true"]')?.textContent===mode,mode);
}
function envelope(call,{mode,tools,project}) {
  assert.deepEqual(call.tools.map(tool=>tool.name).sort(),[...tools].sort());
  const system=call.context.filter(m=>m.role==='system').map(m=>m.text).join('\n');
  const sections=[...system.matchAll(/<pi_pa>[\s\S]*?<\/pi_pa>/g)];const current=sections.at(-1)?.[0];
  assert.ok(current);assert.ok(Buffer.byteLength(current,'utf8')<=1024);
  assert.match(current,new RegExp(`Mode: ${mode}`));
  if(mode==='Ask')assert.match(current,/do not change files, run commands, or invoke write tools/);
  assert.doesNotMatch(current,/fixture-only-not-a-credential|devtools|\\\\\.\\pipe/);
  assert.equal(current.includes(project),false);assert.equal(current.includes(instructions),false);
  // Pi SDK 1.9 serializes the preamble as the leading paragraph.
  assert.match(system, /^You are a coding assistant running inside pi,/);
  for(const name of ['docs','cwd'])assert.match(system,new RegExp(`<${name}>`));
  assert.ok(system.includes(instructions));
  return current;
}
async function send(page,fixture,index,text,mode){
  await page.getByRole('textbox',{name:'Сообщение для Pi'}).fill(text);
  await page.getByRole('button',{name:'Отправить',exact:true}).click();
  const call=await fixture.waitFor(index);assert.equal(call.users.at(-1),text);
  if(index<=2){
    assert.equal(call.model,fixtureModels.reasoningModel);
    call.thinking('Этап агента '+mode);
  }
  call.reply(`fixture reply ${index}`);
  const row=page.locator(`.turn[data-mode="${mode}"][data-status="succeeded"]`).filter({has:page.getByText(text,{exact:true})});
  await row.getByText(`fixture reply ${index}`,{exact:true}).waitFor();
  if(index<=2){
    const block=row.locator('[data-feed=thinking]');
    await block.getByRole('button',{name:'Рассуждение Pi',exact:true}).click();
    assert.equal(await block.locator('.pp-thinking-text').textContent(),'Этап агента '+mode);
  }
  return call;
}
(async()=>{
  const root=await mkdtemp(join(tmpdir(),'pi-pa-desktop-mode-')), project=join(root,'project'), profile=join(root,'profile');
  const writeTools=['edit','write',...(process.platform==='win32'?['powershell']:process.platform==='darwin'?['bash']:[])];let app,fixture;
  async function launch(){
    app=await _electron.launch({executablePath:require('electron'),args:[repo],cwd:repo,env:{...fixture.environment,PIPA_PROFILE_DIR:profile},timeout:20000});
    const page=await require('./russian-window.cjs')(app);page.setDefaultTimeout(16000);return page;
  }
  async function openChat(page,title){await page.getByRole('button',{name:title,exact:true}).click();await page.getByRole('heading',{name:title,exact:true}).waitFor();}
  try {
    await mkdir(project);fixture=await createPiFixture(root,{toolDefinitions:true});
    let page=await launch();
    await app.evaluate(({dialog},folder)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[folder]})},project);
    await page.getByRole('button',{name:'Открыть папку',exact:true}).click();
    const [opened]=await page.waitForFunction(async()=>{const {projects}=await window.piPa.request({type:'snapshot'});return projects.length?projects:null;}).then(handle=>handle.jsonValue());
    await design(page,{type:'agent.save',id:'local-mode-fixture',expectedVersion:0,settings:{name:'Local mode fixture',description:'',avatar:'grid',avatarTone:'dusk',
      model:fixtureModels.provider+'/'+fixtureModels.reasoningModel,thinking:'low',instructions,piTools:['read',...writeTools],mcpTools:[]}});
    const {revisions}=await design(page,{type:'agent.publish',id:'local-mode-fixture',expectedVersion:1});
    const initial=await design(page,{type:'conversation.create',projectId:opened.id,agentRevisionId:revisions[0].id});
    await page.reload();await openChat(page,'Чат 1');await waitMode(page,'Work');
    const work=await send(page,fixture,1,'Work before asking','work');envelope(work,{mode:'Work',tools:['read',...writeTools],project});
    await switchMode(page,'Ask');await waitMode(page,'Ask');
    await page.locator('[data-mode-change="ask"]').waitFor();
    const ask1=await send(page,fixture,2,'A question in Ask','ask');const before=envelope(ask1,{mode:'Ask',tools:['read'],project});
    assert.equal(fixture.count,2,'Switching mode must not itself submit any model prompt.');
    await app.close();app=undefined;page=await launch();await openChat(page,'Work before asking');await waitMode(page,'Ask');
    const logged=await design(page,{type:'snapshot',conversationId:initial.id});
    assert.deepEqual(logged.turns.map(t=>t.mode),['work','ask']);assert.equal(logged.modeChanges?.[0].mode,'ask');
    assert.deepEqual(await page.locator('.transcript > li').evaluateAll(items=>items.map(i=>i.dataset.mode??i.dataset.modeChange)),['work','ask','ask']);
    const ask2=await send(page,fixture,3,'Ask after restart','ask');assert.equal(envelope(ask2,{mode:'Ask',tools:['read'],project}),before);
    await switchMode(page,'Work');await waitMode(page,'Work');
    const restored=await send(page,fixture,4,'Work restored','work');envelope(restored,{mode:'Work',tools:['read',...writeTools],project});
    assert.equal(fixture.count,4);
    if (process.platform === 'win32') {
      await page.getByRole('button', { name: 'Новый чат', exact: true }).click();
      await page.getByRole('heading', { name: 'Чат 2', exact: true }).waitFor();
      await waitMode(page, 'Work');
      await openModes(page);
      const workButton = modeGroup(page).getByRole('button', { name: 'Work', exact: true });
      const workHint = await workButton.getAttribute('title');
      assert.match(workHint, /доступных инструментов/);
      assert.doesNotMatch(workHint, /Windows|PowerShell|macOS|Linux/);
      await page.locator('.pipa-mode-chooser > summary').click();
      const plain = await send(page, fixture, 5, 'Ordinary Work', 'work');
      const readTools = ['read', 'grep', 'find', 'ls', 'ask_human'];
      const browserTools = ['tabs', 'snapshot', 'find', 'wait', 'hover', 'check', 'select', 'screenshot', 'headless', 'navigate', 'new_tab', 'select_tab',
        'fill_form','files_upload','files_drop','files_list','files_get',
        'frames','console','network_list','network_get','performance','audit','trace_start','trace_stop','trace_analyze',
        'cpu_start','cpu_stop','cpu_analyze','heap_snapshot','heap_summary','heap_query','heap_object','heap_compare',
        'close_tab', 'back', 'forward', 'reload', 'stop', 'click', 'fill', 'press', 'scroll', 'click_at', 'drag'].map(name => 'browser_' + name);
      assert.deepEqual(plain.tools.map(tool => tool.name).sort(),
        [...readTools, ...writeTools, ...browserTools, 'subagent','pipa_capabilities','pipa_agents','pipa_workflows','pipa_runs','pipa_artifacts','pipa_skills','pipa_projects','pipa_settings','pipa_diagnostics'].sort());
      await switchMode(page, 'Ask');
      await waitMode(page, 'Ask');
      const restricted = await send(page, fixture, 6, 'Ordinary Ask', 'ask');
      assert.deepEqual(restricted.tools.map(tool => tool.name).sort(), readTools.sort());
      assert.doesNotMatch(restricted.context.find(m=>m.role==='system')?.text??'',/pipa_workflows/);
      assert.equal(fixture.count, 6);
    }
    console.log('Electron + Pi SDK: chat modes, provider tools, history and restart passed.');
  } finally {try {await app?.close();} finally {await fixture?.close();await rm(root,{recursive:true,force:true,maxRetries:3});}}
})().catch(err=>{console.error(err);process.exitCode=1;});
