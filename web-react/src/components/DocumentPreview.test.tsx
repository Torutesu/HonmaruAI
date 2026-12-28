import React from 'react'
import {act,create,type ReactTestRenderer} from 'react-test-renderer'
import {expect,test,vi} from 'vitest'
import {documentMatches} from '../utils/documentPreview'
import {DocumentContent} from './DocumentPreview'

const {getDocument}=vi.hoisted(()=>({getDocument:vi.fn()}))
vi.mock('pdfjs-dist',()=>({getDocument,GlobalWorkerOptions:{}}))
vi.mock('../utils/documentPreview',async importOriginal=>{
 const original=await importOriginal<typeof import('../utils/documentPreview')>()
 return {...original,documentMatches:vi.fn(original.documentMatches)}
})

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

test('an obsolete search skips matching finished page text and leaves it cached',async()=>{
 const matches=vi.mocked(documentMatches)
 matches.mockClear()
 let finishText!: ()=>void
 const pendingText=new Promise<{items:Array<{str:string}>}>(resolve=>{
  finishText=()=>resolve({items:[{str:'example'}]})
 })
 const readText=vi.fn(()=>pendingText)
 const getPage=vi.fn(async()=>({getTextContent:readText}))
 getDocument.mockReturnValue({promise:Promise.resolve({getPage,numPages:1}),destroy:async()=>{}})
 vi.stubGlobal('location',{origin:'https://app.example'})
 let tree:ReactTestRenderer|undefined
 try{
  await act(async()=>{tree=create(<DocumentContent kind="pdf" bytes={new Uint8Array([1])}/>)})
  const input=tree!.root.findByProps({type:'search'})
  const form=tree!.root.findByType('form')
  await act(async()=>{input.props.onChange({target:{value:'old'}})})
  await act(async()=>{void form.props.onSubmit({preventDefault(){}})})
  expect(readText).toHaveBeenCalledOnce()

  await act(async()=>{input.props.onChange({target:{value:'example'}})})
  await act(async()=>finishText())
  expect(matches).not.toHaveBeenCalled()

  await act(async()=>{void form.props.onSubmit({preventDefault(){}})})
  expect(matches).toHaveBeenCalledWith('example ','example',1,true)
  expect(readText).toHaveBeenCalledOnce()
 }finally{
  act(()=>tree?.unmount())
  vi.unstubAllGlobals()
 }
})
