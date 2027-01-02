import React from 'react'
import { act, create } from 'react-test-renderer'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { AppView, HarnessApps, HarnessTemplateImport, appTableDisplayName, newAppRecordLabel, shouldShowRecordCount, appCustomizeSourceHash } from './Harness'
import { HarnessApiError, harnessApi } from '../utils/harness'
import { systemCellText } from '../utils/systemColumns'
import { parseRoute } from '../utils/route'
import { AppRecordDialog } from '../components/AppRecordDialog'
import * as csvExport from '../utils/csvExport'

const state = vi.hoisted(() => ({ api: null as any, float: null as any }))
vi.mock('./HarnessShared', async importOriginal => ({
  ...await importOriginal<typeof import('./HarnessShared')>(),
  useApi: () => state.api,
}))
vi.mock('../utils/i18n', () => {
  const identity = (text: string, values?: Record<string, unknown>) => (({'Fields':'フィールド','Filter records':'フィルター','Group records':'グループ化','New record':'新規レコード','New {name}':'新規{name}','More data viewer actions':'その他のデータビューアー操作','Adjust filters':'フィルターを調整','Adjust grouping':'グループ化を調整','Ask AI to suggest changes':'AIに調整案を相談','Add condition':'条件を追加','Group by field':'グループ化するフィールド','This personal view cannot be opened because its ID conflicts with a shared view.':'共有ビューとIDが重複しているため利用できません。','End annotation mode':'注釈モードを終了','Add annotation':'注釈','Close app conversation':'アプリチャットを閉じる','Open app conversation':'アプリチャットを開く','Exit full screen':'全画面表示を終了','Full screen':'全画面表示','Close floating app':'フローティングアプリを閉じる','Close panel':'パネルを閉じる','Personal':'個人','New view / edit':'新しいビュー / 編集','New view':'新しいビュー','Create personal view':'個人ビューを作成','Delete personal view':'個人ビューを削除','Delete personal view only':'個人ビューのみ削除する','Save name':'名前を保存','Delete':'削除する','Cancel':'キャンセル','View name':'ビュー名','Column visibility':'列の表示設定','Personal views':'個人ビュー','Only you can see this view. It syncs across your devices.':'自分だけに適用・端末間で同期','Move {name} left':'{name}を左へ','Move {name} right':'{name}を右へ','Width for {name}':'{name}の列幅','Show {name}':'{name}を表示','Hide {name}':'{name}を非表示','The title field is always visible.':'タイトルフィールドは常に表示されます。','Reset':'リセット','Save':'保存','Manage field definitions':'フィールド定義を管理','Records and shared views will not be deleted.':'レコードや共有ビューは削除されません。',' conflicts with a shared view ID.':'は共有ビューとIDが重複しています。','Only the personal view will be deleted. Shared views and records will remain.':'個人ビューのみを削除します。共有ビューとレコードは残ります。','Resolve conflict':'重複を解消','This personal view cannot be edited because its ID conflicts with a shared view.':'共有ビューとIDが重複しているため編集できません。','You can have up to 12 personal views. Delete one to create another.':'個人ビューは12件までです。削除して新規作成できます。','Duplicates the current filters, grouping, and column settings.':'現在のフィルター・グループ・列設定を複製します。'} as Record<string,string>)[text] || text).replace(/\{(\w+)\}/g, (match, key) => values?.[key] == null ? match : String(values[key]))
  return { useT: () => identity }
})
vi.mock('../utils/appPins', () => ({ useAppPins: () => ({ pins: [], toggle: vi.fn() }) }))
vi.mock('../components/FloatingAppContext', () => ({ useFloatingApp: () => state.float }))
vi.mock('../components/Dialog',()=>({
  Dialog:({title,children,footer}:React.PropsWithChildren<{title:string;footer?:React.ReactNode}>)=><div role="dialog" aria-label={title}>{children}{footer}</div>,
}))
let finish: (value: any) => void
let tree: ReturnType<typeof create> | undefined
test('an embedded source App exposes distinct Back and panel-close actions',async()=>{
 vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
 const view={id:'all',type:'table',name:'All',rows:[]}
 state.api={
  app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[view],canCustomize:false}),
  personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),
  conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
 }
 const close=vi.fn(),back=vi.fn()
 await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={close} api={state.api} appId="tasks" onBack={back} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
 const actions=tree!.root.findAllByType('button')
 expect(actions.some(button=>button.props['aria-label']==='Back')).toBe(true)
 expect(actions.some(button=>button.props['aria-label']==='パネルを閉じる')).toBe(true)
 act(()=>tree!.root.findByProps({'aria-label':'Back'}).props.onClick())
 act(()=>tree!.root.findByProps({'aria-label':'パネルを閉じる'}).props.onClick())
 expect(back).toHaveBeenCalledOnce()
 expect(close).toHaveBeenCalledOnce()
})

test('floating an App returns to the Apps library without closing its workspace screen',async()=>{
 vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
 const view={id:'all',type:'table',name:'All',rows:[]}
 state.api={
  app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[view],canCustomize:true}),
  personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),
  conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
 }
 const float=vi.fn(),close=vi.fn(),back=vi.fn();state.float=float
 await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={close} api={state.api} appId="tasks" onBack={back} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
 act(()=>tree!.root.findByProps({'aria-label':'More app actions'}).props.onClick())
 act(()=>tree!.root.findAllByProps({role:'menuitem'}).find(item=>item.children.includes('Float over the workspace'))!.props.onClick())
 expect(float).toHaveBeenCalledWith('tasks','data')
 expect(back).toHaveBeenCalledOnce()
 expect(close).not.toHaveBeenCalled()
 state.float=null
})

test('App annotation markers refresh from scoped live activity events',async()=>{
 vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'});vi.stubGlobal('window',new EventTarget())
 const view={id:'all',type:'table',name:'All',rows:[]}
 state.api={app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[view],canCustomize:false}),personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]})}
 await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="overview"/>);await new Promise(resolve=>setTimeout(resolve,0))})
 const before=state.api.conversation.mock.calls.length
 await act(async()=>{window.dispatchEvent(new CustomEvent('honmaru:app-activity-changed',{detail:{appId:'other'}}));await Promise.resolve()})
 expect(state.api.conversation).toHaveBeenCalledTimes(before)
 await act(async()=>{window.dispatchEvent(new CustomEvent('honmaru:app-activity-changed',{detail:{appId:'tasks'}}));await new Promise(resolve=>setTimeout(resolve,0))})
 expect(state.api.conversation).toHaveBeenCalledTimes(before+1)
})

test('new record labels use the primary table when its title differs from the app',()=>{
  expect(newAppRecordLabel('UI確認用タスク','タスク')).toBe('新規タスク')
  expect(newAppRecordLabel('UI確認用タスク','UI確認用タスク','タスク名')).toBe('新規タスク')
  expect(newAppRecordLabel('Contacts','Contacts','名前')).toBe('新規レコード')
  expect(newAppRecordLabel('Issues','Issues','件名')).toBe('新規レコード')
  expect(newAppRecordLabel('Sales CRM','Sales CRM')).toBe('新規レコード')
})

test('record counts stay useful without showing an empty unfiltered count',()=>{
  expect(shouldShowRecordCount(0,'',0)).toBe(false)
  expect(shouldShowRecordCount(0,'  ',0)).toBe(false)
  expect(shouldShowRecordCount(0,'invoice',0)).toBe(true)
  expect(shouldShowRecordCount(0,'',1)).toBe(true)
  expect(shouldShowRecordCount(4,'',0)).toBe(true)
})

test('app customization resolves only a readable source thread and safely falls back otherwise',async()=>{
  const api={conversation:vi.fn().mockResolvedValue({source:{threadId:'123',channel:'b:ops',messages:[{id:123,body:'Create a tracker'}]}})}
  expect(await appCustomizeSourceHash(api as any,'tasks','team:one')).toBe('#/apps/tasks/team%3Aone?source=1')
  api.conversation.mockResolvedValueOnce({source:{threadId:'123',messages:[]}}).mockResolvedValueOnce({source:null}).mockRejectedValueOnce(new Error('Source is private'))
  expect(await appCustomizeSourceHash(api as any,'tasks','team:one')).toBeNull()
  expect(await appCustomizeSourceHash(api as any,'tasks','team:one')).toBeNull()
  expect(await appCustomizeSourceHash(api as any,'tasks','team:one')).toBeNull()
})

