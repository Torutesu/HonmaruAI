import React,{lazy,Suspense,useEffect,useMemo,useState} from 'react'
import {Icon} from './Icon'
import {Dialog} from './Dialog'
import {DocumentCreate} from './DocumentCreate'
import {TextDocument} from './TextDocument'
import {useT} from '../utils/i18n'
import {readWorkspaceTextPreview,textPreviewStreamThreshold,workspaceFilePreviewKind} from '../utils/workspaceFilePreview'
import type {WorkspaceFileApi,WorkspaceFile,FileVersion} from '../utils/workspaceFiles'
import './DocumentPreview.css'
const PdfContent=lazy(()=>import('./DocumentPreview').then(module=>({default:module.DocumentContent})))
export function WorkspaceFilePreview({api,file,version,onClose,onShare,onOpenFile,inline=false}:{api:WorkspaceFileApi;file:WorkspaceFile;version:FileVersion;inline?:boolean;onClose:()=>void;onShare?:()=>void;onOpenFile?:(id:string)=>void}){
 const t=useT(),kind=workspaceFilePreviewKind(version.contentType||'',file.path),[attempt,setAttempt]=useState(0)
 const {id}=file,{version:revision,size}=version
 const request=useMemo(()=>({api,id,revision,size,kind,attempt,t}),[api,id,revision,size,kind,attempt,t])
 const [result,setResult]=useState<{request:typeof request;bytes?:Uint8Array;prefix?:string;error?:string}|null>(null)
 const {bytes,prefix,error}=result?.request===request?result:{}
 useEffect(()=>{
  let live=true
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),30000)
  const {api,id,revision,size,kind,t}=request
  const load=async()=>{
   const limit=kind==='pdf'||kind==='image'?25*1024*1024:2*1024*1024
   if(!kind)throw new Error(t('Preview is not available for this file type.'))
   if((size??0)>limit)throw new Error(t('This file is too large to preview. Download it instead.'))
   if(kind==='text'&&size!==null&&size>=textPreviewStreamThreshold){
    const response=await api.downloadResponse(id,revision,controller.signal)
    return readWorkspaceTextPreview(response,size,limit,t,prefix=>{
     if(live&&!controller.signal.aborted)setResult({request,prefix})
    })
   }
   const blob=await api.download(id,revision,controller.signal)
   if(blob.size>limit)throw new Error(t('This file is too large to preview. Download it instead.'))
   return new Uint8Array(await blob.arrayBuffer())
  }
  void load().then(bytes=>{
   if(!live)return
   if(controller.signal.aborted)throw new Error(t('Preview timed out. Try again.'))
   setResult({request,bytes})
  }).catch(reason=>{
   if(live)setResult({request,error:controller.signal.aborted?t('Preview timed out. Try again.'):String(reason.message||reason)})
  }).finally(()=>clearTimeout(timer))
  return()=>{live=false;controller.abort();clearTimeout(timer)}
 },[request])
 const failure=(message:string)=><div role="alert"><p>{message}</p><button onClick={()=>setAttempt(value=>value+1)}>{t('Retry')}</button></div>
 const loading=<p role="status">{t('Loading…')}</p>
 let preview:React.ReactNode=loading
 if(kind==='text'||kind==='csv'){
  // Keep the same scrolling element mounted when the full text arrives.
  if(bytes)preview=<TextDocument bytes={bytes} csv={kind==='csv'}/>
  else if(prefix)preview=<TextDocument prefix={prefix} loadingLabel={t('Loading…')} csv={false}/>
 }else if(bytes&&kind==='image'){
  preview=<RasterPreview bytes={bytes} type={version.contentType||''} name={file.path} onError={()=>setResult({request,error:t('Preview could not be displayed.')})}/>
 }else if(bytes&&kind==='pdf'){
  preview=<Suspense fallback={loading}><PdfContent bytes={bytes} kind={kind} fit={inline}/></Suspense>
 }
 const content=error?failure(error):<PreviewBoundary key={attempt} fallback={failure(t('Preview could not be displayed.'))}>{preview}</PreviewBoundary>
 const filename=file.path.split('/').at(-1)||file.path
 const format:'html'|'markdown'|null=/\.html?$/i.test(filename)?'html':/\.md$/i.test(filename)?'markdown':null
 const source=bytes&&format&&bytes.length<=2*1024*1024?{text:new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/,''),name:filename.replace(/\.(html?|md)$/i,''),format}:undefined
 const directory=file.path.includes('/')?file.path.slice(0,file.path.lastIndexOf('/')+1):''
 const exportControl=source&&<DocumentCreate key={`export:${file.id}:${version.version}`} api={api} scope={file.scope} directory={directory} source={source} onOpen={id=>onOpenFile?.(id)}/>
 const actions=<>{exportControl}{onShare&&<button type="button" onClick={onShare}><Icon name="share" size={15}/>{t('Share')}</button>}</>
 return inline?<section className="document-preview hx-inline-file-preview" aria-label={`${file.path} · v${version.version}`}><header><strong>{filename} · v${version.version}</strong>{onShare&&<button type="button" onClick={onShare} aria-label={t('Share')} title={t('Share')}><Icon name="share" size={15}/></button>}<button type="button" onClick={onClose} aria-label={t('Close preview')}><Icon name="x" size={16}/></button></header>{content}{exportControl}</section>:<Dialog title={`${file.path} · v${version.version}`} className="document-preview" onClose={onClose} footer={actions}>{content}</Dialog>
}

class PreviewBoundary extends React.Component<React.PropsWithChildren<{fallback:React.ReactNode}>,{failed:boolean}>{
 state={failed:false}
 static getDerivedStateFromError(){return {failed:true}}
 render(){return this.state.failed?this.props.fallback:this.props.children}
}
function RasterPreview({bytes,type,name,onError}:{bytes:Uint8Array;type:string;name:string;onError:()=>void}){
 const [url,setUrl]=useState('')
 useEffect(()=>{const value=URL.createObjectURL(new Blob([bytes as BlobPart],{type}));setUrl(value);return()=>URL.revokeObjectURL(value)},[bytes,type])
 return url?<img src={url} alt={name} onError={onError} style={{maxWidth:'100%',maxHeight:'70vh',objectFit:'contain',display:'block',margin:'auto'}}/>:null
}
