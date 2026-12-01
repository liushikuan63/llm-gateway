// Owned IPC fixtures only: suffix discovery, fee distinctions and maintenance controls.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

async function verifyCatalogMaintenance(browser,baseUrl,output,errors,fixture) {
 const context=await browser.newContext({viewport:{width:1180,height:1800},reducedMotion:'reduce',serviceWorkers:'block'});
 const unexpectedRequests=[];
 await context.route('**/*',route=>{
  const origin=new URL(route.request().url()).origin;
  if(origin===new URL(baseUrl).origin)return route.fallback();
  unexpectedRequests.push(origin);return route.abort('blockedbyclient');
 });
 await context.addInitScript(fixture);
 await context.addInitScript(()=>{
  const stored=localStorage.getItem('owned-catalog-settings');
  window.__fixtureConfig.catalog_maintenance=stored?JSON.parse(stored):{enabled:false,provider_ids:[]};
  const calls=[];const now=Date.now();let resolveScan;
  window.__catalogFixture={calls,failSave:false,failScan:false,hold:false,holdState:!stored,pendingStates:[],holdSave:false,releaseSave:null,failState:new URL(location.href).searchParams.has('ownedCatalogReadFailure'),added:205,parentLoads:0};
  const entry=(id,fee,extra={})=>({upstream_id:id,name:id,context_window:32768,model_type:'chat',fee_status:fee,fee_reason_codes:[],source_contract:'openrouter_full_v1',observed_at:now,fee_expires_at:fee==='free'?now+86400000:null,lifecycle:'active',missing_confirmations:0,free_name_hint:id.endsWith(':free'),aliases:[],...extra});
  const entries=[entry('owned/zero:free','free',{aliases:[{alias:'user-alias',enabled:false,managed_by:'catalog',user_override:'disabled'}]}),entry('owned/paid:free','paid'),entry('owned/unknown:free','unknown'),entry('owned/expired','free',{fee_expires_at:now-1,lifecycle:'soft_offline',missing_confirmations:2}),entry('owned/other','unknown')];
  const state=()=>({settings:structuredClone(window.__fixtureConfig.catalog_maintenance),statuses:[{provider_id:'openrouter',status:resolveScan?'running':'complete',last_attempt_at:now,last_complete_success_at:now-1000,next_due_at:now+86400000,next_retry_at:null,failure_kind:null,warning_codes:[],counters:{added:window.__catalogFixture.added,updated:209,configured:3,revoked:11,missing_pending:107,soft_offline:31},run_id:'fixture-run',fence:1,clock_anomaly:false,runtime_pending:false}]});
  const original=window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke=async(command,args)=>{
   if(command==='list_providers')window.__catalogFixture.parentLoads++;
   if(!['catalog_maintenance_status','save_catalog_maintenance','catalog_inventory','scan_catalog_maintenance','cancel_catalog_maintenance'].includes(command))return original(command,args);
   calls.push({command,args:structuredClone(args??{})});
   if(command==='catalog_maintenance_status'){
    const snapshot=state();
    if(window.__catalogFixture.holdState)return new Promise((resolve,reject)=>window.__catalogFixture.pendingStates.push({snapshot,resolve,reject}));
    if(window.__catalogFixture.failState)throw Error('owned current catalog read failure');
    return snapshot;
   }
   if(command==='save_catalog_maintenance'){
    if(window.__catalogFixture.holdSave)await new Promise(resolve=>window.__catalogFixture.releaseSave=resolve);
    if(window.__catalogFixture.failSave)throw Error('owned disk failure');
    window.__fixtureConfig.catalog_maintenance=structuredClone(args.settings);
    localStorage.setItem('owned-catalog-settings',JSON.stringify(args.settings));return state();
   }
   if(command==='catalog_inventory'){
    const query=args.query.trim().toLowerCase();
    const filtered=entries.filter(e=>(!args.freeNameOnly||e.free_name_hint)&&(!query||e.name.toLowerCase().includes(query)));
    return{entries:filtered.slice(args.offset,args.offset+100),total:filtered.length,offset:args.offset,limit:100};
   }
   if(command==='scan_catalog_maintenance'){
    if(window.__catalogFixture.failScan)throw Error('owned catalog scan failure');
    if(window.__catalogFixture.hold)return new Promise(resolve=>{resolveScan=resolve;});
    return{status:'complete',summary:{applied:true,added:5,configured:1,revoked:0},failure_kind:null};
   }
   if(command==='cancel_catalog_maintenance'){
    const resolve=resolveScan;resolveScan=null;if(resolve)resolve({status:'cancelled',summary:null,failure_kind:'cancelled'});return !!resolve;
   }
  };
 });
 const page=await context.newPage();const consoleErrors=[];
 page.on('pageerror',e=>errors.push(`catalog-ui: ${e.message}`));page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text());});
 const proof={passed:false,fixture:true,native:false,checks:[],screenshots:[],unexpectedRequests};
 const open=async(suffix='')=>{await page.goto(baseUrl+suffix);await page.locator('.boot-splash').waitFor({state:'hidden'});await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'供应商',exact:true}).click();await page.getByRole('region',{name:'自动模型目录维护'}).waitFor();};
 const settleStates=failure=>page.evaluate(async failure=>{
  const pending=window.__catalogFixture.pendingStates.splice(0);
  for(const item of pending)failure?item.reject(Error(failure)):item.resolve(item.snapshot);
  await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
  return pending.length;
 },failure??null);
 try {
  await open();const panel=page.getByRole('region',{name:'自动模型目录维护'});
  // hasText uses textContent: <br> does not insert whitespace there.
  const fee=text=>panel.locator('tbody tr > td:nth-child(2)').filter({hasText:new RegExp(`^${text}`)});
  await fee('已确证免费').waitFor();
  assert.equal(await fee('收费').count(),1);
  assert.equal(await fee('费用未知').count(),2);
  assert.equal(await fee('免费观察已过期').count(),1);
  assert((await panel.innerText()).includes('已软下线（缺失确认 2）'));
  assert((await panel.innerText()).includes('user-alias · 目录管理 · 禁用 · disabled'));
  assert.equal(await page.evaluate(()=>window.__catalogFixture.calls.filter(c=>c.command==='scan_catalog_maintenance').length),0);
  proof.checks.push('initial-load-is-local-and-free-paid-unknown-expired-disabled-lifecycle-are-distinct');
  await page.waitForFunction(()=>window.__catalogFixture.pendingStates.length>0);
  proof.delayedInitial={snapshots:await page.evaluate(()=>window.__catalogFixture.pendingStates.map(item=>item.snapshot.settings))};
  assert(proof.delayedInitial.snapshots.every(settings=>!settings.enabled&&settings.provider_ids.length===0));
  assert(await panel.getByRole('checkbox',{name:'启用自动目录维护',exact:true}).isDisabled());
  await page.evaluate(()=>window.__catalogFixture.holdState=false);
  await panel.getByRole('button',{name:'刷新本地状态',exact:true}).click();
  await panel.getByText('新增 205 / 更新 209 / 撤销免费资格 11 / 自动配置 3',{exact:true}).waitFor();
  await panel.getByText('待确认 107 / 新增软下线 31',{exact:true}).waitFor();
  const automatic=panel.getByRole('checkbox',{name:'启用自动目录维护',exact:true});
  const supplier=panel.getByRole('checkbox',{name:'OpenRouter',exact:true});
  const save=panel.getByRole('button',{name:'保存目录维护配置',exact:true});
  await automatic.focus();await page.keyboard.press('Space');assert(await automatic.isChecked());
  await page.keyboard.press('Tab');assert(await supplier.evaluate(el=>el===document.activeElement));
  await page.keyboard.press('Space');assert(await supplier.isChecked());
  const remaining=(await panel.locator('fieldset input[type="checkbox"]').count())-1;
  for(let i=0;i<remaining;i++)await page.keyboard.press('Tab');
  assert(await save.evaluate(el=>el===document.activeElement),'Tab sequence reaches the adjacent save control');
  await page.keyboard.press('Enter');
  await panel.getByRole('status').filter({hasText:'维护配置已保存'}).waitFor();
  proof.delayedInitial.saved=await page.evaluate(()=>({memory:structuredClone(window.__fixtureConfig.catalog_maintenance),persisted:JSON.parse(localStorage.getItem('owned-catalog-settings'))}));
  assert.deepEqual(proof.delayedInitial.saved.memory,{enabled:true,provider_ids:['openrouter']});
  assert.deepEqual(proof.delayedInitial.saved.persisted,proof.delayedInitial.saved.memory);
  assert.equal(await settleStates(),proof.delayedInitial.snapshots.length);
  proof.delayedInitial.after={automatic:await automatic.isChecked(),saveDisabled:await save.isDisabled(),...await page.evaluate(()=>({memory:structuredClone(window.__fixtureConfig.catalog_maintenance),persisted:JSON.parse(localStorage.getItem('owned-catalog-settings'))}))};
  assert.deepEqual(proof.delayedInitial.after.memory,proof.delayedInitial.saved.memory);
  assert.deepEqual(proof.delayedInitial.after.persisted,proof.delayedInitial.saved.persisted);
  assert.equal(proof.delayedInitial.after.automatic,true,'late initial snapshot must not overwrite the saved catalog draft');
  assert.equal(proof.delayedInitial.after.saveDisabled,true,'late initial snapshot must not replace the confirmed saved catalog view');
  proof.checks.push('late-initial-snapshot-cannot-overwrite-saved-draft-or-confirmed-view-and-persisted-settings-stay-unchanged');
  await open();await panel.getByRole('checkbox',{name:'启用自动目录维护',exact:true}).waitFor();
  assert(await panel.getByRole('checkbox',{name:'启用自动目录维护',exact:true}).isChecked());
  assert(await panel.getByRole('checkbox',{name:'OpenRouter',exact:true}).isChecked());
  await panel.getByText('新增 205 / 更新 209 / 撤销免费资格 11 / 自动配置 3',{exact:true}).waitFor();
  await panel.getByText('待确认 107 / 新增软下线 31',{exact:true}).waitFor();
  await panel.getByRole('button',{name:'刷新本地状态',exact:true}).click();
  await panel.getByText('待确认 107 / 新增软下线 31',{exact:true}).waitFor();
  proof.checks.push('Space-Tab-Enter-save-and-reload-refresh-readback-of-persisted-counters-not-visible-page-totals');
  const refreshLocal=panel.getByRole('button',{name:'刷新本地状态',exact:true});
  const counter=added=>panel.getByText(`新增 ${added} / 更新 209 / 撤销免费资格 11 / 自动配置 3`,{exact:true});
  await automatic.uncheck();
  await page.evaluate(()=>{window.__catalogFixture.holdSave=true;window.__catalogFixture.holdState=true;});
  await save.click();
  await page.waitForFunction(()=>typeof window.__catalogFixture.releaseSave==='function');
  await refreshLocal.click();
  await page.waitForFunction(()=>window.__catalogFixture.pendingStates.length===1);
  proof.readDuringSave={snapshot:await page.evaluate(()=>window.__catalogFixture.pendingStates[0].snapshot.settings)};
  assert.deepEqual(proof.readDuringSave.snapshot,{enabled:true,provider_ids:['openrouter']});
  await page.evaluate(()=>{
   const state=window.__catalogFixture;state.holdSave=false;state.holdState=false;
   const release=state.releaseSave;state.releaseSave=null;release();
  });
  await panel.getByRole('status').filter({hasText:'维护配置已保存'}).waitFor();
  await page.waitForFunction(()=>window.__fixtureConfig.catalog_maintenance.enabled===false);
  assert.equal(await settleStates(),1);
  proof.readDuringSave.after={automatic:await automatic.isChecked(),saveDisabled:await save.isDisabled(),...await page.evaluate(()=>({memory:structuredClone(window.__fixtureConfig.catalog_maintenance),persisted:JSON.parse(localStorage.getItem('owned-catalog-settings'))}))};
  assert.deepEqual(proof.readDuringSave.after.memory,{enabled:false,provider_ids:['openrouter']});
  assert.deepEqual(proof.readDuringSave.after.persisted,proof.readDuringSave.after.memory);
  assert.equal(proof.readDuringSave.after.automatic,false);
  assert.equal(proof.readDuringSave.after.saveDisabled,true,'a read started during save must not replace its confirmed view');
  proof.checks.push('read-started-during-save-cannot-replace-the-confirmed-save-result');
  await automatic.check();await save.click();
  await page.waitForFunction(()=>window.__fixtureConfig.catalog_maintenance.enabled===true);
  await panel.getByRole('status').filter({hasText:'维护配置已保存'}).waitFor();
  assert(await save.isDisabled());
  await page.evaluate(()=>{window.__catalogFixture.holdState=true;window.__catalogFixture.added=206;});
  await refreshLocal.click();
  await page.waitForFunction(()=>window.__catalogFixture.pendingStates.length===1);
  proof.refreshRace={held:await page.evaluate(()=>window.__catalogFixture.pendingStates[0].snapshot.statuses[0].counters.added)};
  assert.equal(proof.refreshRace.held,206);
  await page.evaluate(()=>{window.__catalogFixture.holdState=false;window.__catalogFixture.added=207;});
  await refreshLocal.click();await counter(207).waitFor();
  assert.equal(await settleStates(),1);
  assert(await counter(207).isVisible(),'a late successful refresh must not overwrite newer counters');
  proof.refreshRace.after=await counter(207).innerText();
  proof.checks.push('newest-refresh-wins-over-an-older-successful-snapshot');
  await page.evaluate(()=>window.__catalogFixture.holdState=true);
  await refreshLocal.click();
  await page.waitForFunction(()=>window.__catalogFixture.pendingStates.length===1);
  await page.evaluate(()=>{window.__catalogFixture.holdState=false;window.__catalogFixture.added=208;});
  await refreshLocal.click();await counter(208).waitFor();
  assert.equal(await settleStates('owned superseded catalog read failure'),1);
  proof.staleFailure={alerts:await panel.getByRole('alert').allTextContents(),counter:await counter(208).innerText()};
  assert.deepEqual(proof.staleFailure.alerts,[],'an obsolete read failure must not replace a newer successful view');
  proof.checks.push('superseded-read-error-is-ignored-after-a-newer-success');
  await page.evaluate(()=>window.__catalogFixture.holdState=true);
  await refreshLocal.click();
  await page.waitForFunction(()=>window.__catalogFixture.pendingStates.length===1);
  await page.evaluate(()=>{window.__catalogFixture.holdState=false;window.__catalogFixture.failState=true;});
  await refreshLocal.click();
  const currentFailure=panel.getByRole('alert').filter({hasText:'owned current catalog read failure'});
  await currentFailure.waitFor();
  proof.currentFailure={before:await currentFailure.innerText()};
  assert.equal(await settleStates(),1);
  assert(await currentFailure.isVisible(),'an older success must not erase the newest read failure');
  proof.currentFailure.after=await currentFailure.innerText();
  await page.evaluate(()=>{window.__catalogFixture.failState=false;window.__catalogFixture.added=205;});
  await refreshLocal.click();await counter(205).waitFor();
  proof.currentFailure.recoveryAlerts=await panel.getByRole('alert').allTextContents();
  assert.deepEqual(proof.currentFailure.recoveryAlerts,[]);
  proof.checks.push('current-read-error-remains-visible-until-a-successful-retry');
  proof.saveReadFailures=[];
  for(const interleaved of [true,false]){
   const enabled=!(await automatic.isChecked());
   await automatic.setChecked(enabled);
   await page.evaluate(()=>{window.__catalogFixture.holdSave=true;window.__catalogFixture.holdState=true;});
   await save.click();
   await page.waitForFunction(()=>typeof window.__catalogFixture.releaseSave==='function');
   await refreshLocal.click();
   await page.waitForFunction(()=>window.__catalogFixture.pendingStates.length===1);
   if(interleaved){
    await page.evaluate(async()=>{
     const state=window.__catalogFixture;state.holdSave=false;state.holdState=false;
     state.pendingStates.splice(0)[0].reject(Error('owned catalog interleaved read failure'));
     const release=state.releaseSave;state.releaseSave=null;release();
     await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);
    });
   }else{
    assert.equal(await settleStates('owned catalog read before save completed'),1);
    await panel.getByRole('alert').filter({hasText:'owned catalog read before save completed'}).waitFor();
    await page.evaluate(()=>{
     const state=window.__catalogFixture;state.holdSave=false;state.holdState=false;
     const release=state.releaseSave;state.releaseSave=null;release();
    });
   }
   await panel.getByRole('status').filter({hasText:'维护配置已保存'}).waitFor();
   const result={interleaved,automatic:await automatic.isChecked(),saveDisabled:await save.isDisabled(),alerts:await panel.getByRole('alert').allTextContents(),...await page.evaluate(()=>({memory:structuredClone(window.__fixtureConfig.catalog_maintenance),persisted:JSON.parse(localStorage.getItem('owned-catalog-settings'))}))};
   proof.saveReadFailures.push(result);
   assert.equal(result.automatic,enabled);assert.equal(result.saveDisabled,true);
   assert.deepEqual(result.memory,{enabled,provider_ids:['openrouter']});assert.deepEqual(result.persisted,result.memory);
   assert.deepEqual(result.alerts,[],'a read error must not remain after the save that supersedes it succeeds');
  }
  proof.checks.push('save-clears-earlier-read-errors-and-same-turn-rejection-cannot-write-after-save');
  await panel.getByRole('checkbox',{name:'只看 free 名称特征',exact:true}).check();
  await panel.getByText('匹配 3 项，显示 1–3',{exact:true}).waitFor();
  assert.equal(await fee('收费').count(),1);
  await panel.getByRole('textbox',{name:'搜索本地模型库存',exact:true}).fill('paid');
  await panel.getByText('匹配 1 项，显示 1–1',{exact:true}).waitFor();
  assert.equal(await fee('已确证免费').count(),0);
  assert.equal(await page.evaluate(()=>window.__catalogFixture.calls.filter(c=>c.command==='scan_catalog_maintenance').length),0);
  proof.checks.push('free-suffix-search-keeps-paid-and-unknown-visible-without-fee-promotion-or-network-read');
  await panel.getByRole('button',{name:'手动读取目录',exact:true}).click();
  await panel.getByRole('status').filter({hasText:'新增5，自动配置1'}).waitFor();
  assert.equal(await page.evaluate(()=>window.__catalogFixture.calls.filter(c=>c.command==='scan_catalog_maintenance').length),1);
  await page.evaluate(()=>window.__catalogFixture.hold=true);
  await panel.getByRole('button',{name:'手动读取目录',exact:true}).click();
  await panel.getByRole('button',{name:'取消扫描',exact:true}).click();
  await panel.getByRole('status').filter({hasText:/已取消|已请求取消/}).waitFor();
  await panel.getByRole('button',{name:'手动读取目录',exact:true}).waitFor({state:'visible'});
  await page.waitForFunction(()=>window.__catalogFixture.calls.some(c=>c.command==='cancel_catalog_maintenance'));
  proof.checks.push('explicit-manual-read-and-cancellation-use-the-same-provider-id');
  await page.waitForFunction(()=>{
   const calls=window.__catalogFixture.calls;
   return calls.findLastIndex(call=>call.command==='catalog_inventory')>calls.findLastIndex(call=>call.command==='cancel_catalog_maintenance');
  });
  await panel.getByRole('status').filter({hasText:'正在读取本地库存'}).waitFor({state:'hidden'});
  const scanReadCounts=()=>page.evaluate(()=>({parentLoads:window.__catalogFixture.parentLoads,inventoryReads:window.__catalogFixture.calls.filter(call=>call.command==='catalog_inventory').length}));
  await page.evaluate(()=>window.__catalogFixture.hold=false);
  proof.scanSaveInterleavings=[];
  for(const failure of [null,'owned scan-state superseded failure']){
   await automatic.uncheck();
   await page.evaluate(()=>window.__catalogFixture.holdState=true);
   await panel.getByRole('button',{name:'手动读取目录',exact:true}).click();
   await page.waitForFunction(()=>window.__catalogFixture.pendingStates.length===1);
   const snapshot=await page.evaluate(()=>window.__catalogFixture.pendingStates[0].snapshot.settings);
   assert.equal(snapshot.enabled,true);
   await page.evaluate(()=>{window.__catalogFixture.holdState=false;window.__catalogFixture.added=211;});
   await save.click();
   await panel.getByRole('status').filter({hasText:'维护配置已保存'}).waitFor();
   await counter(211).waitFor();
   assert.equal(await settleStates(failure),1);
   const after={failure,automatic:await automatic.isChecked(),saveDisabled:await save.isDisabled(),alerts:await panel.getByRole('alert').allTextContents(),...await page.evaluate(()=>({memory:structuredClone(window.__fixtureConfig.catalog_maintenance),persisted:JSON.parse(localStorage.getItem('owned-catalog-settings'))}))};
   assert.equal(after.automatic,false);assert.equal(after.saveDisabled,true);assert.deepEqual(after.alerts,[]);
   assert.deepEqual(after.memory,{enabled:false,provider_ids:['openrouter']});assert.deepEqual(after.persisted,after.memory);
   assert(await counter(211).isVisible(),'a scan-state read superseded by save must not overwrite saved counters');
   proof.scanSaveInterleavings.push(after);
   await automatic.check();await save.click();
   await panel.getByRole('status').filter({hasText:'维护配置已保存'}).waitFor();
  }
  proof.checks.push('scan-state-success-and-error-superseded-by-save-preserve-the-saved-view-draft-and-storage');
  proof.unmountedStateReads=[];
  for(const failure of [null,'owned unmounted scan-state failure']){
   await page.evaluate(()=>window.__catalogFixture.holdState=true);
   await panel.getByRole('button',{name:'手动读取目录',exact:true}).click();
   await page.waitForFunction(()=>window.__catalogFixture.pendingStates.length===1);
   await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'本地诊断',exact:true}).click();
   await panel.waitFor({state:'detached'});
   const before=await scanReadCounts();
   assert.equal(await settleStates(failure),1);
   const after=await scanReadCounts();
   proof.unmountedStateReads.push({failure,before,after});
   assert.deepEqual(after,before,'a scan-state result after unmount must not reload the parent or inventory');
   assert.equal(await page.getByRole('alert').filter({hasText:'owned unmounted scan-state failure'}).count(),0);
   await page.evaluate(()=>{window.__catalogFixture.holdState=false;window.__catalogFixture.added=205;});
   await page.getByRole('navigation',{name:'主导航'}).getByRole('button',{name:'供应商',exact:true}).click();
   await counter(205).waitFor();await fee('已确证免费').waitFor();
  }
  proof.checks.push('unmounted-scan-state-success-and-error-never-trigger-parent-or-inventory-reloads');
  await page.waitForFunction(()=>!Array.from(document.querySelectorAll('.catalog-maintenance [role="status"]')).some(el=>el.textContent.includes('正在读取本地库存')));
  proof.scanFailure={before:await scanReadCounts(),stateReads:await page.evaluate(()=>window.__catalogFixture.calls.filter(call=>call.command==='catalog_maintenance_status').length)};
  await page.evaluate(()=>window.__catalogFixture.failScan=true);
  await panel.getByRole('button',{name:'手动读取目录',exact:true}).click();
  await panel.getByRole('alert').filter({hasText:'扫描失败：owned catalog scan failure'}).waitFor();
  assert.deepEqual(await scanReadCounts(),proof.scanFailure.before,'a rejected scan IPC must not start follow-up reads');
  assert.equal(await page.evaluate(()=>window.__catalogFixture.calls.filter(call=>call.command==='catalog_maintenance_status').length),proof.scanFailure.stateReads);
  assert.equal(await panel.getByRole('status').filter({hasText:'新增5，自动配置1'}).count(),0);
  await page.evaluate(()=>window.__catalogFixture.failScan=false);
  proof.checks.push('rejected-scan-ipc-is-labelled-as-scan-failure-and-never-starts-state-or-inventory-reads');
  proof.scanReadFailure={before:await scanReadCounts()};
  await page.evaluate(()=>{window.__catalogFixture.hold=false;window.__catalogFixture.failState=true;});
  await panel.getByRole('button',{name:'手动读取目录',exact:true}).click();
  await panel.getByRole('alert').filter({hasText:'扫描后状态读取失败：owned current catalog read failure'}).waitFor();
  await page.evaluate(async()=>{await new Promise(requestAnimationFrame);await new Promise(requestAnimationFrame);});
  proof.scanReadFailure.after=await scanReadCounts();
  assert.deepEqual(proof.scanReadFailure.after,proof.scanReadFailure.before,'a failed scan-state read must stop inventory refresh and the parent reload');
  await page.evaluate(()=>window.__catalogFixture.failState=false);
  await panel.getByRole('button',{name:'手动读取目录',exact:true}).click();
  await panel.getByRole('status').filter({hasText:'新增5，自动配置1'}).waitFor();
  await page.waitForFunction(before=>window.__catalogFixture.parentLoads>before,proof.scanReadFailure.before.parentLoads);
  proof.scanReadFailure.recovered=await scanReadCounts();
  assert.deepEqual(await panel.getByRole('alert').allTextContents(),[]);
  proof.checks.push('failed-scan-state-read-keeps-the-error-and-stops-follow-up-refresh-until-retry');
  await page.evaluate(()=>window.__catalogFixture.failSave=true);
  await automatic.focus();await page.keyboard.press('Space');
  for(let i=0;i<remaining+1;i++)await page.keyboard.press('Tab');
  assert(await save.evaluate(el=>el===document.activeElement));await page.keyboard.press('Enter');
  await panel.getByRole('alert').filter({hasText:'owned disk failure'}).waitFor();
  assert.equal(await page.evaluate(()=>window.__fixtureConfig.catalog_maintenance.enabled),true);
  proof.checks.push('failed-save-keeps-previous-persisted-settings');
  await page.evaluate(()=>window.__catalogFixture.added=210);
  await refreshLocal.click();await counter(210).waitFor();
  proof.failedSaveRefresh={draft:await automatic.isChecked(),saveEnabled:await save.isEnabled(),...await page.evaluate(()=>({memory:structuredClone(window.__fixtureConfig.catalog_maintenance),persisted:JSON.parse(localStorage.getItem('owned-catalog-settings'))}))};
  assert.equal(proof.failedSaveRefresh.draft,false,'a refresh must preserve the unsaved draft after a failed save');
  assert.equal(proof.failedSaveRefresh.saveEnabled,true);
  assert.deepEqual(proof.failedSaveRefresh.memory,{enabled:true,provider_ids:['openrouter']});
  assert.deepEqual(proof.failedSaveRefresh.persisted,proof.failedSaveRefresh.memory);
  proof.checks.push('refresh-after-failed-save-preserves-the-draft-and-the-last-persisted-settings');
  await open();await fee('已确证免费').waitFor();
  await panel.screenshot({path:path.join(output,'catalog-maintenance-light.png')});proof.screenshots.push('catalog-maintenance-light.png');
  await page.getByRole('button',{name:'切换到深色主题',exact:true}).click();
  await page.waitForFunction(()=>document.documentElement.dataset.theme==='dark');
  await panel.screenshot({path:path.join(output,'catalog-maintenance-dark.png')});proof.screenshots.push('catalog-maintenance-dark.png');
  await page.setViewportSize({width:390,height:2300});
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'catalog panel must not widen the document');
  await panel.screenshot({path:path.join(output,'catalog-maintenance-390.png')});proof.screenshots.push('catalog-maintenance-390.png');
  const inventoryRegion=panel.getByRole('region',{name:'模型目录库存',exact:true});
  proof.mobileTableBefore=await inventoryRegion.evaluate(el=>({clientWidth:el.clientWidth,scrollWidth:el.scrollWidth,scrollLeft:el.scrollLeft}));
  assert(proof.mobileTableBefore.scrollWidth>proof.mobileTableBefore.clientWidth,'the mobile inventory keeps a readable table width in a local scroll region');
  await inventoryRegion.focus();assert(await inventoryRegion.evaluate(el=>el===document.activeElement));
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(()=>document.querySelector('.catalog-table').scrollLeft>0);
  proof.mobileTableAfter=await inventoryRegion.evaluate(el=>({clientWidth:el.clientWidth,scrollWidth:el.scrollWidth,scrollLeft:el.scrollLeft}));
  await panel.screenshot({path:path.join(output,'catalog-maintenance-390-table-scroll.png')});proof.screenshots.push('catalog-maintenance-390-table-scroll.png');
  assert(proof.mobileTableAfter.scrollLeft>0,'the inventory region must scroll horizontally with the keyboard');
  proof.checks.push('390px-inventory-table-preserves-readable-width-and-keyboard-horizontal-scroll');
  await panel.getByRole('combobox',{name:'目录库存供应商',exact:true}).selectOption('anthropic');
  assert(await panel.getByRole('button',{name:'手动读取目录',exact:true}).isDisabled());
  await panel.getByText('该账号目录尚无已证明只读的适配器，维护不会登录、刷新认证或调用模型。',{exact:true}).waitFor();
  proof.checks.push('light-dark-narrow-layout-and-unsupported-account-reader-stays-disabled');
  await open('?ownedCatalogReadFailure=1');
  await panel.getByRole('alert').filter({hasText:'目录状态读取失败：owned current catalog read failure'}).waitFor();
  assert(await automatic.isDisabled());
  proof.initialFailure={error:await panel.getByRole('alert').innerText()};
  await page.evaluate(()=>window.__catalogFixture.failState=false);
  await refreshLocal.click();await counter(205).waitFor();
  assert(await automatic.isEnabled());assert(await automatic.isChecked());
  proof.initialFailure.recoveryAlerts=await panel.getByRole('alert').allTextContents();
  assert.deepEqual(proof.initialFailure.recoveryAlerts,[]);
  proof.checks.push('initial-state-read-failure-disables-the-form-and-recovers-through-local-refresh');
  assert.deepEqual(unexpectedRequests,[]);assert.deepEqual(consoleErrors,[]);assert.deepEqual(errors,[]);proof.passed=true;
  console.log(`CATALOG_MAINTENANCE_UI_OK: ${proof.checks.length} checks; ${proof.screenshots.length} PNG; IPC fixtures only`);
 } catch(error) {
  await page.screenshot({path:path.join(output,'catalog-maintenance-first-failure.png'),fullPage:true}).catch(()=>{});
  fs.writeFileSync(path.join(output,'catalog-maintenance-first-failure-dom.txt'),(await page.locator('body').innerText()).slice(0,32000));
  fs.writeFileSync(path.join(output,'catalog-maintenance-first-failure-cells.json'),JSON.stringify(await page.locator('.catalog-table td').evaluateAll(cells=>cells.map(c=>({textContent:c.textContent,innerText:c.innerText}))),null,2));
  throw error;
 } finally {fs.writeFileSync(path.join(output,'catalog-maintenance-proof.json'),JSON.stringify(proof,null,2)+'\n');await context.close();}
}
module.exports={verifyCatalogMaintenance};
