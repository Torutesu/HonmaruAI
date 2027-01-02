import React from 'react'
import {act,create} from 'react-test-renderer'
import {afterEach,expect,test,vi} from 'vitest'
import {ThreadReferences} from './ThreadReferences'
vi.mock('./MessageAppCards',()=>({MessageAppCard:({id}:any)=><div data-app={id}/>}))
const api:any={httpBase:'https://api.example',orgId:'team:test',sessionToken:'secret'}
const page=(apps:any[],nextCursor:string|null=null)=>({ok:true,json:async()=>({apps,files:[],nextCursor})})
afterEach(()=>vi.unstubAllGlobals())
test('reads past empty pages, deduplicates app references, and sends scoped credentials',async()=>{
 const fetch=vi.fn().mockResolvedValueOnce(page([], '20')).mockResolvedValueOnce(page([{id:'a',name:'A'}],'40')).mockResolvedValueOnce(page([{id:'a',name:'A'},{id:'b',name:'B'}]))
 vi.stubGlobal('fetch',fetch)
 let tree!:ReturnType<typeof create>
 await act(async()=>{tree=create(<ThreadReferences api={api} sessionToken="secret" channel="b:general" threadId="root" onClose={()=>{}} onOpen={()=>{}}/>)})
 expect(fetch).toHaveBeenCalledTimes(3)
 expect(fetch.mock.calls.every(([url])=>new URL(url).searchParams.get('skipEmpty')==='1')).toBe(true)
 expect(fetch.mock.calls[1][0]).toContain('after=20')
 expect(fetch.mock.calls[0][1].headers['x-session-token']).toBe('secret')
 expect(tree.root.findAllByProps({'data-app':'a'})).toHaveLength(1)
 expect(tree.root.findAllByProps({'data-app':'b'})).toHaveLength(1)
 act(()=>tree.unmount())
})
test('a failed page can be retried from the start with the same opt-in',async()=>{
 const fetch=vi.fn().mockResolvedValueOnce(page([], 'opaque/+')).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(page([{id:'a',name:'A'}]))
 vi.stubGlobal('fetch',fetch)
 let tree!:ReturnType<typeof create>
 await act(async()=>{tree=create(<ThreadReferences api={api} sessionToken="secret" channel="b:general" threadId="root" onClose={()=>{}} onOpen={()=>{}}/>)})
 expect(new URL(fetch.mock.calls[1][0]).searchParams.get('after')).toBe('opaque/+')
 await act(async()=>tree.root.findByProps({role:'alert'}).findByType('button').props.onClick())
 const retry=new URL(fetch.mock.calls[2][0]).searchParams
 expect(retry.get('after')).toBeNull()
 expect(retry.get('skipEmpty')).toBe('1')
 expect(tree.root.findAllByProps({'data-app':'a'})).toHaveLength(1)
 act(()=>tree.unmount())
})
test('unmount aborts a pending request and prevents continuing pagination',async()=>{
 let resolve!:(value:any)=>void
 const fetch=vi.fn(()=>new Promise(r=>resolve=r));vi.stubGlobal('fetch',fetch)
 let tree!:ReturnType<typeof create>
 act(()=>{tree=create(<ThreadReferences api={api} sessionToken="secret" channel="b:general" threadId="root" onClose={()=>{}} onOpen={()=>{}}/>)})
 const signal=(fetch.mock.calls as any)[0][1].signal
 act(()=>tree.unmount());expect(signal.aborted).toBe(true)
 await act(async()=>resolve(page([], '20')))
 expect(fetch).toHaveBeenCalledTimes(1)
})
test('file links resolve against the API origin instead of the web app',async()=>{
 vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>({apps:[],files:[{id:'f',name:'Notes.txt',type:'text/plain',size:1,url:'/files/f?token=signed',messageId:'root'}],nextCursor:null})}))
 let tree!:ReturnType<typeof create>
 await act(async()=>{tree=create(<ThreadReferences api={api} sessionToken="secret" channel="b:general" threadId="root" onClose={()=>{}} onOpen={()=>{}}/>)})
 expect(tree.root.findByType('a').props.href).toBe('https://api.example/files/f?token=signed')
 act(()=>tree.unmount())
})
