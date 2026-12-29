import React from 'react'
import {act,create} from 'react-test-renderer'
import {test,expect,vi} from 'vitest'
import {WorkspaceFilePreview} from './WorkspaceFilePreview'
import type {WorkspaceFileApi,FileVersion,WorkspaceFile} from '../utils/workspaceFiles'
vi.mock('../utils/i18n',()=>{const t=(text:string)=>text;return {useT:()=>t}})
vi.mock('./Dialog',()=>({Dialog:({children,footer}:React.PropsWithChildren<{footer?:React.ReactNode}>)=><>{children}{footer}</>}))
vi.mock('./DocumentCreate',()=>({DocumentCreate:({source}:{source:{text:string}})=><button aria-label="Export file">{source.text}</button>}))
vi.mock('./DocumentPreview',()=>({DocumentContent:({bytes}:{bytes:Uint8Array})=><pre>{new TextDecoder().decode(bytes)}</pre>}))
const file={id:'file',path:'report.txt'} as WorkspaceFile
const version={version:2,contentType:'text/plain',size:10} as FileVersion

test('oversized previews do not fetch protected content',async()=>{
 const api={download:vi.fn()} as unknown as WorkspaceFileApi;let renderer:ReturnType<typeof create>
 await act(async()=>{renderer=create(<WorkspaceFilePreview api={api} file={file} version={{...version,size:3*1024*1024}} onClose={vi.fn()}/> )})
 expect(api.download).not.toHaveBeenCalled();expect(JSON.stringify(renderer!.toJSON())).toContain('too large');act(()=>renderer!.unmount())
})
test('closing a preview aborts its exact-version download',async()=>{
 const api={download:vi.fn(()=>new Promise(()=>{}))} as unknown as WorkspaceFileApi;let renderer:ReturnType<typeof create>
 await act(async()=>{renderer=create(<WorkspaceFilePreview api={api} file={file} version={version} onClose={vi.fn()}/> )})
 const [id,revision,signal]=vi.mocked(api.download).mock.calls[0];expect([id,revision]).toEqual(['file',2]);expect(signal?.aborted).toBe(false)
 act(()=>renderer!.unmount());expect(signal?.aborted).toBe(true)
})

test('raster preview releases its object URL and displays decode failures',async()=>{
 const createUrl=vi.spyOn(URL,'createObjectURL').mockReturnValue('blob:preview'),revoke=vi.spyOn(URL,'revokeObjectURL').mockImplementation(()=>{})
 const api={download:vi.fn().mockResolvedValue(new Blob(['invalid image']))} as unknown as WorkspaceFileApi;let renderer:ReturnType<typeof create>
 try{
  await act(async()=>{renderer=create(<WorkspaceFilePreview api={api} file={file} version={{...version,contentType:'image/png'}} onClose={vi.fn()}/> )})
  expect(renderer!.root.findByType('img').props.src).toBe('blob:preview')
  act(()=>renderer!.root.findByType('img').props.onError())
  expect(JSON.stringify(renderer!.toJSON())).toContain('Preview could not be displayed.');expect(revoke).toHaveBeenCalledWith('blob:preview')
  act(()=>renderer!.unmount())
 }finally{createUrl.mockRestore();revoke.mockRestore()}
})

test('inline preview keeps content in a labelled region and closes without a dialog',async()=>{
 const api={download:vi.fn().mockResolvedValue(new Blob(['saved version two']))} as unknown as WorkspaceFileApi
 const close=vi.fn();let renderer:ReturnType<typeof create>
 await act(async()=>{renderer=create(<WorkspaceFilePreview api={api} file={file} version={version} inline onClose={close}/>)})
 expect(renderer!.root.findByType('section').props['aria-label']).toBe('report.txt · v2')
 expect(JSON.stringify(renderer!.toJSON())).toContain('saved version two')
 act(()=>renderer!.root.findByProps({'aria-label':'Close preview'}).props.onClick());expect(close).toHaveBeenCalledOnce()
 act(()=>renderer!.unmount())
})
test('Markdown preview exposes conversion of the exact inspected bytes',async()=>{
 const api={download:vi.fn().mockResolvedValue(new Blob(['# Saved version'],{type:'text/markdown'}))} as unknown as WorkspaceFileApi
 const sourceFile={...file,path:'reports/brief.md',scope:'room:42'} as WorkspaceFile
 let renderer:ReturnType<typeof create>
 await act(async()=>{renderer=create(<WorkspaceFilePreview api={api} file={sourceFile} version={{...version,contentType:'text/markdown',size:15}} onClose={vi.fn()} onOpenFile={vi.fn()}/> )})
 expect(renderer!.root.findByProps({'aria-label':'Export file'}).children).toContain('# Saved version')
 expect(api.download).toHaveBeenCalledWith('file',2,expect.any(AbortSignal))
 act(()=>renderer!.unmount())
})