test('Customize app returns to the readable creation conversation without sending a message',async()=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  location.hash='#/apps/tasks/team%3Aone'
  const source={threadId:'123',channel:'b:ops',messages:[{id:123,body:'Create a tracker'}]}
  const view={id:'all',type:'table',name:'All',rows:[]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',orgId:'team:one',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[view],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValue({revision:0,views:[],computed:[],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({source,messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const customize=tree!.root.findAllByType('button').find(button=>button.children.includes('Customize app'))!
  await act(async()=>{customize.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(location.hash).toBe('#/apps/tasks/team%3Aone?source=1')
  expect(state.api.conversation).toHaveBeenCalled()
})

test.each(['filter','group'] as const)('personal-view %s opens native editing first and keeps AI adjustments as an unsent private-view draft',async kind=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const shared={id:'all',type:'table',name:'All',rows:[]},mine={id:'mine',type:'table',name:'My tasks',rows:[]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'},{id:'state',name:'Status',type:'select',options:['Open','Done']}]},rows:[],views:[shared],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValue({revision:1,activeView:'mine',views:[mine],computed:[mine],layouts:{}}),
    savePersonalViews:vi.fn(async (_id,value)=>({...value,revision:value.revision+1})),updateApp:vi.fn(),
    conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const action=kind==='filter'?'フィルター':'グループ化', adjustment=kind==='filter'?'フィルターを調整':'グループ化を調整'
  const trigger=tree!.root.findAllByType('button').find(button=>button.props['aria-label']===action)!
  act(()=>trigger.props.onClick({currentTarget:{focus:vi.fn()}}))
  const adjust=tree!.root.findAllByType('button').find(button=>button.children.includes(adjustment))!
  act(()=>adjust.props.onClick())
  expect(location.hash).not.toContain('source=1')
  expect(kind==='filter'?tree!.root.findAllByType('button').some(button=>button.children.includes('条件を追加')):tree!.root.findAllByProps({'aria-label':'グループ化するフィールド'}).length===1).toBe(true)
  act(()=>tree!.root.findAllByType('button').find(button=>button.children.includes('キャンセル'))!.props.onClick())
  act(()=>tree!.root.findAllByType('button').find(button=>button.props['aria-label']===action)!.props.onClick({currentTarget:{focus:vi.fn()}}))
  const aiAdjust=tree!.root.findAllByType('button').find(button=>button.children.includes('AIに調整案を相談'))!
  act(()=>aiAdjust.props.onClick())
  const route=parseRoute(location.hash)
  expect(route).toMatchObject({appSource:true,appSourceSection:'data',appId:'tasks',appOrg:'team:one'})
  expect(route.appDraft).toContain('個人ビュー「My tasks」')
  expect(route.appDraft).toContain('共有ビューは変更しない')
  expect(state.api.savePersonalViews).not.toHaveBeenCalled()
  expect(state.api.updateApp).not.toHaveBeenCalled()
  expect(state.api.savePersonalViews).not.toHaveBeenCalled()
})

test('shared-view grouping suggestion opens an unsent chat draft without saving view settings',async()=>{
 vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
 const shared={id:'all',type:'table',name:'All',rows:[]}
 state.api={
  app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:4,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'},{id:'state',name:'Status',type:'select',options:['Open','Done']}]},rows:[],views:[shared],canCustomize:true}),
  personalViews:vi.fn().mockResolvedValue({revision:1,activeView:'all',views:[],computed:[],layouts:{}}),
  savePersonalViews:vi.fn(),updateApp:vi.fn(),conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
 }
 await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
 act(()=>tree!.root.findAllByType('button').find(button=>button.props['aria-label']==='グループ化')!.props.onClick({currentTarget:{focus:vi.fn()}}))
 act(()=>tree!.root.findAllByType('button').find(button=>button.children.includes('AIに調整案を相談'))!.props.onClick())
 const route=parseRoute(location.hash)
 expect(route).toMatchObject({appSource:true,appSourceSection:'data',appId:'tasks',appOrg:'team:one'})
 expect(route.appDraft).toContain('ビュー「All」のグループ化を調整')
 expect(route.appDraft).not.toContain('個人ビュー')
 expect(state.api.savePersonalViews).not.toHaveBeenCalled()
 expect(state.api.updateApp).not.toHaveBeenCalled()
 act(()=>tree!.unmount())
})

test('view tabs navigate by keyboard without saving until activated', async () => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const first={id:'all',type:'table',name:'All',rows:[]}, second={id:'metrics',type:'metrics',name:'Metrics',values:[]}
  const duplicate={id:'all',type:'table',name:'Duplicate',rows:[]}, mine={id:'mine',type:'table',name:'Mine',rows:[]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,channels:[],definition:{views:[first,second]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[first,second],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[duplicate,mine],computed:[duplicate,mine],layouts:{}}),
    savePersonalViews:vi.fn(async (_id, value)=>({...value,revision:value.revision+1})),
    conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const tabs=()=>tree!.root.findAllByProps({role:'tab'})
  expect(tree!.root.findByProps({role:'tablist'}).props['aria-label']).toBe('Views')
  const toolbar=tree!.root.findByProps({className:'hx-data-toolbar'})
  const childClass=(child:any)=>String(child?.props?.className||'')
  const viewIndex=toolbar.children.findIndex((child:any)=>childClass(child)==='hx-tabs')
  const toolsIndex=toolbar.children.findIndex((child:any)=>childClass(child).startsWith('hx-data-tools'))
  expect(viewIndex).toBeGreaterThanOrEqual(0)
  expect(toolsIndex).toBeGreaterThan(viewIndex)
  expect(tabs().map(tab=>tab.props.tabIndex)).toEqual([0,-1,-1,-1])
  expect(tabs()[2].props.disabled).toBe(true)
  const domTabs=Array.from({length:3},()=>({focus:vi.fn(),isConnected:true}))
  const parentElement={querySelectorAll:vi.fn(()=>domTabs)}
  const navigate=(key:string,index:number)=>{const preventDefault=vi.fn();tabs()[index].props.onKeyDown({key,currentTarget:Object.assign(domTabs[index===3?2:index],{parentElement}),preventDefault});return preventDefault}
  expect(navigate('ArrowRight',0)).toHaveBeenCalledOnce()
  expect(domTabs[1].focus).toHaveBeenCalledOnce()
  act(()=>tabs()[1].props.onFocus({currentTarget:domTabs[1]}))
  expect(tabs().map(tab=>tab.props.tabIndex)).toEqual([-1,0,-1,-1])
  expect(tabs()[0].props['aria-selected']).toBe(true)
  expect(navigate('End',1)).toHaveBeenCalledOnce()
  expect(domTabs[2].focus).toHaveBeenCalledOnce()
  expect(navigate('ArrowRight',3)).toHaveBeenCalledOnce()
  expect(domTabs[0].focus).toHaveBeenCalledOnce()
  expect(navigate('ArrowLeft',0)).toHaveBeenCalledOnce()
  expect(domTabs[2].focus).toHaveBeenCalledTimes(2)
  expect(navigate('Home',3)).toHaveBeenCalledOnce()
  expect(domTabs[0].focus).toHaveBeenCalledTimes(2)
  expect(navigate('Tab',0)).not.toHaveBeenCalled()
  for(const modifier of [{altKey:true},{ctrlKey:true},{metaKey:true},{shiftKey:true},{nativeEvent:{isComposing:true}},{defaultPrevented:true}]){
    const preventDefault=vi.fn()
    tabs()[0].props.onKeyDown({key:'ArrowLeft',currentTarget:Object.assign(domTabs[0],{parentElement}),preventDefault,...modifier})
    expect(preventDefault).not.toHaveBeenCalled()
  }
  expect(state.api.savePersonalViews).not.toHaveBeenCalled()
  act(()=>tabs()[1].props.onBlur({currentTarget:{parentElement:{contains:()=>false}},relatedTarget:null}))
  expect(tabs().map(tab=>tab.props.tabIndex)).toEqual([0,-1,-1,-1])
  await act(async()=>{tabs()[1].props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.savePersonalViews).toHaveBeenCalledOnce()
  expect(tabs().map(tab=>tab.props.tabIndex)).toEqual([-1,0,-1,-1])
})

test.each([true,false])('removing a focused view restores focus only when it was lost: %s', async (lostFocus) => {
  const body={},doc={body,activeElement:body as object,addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'}
  vi.stubGlobal('document',doc)
  const first={id:'all',type:'table',name:'All',rows:[]}, mine={id:'mine',type:'table',name:'Mine',rows:[]}
  const initial={revision:1,activeView:'all',views:[mine],computed:[mine],layouts:{}}
  let resolveRead:(value:any)=>void=()=>{}
  const delayed=new Promise(resolve=>{resolveRead=resolve})
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,channels:[],definition:{views:[first]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[first],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(delayed),
    conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  const nodes:Record<string,{isConnected:boolean;focus:ReturnType<typeof vi.fn>}>={personal:{isConnected:true,focus:vi.fn()}}
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>,{createNodeMock:element=>{
    if(element.props.role!=='tab')return null
    const name=element.props['aria-selected']?'selected':'personal'
    return nodes[name]??(nodes[name]={isConnected:true,focus:vi.fn()})
  }});await new Promise(resolve=>setTimeout(resolve,0))})
  const tabs=tree!.root.findAllByProps({role:'tab'})
  act(()=>tabs[1].props.onFocus({currentTarget:nodes.personal}))
  act(()=>tree!.root.findByProps({'aria-label':'データを更新'}).props.onClick())
  nodes.personal.isConnected=false
  if(!lostFocus)doc.activeElement={}
  await act(async()=>{resolveRead({revision:2,activeView:'all',views:[],computed:[],layouts:{}});await new Promise(resolve=>setTimeout(resolve,0))})
  expect(nodes.selected.focus).toHaveBeenCalledTimes(lostFocus?1:0)
})
test('table headings show the record type when the app and table share a name',()=>{
  expect(appTableDisplayName('UI確認用タスク','UI確認用タスク','タスク名')).toBe('タスク')
  expect(appTableDisplayName('Sales CRM','Contacts','Name')).toBe('Contacts')
  expect(appTableDisplayName('Contacts','Contacts','名前')).toBe('Contacts')
})
beforeEach(() => {
  vi.stubGlobal('location', { hash: '#/apps' })
  vi.stubGlobal('fetch', vi.fn(async (input: string) => ({
    ok: true,
    json: async () => input.includes('/orgs/mode') ? { mode: 'harness' } : { servers: [], canManage: true },
  })))
  state.api = {
    apps: vi.fn().mockResolvedValue({ apps: [] }),
    archivedApps: vi.fn().mockResolvedValue({apps:[]}),
    restoreArchivedApp: vi.fn().mockResolvedValue({restored:true,app:{id:'restored'}}),
    templates: vi.fn().mockResolvedValue({ templates: [] }),
    generate: vi.fn(() => new Promise(resolve => { finish = resolve })),
    app: vi.fn(() => new Promise(() => {})),
    personalViews: vi.fn(() => new Promise(() => {})),
    conversation: vi.fn().mockResolvedValue({ messages: [], hasMore: false, annotations: [] }),
  }
})
afterEach(() => { if (tree) act(() => tree!.unmount()); tree = undefined; vi.unstubAllGlobals() })

test('an archived app can be restored without reconnecting its old sharing or automations',async()=>{
 const archived={id:'old',name:'Old tracker',description:'',icon:'grid',version:3,createdBy:'9101',archivedAt:'2026-11-12T10:00:00.000Z'}
 state.api.archivedApps.mockResolvedValue({apps:[archived]})
 await act(async()=>{tree=create(<HarnessApps httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}}/>);await new Promise(resolve=>setTimeout(resolve,0))})
 expect(tree!.root.findByProps({'data-archived-app':'old'}).findByProps({className:'row-main'}).children).toContain('Old tracker')
 await act(async()=>{tree!.root.findAllByType('button').find(button=>button.children.includes('Restore app'))!.props.onClick()})
 await act(async()=>{tree!.root.findAllByType('button').find(button=>button.children.includes('Restore'))!.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
 expect(state.api.restoreArchivedApp).toHaveBeenCalledWith('old',archived.archivedAt)
 expect(state.api.apps).toHaveBeenCalledTimes(2)
 expect(tree!.root.findByProps({className:'form-note'}).children.join('')).toContain('App restored.')
})

test.each(['table','board','calendar'] as const)('record search filters the %s view and updates its count', async type => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const today = new Date()
  const date = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`
  const alpha = {id:'a',values:{title:'Alpha',stage:'Open',due:date,customer:'customer_a'},updatedAt:'2026-01-01T00:00:00Z'}
  const beta = {id:'b',values:{title:'Beta',stage:'Done',customer:'customer_b'},updatedAt:'2026-01-01T00:00:00Z'}
  const gamma = {id:'c',values:{title:'Gamma'},updatedAt:'2026-01-01T00:00:00Z'}
  const excluded = {id:'d',values:{title:'Excluded'},updatedAt:'2026-01-01T00:00:00Z'}
  // The server has already applied a saved filter; Excluded is in the table,
  // but never in this view. Gamma is both unclassified and undated.
  const view = {id:'main',type,name:'Main',groupBy:'stage',dateColumn:'due',rows:[alpha,beta,gamma],lanes:[{key:'Open',rows:[alpha]},{key:'Done',rows:[beta]},{key:null,rows:[gamma]}],days:[{date,rows:[alpha]}],undated:[beta,gamma]}
  state.api = {
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'},{id:'stage',name:'Stage',type:'select',options:['Open','Done']},{id:'due',name:'Due',type:'date'},{id:'customer',name:'Customer',type:'relation',targetEntity:'customers'}]},rows:[alpha,beta,gamma,excluded],views:[view],canCustomize:true}),
    appDatabase:vi.fn().mockResolvedValue({entities:[{key:'customers',table:{id:'customers',name:'Customers',columns:[{id:'name',name:'Name',type:'text'}]}}]}),
    entityRows:vi.fn().mockResolvedValue({rows:[{id:'customer_a',values:{name:'Acme'},updatedAt:''},{id:'customer_b',values:{name:'Globex'},updatedAt:''}]}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'main',views:[],computed:[],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const input=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Search records')!
  const visible=(id:string)=>type==='table'?tree!.root.findAllByProps({'data-row':id}).length:tree!.root.findAllByProps({'aria-label':`${({a:'Alpha',b:'Beta',c:'Gamma',d:'Excluded'} as Record<string,string>)[id]}の詳細を開く`}).length
  expect(visible('a')).toBe(1);expect(visible('b')).toBe(1);expect(visible('c')).toBe(1);expect(visible('d')).toBe(0)
  act(()=>input().props.onChange({target:{value:'bEtA'}}))
  expect(visible('a')).toBe(0);expect(visible('b')).toBe(1)
  expect(JSON.stringify(tree!.toJSON())).toContain('1 records')
  act(()=>input().props.onChange({target:{value:'globex'}}))
  expect(visible('a')).toBe(0);expect(visible('b')).toBe(1)
  act(()=>input().props.onChange({target:{value:'gamma'}}))
  expect(visible('a')).toBe(0);expect(visible('b')).toBe(0);expect(visible('c')).toBe(1)
  expect(JSON.stringify(tree!.toJSON())).toContain('1 records')
  act(()=>input().props.onChange({target:{value:'Excluded'}}))
  expect(visible('a')).toBe(0);expect(visible('b')).toBe(0);expect(visible('c')).toBe(0);expect(visible('d')).toBe(0)
  expect(JSON.stringify(tree!.toJSON())).toContain('0 records')
  act(()=>input().props.onChange({target:{value:''}}))
  expect(visible('a')).toBe(1);expect(visible('b')).toBe(1);expect(visible('c')).toBe(1);expect(visible('d')).toBe(0)
  expect(JSON.stringify(tree!.toJSON())).toContain('3 records')
  expect(state.api.updateRow).toBeUndefined()
})

test('grouped search reads each record once and reuses linked lookups until refresh', async () => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  vi.stubGlobal('window',new EventTarget())
  let titleReads = 0, linkedIdReads = 0
  const rows = Array.from({length:24},(_,i)=>({
    id:`row-${i}`,
    updatedAt:'',
    values:{get title(){titleReads++;return `Record ${i}`},stage:'Open',customer:['customer_ref','missing_ref']},
  }))
  const linkedRows = Array.from({length:24},(_,i)=>({
    get id(){linkedIdReads++;return i===23?'customer_ref':`other-${i}`},
    updatedAt:'',
    values:{name:i===23?'Preferred label':`Customer ${i}`},
  }))
  const columns = [{id:'title',name:'Title',type:'text'},{id:'stage',name:'Stage',type:'select'},{id:'customer',name:'Customer',type:'relation',targetEntity:'customers',multiple:true}]
  const customerTable = {id:'customers',name:'Customers',columns:[{id:'name',name:'Name',type:'text'}]}
  const view = {id:'all',type:'table',name:'All',groupBy:'stage',rows,lanes:[{key:'Open',rows}]}
  const entityRows = vi.fn().mockImplementation(async (tableId:string)=>({rows:tableId==='customers'
    ? [...linkedRows,{id:'customer_ref',values:{name:'Duplicate row label'}}]
    : [{id:'customer_ref',values:{name:'Duplicate entity label'}}]}))
  state.api = {
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',version:1,definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns},rows,views:[view],canCustomize:false}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),
    appDatabase:vi.fn().mockResolvedValue({entities:[{key:'customers',table:customerTable},{key:'customers',table:{...customerTable,id:'duplicate'}}]}),
    entityRows,
    conversation:vi.fn().mockResolvedValue({annotations:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" api={state.api} appId="tasks" onBack={()=>{}} onClose={()=>{}} initialSection="data"/>)})
  const search = (value:string)=>act(()=>tree!.root.findByProps({type:'search'}).props.onChange({target:{value}}))
  const visible = ()=>tree!.root.findAllByType('tr').filter(row=>row.props['data-row'])
  titleReads = 0
  linkedIdReads = 0
  search('no match')
  expect(visible()).toHaveLength(0)
  expect(titleReads).toBe(rows.length)
  expect(linkedIdReads).toBeLessThanOrEqual(linkedRows.length)

  search('preferred label, missing_ref')
  expect(visible().map(row=>row.props['data-row'])).toEqual(rows.map(row=>row.id))
  search('duplicate')
  expect(visible()).toHaveLength(0)
  search('preferred label')

  entityRows.mockResolvedValueOnce({rows:[{id:'customer_ref',values:{name:'Renamed label'}}]})
  await act(async()=>{window.dispatchEvent(new Event('focus'))})
  expect(visible()).toHaveLength(0)
  search('renamed label')
  expect(visible()).toHaveLength(rows.length)

  entityRows.mockRejectedValueOnce(new HarnessApiError('Forbidden',403))
  await act(async()=>{window.dispatchEvent(new Event('focus'))})
  expect(visible()).toHaveLength(0)
  search('customer_ref, missing_ref')
  expect(visible()).toHaveLength(rows.length)
})

test.each([false,true])('Data Viewer exports the searched view rows with relation labels (grouped: %s)',async grouped=>{
 vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'});const download=vi.spyOn(csvExport,'downloadCsv').mockImplementation(()=>{}),downloadExcel=vi.spyOn(csvExport,'downloadXlsx').mockImplementation(()=>{})
 const alpha={id:'a',values:{title:'Alpha',customer:'customer_a'},updatedAt:'2026-01-01T00:00:00Z'},beta={id:'b',values:{title:'Beta',customer:'customer_b'},updatedAt:'2026-01-02T00:00:00Z'},excluded={id:'c',values:{title:'Excluded'},updatedAt:'2026-01-03T00:00:00Z'}
 const view={id:'all',type:'table',name:'All records',rows:[alpha,beta],...(grouped?{groupBy:'customer',lanes:[{key:'customer_b',rows:[beta]},{key:'customer_a',rows:[alpha]}]}:{})}
 state.api={app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'},{id:'customer',name:'Customer',type:'relation',targetEntity:'customers'}]},rows:[alpha,beta,excluded],views:[view],canCustomize:false}),appDatabase:vi.fn().mockResolvedValue({entities:[{key:'customers',table:{id:'customers',name:'Customers',columns:[{id:'name',name:'Name',type:'text'}]}}]}),entityRows:vi.fn().mockResolvedValue({rows:[{id:'customer_a',values:{name:'Acme'},updatedAt:''},{id:'customer_b',values:{name:'Globex'},updatedAt:''}]}),personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]})}
 await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
 const openMenu=()=>act(()=>tree!.root.findAllByType('button').find(node=>['More data viewer actions','その他のデータビューアー操作','Más acciones de la vista de datos','Autres actions de la vue des données','Weitere Aktionen der Datenansicht'].includes(node.props['aria-label']))!.props.onClick()),menuItem=(index:number)=>tree!.root.findAllByProps({role:'menuitem'})[index]
 if(grouped){
   expect(tree!.root.findAllByType('tr').flatMap(row=>row.props['data-row']||[])).toEqual(['b','a'])
   openMenu();act(()=>menuItem(0).props.onClick())
   expect(download.mock.calls[0][1]).toBe('"Title","Customer"\r\n"Beta","Globex"\r\n"Alpha","Acme"')
   download.mockClear()
 }
 act(()=>tree!.root.findAllByType('input').find(node=>node.props.type==='search')!.props.onChange({target:{value:'globex'}}));openMenu();act(()=>menuItem(0).props.onClick())
 expect(download).toHaveBeenCalledOnce();expect(download.mock.calls[0][0]).toBe('Tasks-All records');expect(download.mock.calls[0][1]).toBe('"Title","Customer"\r\n"Beta","Globex"');expect(download.mock.calls[0][1]).not.toContain('Excluded')
 openMenu();act(()=>menuItem(1).props.onClick());expect(downloadExcel).toHaveBeenCalledOnce();expect(downloadExcel.mock.calls[0][0]).toBe('Tasks-All records');expect([...downloadExcel.mock.calls[0][1].slice(0,4)]).toEqual([0x50,0x4b,0x03,0x04])
 download.mockRestore();downloadExcel.mockRestore()
})

test.each(['csv','xlsx'])('grouped %s preserves custom and linked date labels from the visible search', async format => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const csv = vi.spyOn(csvExport,'downloadCsv').mockImplementation(()=>{})
  const excel = vi.spyOn(csvExport,'downloadXlsx').mockImplementation(()=>{})
  let timeZone = 'UTC'
  const local = Date.prototype.toLocaleString
  const clock = vi.spyOn(Date.prototype,'toLocaleString').mockImplementation(function(this: Date) {
    return local.call(this,'en-US',{timeZone})
  })
  try {
    const start = '2026-10-09T18:00:00Z', end = '2026-10-09T19:00:00Z'
    const row = {id:'a',values:{start,slot:'s'},updatedAt:''}
    const view = {id:'all',type:'table',name:'All',rows:[row],groupBy:'slot',lanes:[{key:'s',rows:[row]}]}
    const columns = [{id:'start',name:'Start',type:'datetime'},{id:'slot',name:'Slot',type:'relation',targetEntity:'slots'}]
    state.api = {
      app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',version:1,definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns},rows:[row],views:[view],canCustomize:false}),
      appDatabase:vi.fn().mockResolvedValue({entities:[{key:'slots',table:{id:'slots',name:'Slots',columns:[{id:'end',name:'End',type:'datetime'}]}}]}),
      entityRows:vi.fn().mockResolvedValue({rows:[{id:'s',values:{end},updatedAt:''}]}),
      personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),
      conversation:vi.fn().mockResolvedValue({annotations:[]}),
    }
    await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" api={state.api} appId="tasks" onBack={()=>{}} onClose={()=>{}} initialSection="data"/>)})
    const labels = () => [start,end].map(value=>new Date(value).toLocaleString())
    const visible = labels()
    const search = (value:string) => act(()=>tree!.root.findByProps({type:'search'}).props.onChange({target:{value}}))
    search(visible[1])
    const displayed = () => tree!.root.findAll(node=>typeof node.props.displayValue==='string').map(node=>node.props.displayValue)
    expect(displayed()).toEqual(visible)
    act(()=>tree!.root.findByProps({'aria-label':'その他のデータビューアー操作'}).props.onClick())
    timeZone = 'Asia/Tokyo'
    act(()=>tree!.root.findAllByProps({role:'menuitem'})[format==='csv'?0:1].props.onClick())
    const text = format==='csv' ? csv.mock.calls[0][1] : new TextDecoder().decode(excel.mock.calls[0][1])
    for (const label of visible) expect(text).toContain(label)
    for (const label of labels()) expect(text).not.toContain(label)
    search('')
    expect(displayed()).toEqual(labels())
  } finally {
    clock.mockRestore()
    csv.mockRestore()
    excel.mockRestore()
  }
})

test.each([false,true])('Data Viewer exports visible timestamps after a time zone change (grouped: %s)',async grouped=>{
 vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
 const download=vi.spyOn(csvExport,'downloadCsv').mockImplementation(()=>{}),downloadExcel=vi.spyOn(csvExport,'downloadXlsx').mockImplementation(()=>{})
 const row={id:'ID-ABC-123',values:{title:'Alpha'},createdAt:'2026-10-09T08:07:06Z',updatedAt:'2026-10-12T11:10:09Z'}
 const view={id:'all',type:'table',name:'All records',rows:[row],...(grouped?{groupBy:'title',lanes:[{key:'Alpha',rows:[row]}]}:{})}
 const DateTimeFormat=Intl.DateTimeFormat
 let timeZone='UTC'
 const formatter=vi.spyOn(Intl,'DateTimeFormat').mockImplementation(function(locale,options){
  return new DateTimeFormat(locale,{...options,timeZone})
 })
 state.api={
  app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[row],views:[view],canCustomize:false}),
  personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),
  savePersonalViews:vi.fn().mockResolvedValue({revision:1,activeView:'all',views:[],computed:[],layouts:{all:{order:['title','$row.id','$row.createdAt','$row.updatedAt'],hidden:[],widths:{}}}}),
  conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
 }
 await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
 act(()=>tree!.root.findByProps({'aria-label':'Manage fields'}).props.onClick())
 for(const name of ['ID','作成日時','更新日時'])act(()=>tree!.root.findByProps({'aria-label':`${name}を表示`}).props.onClick())
 await act(async()=>{tree!.root.findAllByProps({role:'dialog'}).find(node=>node.props['aria-label']==='列の表示設定')!.findAllByType('button').find(button=>button.children.includes('保存'))!.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
 expect(state.api.savePersonalViews).toHaveBeenCalledWith('tasks',expect.objectContaining({layouts:expect.objectContaining({all:expect.objectContaining({hidden:[]})})}))
 const openMenu=()=>act(()=>tree!.root.findAllByType('button').find(node=>node.props['aria-label']==='More data viewer actions'||node.props['aria-label']==='その他のデータビューアー操作')!.props.onClick())
 const menuItem=(index:number)=>tree!.root.findAllByProps({role:'menuitem'})[index]
 const created=systemCellText(row,'$row.createdAt'),updated=systemCellText(row,'$row.updatedAt')
 act(()=>tree!.root.findAllByType('input').find(node=>node.props.type==='search')!.props.onChange({target:{value:created}}))
 const exportFromMenu=(index:number)=>{
  openMenu()
  expect(tree!.root.findAllByType('tr').flatMap(tr=>tr.props['data-row']||[])).toEqual([row.id])
  timeZone='Asia/Tokyo'
  formatter.mockClear()
  act(()=>menuItem(index).props.onClick())
  timeZone='UTC'
  expect(formatter).not.toHaveBeenCalled()
 }
 exportFromMenu(0)
 expect(download).toHaveBeenCalledOnce()
 expect(download.mock.calls[0][1]).toBe(`"Title","ID","作成日時","更新日時"\r\n"Alpha","ID-ABC-123","${created}","${updated}"`)
 expect(download.mock.calls[0][1]).not.toContain(row.createdAt)
 exportFromMenu(1)
 const workbook=new TextDecoder().decode(downloadExcel.mock.calls[0][1])
 expect(workbook).toContain('ID-ABC-123');expect(workbook).toContain(created);expect(workbook).toContain(updated)
 expect(workbook).not.toContain(row.createdAt)
 formatter.mockRestore()
 download.mockRestore();downloadExcel.mockRestore()
})

test.each(['table','board','calendar'] as const)('record search finds system IDs and timestamps in the %s view', async type => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const now=new Date(),today=`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`
  const alpha={id:'ID-ABC-123',values:{title:'Alpha',due:today},createdAt:'2026-10-09T08:07:06Z',updatedAt:'2026-10-12T11:10:09Z'}
  const beta={id:'ID-XYZ-999',values:{title:'Beta'},createdAt:'invalid-date',updatedAt:''}
  const excluded={id:'ID-SECRET-987',values:{title:'Excluded'},createdAt:'2026-10-09T08:07:06Z',updatedAt:''}
  const view={id:'main',type,name:'Main',dateColumn:'due',rows:[alpha,beta],lanes:[{key:null,rows:[alpha,beta]}],days:[{date:today,rows:[alpha]}],undated:[beta]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'},{id:'due',name:'Due',type:'date'}]},rows:[alpha,beta,excluded],views:[view],canCustomize:false}),
    // Even if every field is listed as hidden, the title remains visible to host row actions.
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'main',views:[],computed:[],layouts:{main:{order:['title','due','$row.id','$row.createdAt','$row.updatedAt'],hidden:['title','due','$row.id','$row.createdAt','$row.updatedAt'],widths:{}}}}),
    conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  if(type==='table')expect(tree!.root.findAllByProps({className:'hx-record-menu-trigger'})).toHaveLength(2)
  const search=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Search records')!
  const visible=(id:string)=>type==='table'?tree!.root.findAllByProps({'data-row':id}).length:tree!.root.findAllByProps({'aria-label':`${id===alpha.id?'Alpha':'Beta'}の詳細を開く`}).length
  for(const query of ['abc-123','2026-10-09T08:07',systemCellText(alpha,'$row.createdAt'),'2026-10-12T11:10',systemCellText(alpha,'$row.updatedAt')]){
    act(()=>search().props.onChange({target:{value:query}}))
    expect(visible(alpha.id),query).toBe(1);expect(visible(beta.id),query).toBe(0)
    expect(JSON.stringify(tree!.toJSON()),query).toContain('1 records')
  }
  act(()=>search().props.onChange({target:{value:'invalid-date'}}))
  expect(visible(alpha.id)).toBe(0);expect(visible(beta.id)).toBe(1)
  act(()=>search().props.onChange({target:{value:'—'}}))
  expect(visible(alpha.id)).toBe(0);expect(visible(beta.id)).toBe(0)
  act(()=>search().props.onChange({target:{value:'secret-987'}}))
  expect(visible(alpha.id)).toBe(0);expect(visible(beta.id)).toBe(0)
  act(()=>search().props.onChange({target:{value:''}}))
  expect(visible(alpha.id)).toBe(1);expect(visible(beta.id)).toBe(1)
  expect(JSON.stringify(tree!.toJSON())).toContain('2 records')
})

test('calendar titles and search use relation labels with an ID fallback, and date edits still save', async () => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible',querySelector:()=>null})
  const window = new EventTarget()
  vi.stubGlobal('window',window)
  const now = new Date()
  const date = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`
  const known = {id:'known',values:{customer:'customer_a',due:date},updatedAt:'2026-01-01T00:00:00Z'}
  const missing = {id:'missing',values:{customer:'customer_missing'},updatedAt:'2026-01-01T00:00:00Z'}
  const view = {id:'main',type:'calendar',name:'Calendar',dateColumn:'due',days:[{date,rows:[known]}],undated:[missing]}
  state.api = {
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'customer',name:'Customer',type:'relation',targetEntity:'customers'},{id:'due',name:'Due',type:'date'}]},rows:[known,missing],views:[view],canCustomize:true}),
    appDatabase:vi.fn().mockResolvedValue({entities:[{key:'customers',table:{id:'customers',name:'Customers',columns:[{id:'name',name:'Name',type:'text'}]}}]}),
    entityRows:vi.fn().mockResolvedValue({rows:[{id:'customer_a',values:{name:'Acme'},updatedAt:''}]}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'main',views:[],computed:[],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    updateRow:vi.fn().mockResolvedValue({}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const visible=(label:string)=>tree!.root.findAllByProps({'aria-label':`${label}の詳細を開く`}).length
  const search=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Search records')!
  expect(state.api.entityRows).toHaveBeenCalledWith('customers',{columnId:'name'})
  expect(visible('Acme')).toBe(1);expect(visible('customer_missing')).toBe(1)
  state.api.entityRows.mockRejectedValueOnce(new TypeError('Connection dropped'))
  await act(async()=>{window.dispatchEvent(new Event('focus'))})
  expect(visible('customer_a')).toBe(1)
  await act(async()=>{window.dispatchEvent(new Event('online'))})
  expect(visible('Acme')).toBe(1)
  act(()=>search().props.onChange({target:{value:'acme'}}))
  expect(visible('Acme')).toBe(1);expect(visible('customer_missing')).toBe(0)
  expect(JSON.stringify(tree!.toJSON())).toContain('1 records')
  act(()=>search().props.onChange({target:{value:'customer_missing'}}))
  expect(visible('Acme')).toBe(0);expect(visible('customer_missing')).toBe(1)
  act(()=>search().props.onChange({target:{value:''}}))
  await act(async()=>{tree!.root.findAllByProps({type:'date'})[0].props.onBlur({currentTarget:{value:'2028-03-01',validity:{valid:true}}});await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.updateRow).toHaveBeenCalledWith('tasks','known',{due:'2028-03-01'},known.updatedAt)
})

test('opening a calendar card while its date saves uses the saved date and version for the next edit', async () => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  let row={id:'row_1',values:{title:'Alpha',due:'2028-02-18'},updatedAt:'2028-02-18T00:00:00Z'}
  const oldVersion=row.updatedAt
  const savedVersion='2028-02-18T00:00:01Z'
  const due='2028-02-25'
  const view={id:'main',type:'calendar',name:'Calendar',dateColumn:'due'}
  let finishDateSave!:()=>void
  const dateSave=new Promise<void>(resolve=>{finishDateSave=resolve})
  state.api={
    app:vi.fn(async()=>({
      app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,createdBy:'owner',channels:[],definition:{views:[view]}},
      table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'},{id:'due',name:'Due',type:'date'}]},
      rows:[row],views:[{...view,days:[{date:row.values.due,rows:[row]}]}],canCustomize:true,
    })),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'main',views:[],computed:[],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),
    conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    updateRow:vi.fn(async (_tableId:string,_rowId:string,values:Partial<typeof row.values>,expectedVersion:string)=>{
      if(expectedVersion!==row.updatedAt)throw new Error('This row changed.')
      if(values.due)await dateSave
      row={...row,values:{...row.values,...values},updatedAt:values.due?savedVersion:'2028-02-18T00:00:02Z'}
      return {row}
    }),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>)})
  act(()=>tree!.root.findByProps({type:'month'}).props.onChange({target:{value:'2028-02'}}))
  const dateInput=tree!.root.findByProps({type:'date'})
  const input={value:due,validity:{valid:true},blur:()=>dateInput.props.onBlur({currentTarget:input})}
  act(()=>dateInput.props.onFocus?.({currentTarget:input}))
  const title=tree!.root.findByProps({'aria-label':'Alphaの詳細を開く'})
  const preventDefault=vi.fn()
  act(()=>title.props.onMouseDown?.({preventDefault}))
  if(!preventDefault.mock.calls.length)act(input.blur)
  act(()=>title.props.onClick())
  expect(state.api.updateRow).toHaveBeenCalledExactlyOnceWith('tasks',row.id,{due},oldVersion)
  expect(tree!.root.findAllByType(AppRecordDialog)).toHaveLength(0)

  await act(async()=>{finishDateSave();await dateSave})
  const dialog=tree!.root.findByType(AppRecordDialog)
  expect(dialog.findByProps({type:'date'}).props.value).toBe(due)
  const form=dialog.findByProps({id:'hx-record-form'})
  act(()=>form.findByType('textarea').props.onChange({target:{value:'Renamed'}}))
  await act(async()=>{form.props.onSubmit({preventDefault:vi.fn()})})
  expect(state.api.updateRow).toHaveBeenLastCalledWith('tasks',row.id,{title:'Renamed'},savedVersion)
  expect(row.values).toEqual({title:'Renamed',due})
  expect(tree!.root.findAllByType(AppRecordDialog)).toHaveLength(0)
})

