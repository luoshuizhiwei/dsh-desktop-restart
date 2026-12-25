import assert from 'node:assert/strict'
import {makeHarness,reply,flush,statusBody,buttons,walk,textContent} from './fixtures/client-harness.mjs'
export let repairChecks=0
{
  let resolve
  const pending=new Promise(r=>{resolve=r})
  const h=makeHarness(()=>pending)
  h.dispose();assert.deepEqual(h.activeSlots(),[])
  resolve(reply(200,statusBody('off',{entries:{panel:false,footer:false,header:true,settingsRow:false,accountMenu:false,headerRefresh:false}})))
  await flush();assert.deepEqual(h.activeSlots(),[])
  repairChecks++;console.log('PASS REPAIR F2: late initial GET cannot register seats after disposal')
}
for(const phase of ['warn','confirm']){
  const clock={now:1000},callbacks=[]
  const h=makeHarness(()=>Promise.resolve(reply(200,statusBody('off',{guard:{active:phase==='warn',reasons:phase==='warn'?['task running']:[],tasks:{known:true,active:phase==='warn',turns:phase==='warn'?1:0,jobs:0,queued:0}}}))),{clock})
  h.store.bindTimer({timeout:(fn,ms)=>{callbacks.push({fn,ms})}})
  let unsub=h.store.subscribe(()=>{},'old',true);await flush()
  h.store.getSnapshot('old').press();assert.equal(h.store.getSnapshot('old').phase,phase)
  const oldCallbacks=[...callbacks]
  unsub();clock.now=1800;unsub=h.store.subscribe(()=>{},'new',true);await flush()
  h.store.getSnapshot('new').press();assert.equal(h.store.getSnapshot('new').phase,phase)
  for(const callback of oldCallbacks)callback.fn()
  assert.equal(h.store.getSnapshot('new').phase,phase,'old expiry cannot reset new phase')
  if(phase==='warn'){
    assert.equal(h.store.getSnapshot('new').armed,false,'old arm cannot bypass new cooldown')
    callbacks.slice(oldCallbacks.length).find(c=>c.ms===900).fn()
    assert.equal(h.store.getSnapshot('new').armed,true,'new arm still works')
  }
  callbacks.at(-1).fn();assert.equal(h.store.getSnapshot('new').phase,'idle','current expiry still works')
  unsub();h.dispose();repairChecks++;console.log('PASS REPAIR F3: '+phase+' ignores old lifecycle timers; current timers still work')
}
for(const kind of ['cookie','countdown','warn'])for(const stuck of ['transport','body']){
  let wrote=false
  const health={backup:false,warn:!wrote,limitBytes:16384,last:null}
  const h=makeHarness((_url,options)=>{
    if(options.method==='POST'){
      wrote=true
      return stuck==='transport'?new Promise(()=>{}):Promise.resolve({ok:true,json:()=>new Promise(()=>{})})
    }
    return Promise.resolve(reply(200,statusBody('off',{authCookie:{...health,backup:wrote},countdownSeconds:wrote?12:5,warnExpireSeconds:wrote?20:15})))
  })
  // 2026-12-01：倒计时 / 有效时间使用行内编辑；先点编辑，再出现 ✓ 保存。
  const section=h.render(h.settingsComponent)
  const component=kind==='cookie'?h.authCookieComponent:walk(section.tree,n=>n.type?.name==='BehaviorForm').type
  const ui=h.render(component);await flush()
  let tree=h.render(component,ui.hook).tree
  const fieldId=kind==='countdown'?'dshdr-countdown':'dshdr-warn-expire'
  if(kind!=='cookie'){
    walk(walk(tree,n=>n.props?.['data-field']===(kind==='countdown'?'countdown':'warnExpire')),n=>String(n.props?.className??'').includes('dshdr-field-edit')).props.onClick()
    tree=h.render(component,ui.hook).tree
    const input=walk(tree,n=>n.type==='input'&&n.props?.id===fieldId)
    const next=kind==='countdown'?'12':'20'
    input.props.onChange({target:{value:next}})
    await flush();tree=h.render(component,ui.hook).tree
  }
  // 2026-12-25：Cookie 详情默认折叠，改为箭头披露按钮（aria-expanded）；先展开再找操作按钮。
  if(kind==='cookie'){
    const tg=walk(tree,n=>n.type==='button'&&n.props['aria-label']==='Show Cookie details')
    if(tg&&tg.props['aria-expanded']!==true){tg.props.onClick();await flush();tree=h.render(component,ui.hook).tree}
  }
  const control=kind==='cookie'?buttons(tree).find(b=>b.props.className!=='dshdr-health-head'&&b.props.onClick):walk(tree,n=>n.props?.['data-action']==='save')
  assert.equal(control.props.disabled,false);control.props.onClick();await flush()
  h.fireTimer(10000);await flush()
  tree=h.render(component,ui.hook).tree
  if(kind==='cookie'){
    assert.equal(buttons(tree).find(b=>b.props.className!=='dshdr-health-head'&&b.props.onClick).props.disabled,false,'timeout releases busy state after bounded read-back')
    assert.match(textContent(tree),/Save outcome is unconfirmed/)
    assert.equal(walk(tree,n=>n.type==='input' && /back.?up/i.test(n.props['aria-label']??'')).props.checked,true)
  }else{
    // 表单版：POST 悬挂 → 10 秒读回超时 → savePreference 返回 reconciled → 只提交这个字段的服务端真值；
    // 夹具的 /status 在 wrote 后返回新值，所以读回应显示服务端的 12/20，而不是退回旧值。
    assert.match(textContent(walk(tree,n=>n.props?.['data-field']===(kind==='countdown'?'countdown':'warnExpire'))),kind==='countdown'?/12/:/20/,'lost POST response returns to the resting server value rather than a false rollback')
    assert.match(textContent(tree),/Save outcome is unconfirmed|could not be confirmed|unconfirmed/iu,'the form says the outcome is unconfirmed')
  }
  h.unmount(ui.hook);h.dispose();repairChecks++;console.log('PASS REPAIR F4: '+kind+' '+stuck+' timeout releases control and reads actual persisted setting')
}
{
  let wrote=false
  const h=makeHarness((_url,options)=>{
    if(wrote)return new Promise(()=>{})
    if(options.method==='POST'){wrote=true;return new Promise(()=>{})}
    return Promise.resolve(reply(200,statusBody('off',{authCookie:{backup:false,warn:true,limitBytes:16384,last:null}})))
  })
  const ui=h.render(h.authCookieComponent);await flush()
// 2026-12-25：Cookie 详情默认折叠，改为箭头披露按钮（aria-expanded）；先展开再找操作按钮。
const tg=walk(h.render(h.authCookieComponent,ui.hook).tree,n=>n.type==='button'&&n.props['aria-label']==='Show Cookie details')
if(tg&&tg.props['aria-expanded']!==true){tg.props.onClick();await flush()}
  buttons(h.render(h.authCookieComponent,ui.hook).tree).find(b=>b.props.className!=='dshdr-health-head'&&b.props.onClick).props.onClick()
  await flush();h.fireTimer(10000);await flush();h.fireTimer(10000);await flush()
  const tree=h.render(h.authCookieComponent,ui.hook).tree
  assert.equal(buttons(tree).find(b=>b.props.className!=='dshdr-health-head'&&b.props.onClick).props.disabled,false,'failed reconciliation still allows a retry')
  assert.match(textContent(tree),/Save outcome is unconfirmed/)
  h.unmount(ui.hook);h.dispose();repairChecks++;console.log('PASS REPAIR F4: write and read-back both time out; unknown result shown, no permanent disabled state')
}
console.log('repair client checks passed: '+repairChecks)

