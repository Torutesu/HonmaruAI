import {AppConversationPanel} from '../components/AppConversationPanel'
import React from 'react'
import {act,create} from 'react-test-renderer'
import {afterEach,expect,test,vi} from 'vitest'
import {AppView} from './Harness'
import {harnessApi} from '../utils/harness'

vi.mock('../utils/i18n',()=>({useT:()=> (key:string)=>key}))
vi.mock('../utils/appPins',()=>({useAppPins:()=>({pins:[],toggle:vi.fn()})}))
vi.mock('../components/FloatingAppContext',()=>({useFloatingApp:()=>null}))

let tree: ReturnType<typeof create> | undefined
afterEach(()=>{act(()=>tree?.unmount());vi.unstubAllGlobals()})
const ok=(source=false)=>Response.json({
 source:source?{threadId:'123',channel:'b:ops',messages:[{id:'123',authorName:'Test',body:'Private source',createdAt:'2026-01-01T00:00:00Z'}]}:null,
 messages:[{id:2,body:"RESTRICTED",authorName:"Test",authorId:"1",createdAt:"2026-01-01T00:00:00Z"}],hasMore:true,annotations:[{id:"pin",section:"overview",target:"x",authorName:"owner",body:"Secret pin body",createdAt:"2026-01-01T00:00:00Z"}]})
async function mount(source=false){
 vi.stubGlobal('document',{addEventListener:vi.fn(),removeEventListener:vi.fn(),visibilityState:'visible'});vi.stubGlobal('window',new EventTarget())
 const view={id:'all',type:'table',name:'All',rows:[]}
 const client=harnessApi('https://fixture.invalid','team:one','one')
 const request=vi.fn<typeof fetch>().mockImplementation(async()=>ok(source))
 vi.stubGlobal('fetch',request)
 const api={app:vi.fn().mockResolvedValue({app:{id:'tasks',name:'Tasks',description:'',icon:'grid',tableId:'tasks',version:1,createdBy:'owner',channels:[],definition:{views:[view]}},table:{id:'tasks',name:'Tasks',columns:[{id:'title',name:'Title',type:'text'}]},rows:[],views:[view],canCustomize:false}),personalViews:vi.fn().mockResolvedValue({revision:0,activeView:'all',views:[],computed:[],layouts:{}}),inheritConversation:client.inheritConversation,postConversation:client.postConversation,conversation:client.conversation,conversationSources:client.conversationSources,conversationNotifications:vi.fn().mockResolvedValue({items:[]})}
 await act(async()=>{tree=create(<AppView httpBase="https://fixture.invalid" orgId="team:one" sessionToken="one" onClose={()=>{}} api={api as unknown as ReturnType<typeof harnessApi>} appId="tasks" onBack={()=>{}} initialSection="overview" openConversation/>)})
 expect(pins()).toHaveLength(1)
 expect(rows()).toHaveLength(source?2:1)
 expect(request).toHaveBeenCalledTimes(2)
 return request
}
const pins=()=>tree!.root.findAllByProps({className:'hx-annotation-pin'})
const rows=()=>tree!.root.findAllByType('article')
const activity=()=>window.dispatchEvent(new CustomEvent('honmaru:app-activity-changed',{detail:{appId:'tasks'}}))
const refresh=()=>tree!.root.findByProps({'aria-label':'Refresh conversation'}).props.onClick()
const status=(status:number)=>Response.json({message:status===403?'Source thread access is required.':'Unavailable'},{status})
test.each(['first','last'])('AppView receives 403 %s while panel receives 503',async order=>{
 const request=await mount(true)
 act(()=>pins()[0].props.onClick())
 expect(JSON.stringify(tree!.toJSON())).toContain('Secret pin body')
 let deny!:(r:Response)=>void,fail!:(r:Response)=>void
 request.mockImplementationOnce(()=>new Promise(r=>deny=r)).mockImplementationOnce(()=>new Promise(r=>fail=r))
 act(()=>{activity()})
 expect(request.mock.calls[2][0]).toEqual(request.mock.calls[3][0])
 if(order==='first')await act(async()=>deny(status(403)))
 await act(async()=>fail(status(503)))
 if(order==='last')await act(async()=>deny(status(403)))
 expect(JSON.stringify(tree!.toJSON())).not.toMatch(/Secret pin body|Private source|RESTRICTED/)
 expect(pins()).toHaveLength(0)
 expect(rows()).toHaveLength(0)
})
test('stale independent read after 403 cannot restore pin',async()=>{
 const request=await mount()
 let finish!:(r:Response)=>void
 request.mockImplementationOnce(()=>new Promise(r=>finish=r)).mockResolvedValueOnce(status(403))
 await act(async()=>{activity()})
 expect(rows()).toHaveLength(0)
 expect(pins()).toHaveLength(0)
 await act(async()=>finish(ok()))

 expect(pins()).toHaveLength(0)
})
test('stale thread choices after 403 cannot restore body',async()=>{
 const request=await mount()
 let finish!:(r:Response)=>void
 request.mockImplementationOnce(()=>new Promise(r=>finish=r)).mockResolvedValueOnce(status(403))
 act(()=>tree!.root.findAllByType('button').find(b=>b.children.includes('Carry over a source thread'))!.props.onClick())
 await act(async()=>refresh())
 expect(rows()).toHaveLength(0)
 await act(async()=>finish(Response.json({candidates:[{id:"id",channel:"b:private",body:"Secret thread"}]})))
 expect(tree!.root.findAllByType('option').filter(x=>x.children.join('').includes("Secret thread"))).toHaveLength(0)
})
test('a 403 with a null JSON body still clears conversation history',async()=>{
 const request=await mount()
 request.mockResolvedValueOnce(Response.json(null,{status:403}))
 await act(async()=>refresh())
 expect(rows()).toHaveLength(0)
})