test('the metrics view does not offer a search that cannot filter its aggregates', async () => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const row={id:'a',values:{title:'Alpha'},updatedAt:''}
  const tableView={id:'all',type:'table',name:'All',rows:[row]}
  const metrics={id:'metrics',type:'metrics',name:'Metrics',values:[{label:'Total',op:'count',value:1}]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[tableView,metrics]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[row],views:[tableView,metrics],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),
    savePersonalViews:vi.fn(async (_id, value)=>({...value,revision:value.revision+1})),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const search=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Search records')
  act(()=>search()!.props.onChange({target:{value:'Alpha'}}))
  await act(async()=>{tree!.root.findAllByProps({role:'tab'})[1].props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(search()).toBeUndefined()
  expect(JSON.stringify(tree!.toJSON())).toContain('Total')
  await act(async()=>{tree!.root.findAllByProps({role:'tab'})[0].props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(search()!.props.value).toBe('Alpha')
})

test('a collapsed floating search exposes the active query and reopens it without clearing the filter', async () => {
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const alpha={id:'a',values:{title:'Alpha'},updatedAt:''},beta={id:'b',values:{title:'Beta'},updatedAt:''}
  const view={id:'main',type:'table',name:'All',rows:[alpha,beta]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[alpha,beta],views:[view],canCustomize:false}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'main',views:[],computed:[],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data" floating/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const toggle=()=>tree!.root.findByProps({className:'hx-floating-search pill-btn quiet'})
  const input=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Search records')!
  act(()=>toggle().props.onClick())
  act(()=>input().props.onChange({target:{value:'Alpha'}}))
  expect(tree!.root.findAllByProps({'data-row':'b'})).toHaveLength(0)
  act(()=>toggle().props.onClick())
  const indicator=tree!.root.findByProps({className:'hx-floating-search-query'})
  expect(indicator.props.title).toBe('Search: Alpha')
  expect(input().props.value).toBe('Alpha')
  act(()=>indicator.props.onClick())
  expect(toggle().props['aria-expanded']).toBe(true)
  expect(input().props.value).toBe('Alpha')
  act(()=>input().props.onChange({target:{value:''}}))
  expect(tree!.root.findAllByProps({'data-row':'a'})).toHaveLength(1)
  expect(tree!.root.findAllByProps({'data-row':'b'})).toHaveLength(1)
  expect(tree!.root.findAllByProps({className:'hx-floating-search-query'})).toHaveLength(0)
})

test('resizing a floating viewer preserves active search focus without moving unrelated focus', async () => {
  const doc={activeElement:null as any,addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'}
  vi.stubGlobal('document',doc)
  const observers:Array<{callback:(entries:Array<{contentRect:{width:number}}>)=>void;target?:unknown}>=[]
  vi.stubGlobal('ResizeObserver',class {
    entry:{callback:(entries:Array<{contentRect:{width:number}}>)=>void;target?:unknown}
    constructor(callback:(entries:Array<{contentRect:{width:number}}>)=>void){this.entry={callback};observers.push(this.entry)}
    observe(target:unknown){this.entry.target=target}
    disconnect(){}
  })
  let nextFrame=0
  const frames=new Map<number,()=>void>()
  vi.stubGlobal('requestAnimationFrame',(fn:()=>void)=>{frames.set(++nextFrame,fn);return nextFrame})
  vi.stubGlobal('cancelAnimationFrame',(id:number)=>frames.delete(id))
  const row={id:'a',values:{title:'Alpha'},updatedAt:''},view={id:'main',type:'table',name:'All',rows:[row]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[row],views:[view],canCustomize:false}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'main',views:[],computed:[],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  const toolbar={clientWidth:700},toggleNode={},queryNode={},other={}
  const inputNode={focus:vi.fn(()=>{doc.activeElement=inputNode})}
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data" floating/>,{createNodeMock:element=>{
    if(element.props.className==='hx-data-toolbar')return toolbar
    if(element.props.className==='hx-floating-search pill-btn quiet')return toggleNode
    if(element.props.className==='hx-floating-search-query')return queryNode
    if(element.props.type==='search')return inputNode
    if(element.props.className==='hx-table-wrap')return {clientWidth:400}
    return null
  }});await new Promise(resolve=>setTimeout(resolve,0))})
  const toggle=()=>tree!.root.findByProps({className:'hx-floating-search pill-btn quiet'})
  const input=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Search records')!
  const resize=(width:number)=>act(()=>{toolbar.clientWidth=width;observers.find(entry=>entry.target===toolbar)!.callback([{contentRect:{width}}])})
  const flush=()=>act(()=>{for(const [id,callback] of [...frames]){frames.delete(id);callback()}})
  // Focusing an already visible field leaves it expanded on a narrower toolbar,
  // without re-focusing the field (and interrupting a composition session).
  act(()=>input().props.onFocus());expect(toggle().props['aria-expanded']).toBe(true)
  expect(inputNode.focus).not.toHaveBeenCalled()
  act(()=>input().props.onChange({target:{value:'Alpha'}}));act(()=>toggle().props.onClick())
  doc.activeElement=queryNode;resize(700);flush();expect(doc.activeElement).toBe(inputNode)
  doc.activeElement=toggleNode;resize(700);flush();expect(doc.activeElement).toBe(inputNode)
  doc.activeElement=other;resize(700);flush();expect(doc.activeElement).toBe(other)
  doc.activeElement=queryNode;resize(700);doc.activeElement=other;flush();expect(doc.activeElement).toBe(other)
  doc.activeElement=queryNode;resize(700);resize(320);flush();expect(doc.activeElement).toBe(queryNode)
  resize(700);toolbar.clientWidth=320;flush();expect(doc.activeElement).toBe(queryNode)
  resize(700);expect(frames.size).toBe(1);act(()=>tree!.unmount());tree=undefined;expect(frames.size).toBe(0)
})

