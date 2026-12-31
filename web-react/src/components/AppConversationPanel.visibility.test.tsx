import React from 'react'
import {act,create} from 'react-test-renderer'
import {afterEach,expect,test,vi} from 'vitest'
import type {AppConversation,HarnessApi} from '../utils/harness'
import {AppConversationPanel} from './AppConversationPanel'

const result=(body:string,id=1,hasMore=false):AppConversation=>({
 threadId:'fixture',hasMore,messages:[{id,body,authorId:'fixture',authorName:'Member',createdAt:'2026-01-01T00:00:00Z'}],
})

let panel:ReturnType<typeof create>|undefined
afterEach(()=>{
 if(panel)act(()=>panel?.unmount())
 panel=undefined
 vi.unstubAllGlobals()
 vi.useRealTimers()
})

async function mount(record=false,initial=result('Initial')) {
 vi.useFakeTimers()
 const doc=Object.assign(new EventTarget(),{visibilityState:'visible'})
 const win=new EventTarget()
 vi.stubGlobal('document',doc)
 vi.stubGlobal('window',win)
 const annotations=vi.fn()
 const conversation=vi.fn<HarnessApi['conversation']>().mockResolvedValue(initial)
 const render=(read:HarnessApi['conversation']=conversation,rowId=record?'row':undefined)=><AppConversationPanel
  onAnnotationsChange={annotations} api={{conversation:read} as HarnessApi} appId="app" tableId={rowId?'table':undefined} rowId={rowId} title="Chat"/>
 await act(async()=>{panel=create(render())})
 return {
  conversation,render,annotations,
  visibility:(state:string)=>{doc.visibilityState=state;doc.dispatchEvent(new Event('visibilitychange'))},
  activity:(appId='app')=>win.dispatchEvent(new CustomEvent('honmaru:app-activity-changed',{detail:{appId}})),
 }
}

const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms)})
const visibleText=()=>JSON.stringify(panel?.toJSON())

test('returning to a record catches missed messages and skips reads during rapid tab switches',async()=>{
 const {conversation,visibility}=await mount(true)
 visibility('hidden')
 await advance(31_000)
 expect(conversation).toHaveBeenCalledTimes(1)
 conversation.mockResolvedValue(result('Missed update',2))
 visibility('visible')
 visibility('hidden')
 await advance(100)
 expect(conversation).toHaveBeenCalledTimes(1)
 visibility('visible')
 await advance(100)
 expect(conversation).toHaveBeenCalledTimes(2)
 expect(conversation).toHaveBeenLastCalledWith('app',{tableId:'table',rowId:'row'})
 expect(visibleText()).toContain('Missed update')
 visibility('hidden')
 visibility('visible')
 await advance(100)
 expect(conversation).toHaveBeenCalledTimes(2)
})

test('a live event replaces a pending wake, and a later event supersedes an in-flight wake',async()=>{
 const {conversation,visibility,activity}=await mount()
 visibility('hidden')
 await advance(1_000)
 visibility('visible')
 await advance(20)
 activity()
 await advance(100)
 expect(conversation).toHaveBeenCalledTimes(2)

 visibility('hidden')
 await advance(1_000)
 let deliverWake!:(value:AppConversation)=>void
 conversation.mockImplementationOnce(()=>new Promise(resolve=>{deliverWake=resolve}))
 visibility('visible')
 activity('another-app')
 await advance(100)
 expect(conversation).toHaveBeenCalledTimes(3)
 conversation.mockResolvedValueOnce(result('Live update',3))
 await act(async()=>{activity()})
 await act(async()=>{deliverWake(result('Stale wake',2))})
 expect(conversation).toHaveBeenCalledTimes(4)
 expect(visibleText()).toContain('Live update')
 expect(visibleText()).not.toContain('Stale wake')
})

test('returning close to a poll uses that poll, and unmount cancels a queued wake',async()=>{
 const {conversation,visibility,activity}=await mount()
 visibility('hidden')
 await advance(9_400)
 visibility('visible')
 await advance(599)
 expect(conversation).toHaveBeenCalledTimes(1)
 await advance(1)
 expect(conversation).toHaveBeenCalledTimes(2)

 visibility('hidden')
 await advance(1_000)
 visibility('visible')
 act(()=>panel?.unmount())
 panel=undefined
 activity()
 visibility('hidden')
 visibility('visible')
 await advance(20_000)
 expect(conversation).toHaveBeenCalledTimes(2)
})

