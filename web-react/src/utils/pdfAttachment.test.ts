import {afterEach,expect,test,vi} from 'vitest'
import {canRangePdf,pdfAttachmentSource,PDF_PREVIEW_LIMIT} from './pdfAttachment'

const chunk=64*1024, size=20*1024*1024
const url='https://media.example/f/k/org/f_000000000000000000000000?w=1&s=first'
const renewed=url.replace('w=1&s=first','w=2&s=next')
const partial=(begin:number,etag='"v1"',total=size)=>new Response(new Uint8Array(chunk).fill(begin/chunk),{
 status:206,headers:{'content-range':`bytes ${begin}-${begin+chunk-1}/${total}`,'content-length':String(chunk),etag},
})
afterEach(()=>vi.unstubAllGlobals())

test('only offers ranges for large signed media attachments within the preview limit',()=>{
 expect(canRangePdf(url,size)).toBe(true)
 expect(canRangePdf(url,chunk)).toBe(false)
 expect(canRangePdf(url,PDF_PREVIEW_LIMIT+1)).toBe(false)
 expect(canRangePdf('https://api.example/workspace/files/id/versions/2/content',size)).toBe(false)
})

test.each(['any','timeout','throwIfAborted'] as const)('keeps full download support without AbortSignal.%s',method=>{
 const signal={
  any:method==='any'?undefined:AbortSignal.any,
  timeout:method==='timeout'?undefined:AbortSignal.timeout,
  prototype:{throwIfAborted:method==='throwIfAborted'?undefined:AbortSignal.prototype.throwIfAborted},
 }
 vi.stubGlobal('AbortSignal',signal)
 expect(canRangePdf(url,size)).toBe(false)
})

test('loads the cover in one bounded request and uses the renewed address for later bytes',async()=>{
 let address=url
 const fetch=vi.fn().mockResolvedValueOnce(partial(0)).mockResolvedValueOnce(partial(chunk))
 vi.stubGlobal('fetch',fetch)
 const source=await pdfAttachmentSource(()=>address,size,new AbortController().signal)
 if(!('readRange'in source))throw new Error('Expected a range source')
 expect(source.initial).toEqual(new Uint8Array(chunk))
 expect(fetch).toHaveBeenCalledTimes(1)
 address=renewed
 expect(await source.readRange(chunk,2*chunk)).toEqual(new Uint8Array(chunk).fill(1))
 expect(fetch.mock.calls.map(([href,options])=>[href,options.headers.Range])).toEqual([
  [url,`bytes=0-${chunk-1}`],[renewed,`bytes=${chunk}-${2*chunk-1}`],
 ])
 expect(fetch.mock.calls[0][1]).toMatchObject({credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store'})
})

test('rejects a changed object and a revoked lease without reading more bytes',async()=>{
 let address:string|undefined=url
 const changed=partial(chunk,'"v2"')
 const cancel=vi.spyOn(changed.body!,'cancel')
 const fetch=vi.fn().mockResolvedValueOnce(partial(0)).mockResolvedValueOnce(changed)
 vi.stubGlobal('fetch',fetch)
 const source=await pdfAttachmentSource(()=>address,size,new AbortController().signal)
 if(!('readRange'in source))throw new Error('Expected a range source')
 await expect(source.readRange(chunk,2*chunk)).rejects.toThrow()
 expect(cancel).toHaveBeenCalled()
 address=undefined
 await expect(source.readRange(chunk,2*chunk)).rejects.toThrow()
 expect(fetch).toHaveBeenCalledTimes(2)
})

test('uses an ignored Range response as the full download',async()=>{
 const fetch=vi.fn().mockResolvedValueOnce(new Response(new Uint8Array([1,2,3])))
 vi.stubGlobal('fetch',fetch)
 expect(await pdfAttachmentSource(()=>url,size,new AbortController().signal)).toEqual({data:new Uint8Array([1,2,3])})
 expect(fetch).toHaveBeenCalledTimes(1)
})

test('falls back before mixing bytes when the old Worker hides range headers',async()=>{
 const fetch=vi.fn().mockResolvedValueOnce(new Response(new Uint8Array(chunk),{status:206}))
  .mockResolvedValueOnce(new Response(new Uint8Array([1,2,3])))
 vi.stubGlobal('fetch',fetch)
 expect(await pdfAttachmentSource(()=>url,size,new AbortController().signal)).toEqual({data:new Uint8Array([1,2,3])})
 expect(fetch.mock.calls[1][1].headers).toBeUndefined()
})

test('retries a truncated span once and rejects a wrong range or length',async()=>{
 const good=partial(0)
 const truncated=new Response(new Uint8Array(chunk-1),{status:206,headers:good.headers})
 const fetch=vi.fn().mockResolvedValueOnce(truncated).mockResolvedValueOnce(good).mockResolvedValueOnce(partial(chunk,'"v1"',size+1))
 vi.stubGlobal('fetch',fetch)
 const source=await pdfAttachmentSource(()=>url,size,new AbortController().signal)
 if(!('readRange'in source))throw new Error('Expected a range source')
 expect(fetch.mock.calls[0][1].headers).toEqual(fetch.mock.calls[1][1].headers)
 await expect(source.readRange(chunk,2*chunk)).rejects.toThrow()
 expect(fetch).toHaveBeenCalledTimes(3)
})

test('cancels an outstanding range when the preview closes',async()=>{
 const controller=new AbortController()
 const fetch=vi.fn().mockResolvedValueOnce(partial(0)).mockImplementationOnce((_url,{signal})=>new Promise((_resolve,reject)=>{
  signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
 }))
 vi.stubGlobal('fetch',fetch)
 const source=await pdfAttachmentSource(()=>url,size,controller.signal)
 if(!('readRange'in source))throw new Error('Expected a range source')
 const pending=source.readRange(chunk,2*chunk)
 controller.abort()
 await expect(pending).rejects.toThrow()
 expect(fetch).toHaveBeenCalledTimes(2)
})