test('Escape during IME composition does not close the fullscreen app', async () => {
  const listeners=new Set<(event:any)=>void>()
  vi.stubGlobal('document',{visibilityState:'visible',addEventListener:(name:string,fn:(event:any)=>void)=>{if(name==='keydown')listeners.add(fn)},removeEventListener:(name:string,fn:(event:any)=>void)=>{if(name==='keydown')listeners.delete(fn)}})
  const row={id:'a',values:{title:'Alpha'},updatedAt:''},view={id:'main',type:'table',name:'All',rows:[row]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[row],views:[view],canCustomize:false}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'main',views:[],computed:[],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data" floating/>);await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>tree!.root.findByProps({'aria-label':'全画面表示'}).props.onClick())
  const send=(event:any)=>act(()=>{for(const listener of listeners)listener(event)})
  const stop=vi.fn()
  send({key:'Escape',isComposing:true,stopPropagation:stop})
  send({key:'Escape',keyCode:229,stopPropagation:stop})
  expect(tree!.root.findAllByProps({'aria-label':'全画面表示を終了'})).toHaveLength(1)
  expect(stop).not.toHaveBeenCalled()
  send({key:'Escape',stopPropagation:stop})
  expect(stop).toHaveBeenCalledOnce()
  expect(tree!.root.findAllByProps({'aria-label':'全画面表示'})).toHaveLength(1)
})
const button = (label: string) => tree!.root.findAllByType('button').find(node => node.props.children === label)!
test.each(['board','calendar'] as const)('search and annotation cancellation coexist in the %s view', async type => {
  const listeners = new Set<(event:any)=>void>()
  const frameWindow = {postMessage:vi.fn()}
  const frame = {tagName:'IFRAME',closest:()=>null,contentWindow:frameWindow,getBoundingClientRect:()=>({left:0,top:0,width:100,height:100})}
  vi.stubGlobal('document',{elementsFromPoint:()=>[frame],addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  vi.stubGlobal('window',{addEventListener:(type:string,fn:(event:any)=>void)=>{if(type==='message')listeners.add(fn)},removeEventListener:(type:string,fn:(event:any)=>void)=>{if(type==='message')listeners.delete(fn)}})
  const date = new Date(); const day = `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`
  const alpha={id:'a',values:{title:'Alpha',stage:'Open',due:day},updatedAt:''}, beta={id:'b',values:{title:'Beta',stage:'Open',due:day},updatedAt:''}
  const view={id:'main',type,name:'Main',groupBy:'stage',dateColumn:'due',rows:[alpha,beta],lanes:[{key:'Open',rows:[alpha,beta]}],days:[{date:day,rows:[alpha,beta]}],undated:[]}
  state.api={app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'},{id:'stage',name:'Stage',type:'select',options:['Open']},{id:'due',name:'Due',type:'date'}]},rows:[alpha,beta],views:[view],canCustomize:true}),personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'main',views:[],computed:[],layouts:{}}),conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]})}
  const layer={style:{pointerEvents:'auto'},contains:()=>false,focus:vi.fn(),setPointerCapture:vi.fn(),getBoundingClientRect:()=>({left:0,top:0,width:100,height:100})}
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>,{createNodeMock:element=>element.props.className==='hx-annotation-layer'?layer:null});await new Promise(resolve=>setTimeout(resolve,0))})
  const input=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Search records')!
  const visible=(label:string)=>tree!.root.findAllByProps({'aria-label':`${label}の詳細を開く`}).length
  act(()=>input().props.onChange({target:{value:'Beta'}}))
  expect(visible('Alpha')).toBe(0);expect(visible('Beta')).toBe(1)
  act(()=>tree!.root.findByProps({'aria-label':'注釈'}).props.onClick())
  const overlay=tree!.root.findByProps({role:'application'})
  act(()=>{overlay.props.onPointerDown({button:0,clientX:10,clientY:10,pointerId:1,preventDefault:vi.fn()});overlay.props.onPointerUp({clientX:20,clientY:20,pointerId:1})})
  const request=frameWindow.postMessage.mock.calls[0][0]
  act(()=>overlay.props.onKeyDown({key:'Escape',preventDefault:vi.fn()}))
  await act(async()=>{for(const fn of [...listeners])fn({source:frameWindow,data:{type:'honmaru:annotation-target-result',id:request.id,target:'stale'}})})
  expect(listeners.size).toBe(0);expect(tree!.root.findAllByProps({'aria-label':'どのように修正しますか？'})).toHaveLength(0)
  act(()=>input().props.onChange({target:{value:''}}))
  expect(visible('Alpha')).toBe(1);expect(visible('Beta')).toBe(1)
  expect(JSON.stringify(tree!.toJSON())).toContain('2 records')
})
test('Remote MCP server settings are available from the Harness Apps library', async () => {
  await act(async () => { tree = create(<HarnessApps httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={() => {}} />) })
  expect(tree!.root.findByProps({ id: 'remote-mcp-title' }).children).toContain('Remote MCP servers')
  expect(tree!.root.findAllByProps({ className: 'remote-mcp-empty' }).some(node => node.children.includes('No Remote MCP servers connected yet.'))).toBe(true)
})
test('HighLevel preset fills the official OpenAI MCP endpoint and per-member OAuth setup', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: string) => ({
    ok: true,
    json: async () => input.includes('/orgs/mode') ? { mode: 'harness' } : { servers: [], gateways: [], canManage: true },
  })))
  await act(async () => { tree = create(<HarnessApps httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={() => {}} />) })
  await act(async () => { tree!.root.findByProps({ 'data-highlevel-preset': true }).findByType('button').props.onClick() })
  const form = tree!.root.findByProps({ className: 'remote-mcp-form' })
  expect(form.findAllByType('input').map(node => node.props.value)).toContain('HighLevel')
  expect(form.findAllByType('input').map(node => node.props.value)).toContain('https://services.leadconnectorhq.com/mcp/openai/v2/')
  expect(form.findByProps({ 'aria-label': 'Authentication' }).props.value).toBe('oauth')
  expect(form.findAllByType('input').some(node => node.props.checked)).toBe(true)
})
test('public MCP catalog results can be reviewed and selected for the connection form', async () => {
  const registryServer = {
    name: 'io.github.example/calendar', title: 'Calendar MCP', description: 'Manage calendar events', version: '1.2.0',
    endpoint: 'https://calendar.example.com/mcp', headers: [{ name: 'Authorization', required: true, description: 'Paste a token from the provider.' }],
  }
  const fetchStub = vi.fn(async (input: string) => ({
    ok: true,
    json: async () => input.includes('/orgs/mode')
      ? { mode: 'harness' }
      : input.includes('/remote-mcp/registry') ? { servers: [registryServer], nextCursor: null } : { servers: [], canManage: true },
  }))
  vi.stubGlobal('fetch', fetchStub)
  await act(async () => { tree = create(<HarnessApps httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={() => {}} />) })
  const search = tree!.root.findByProps({ 'aria-label': 'Search MCP servers' })
  act(() => search.props.onChange({ target: { value: 'calendar' } }))
  const searchForm = tree!.root.findByProps({ className: 'remote-mcp-catalog-search' })
  await act(async () => {
    searchForm.props.onSubmit({ preventDefault: vi.fn() })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  expect(fetchStub.mock.calls.map(([url]) => url)).toContain('https://api.example/remote-mcp/registry?q=calendar&orgId=team%3Aone')
  expect(tree!.root.findByProps({ 'data-registry-server': registryServer.name }).findAllByType('strong')[0].children).toContain('Calendar MCP')
  await act(async () => { tree!.root.findByProps({ 'data-registry-server': registryServer.name }).findByType('button').props.onClick() })
  expect(tree!.root.findAllByType('input').map(node => node.props.value)).toContain('Calendar MCP')
  expect(tree!.root.findAllByType('input').map(node => node.props.value)).toContain('https://calendar.example.com/mcp')
  expect(tree!.root.findByProps({ className: 'remote-mcp-message' }).children).toContain('The listing marks these headers as required. Enter credentials yourself; registry examples are never copied.')
  expect(tree!.root.findByProps({ 'aria-label': 'Header value' }).props.required).toBe(true)
  expect(tree!.root.findByProps({ 'aria-label': 'Header value' }).props['aria-description']).toBe('Paste a token from the provider.')
  expect(tree!.root.findByProps({ 'aria-label': 'Authentication' }).props.value).toBe('headers')
  await act(async () => {
    tree!.root.findAllByType('button').find(node => node.children.includes('Browse catalog'))!.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  expect(fetchStub.mock.calls.map(([url]) => url)).toContain('https://api.example/remote-mcp/registry?orgId=team%3Aone')
})
test('Remote MCP OAuth lets members connect their own account from the Harness Apps screen', async () => {
  const oauthServer = {
    id: 'oauth-server', name: 'Private CRM', endpoint: 'https://mcp.crm.example.com/mcp', hasAuthentication: true,
    authMode: 'oauth', oauthRegistration: 'auto', oauthConnected: false, tools: [], allowedTools: [], connectedAt: null,
    createdAt: '2026-11-01T00:00:00Z',
  }
  const fetchStub = vi.fn(async (input: string) => ({
    ok: true,
    json: async () => input.includes('/orgs/mode') ? { mode: 'harness' } : { servers: [oauthServer], canManage: true },
  }))
  vi.stubGlobal('fetch', fetchStub)
  await act(async () => { tree = create(<HarnessApps httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={() => {}} />) })
  expect(fetchStub.mock.calls.map(([url]) => url)).toContain('https://api.example/remote-mcp?orgId=team%3Aone')
  expect(JSON.stringify(tree!.toJSON())).toContain('Private CRM')
  expect(tree!.root.findAllByType('button').some(node => node.children.includes('Connect my account'))).toBe(true)
  const authSelect = tree!.root.findByProps({ 'aria-label': 'Authentication' })
  expect(authSelect.findAllByType('option').map(node => node.props.value)).toContain('oauth')
  act(() => authSelect.props.onChange({ target: { value: 'oauth' } }))
  expect(JSON.stringify(tree!.toJSON())).toContain('Workflow runs use the workflow creator’s connected account.')
})
async function start(prompt='First request') {
  await act(async () => { tree = create(<HarnessApps httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={() => {}} />) })
  act(() => button('Build an app').props.onClick())
  act(() => tree!.root.findByType('textarea').props.onChange({ target: { value: prompt } }))
  let completion!: Promise<void>
  act(() => { completion = button('Build').props.onClick() })
  return { completion }
}
test('generation still opens its app when the same screen is active', async () => {
  const { completion } = await start()
  await act(async () => { finish({ app: { id: 'created' }, source: 'template' }); await completion })
  expect(location.hash).toBe('#/apps/created/team%3Aone')
})
test('only a fenced obsolete generation starts a new request on retry', async () => {
  state.api.generate.mockRejectedValueOnce(new Error('Network failed'))
    .mockRejectedValueOnce(new HarnessApiError('Old proposal stopped',409,'APP_GENERATION_OBSOLETE_UNPUBLISHED'))
    .mockResolvedValueOnce({app:{id:'created'},source:'template'})
  const { completion } = await start('A tracker')
  await act(async () => { await completion })
  const firstId=state.api.generate.mock.calls[0][2].requestId
  await act(async () => { await button('Build').props.onClick() })
  expect(state.api.generate.mock.calls[1][2].requestId).toBe(firstId)
  expect(JSON.stringify(tree!.toJSON())).toContain('Old proposal stopped')
  await act(async () => { await button('Build').props.onClick() })
  expect(state.api.generate.mock.calls[2][2].requestId).not.toBe(firstId)
  expect(location.hash).toBe('#/apps/created/team%3Aone')
})
test('the API retains the status and code of an obsolete generation response', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ok:false,status:409,json:async()=>({message:'Old proposal stopped',code:'APP_GENERATION_OBSOLETE_UNPUBLISHED'})}))
  await expect(harnessApi('https://api.example','team:one','one').generate('A tracker',undefined,{requestId:'test_request_id_001'}))
    .rejects.toMatchObject({message:'Old proposal stopped',status:409,code:'APP_GENERATION_OBSOLETE_UNPUBLISHED'})
})
test('other 409 responses preserve the generation request ID', async () => {
  state.api.generate.mockRejectedValueOnce(new HarnessApiError('Still creating',409))
    .mockResolvedValueOnce({app:{id:'created'},source:'template'})
  const {completion}=await start('A tracker')
  await act(async()=>{await completion})
  const firstId=state.api.generate.mock.calls[0][2].requestId
  await act(async()=>{await button('Build').props.onClick()})
  expect(state.api.generate.mock.calls[1][2].requestId).toBe(firstId)
})
test('room generation opens the saved source route rather than a detached app panel',async()=>{
 const {completion}=await start('Build a tracker for #general')
 await act(async()=>{finish({app:{id:'created'},source:'template'});await completion})
 expect(state.api.generate).toHaveBeenCalledWith('Build a tracker for #general','b:general',expect.objectContaining({captureSource:true}))
 expect(location.hash).toBe('#/apps/created/team%3Aone?source=1')
})
test('sample rows are empty by default and the selected limit is submitted',async()=>{
 await act(async()=>{tree=create(<HarnessApps httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}}/>)})
 act(()=>button('Build an app').props.onClick())
 act(()=>tree!.root.findByType('textarea').props.onChange({target:{value:'Invoice tracker with sample data'}}))
 const limit=tree!.root.findByProps({'aria-label':'Maximum sample rows'})
 expect(limit.props.value).toBe(0)
 expect(tree!.root.findByProps({role:'status'}).children).toContain('To include sample rows, choose a limit under Initial data.')
 act(()=>limit.props.onChange({target:{value:'1'}}))
 let completion!:Promise<void>
 act(()=>{completion=button('Build').props.onClick()})
 expect(state.api.generate).toHaveBeenCalledWith('Invoice tracker with sample data',undefined,expect.objectContaining({sampleCount:1}))
 await act(async()=>{finish({app:{id:'created'},source:'template'});await completion})
 await act(async()=>{tree!.root.findByType(AppView).props.onBack()})
 expect(tree!.root.findByProps({'aria-label':'Maximum sample rows'}).props.value).toBe(0)
})
test('opening an app from the library starts in its data viewer', async () => {
  state.api.apps.mockResolvedValue({ apps: [{
    id: 'existing', name: 'Tracker', description: 'A task tracker', icon: 'grid', tableId: 'tasks',
    template: null, version: 2, createdBy: 'user', updatedAt: '2026-10-31T00:00:00Z', channels: [],
    definition: { views: [], custom: { published: '<main></main>' } },
  }] })
  await act(async () => { tree = create(<HarnessApps httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={() => {}} />) })
  await act(async () => { tree!.root.findByProps({ 'aria-label': 'Open Tracker' }).props.onClick() })
  expect(location.hash).toBe('#/apps/existing/team%3Aone?section=data')
})
test('the app data viewer keeps one record-create action in the table toolbar', async () => {
  vi.stubGlobal('document', { addEventListener: vi.fn(), removeEventListener: vi.fn(), visibilityState: 'visible' })
  state.api = {
    app: vi.fn().mockResolvedValue({
      app: { id: 'tasks', name: 'UI確認用タスク', description: '', icon: 'grid', tableId: 'tasks', template: null, version: 1, createdBy: 'owner', channels: [], definition: { views: [] } },
      table: { id: 'tasks', orgId: 'team:one', name: 'UI確認用タスク', columns: [{ id: 'title', name: 'タスク名', type: 'text' }] },
      rows: [], views: [{ id: 'all', type: 'table', name: 'All tasks', rows: [] }], canCustomize: true,
    }),
    personalViews: vi.fn().mockResolvedValue({ revision: 0, views: [], computed: [], layouts: {} }),
    conversation: vi.fn().mockResolvedValue({ messages: [], hasMore: false, annotations: [] }),
    conversationNotifications: vi.fn().mockResolvedValue({ items: [] }),
    templateShares: vi.fn().mockResolvedValue({ shares: [], canManage: true }),
    versions: vi.fn().mockResolvedValue({ versions: [] }),
  }
  await act(async () => {
    tree = create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={() => {}} api={state.api} appId="tasks" onBack={() => {}} initialSection="data" />)
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  const createActions = tree!.root.findAllByProps({ className: 'pill-btn hx-create-record' })
  expect(createActions).toHaveLength(1)
  expect(createActions[0].children).toContain('新規タスク')
  expect(createActions[0].props.title).toBe('新規タスク')
  expect(createActions[0].props['aria-label']).toBe('新規タスク')
  expect(tree!.root.findAllByType('h2').some(node => node.children.includes('タスク'))).toBe(true)
  expect(tree!.root.findAllByType('button').some(node => node.children.includes('Add a row'))).toBe(false)
  act(()=>createActions[0].props.onClick())
  expect(tree!.root.findByType(AppRecordDialog).props.createTitle).toBe('新規タスク')
})
test('a shared personal-looking ID and a legacy collision offer safe personal-only recovery',async()=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const shared={id:'personal_collision',type:'table',name:'Shared',rows:[]}
  const personal={...shared,name:'Old personal'}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:false}),
    personalViews:vi.fn().mockResolvedValue({revision:1,activeView:shared.id,views:[personal],computed:[personal],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:false}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const tabs=tree!.root.findAllByProps({role:'tab'})
  expect(tabs).toHaveLength(2)
  expect(tabs[0].props['aria-selected']).toBe(true)
  expect(tabs[0].findAllByProps({className:'hx-personal-badge'})).toHaveLength(0)
  expect(tabs[1].props.disabled).toBe(true)
  expect(tabs[1].props.title).toContain('IDが重複')
  act(()=>tree!.root.findByProps({'aria-label':'新しいビュー'}).props.onClick())
  expect(tree!.root.findAllByType('button').some(node=>node.children.includes('個人ビューを削除'))).toBe(false)
  act(()=>tree!.root.findAllByType('button').find(node=>node.children.includes('重複を解消'))!.props.onClick())
  expect(JSON.stringify(tree!.toJSON())).toContain('共有ビューとレコードは残ります')
  const saved={revision:2,activeView:shared.id,views:[],computed:[],layouts:{}}
  state.api.savePersonalViews=vi.fn().mockResolvedValue(saved)
  await act(async()=>{tree!.root.findAllByType('button').find(node=>node.children.includes('個人ビューのみ削除する'))!.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.savePersonalViews).toHaveBeenCalledOnce()
  expect(state.api.savePersonalViews.mock.calls[0][1].views).toEqual([])
  expect(state.api.savePersonalViews.mock.calls[0][1].activeView).toBe(shared.id)
  expect(tree!.root.findAllByProps({role:'tab'})).toHaveLength(1)
})
test('a late personal-view read cannot restore a deleted view and focus returns to the shared tab',async()=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const shared={id:'all',type:'table',name:'Shared',rows:[]},mine={id:'personal_mine',type:'table',name:'Mine',rows:[]}
  const initial={revision:1,activeView:mine.id,views:[mine],computed:[mine],layouts:{[mine.id]:{order:['title'],widths:{}}}}
  const deleted={revision:2,activeView:shared.id,views:[],computed:[],layouts:{}}
  let resolveOld!:(value:typeof initial)=>void
  const delayed=new Promise<typeof initial>(resolve=>{resolveOld=resolve})
  const focus=vi.fn()
  const appData={app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:true}
  const refreshedRow={id:'row_new',values:{title:'Refreshed row'},updatedAt:'2026-11-02T00:00:00Z'}
  state.api={
    app:vi.fn().mockResolvedValueOnce(appData).mockResolvedValue({...appData,rows:[refreshedRow],views:[{...shared,rows:[refreshedRow]}]}),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(delayed).mockResolvedValueOnce(deleted),savePersonalViews:vi.fn().mockResolvedValue(deleted),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>,{createNodeMock:element=>element.props.role==='tab'?{focus}:null});await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>tree!.root.findByProps({'aria-label':'データを更新'}).props.onClick())
  act(()=>tree!.root.findByProps({'aria-label':'新しいビュー / 編集'}).props.onClick())
  const findButton=(label:string)=>tree!.root.findAllByType('button').find(node=>node.children.includes(label))!
  act(()=>findButton('個人ビューを削除').props.onClick())
  await act(async()=>{findButton('削除する').props.onClick();await Promise.resolve()})
  expect(state.api.savePersonalViews).toHaveBeenCalledOnce()
  expect(tree!.root.findAllByProps({role:'tab'})).toHaveLength(1)
  expect(focus).toHaveBeenCalled()
  await act(async()=>{resolveOld(initial);await delayed;await new Promise(resolve=>setTimeout(resolve,0))})
  expect(tree!.root.findAllByProps({role:'tab'})).toHaveLength(1)
  expect(tree!.root.findAllByProps({role:'tab'})[0].props['aria-selected']).toBe(true)
  expect(tree!.root.findAllByProps({className:'hx-cell-display'}).some(node=>node.children.includes('Refreshed row'))).toBe(true)
})
test('a stale preferences read is recomputed before showing refreshed rows in a personal view',async()=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const oldRow={id:'row_1',values:{title:'Old value'},updatedAt:'2026-11-01T00:00:00Z'}
  const newRow={id:'row_1',values:{title:'Updated value'},updatedAt:'2026-11-02T00:00:00Z'}
  const shared={id:'all',type:'table',name:'Shared',rows:[oldRow]},mine={id:'personal_mine',type:'table',name:'Mine',rows:[oldRow]}
  const initial={revision:1,appVersion:1,activeView:mine.id,views:[mine],computed:[mine],layouts:{}}
  const saved={...initial,revision:2}
  const recomputed={...saved,appVersion:2,computed:[{...mine,rows:[newRow]}]}
  let resolveOld!:(value:typeof initial)=>void
  const delayed=new Promise<typeof initial>(resolve=>{resolveOld=resolve})
  const appData={app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[oldRow],views:[shared],canCustomize:true}
  state.api={
    app:vi.fn().mockResolvedValueOnce(appData).mockResolvedValueOnce({...appData,rows:[newRow],views:[{...shared,rows:[newRow]}]}).mockResolvedValue({...appData,app:{...appData.app,version:2},rows:[newRow],views:[{...shared,rows:[newRow]}]}),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(delayed).mockResolvedValueOnce(recomputed),savePersonalViews:vi.fn().mockResolvedValue(saved),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>tree!.root.findByProps({'aria-label':'データを更新'}).props.onClick())
  act(()=>tree!.root.findAllByType('button').find(node=>node.children.includes('フィールド'))!.props.onClick())
  await act(async()=>{tree!.root.findAllByType('button').find(node=>node.children.includes('保存'))!.props.onClick();await Promise.resolve()})
  await act(async()=>{resolveOld(initial);await delayed;await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.personalViews).toHaveBeenCalledTimes(3)
  expect(tree!.root.findAllByProps({role:'tab'}).find(node=>node.props['aria-selected'])?.children).toContain('Mine')
  expect(tree!.root.findAllByProps({className:'hx-cell-display'}).some(node=>node.children.includes('Updated value'))).toBe(true)
  expect(tree!.root.findAllByProps({className:'hx-cell-display'}).some(node=>node.children.includes('Old value'))).toBe(false)
})
test('a delayed deletion response cannot overwrite a newer cross-device revision or steal focus',async()=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const shared={id:'all',type:'table',name:'Shared',rows:[]},mine={id:'personal_mine',type:'table',name:'Mine',rows:[]}
  const initial={revision:1,activeView:mine.id,views:[mine],computed:[mine],layouts:{}}
  const newerView={...mine,name:'Other device'}
  const newer={revision:3,activeView:mine.id,views:[newerView],computed:[newerView],layouts:{}}
  let resolveDelete!:(value:unknown)=>void
  const delayed=new Promise(resolve=>{resolveDelete=resolve})
  const focus=vi.fn()
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(newer),savePersonalViews:vi.fn().mockReturnValue(delayed),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>,{createNodeMock:element=>element.props.role==='tab'?{focus}:null});await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>tree!.root.findByProps({'aria-label':'新しいビュー / 編集'}).props.onClick())
  const findButton=(label:string)=>tree!.root.findAllByType('button').find(node=>node.children.includes(label))!
  act(()=>findButton('個人ビューを削除').props.onClick())
  act(()=>findButton('削除する').props.onClick())
  await act(async()=>{tree!.root.findByProps({'aria-label':'データを更新'}).props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
  await act(async()=>{resolveDelete({revision:2,activeView:'all',views:[],computed:[],layouts:{}});await delayed})
  expect(tree!.root.findAllByProps({role:'tab'}).some(node=>node.children.includes('Other device'))).toBe(true)
  expect(tree!.root.findAllByProps({role:'tab'}).find(node=>node.props['aria-selected'])?.children).toContain('Other device')
  expect(focus).not.toHaveBeenCalled()
})
test('personal computed views are paired with the matching app version',async()=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const shared={id:'all',type:'table',name:'Shared',rows:[]}
  const appData={app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:true}
  const preferences={revision:1,appVersion:2,activeView:'all',views:[],computed:[],layouts:{}}
  state.api={
    app:vi.fn().mockResolvedValueOnce(appData).mockResolvedValueOnce({...appData,app:{...appData.app,version:2}}),
    personalViews:vi.fn().mockResolvedValue(preferences),conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.app).toHaveBeenCalledTimes(2)
  expect(state.api.personalViews).toHaveBeenCalledTimes(2)
  expect(tree!.root.findAllByProps({role:'tab'})).toHaveLength(1)
})
test('a saved view is not rendered against an older app when the matching reload fails',async()=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const shared={id:'all',type:'table',name:'Shared',rows:[]}
  const initial={revision:0,appVersion:1,activeView:'all',views:[],computed:[],layouts:{}}
  const mine={id:'personal_new',type:'table',name:'New personal',rows:[]}
  state.api={
    app:vi.fn().mockResolvedValueOnce({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:true}).mockRejectedValueOnce(new Error('Reload failed')),
    personalViews:vi.fn().mockResolvedValue(initial),savePersonalViews:vi.fn().mockResolvedValue({revision:1,appVersion:2,activeView:mine.id,views:[mine],computed:[mine],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>tree!.root.findAllByType('button').find(node=>node.children.includes('フィールド'))!.props.onClick())
  await act(async()=>{tree!.root.findAllByType('button').find(node=>node.children.includes('保存'))!.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(JSON.stringify(tree!.toJSON())).toContain('Reload failed')
  expect(tree!.root.findAllByProps({role:'tab'})).toHaveLength(0)
  expect(tree!.root.findAllByType('button').some(node=>node.children.includes('Retry'))).toBe(true)
})
test('returning to a visible app reloads another device’s personal view changes',async()=>{
  const windowHandlers=new Map<string,()=>void>(),documentHandlers=new Map<string,()=>void>()
  vi.stubGlobal('window',{addEventListener:(name:string,fn:()=>void)=>windowHandlers.set(name,fn),removeEventListener:(name:string)=>windowHandlers.delete(name)})
  const documentStub={visibilityState:'visible',activeElement:null,querySelector:()=>null,addEventListener:(name:string,fn:()=>void)=>documentHandlers.set(name,fn),removeEventListener:(name:string)=>documentHandlers.delete(name)}
  vi.stubGlobal('document',documentStub)
  const shared={id:'all',type:'table',name:'Shared',rows:[]},mine={id:'personal_new',type:'table',name:'From another device',rows:[]}
  const initial={revision:0,activeView:'all',views:[],computed:[],layouts:{}},newer={revision:1,activeView:mine.id,views:[mine],computed:[mine],layouts:{}}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(newer),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  await act(async()=>{windowHandlers.get('focus')!();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.personalViews).toHaveBeenCalledTimes(2)
  expect(tree!.root.findAllByProps({role:'tab'}).find(node=>node.props['aria-selected'])?.children).toContain('From another device')
  documentStub.visibilityState='hidden'
  await act(async()=>{documentHandlers.get('visibilitychange')!();await Promise.resolve()})
  expect(state.api.personalViews).toHaveBeenCalledTimes(2)
  documentStub.visibilityState='visible'
  await act(async()=>{documentHandlers.get('visibilitychange')!();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.personalViews).toHaveBeenCalledTimes(3)
})
test('a targeted personal view event reloads only the matching app and newer revision',async()=>{
  const windowHandlers=new Map<string,(event:any)=>void>()
  vi.stubGlobal('window',{addEventListener:(name:string,fn:(event:any)=>void)=>windowHandlers.set(name,fn),removeEventListener:(name:string)=>windowHandlers.delete(name)})
  vi.stubGlobal('document',{visibilityState:'visible',activeElement:null,querySelector:()=>null,addEventListener:vi.fn(),removeEventListener:vi.fn()})
  const shared={id:'all',type:'table',name:'Shared',rows:[]},mine={id:'personal_new',type:'table',name:'From another device',rows:[]}
  const initial={revision:1,activeView:'all',views:[],computed:[],layouts:{}}
  const newer={revision:2,activeView:mine.id,views:[mine],computed:[mine],layouts:{}}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(newer),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  const invalidate=windowHandlers.get('honmaru:personal-views-changed')!
  act(()=>invalidate({detail:{orgId:'team:other',appId:'tasks',revision:2}}))
  act(()=>invalidate({detail:{orgId:'team:one',appId:'different-app',revision:2}}))
  act(()=>invalidate({detail:{orgId:'team:one',appId:'tasks',revision:1}}))
  expect(state.api.personalViews).toHaveBeenCalledTimes(1)
  await act(async()=>{invalidate({detail:{orgId:'team:one',appId:'tasks',revision:2}});await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.personalViews).toHaveBeenCalledTimes(2)
  expect(tree!.root.findAllByProps({role:'tab'}).find(node=>node.props['aria-selected'])?.children).toContain('From another device')
})
test('an automatic refresh waits if editing begins while its read is in flight',async()=>{
  const windowHandlers=new Map<string,()=>void>(),documentHandlers=new Map<string,()=>void>()
  vi.stubGlobal('window',{addEventListener:(name:string,fn:()=>void)=>windowHandlers.set(name,fn),removeEventListener:(name:string)=>windowHandlers.delete(name)})
  vi.stubGlobal('document',{visibilityState:'visible',activeElement:null,querySelector:()=>null,addEventListener:(name:string,fn:()=>void)=>documentHandlers.set(name,fn),removeEventListener:(name:string)=>documentHandlers.delete(name)})
  let editing=false
  const main={toggleAttribute:vi.fn(),querySelector:()=>editing?{}:null,contains:()=>false}
  const shared={id:'all',type:'table',name:'Shared',rows:[]},mine={id:'personal_new',type:'table',name:'Other device',rows:[]}
  const initial={revision:0,activeView:'all',views:[],computed:[],layouts:{}},newer={revision:1,activeView:'all',views:[mine],computed:[mine],layouts:{}}
  let resolveRead!:(value:typeof newer)=>void
  const delayed=new Promise<typeof newer>(resolve=>{resolveRead=resolve})
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(delayed).mockResolvedValueOnce(newer),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>,{createNodeMock:element=>element.props.className==='hx-app-main'?main:null});await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>windowHandlers.get('focus')!())
  editing=true
  act(()=>tree!.root.findAllByType('button').find(node=>node.children.includes('フィールド'))!.props.onClick())
  act(()=>tree!.root.findByProps({'aria-label':'Titleの列幅'}).props.onChange({target:{value:'320'}}))
  await act(async()=>{resolveRead(newer);await delayed;await new Promise(resolve=>setTimeout(resolve,0))})
  expect(tree!.root.findByProps({'aria-label':'Titleの列幅'}).props.value).toBe(320)
  expect(tree!.root.findAllByProps({role:'tab'})).toHaveLength(1)
  act(()=>tree!.root.findAllByType('button').find(node=>node.children.includes('フィールド'))!.props.onClick())
  editing=false
  await act(async()=>{documentHandlers.get('click')!();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(state.api.personalViews).toHaveBeenCalledTimes(3)
  expect(tree!.root.findAllByProps({role:'tab'})).toHaveLength(2)
})
test('an automatic refresh does not overwrite an inline edit while its save is pending',async()=>{
  const windowHandlers=new Map<string,()=>void>(),documentHandlers=new Map<string,()=>void>()
  vi.stubGlobal('window',{addEventListener:(name:string,fn:()=>void)=>windowHandlers.set(name,fn),removeEventListener:(name:string)=>windowHandlers.delete(name)})
  vi.stubGlobal('document',{visibilityState:'visible',activeElement:null,querySelector:()=>null,addEventListener:(name:string,fn:()=>void)=>documentHandlers.set(name,fn),removeEventListener:(name:string)=>documentHandlers.delete(name)})
  const main={toggleAttribute:vi.fn(),querySelector:()=>null,contains:()=>false}
  const oldRow={id:'row_1',values:{title:'Old'},updatedAt:'2026-11-01T00:00:00Z'}
  const remoteRow={...oldRow,values:{title:'Remote'}},savedRow={...oldRow,values:{title:'User edit'}}
  const shared={id:'all',type:'table',name:'Shared',rows:[oldRow]},initial={revision:0,activeView:'all',views:[],computed:[],layouts:{}}
  let resolveRead!:(value:typeof initial)=>void,resolveWrite!:()=>void
  const delayedRead=new Promise<typeof initial>(resolve=>{resolveRead=resolve}),delayedWrite=new Promise<void>(resolve=>{resolveWrite=resolve})
  const data=(row:typeof oldRow)=>({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[row],views:[{...shared,rows:[row]}],canCustomize:true})
  state.api={
    app:vi.fn().mockResolvedValueOnce(data(oldRow)).mockResolvedValueOnce(data(remoteRow)).mockResolvedValue(data(savedRow)),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(delayedRead).mockResolvedValue(initial),updateRow:vi.fn().mockReturnValue(delayedWrite),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>,{createNodeMock:element=>element.props.className==='hx-app-main'?main:null});await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>windowHandlers.get('focus')!())
  act(()=>tree!.root.findAllByProps({className:'hx-cell-display'}).find(node=>node.children.includes('Old'))!.props.onClick())
  const input=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Title')!
  act(()=>input().props.onChange({target:{value:'User edit'}}))
  act(()=>input().props.onBlur())
  await act(async()=>{resolveRead(initial);await delayedRead;await new Promise(resolve=>setTimeout(resolve,0))})
  expect(tree!.root.findAllByProps({className:'hx-cell-editing'})).toHaveLength(0)
  await act(async()=>{resolveWrite();await delayedWrite;await new Promise(resolve=>setTimeout(resolve,0))})
  expect(tree!.root.findAllByProps({className:'hx-cell-display'}).some(node=>node.children.includes('User edit'))).toBe(true)
})
test('an invalid inline number cell exposes an accessible error state until corrected',async()=>{
  vi.stubGlobal('document',{visibilityState:'visible',addEventListener:vi.fn(),removeEventListener:vi.fn()})
  const row={id:'row_1',values:{amount:1},updatedAt:'2026-11-01T00:00:00Z'}
  const view={id:'all',type:'table',name:'All',rows:[row]}
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'amount',name:'Amount',type:'number'}]},rows:[row],views:[view],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),
    conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>tree!.root.findAllByProps({className:'hx-cell-display'}).find(node=>node.children.includes('1'))!.props.onClick())
  const amount=()=>tree!.root.findAllByType('input').find(node=>node.props['aria-label']==='Amount')!
  act(()=>amount().props.onChange({target:{value:'9007199254740993',validity:{badInput:false}}}))
  act(()=>amount().props.onBlur({currentTarget:{validity:{badInput:false}}}))
  expect(amount().props['aria-invalid']).toBe(true)
  expect(tree!.root.findByProps({role:'alert'}).children.join('')).toContain('cannot be saved')
  act(()=>amount().props.onChange({target:{value:'2',validity:{badInput:false}}}))
  expect(amount().props['aria-invalid']).toBeUndefined()
  expect(tree!.root.findAllByProps({role:'alert'})).toHaveLength(0)
})