test('an old panel response cannot bypass denial but a fresh retry recovers',async()=>{
 const request=await mount(true)
 let finish!:(r:Response)=>void
 request.mockResolvedValueOnce(status(403)).mockImplementationOnce(()=>new Promise(r=>finish=r))
 await act(async()=>{activity()})
 await act(async()=>finish(ok(true)))
 expect(rows()).toHaveLength(0)
 expect(pins()).toHaveLength(0)
 request.mockResolvedValueOnce(status(503))
 await act(async()=>refresh())
 expect(rows()).toHaveLength(0)
 await act(async()=>refresh())
 expect(rows()).toHaveLength(2)
 expect(pins()).toHaveLength(1)
 expect(pins()[0].props['aria-expanded']).toBe(false)
})

test('independent temporary failures preserve app pins and source history',async()=>{
 const request=await mount(true)
 request.mockResolvedValueOnce(status(500)).mockResolvedValueOnce(status(503))
 await act(async()=>{activity()})
 expect(rows()).toHaveLength(2)
 expect(pins()).toHaveLength(1)
})

test('close chat while its 403 is in flight and independent pin refresh returns 503',async()=>{
 const request=await mount(true)
 act(()=>pins()[0].props.onClick())
 let deny!:(v:Response)=>void
 request.mockImplementationOnce(()=>new Promise(r=>deny=r))
 act(()=>refresh())
 expect(request).toHaveBeenCalledTimes(3)
 act(()=>tree!.root.findByProps({'aria-label':'Close chat'}).props.onClick())
 expect(rows()).toHaveLength(0)
 request.mockResolvedValueOnce(status(503))
 await act(async()=>{activity()})
 expect(request).toHaveBeenCalledTimes(4)
 await act(async()=>deny(status(403)))
 expect(pins()).toHaveLength(0)
})
test('slow annotation snapshot must not restore a pin removed by a newer successful read',async()=>{
 const request=await mount()
 let finish!:(v:Response)=>void
 request.mockImplementationOnce(()=>new Promise(r=>finish=r)).mockResolvedValueOnce(Response.json({messages:[],annotations:[]}))
 await act(async()=>{activity()})
 expect(pins()).toHaveLength(0)
 await act(async()=>finish(ok()))
 expect(pins()).toHaveLength(0)
})
test('403 editing a record still allows reading its history',async()=>{
 vi.stubGlobal('document',{visibilityState:'visible'})
 const client=harnessApi('https://fixture.invalid','team:one','one')
 const api={inheritConversation:client.inheritConversation,postConversation:client.postConversation,conversation:client.conversation,reviewRecordProposal:client.reviewRecordProposal}
 const page=(id:number)=>Response.json({messages:[{id,body:'text',authorName:'Test',authorId:'1',createdAt:'2026-01-01T00:00:00Z'}],hasMore:id>1,proposals:[{id:'p',status:'pending',fields:[]}],canEditRecord:true})
 const request=vi.fn<typeof fetch>().mockResolvedValueOnce(page(2)).mockResolvedValueOnce(page(1))
 .mockResolvedValueOnce(Response.json({message:'You cannot edit this record.'},{status:403})).mockResolvedValueOnce(page(2))
 vi.stubGlobal('fetch',request)
 await act(async()=>{tree=create(<AppConversationPanel api={api as ReturnType<typeof harnessApi>} appId="tasks" tableId="t" rowId="r" title="Record"/>)})
 const click=(text:string)=>tree!.root.findAllByType('button').find(b=>b.children.includes(text))!.props.onClick()
 await act(async()=>click('Earlier messages'))
 expect(rows()).toHaveLength(2)
 await act(async()=>click('Review and apply'))
 expect(rows()).toHaveLength(2)
 await act(async()=>refresh())
 expect(rows()).toHaveLength(2)
})

