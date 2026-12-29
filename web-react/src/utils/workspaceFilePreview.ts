import {documentKind} from './documentPreview'
// Only raster formats are placed in an image element. HTML/XML/SVG never
// become active documents; supported text is handled by escaped renderers.
export function workspaceFilePreviewKind(type:string,name:string){
 const mime=type.split(';')[0].trim().toLowerCase()
 return ['image/png','image/jpeg','image/gif','image/webp','image/avif'].includes(mime)?'image':documentKind(mime,name)
}

const prefixSize=16*1024
export const textPreviewStreamThreshold=256*1024

export async function readWorkspaceTextPreview(response:Response,expectedSize:number,limit:number,t:(text:string)=>string,onPrefix:(text:string)=>void){
 const tooLarge=()=>new Error(t('This file is too large to preview. Download it instead.'))
 const incomplete=()=>new Error(t('Preview could not be displayed.'))
 if(Number(response.headers.get('content-length'))>limit){
  await response.body?.cancel().catch(()=>{})
  throw tooLarge()
 }
 const reader=response.body?.getReader()
 if(!reader)throw incomplete()
 const bytes=new Uint8Array(expectedSize)
 let size=0
 try{
  for(;;){
   const {done,value}=await reader.read()
   if(done)break
   const next=size+value.byteLength
   if(next>limit)throw tooLarge()
   if(next>expectedSize)throw incomplete()
   bytes.set(value,size)
   if(size<prefixSize&&next>=prefixSize&&next<expectedSize){
    const prefix=completeUtf8Lines(bytes.subarray(0,prefixSize))
    if(prefix)onPrefix(prefix)
   }
   size=next
  }
 }finally{
  await reader.cancel().catch(()=>{})
  reader.releaseLock()
 }
 if(size!==expectedSize)throw incomplete()
 return bytes
}

function completeUtf8Lines(bytes:Uint8Array){
 try{
  // Allow a code point to straddle the prefix boundary, while rejecting
  // invalid UTF-8 and likely BOM-less UTF-16 before exposing any text.
  const decoded=new TextDecoder('utf-8',{fatal:true}).decode(bytes,{stream:true}).replace(/^\uFEFF/,'')
  if(decoded.includes('\u0000'))return ''
  const lineEnd=Math.max(decoded.lastIndexOf('\n'),decoded.slice(0,-1).lastIndexOf('\r'))
  return decoded.slice(0,lineEnd+1)
 }catch{
  return ''
 }
}