test('an automatic refresh does not undo a tab selection while its save is pending',async()=>{
  const windowHandlers=new Map<string,()=>void>(),documentHandlers=new Map<string,()=>void>()
  vi.stubGlobal('window',{addEventListener:(name:string,fn:()=>void)=>windowHandlers.set(name,fn),removeEventListener:(name:string)=>windowHandlers.delete(name)})
  vi.stubGlobal('document',{visibilityState:'visible',activeElement:null,querySelector:()=>null,addEventListener:(name:string,fn:()=>void)=>documentHandlers.set(name,fn),removeEventListener:(name:string)=>documentHandlers.delete(name)})
  const main={toggleAttribute:vi.fn(),querySelector:()=>null,contains:()=>false}
  const shared={id:'all',type:'table',name:'Shared',rows:[]},mine={id:'personal_mine',type:'table',name:'Mine',rows:[]}
  const initial={revision:1,activeView:'all',views:[mine],computed:[mine],layouts:{}},saved={...initial,revision:2,activeView:mine.id}
  let resolveRead!:(value:typeof initial)=>void,resolveSave!:(value:typeof saved)=>void
  const delayedRead=new Promise<typeof initial>(resolve=>{resolveRead=resolve}),delayedSave=new Promise<typeof saved>(resolve=>{resolveSave=resolve})
  state.api={
    app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[shared],canCustomize:true}),
    personalViews:vi.fn().mockResolvedValueOnce(initial).mockReturnValueOnce(delayedRead).mockResolvedValue(saved),savePersonalViews:vi.fn().mockReturnValue(delayedSave),
    conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
    templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),
  }
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>,{createNodeMock:element=>element.props.className==='hx-app-main'?main:null});await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>windowHandlers.get('focus')!())
  act(()=>tree!.root.findAllByProps({role:'tab'})[1].props.onClick())
  await act(async()=>{resolveRead(initial);await delayedRead;await new Promise(resolve=>setTimeout(resolve,0))})
  expect(tree!.root.findAllByProps({role:'tab'}).find(node=>node.props['aria-selected'])?.children).toContain('Mine')
  await act(async()=>{resolveSave(saved);await delayedSave;await new Promise(resolve=>setTimeout(resolve,0))})
  expect(tree!.root.findAllByProps({role:'tab'}).find(node=>node.props['aria-selected'])?.children).toContain('Mine')
})
test('read-only app viewers do not get room-link controls in settings', async () => {
  state.api = {
    app: vi.fn().mockResolvedValue({
      app: { id: 'readonly', name: 'Read only', description: '', icon: '📋', tableId: 'tasks', template: null, version: 1, createdBy: 'owner', channels: [], definition: { views: [] } },
      table: { id: 'tasks', orgId: 'team:one', name: 'Tasks', columns: [{ id: 'title', name: 'Title', type: 'text' }] },
      rows: [], views: [{ id: 'all', type: 'table', name: 'All', rows: [] }], canCustomize: false,
    }),
    personalViews: vi.fn().mockResolvedValue({ revision: 0, views: [], computed: [], layouts: {} }),
    conversation: vi.fn().mockResolvedValue({ messages: [], hasMore: false, annotations: [] }),
    conversationNotifications: vi.fn().mockResolvedValue({ items: [] }),
    templateShares: vi.fn().mockResolvedValue({ shares: [], canManage: false }),
    versions: vi.fn().mockResolvedValue({ versions: [] }),
  }
  await act(async () => {
    tree = create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={() => {}} api={state.api} appId="readonly" onBack={() => {}} initialSection="settings" />)
    await new Promise(resolve => setTimeout(resolve, 0))
  })
  expect(tree!.root.findAllByProps({ 'aria-label': 'Room' })).toHaveLength(0)
  expect(tree!.root.findAllByType('button').some(node => node.children.includes('Link'))).toBe(false)
  expect(JSON.stringify(tree!.toJSON())).not.toContain('Link it to a room')
})
test('App room settings can move one room link with its current revision',async()=>{
 const view={id:'all',type:'table',name:'All',rows:[]},moveLink=vi.fn().mockResolvedValue({moved:true,channel:'b:new-room',createdAt:'next'});
 state.api={
  app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:['b:old-room'],channelLinkVersions:{'b:old-room':'link-v1'},definition:{views:[view]}},table:{id:'tasks',orgId:'team:one',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[view],canCustomize:true}),
  personalViews:vi.fn().mockResolvedValue({revision:0,views:[],computed:[],layouts:{}}),conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),
  templateShares:vi.fn().mockResolvedValue({shares:[],canManage:true}),versions:vi.fn().mockResolvedValue({versions:[]}),moveLink,
 }
 await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="settings"/>);await new Promise(resolve=>setTimeout(resolve,0))})
 act(()=>tree!.root.findByProps({'aria-label':'Room'}).props.onChange({target:{value:'#new-room'}}))
 const move=tree!.root.findAllByType('button').find(button=>button.children.includes('Move'))!
 await act(async()=>{await move.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
 expect(moveLink).toHaveBeenCalledWith('tasks','b:old-room','b:new-room','link-v1')
})
test('late completion retains another destination and a revised prompt', async () => {
  const { completion } = await start()
  act(() => tree!.root.findByType('textarea').props.onChange({ target: { value: 'Next request' } }))
  location.hash = '#/apps/another/team%3Aone'
  await act(async () => { finish({ app: { id: 'created' }, source: 'template' }); await completion })
  expect(location.hash).toBe('#/apps/another/team%3Aone')
  expect(tree!.root.findByType('textarea').props.value).toBe('Next request')
})
test('completion from an unmounted account cannot navigate the new account', async () => {
  const { completion } = await start()
  act(() => tree!.unmount()); tree = undefined
  location.hash = '#/apps/other/team%3Atwo'
  await act(async () => { finish({ app: { id: 'created' }, source: 'template' }); await completion })
  expect(location.hash).toBe('#/apps/other/team%3Atwo')
})

