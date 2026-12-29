import React from 'react'
import {act,create} from 'react-test-renderer'
import {afterEach,expect,test,vi} from 'vitest'
import {RoomVisual} from './RoomVisual'
const api={httpBase:'https://relay.test',orgId:'org',sessionToken:'token'}
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks()})
test('revokes private image URLs and hides the old image immediately on scope change',async()=>{
 const make=vi.spyOn(URL,'createObjectURL').mockReturnValue('blob:private'),revoke=vi.spyOn(URL,'revokeObjectURL').mockImplementation(()=>{})
 vi.stubGlobal('fetch',vi.fn().mockResolvedValueOnce(new Response(new Blob(['image'],{type:'image/png'}))).mockImplementationOnce(()=>new Promise(()=>{})))
 let tree!:ReturnType<typeof create>
 await act(async()=>{tree=create(<RoomVisual api={api} channel="b:first" version={1} fallback={<span>Icon</span>}/>)})
 expect(tree.root.findByType('img').props.src).toBe('blob:private')
 act(()=>tree.update(<RoomVisual api={{...api,orgId:'other'}} channel="b:first" version={1} fallback={<span>Icon</span>}/>))
 expect(tree.root.findAllByType('img')).toHaveLength(0);expect(revoke).toHaveBeenCalledWith('blob:private')
 expect(make).toHaveBeenCalledOnce();act(()=>tree.unmount())
})
test('late image bodies from a closed room never create a displayable URL',async()=>{
 let finish!:(value:Blob)=>void
 const make=vi.spyOn(URL,'createObjectURL')
 const fetcher=vi.fn().mockResolvedValue({ok:true,blob:()=>new Promise(resolve=>{finish=resolve})});vi.stubGlobal('fetch',fetcher)
 let tree!:ReturnType<typeof create>
 await act(async()=>{tree=create(<RoomVisual api={api} channel="b:first" version={1} fallback={<span>Icon</span>}/>)})
 act(()=>tree.unmount())
 await act(async()=>finish(new Blob(['private'],{type:'image/png'})))
 expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);expect(make).not.toHaveBeenCalled()
})

test('sidebar visual waits for the scroll viewport and stays loaded after scrolling away', async () => {
 const sidebar = {}
 const anchor = {closest: vi.fn().mockReturnValue(sidebar)}
 const observe = vi.fn()
 const disconnect = vi.fn()
 let notify!: (isIntersecting: boolean) => void
 const observer = vi.fn(function (callback: (entries: {isIntersecting: boolean}[]) => void) {
  notify = isIntersecting => callback([{isIntersecting}])
  return {observe, disconnect}
 })
 vi.stubGlobal('IntersectionObserver', observer)
 const fetcher = vi.fn().mockResolvedValue(new Response(new Blob(['image'], {type: 'image/png'})))
 vi.stubGlobal('fetch', fetcher)
 let tree!: ReturnType<typeof create>
 act(() => {
  tree = create(<RoomVisual api={api} channel="b:first" version={1} fallback={<i>Icon</i>} lazy />, {
   createNodeMock: () => anchor,
  })
 })
 try {
  expect(tree.root.findByType('i')).toBeDefined()
  expect(fetcher).not.toHaveBeenCalled()
  expect(anchor.closest).toHaveBeenCalledWith('.slk-side')
  expect(observer).toHaveBeenCalledWith(expect.any(Function), {root: sidebar, rootMargin: '48px 0px'})
  expect(observe).toHaveBeenCalledWith(anchor)
  act(() => notify(false))
  expect(fetcher).not.toHaveBeenCalled()
  await act(async () => notify(true))
  act(() => notify(false))
  expect(tree.root.findByType('img')).toBeDefined()
  expect(fetcher).toHaveBeenCalledOnce()
  expect(disconnect).toHaveBeenCalledOnce()
 } finally {
  act(() => tree.unmount())
 }
})

test('unmount disconnects a waiting sidebar visual before it can fetch', () => {
 const disconnect = vi.fn()
 let notify!: () => void
 vi.stubGlobal('IntersectionObserver', class {
  constructor(callback: (entries: {isIntersecting: boolean}[]) => void) {
   notify = () => callback([{isIntersecting: true}])
  }
  observe() {}
  disconnect = disconnect
 })
 const fetcher = vi.fn()
 vi.stubGlobal('fetch', fetcher)
 let tree!: ReturnType<typeof create>
 act(() => {
  tree = create(<RoomVisual api={api} channel="b:first" version={1} fallback={null} lazy />, {
   createNodeMock: () => ({closest: () => null}),
  })
 })
 act(() => tree.unmount())
 act(() => notify())
 expect(disconnect).toHaveBeenCalledOnce()
 expect(fetcher).not.toHaveBeenCalled()
})

test('sidebar visual falls back to eager loading without IntersectionObserver', async () => {
 vi.stubGlobal('IntersectionObserver', undefined)
 const fetcher = vi.fn().mockRejectedValue(new TypeError('connection dropped'))
 vi.stubGlobal('fetch', fetcher)
 let tree!: ReturnType<typeof create>
 await act(async () => {
  tree = create(<RoomVisual api={api} channel="b:first" version={1} fallback={<i>Icon</i>} lazy />)
 })
 expect(tree.root.findByType('i')).toBeDefined()
 expect(fetcher).toHaveBeenCalledWith('https://relay.test/hx/rooms/visual?orgId=org&channel=b%3Afirst&version=1',
  expect.objectContaining({headers: {'x-session-token': 'token'}, cache: 'no-store'}))
 act(() => tree.unmount())
})