test('a delayed empty chat snapshot clears pins without allowing an intervening stale pin back',async()=>{
 const request=await mount()
 let clear!:(response:Response)=>void,stale!:(response:Response)=>void
 request.mockImplementationOnce(()=>new Promise(resolve=>{clear=resolve}))
  .mockImplementationOnce(()=>new Promise(resolve=>{stale=resolve}))
 act(()=>{refresh();refresh()})
 await act(async()=>{refresh()})
 expect(pins()).toHaveLength(1)
 await act(async()=>clear(Response.json({messages:[],annotations:[]})))
 expect(pins()).toHaveLength(0)
 expect(rows()).toHaveLength(1)
 await act(async()=>stale(ok()))
 expect(pins()).toHaveLength(0)
 await act(async()=>{refresh()})
 expect(pins()).toHaveLength(1)
})

const close=()=>tree!.root.findByProps({'aria-label':'Close chat'}).props.onClick()
const earlier=()=>tree!.root.findAllByType('button').find(b=>b.children.includes('Earlier messages'))!.props.onClick()
const page=()=>Response.json({messages:[{id:1,body:'Earlier',authorId:'1',authorName:'Test',createdAt:'2025-01-01T00:00:00Z'}],hasMore:false})
test.each(['send','earlier'])('close during %s denied by source, independent pins unavailable',async kind=>{
 const request=await mount(true)
 act(()=>pins()[0].props.onClick())
 let deny!:(v:Response)=>void
 request.mockImplementationOnce(()=>new Promise(r=>deny=r))
 if(kind==='send'){
  act(()=>tree!.root.findByProps({'aria-label':'Message input'}).props.onChange({target:{value:'Hello'}}))
  act(()=>tree!.root.findByProps({className:'hx-chat-compose'}).props.onSubmit({preventDefault:vi.fn()}))
  expect(request.mock.calls[2][1]?.method).toBe('POST')
 }else act(()=>{earlier()})
 expect(request).toHaveBeenCalledTimes(3)
 act(()=>close())
 request.mockResolvedValueOnce(status(503))
 await act(async()=>{activity()})
 expect(request).toHaveBeenCalledTimes(4)
 await act(async()=>deny(status(403)))
 expect(JSON.stringify(tree!.toJSON())).not.toContain('Secret pin body')
 expect(pins()).toHaveLength(0)
})
test('source deleted before selection does not discard readable app pages',async()=>{
 const request=await mount()
 request.mockResolvedValueOnce(page())
 await act(async()=>earlier())
 expect(rows()).toHaveLength(2)
 request.mockResolvedValueOnce(Response.json({candidates:[{id:'s',channel:'b:abc',body:'Selected thread'}]}))
 await act(async()=>tree!.root.findAllByType('button').find(b=>b.children.includes('Carry over a source thread'))!.props.onClick())
 request.mockResolvedValueOnce(Response.json({message:'No such source thread.'},{status:404}))
 await act(async()=>tree!.root.findByProps({'aria-label':'Source thread'}).props.onChange({target:{value:'s'}}))
 expect(request.mock.calls.at(-1)?.[1]?.method).toBe('POST')
 expect(rows()).toHaveLength(2)
 expect(pins()).toHaveLength(1)
 await act(async()=>refresh())
 expect(rows()).toHaveLength(2)
})