test('a shared template can be inspected and imported from its link', async () => {
  state.api = {
    sharedTemplate: vi.fn().mockResolvedValue({ expiresAt: '2026-11-07T00:00:00Z', snapshot: {
      format: 1, app: { name: 'Pipeline', description: 'Deals by stage', icon: '📊' }, version: 2, tableName: 'Deals',
      columns: [{ name: 'Company', type: 'text' }, { name: 'Stage', type: 'select', options: ['Lead', 'Won'] }],
      definition: { views: [{ id: 'board', type: 'board', name: 'Stages', groupBy: 'stage' }] },
    } }),
    importSharedTemplate: vi.fn().mockResolvedValue({ app: { id: 'imported' }, sourceVersion: 2 }),
  }
  await act(async () => { tree = create(<HarnessTemplateImport httpBase="https://api.example" orgId="team:one" sessionToken="one" token={'tpl_' + 'ab'.repeat(32)} onClose={() => {}} />) })
  expect(tree!.root.findAllByType('h2')[0].children).toContain('Pipeline')
  await act(async () => { tree!.root.findAllByType('button').find(node => node.children.includes('Import template'))!.props.onClick() })
  expect(state.api.importSharedTemplate).toHaveBeenCalledWith('tpl_' + 'ab'.repeat(32), undefined)
  expect(tree!.root.findAllByType('strong').some(node => node.children.includes('Template imported.'))).toBe(true)
  await act(async () => { tree!.root.findAllByType('button').find(node => node.children.includes('Open in Apps'))!.props.onClick() })
  expect(location.hash).toBe('#/apps/imported/team%3Aone')
})