test('large Markdown previews show escaped complete lines before EOF and remove them on disconnect',async()=>{
 const prefix='# First line <script>\r\n'
 const opening=new TextEncoder().encode(prefix+'x'.repeat(16*1024-prefix.length-1)+'日')
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const content=new Response(new ReadableStream({start(controller){stream=controller}}))
 const api={download:vi.fn(),downloadResponse:vi.fn().mockResolvedValue(content)} as unknown as WorkspaceFileApi
 const sourceFile={...file,path:'brief.md'}
 const large={...version,contentType:'text/markdown',size:256*1024}
 let renderer!:ReturnType<typeof create>
 await act(async()=>{renderer=create(<WorkspaceFilePreview api={api} file={sourceFile} version={large} onClose={vi.fn()}/>)})
 try{
  await act(async()=>{stream.enqueue(opening.subarray(0,16*1024));stream.enqueue(opening.subarray(16*1024))})
  expect(JSON.stringify(renderer.toJSON())).toContain(JSON.stringify(prefix))
  expect(renderer.root.findAllByType('script')).toHaveLength(0)
  expect(renderer.root.findByProps({role:'status'}).children).toContain('Loading…')
  expect(renderer.root.findAllByProps({'aria-label':'Export file'})).toHaveLength(0)
  expect(renderer.root.findAllByProps({type:'search'})).toHaveLength(0)
  await act(async()=>{stream.error(new Error('Connection lost'))})
  expect(renderer.root.findByProps({role:'alert'}).findByType('p').children).toContain('Connection lost')
  expect(renderer.root.findAllByType('pre')).toHaveLength(0)
  expect(api.downloadResponse).toHaveBeenCalledOnce()
  expect(api.download).not.toHaveBeenCalled()
 }finally{act(()=>renderer.unmount())}
})

test('a large text preview waits for EOF when the file uses UTF-16',async()=>{
 const text='日本語\n'.repeat(32768)
 const data=new Uint8Array((text.length+1)*2)
 const utf16=new DataView(data.buffer)
 utf16.setUint16(0,0xfeff,true)
 for(let index=0;index<text.length;index++)utf16.setUint16((index+1)*2,text.charCodeAt(index),true)
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const response=new Response(new ReadableStream({start(controller){stream=controller}}))
 const api={downloadResponse:vi.fn().mockResolvedValue(response)} as unknown as WorkspaceFileApi
 let renderer!:ReturnType<typeof create>
 await act(async()=>{renderer=create(<WorkspaceFilePreview api={api} file={file} version={{...version,size:data.length}} onClose={vi.fn()}/>)})
 try{
  await act(async()=>{stream.enqueue(data.subarray(0,16*1024))})
  expect(renderer.root.findAllByType('pre')).toHaveLength(0)
  await act(async()=>{stream.enqueue(data.subarray(16*1024));stream.close()})
  expect(renderer.root.findByType('select').props.value).toBe('utf-16le')
  expect(JSON.stringify(renderer.toJSON())).toContain(JSON.stringify(text))
 }finally{act(()=>renderer.unmount())}
})

test.each([
 {name:'header exceeds the limit',length:2*1024*1024+1,headers:{'content-length':String(2*1024*1024+1)}},
 {name:'stream exceeds the limit without a header',length:2*1024*1024+1,headers:undefined},
 {name:'stream ends before the recorded size',length:32*1024,headers:undefined},
])('rejects a large text preview when its $name',async({length,headers})=>{
 const response=new Response('a\n'.repeat(Math.floor(length/2))+'a'.repeat(length%2),{headers})
 const api={downloadResponse:vi.fn().mockResolvedValue(response)} as unknown as WorkspaceFileApi
 let renderer!:ReturnType<typeof create>
 await act(async()=>{renderer=create(<WorkspaceFilePreview api={api} file={file} version={{...version,size:256*1024}} onClose={vi.fn()}/>)})
 try{
  expect(renderer.root.findAllByProps({role:'alert'})).toHaveLength(1)
  expect(renderer.root.findAllByType('pre')).toHaveLength(0)
 }finally{act(()=>renderer.unmount())}
})

test('switching accounts hides the previous prefix even when the file id and version match',async()=>{
 let stream!:ReadableStreamDefaultController<Uint8Array>
 const response=new Response(new ReadableStream({start(controller){stream=controller}}))
 const firstApi={downloadResponse:vi.fn().mockResolvedValue(response)} as unknown as WorkspaceFileApi
 const secondApi={downloadResponse:vi.fn(()=>new Promise(()=>{}))} as unknown as WorkspaceFileApi
 const large={...version,size:256*1024}
 const close=vi.fn()
 let renderer!:ReturnType<typeof create>
 await act(async()=>{renderer=create(<WorkspaceFilePreview api={firstApi} file={file} version={large} onClose={close}/>)})
 try{
  await act(async()=>{stream.enqueue(new TextEncoder().encode('Only account one\n'.repeat(1024)))})
  expect(JSON.stringify(renderer.toJSON())).toContain('Only account one')
  await act(async()=>{renderer.update(<WorkspaceFilePreview api={secondApi} file={file} version={large} onClose={close}/>)})
  const [, ,signal]=vi.mocked(firstApi.downloadResponse).mock.calls[0]
  expect(signal?.aborted).toBe(true)
  expect(renderer.root.findAllByType('pre')).toHaveLength(0)
  expect(secondApi.downloadResponse).toHaveBeenCalledWith('file',2,expect.any(AbortSignal))
  await act(async()=>{stream.error(new Error('Obsolete request'))})
  expect(renderer.root.findAllByProps({role:'alert'})).toHaveLength(0)
 }finally{act(()=>renderer.unmount())}
})