test.each(['dropped','stalled'])('the original poll recovers from a %s wake',async failure=>{
 const {conversation,visibility}=await mount()
 visibility('hidden')
 await advance(4_000)
 if(failure==='dropped')conversation.mockRejectedValueOnce(new Error('Network failed'))
 else conversation.mockImplementationOnce(()=>new Promise(()=>{}))
 conversation.mockResolvedValue(result('Recovered at poll',2))
 visibility('visible')
 await advance(5_999)
 expect(conversation).toHaveBeenCalledTimes(2)
 expect(visibleText()).not.toContain('Recovered at poll')
 await advance(1)
 expect(conversation).toHaveBeenCalledTimes(3)
 expect(visibleText()).toContain('Recovered at poll')
})

test('a wake that loses access cannot restore an earlier page already in flight',async()=>{
 const {conversation,visibility}=await mount(false,result('Recent message',2,true))
 let deliverOlder!:(value:AppConversation)=>void
 conversation.mockImplementationOnce(()=>new Promise(resolve=>{deliverOlder=resolve}))
 const older=panel?.root.findAllByType('button').find(button=>button.props.className==='pill-btn quiet')
 act(()=>{older?.props.onClick()})
 expect(conversation).toHaveBeenLastCalledWith('app',{tableId:undefined,rowId:undefined},2)

 visibility('hidden')
 await advance(1_000)
 conversation.mockRejectedValueOnce(new Error('Access revoked'))
 visibility('visible')
 await advance(100)
 expect(visibleText()).toContain('Access revoked')
 await act(async()=>{deliverOlder(result('Earlier message'))})
 expect(panel?.root.findAllByType('article')).toHaveLength(0)
 expect(visibleText()).toContain('Access revoked')
})

test('changing accounts rejects a late response from the prior account wake',async()=>{
 const {conversation,render,visibility}=await mount(true)
 visibility('hidden')
 await advance(1_000)
 let deliverWake!:(value:AppConversation)=>void
 conversation.mockImplementationOnce(()=>new Promise(resolve=>{deliverWake=resolve}))
 visibility('visible')
 await advance(100)
 expect(conversation).toHaveBeenCalledTimes(2)

 const next=vi.fn<HarnessApi['conversation']>().mockResolvedValue(result('Current account'))
 await act(async()=>{panel?.update(render(next,'row'))})
 await act(async()=>{deliverWake(result('Prior account',2))})
 expect(next).toHaveBeenCalledTimes(1)
 expect(visibleText()).toContain('Current account')
 expect(visibleText()).not.toContain('Prior account')
})

test.each([Object.assign(new Error('Server error'),{status:500}),new TypeError('Failed to fetch'),Object.assign(new Error('Unavailable'),{status:503})])('transient wake failure %s keeps earlier pages and pagination',async failure=>{
 const {conversation,visibility,annotations}=await mount(false,result('Recent',3,true))
 conversation.mockResolvedValueOnce(result('Earlier page',2,true))
 await act(async()=>panel!.root.findByProps({className:'pill-btn quiet'}).props.onClick())
 visibility('hidden')
 await advance(1000)
 conversation.mockRejectedValueOnce(failure)
 visibility('visible')
 await advance(50)
 expect(visibleText()).toContain('Earlier page')
 expect(annotations).toHaveBeenCalledTimes(1)
 await advance(8950)
 expect(visibleText()).toContain('Earlier page')
 expect(visibleText()).not.toContain(failure.message)
 expect(conversation).toHaveBeenCalledTimes(4)
})

test('record reads never overwrite app pins, even when access is denied',async()=>{
 const {conversation,annotations,activity}=await mount(true)
 conversation.mockRejectedValueOnce(new Error('Access revoked'))
 await act(async()=>{activity()})
 expect(panel!.root.findAllByType('article')).toHaveLength(0)
 expect(annotations).not.toHaveBeenCalled()
})

test('denied pagination clears history and fences an outstanding refresh',async()=>{
 const {conversation,activity}=await mount(false,result('Recent',3,true))
 let finish!:(data:AppConversation)=>void
 conversation.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
 activity()
 conversation.mockRejectedValueOnce(Object.assign(new TypeError('Network failed'),{status:403}))
 await act(async()=>panel!.root.findByProps({className:'pill-btn quiet'}).props.onClick())
 await act(async()=>finish(result('Stale')))
 expect(panel!.root.findAllByType('article')).toHaveLength(0)
})

test('a failed wake keeps a delayed live reply',async()=>{
 const {conversation,visibility,activity}=await mount()
 visibility('hidden')
 await advance(100)
 let finish!:(value:AppConversation)=>void
 conversation.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  .mockRejectedValueOnce(Object.assign(new Error('Unavailable'),{status:503}))
 act(()=>{activity()})
 await advance(300)
 visibility('visible')
 await advance(50)
 expect(conversation).toHaveBeenCalledTimes(3)
 await act(async()=>finish(result('Live reply',2)))
 expect(visibleText()).toContain('Live reply')
})