test('revoked app access clears the previously visible data while a temporary error retains it',async()=>{
  const handlers=new Map<string,()=>void>()
  vi.stubGlobal('window',{addEventListener:(name:string,fn:()=>void)=>handlers.set(name,fn),removeEventListener:(name:string)=>handlers.delete(name)})
  vi.stubGlobal('document',{visibilityState:'visible',activeElement:null,querySelector:()=>null,addEventListener:vi.fn(),removeEventListener:vi.fn()})
  const row={id:'r',values:{title:'Private data'},updatedAt:'2026-11-02'},shared={id:'all',type:'table',name:'Shared',rows:[row]}
  const data={app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[row],views:[shared],canCustomize:true}
  state.api={app:vi.fn().mockResolvedValueOnce(data).mockRejectedValueOnce(new Error('Network failure')).mockRejectedValueOnce(new HarnessApiError('No such app.',404)),personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]})}
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  expect(JSON.stringify(tree!.toJSON())).toContain('Private data')
  await act(async()=>{handlers.get('focus')!();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(JSON.stringify(tree!.toJSON())).toContain('Private data')
  await act(async()=>{handlers.get('focus')!();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(JSON.stringify(tree!.toJSON())).not.toContain('Private data')
  expect(JSON.stringify(tree!.toJSON())).toContain('No such app.')
})

test('personal computed rows use the same snapshot and save reloads before showing newer rows',async()=>{
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const oldRow={id:'r',values:{title:'Before save'},updatedAt:'2026-11-02T01:00:00Z'},newRow={...oldRow,values:{title:'After save'},updatedAt:'2026-11-02T02:00:00Z'}
  const shared={id:'all',type:'table',name:'Shared',rows:[oldRow]},mine={id:'personal_mine',type:'table',name:'Mine',rows:[oldRow]}
  const data=(row:typeof oldRow)=>({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[shared]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[row],views:[{...shared,rows:[row]}],canCustomize:true})
  const initial={revision:1,appVersion:1,activeView:mine.id,views:[mine],computed:[mine],layouts:{},snapshot:data(oldRow)}
  const saved={...initial,revision:2},refreshed={...saved,computed:[{...mine,rows:[newRow]}],snapshot:data(newRow)}
  state.api={app:vi.fn().mockResolvedValue(data(newRow)),personalViews:vi.fn().mockResolvedValueOnce(initial).mockResolvedValue(refreshed),savePersonalViews:vi.fn().mockResolvedValue(saved),conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]})}
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  expect(JSON.stringify(tree!.toJSON())).toContain('Before save')
  expect(JSON.stringify(tree!.toJSON())).not.toContain('After save')
  act(()=>tree!.root.findAllByType('button').find(node=>node.children.includes('フィールド'))!.props.onClick())
  await act(async()=>{tree!.root.findAllByType('button').find(node=>node.children.includes('保存'))!.props.onClick();await new Promise(resolve=>setTimeout(resolve,0))})
  expect(JSON.stringify(tree!.toJSON())).toContain('After save')
  expect(JSON.stringify(tree!.toJSON())).not.toContain('Before save')
})

