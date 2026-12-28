import React from 'react'
import {act,create,type ReactTestRenderer} from 'react-test-renderer'
import {expect,test,vi} from 'vitest'
import {DocumentContent} from './DocumentPreview'

const {getDocument}=vi.hoisted(()=>({getDocument:vi.fn()}))
vi.mock('pdfjs-dist',()=>({getDocument,GlobalWorkerOptions:{}}))

test('a superseded search stops before fetching text from a page still being loaded',async()=>{
 const readText=vi.fn(async()=>({items:[{str:'example'}]}))
 let openPage!: ()=>void
 const pendingPage=new Promise<{getTextContent:typeof readText}>(resolve=>{
  openPage=()=>resolve({getTextContent:readText})
 })
 const getPage=vi.fn((number:number)=>number===2?pendingPage:Promise.resolve({
  getTextContent:async()=>({items:[]}),
 }))
 getDocument.mockReturnValue({promise:Promise.resolve({getPage,numPages:2}),destroy:async()=>{}})
 vi.stubGlobal('location',{origin:'https://app.example'})
 let tree:ReactTestRenderer|undefined
 try{
  await act(async()=>{tree=create(<DocumentContent kind="pdf" bytes={new Uint8Array([1])}/>)})
  const input=tree!.root.findByProps({type:'search'})
  const form=tree!.root.findByType('form')
  await act(async()=>{input.props.onChange({target:{value:'old'}})})
  await act(async()=>{void form.props.onSubmit({preventDefault(){}})})
  expect(getPage).toHaveBeenCalledWith(2)

  await act(async()=>{input.props.onChange({target:{value:'example'}})})
  await act(async()=>openPage())
  expect(readText).not.toHaveBeenCalled()

  await act(async()=>{void form.props.onSubmit({preventDefault(){}})})
  expect(readText).toHaveBeenCalledOnce()
 }finally{
  act(()=>tree?.unmount())
  vi.unstubAllGlobals()
 }
})