test('a stale annotation result cannot replace the chat draft after changing sections',async()=>{
  const {AppAnnotationLayer}=await import('../components/AppAnnotation')
  vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'})
  const view={id:'all',type:'table',name:'All',rows:[]}
  const data={app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',template:null,version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[view],canCustomize:true}
  const existing='Existing chat draft'
  state.api={app:vi.fn().mockResolvedValue(data),personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),conversation:vi.fn().mockResolvedValue({messages:[],hasMore:false,annotations:[]}),conversationNotifications:vi.fn().mockResolvedValue({items:[]}),drafts:{read:()=>existing,write:vi.fn(),writeAnnotation:vi.fn()}}
  await act(async()=>{tree=create(<AppView httpBase="https://api.example" orgId="team:one" sessionToken="one" onClose={()=>{}} api={state.api} appId="tasks" onBack={()=>{}} initialSection="data"/>);await new Promise(resolve=>setTimeout(resolve,0))})
  act(()=>tree!.root.findByProps({'aria-label':'注釈'}).props.onClick())
  const staleSelect=tree!.root.findByType(AppAnnotationLayer).props.onSelect
  act(()=>tree!.root.findAllByType('button').find(node=>node.children.includes('Customize app'))!.props.onClick())
  await act(async()=>staleSelect({target:'Old field',x:10,y:20}))
  expect(tree!.root.findAllByProps({'aria-label':'どのように修正しますか？'})).toHaveLength(0)
  expect(state.api.drafts.writeAnnotation).not.toHaveBeenCalled()
  act(()=>tree!.root.findByProps({'aria-label':'アプリチャットを開く'}).props.onClick())
  expect(tree!.root.findAllByType('textarea').some(node=>node.props.value===existing)).toBe(true)
})
