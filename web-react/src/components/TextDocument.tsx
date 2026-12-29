import React,{useEffect,useMemo,useRef,useState} from 'react'
import {Icon} from './Icon'
import {csvRows,documentMatches} from '../utils/documentPreview'

export function Highlight({text,query,firstOnly=false,flexibleWhitespace=false}:{text:string;query:string;firstOnly?:boolean;flexibleWhitespace?:boolean}){
 if(!query)return <>{text}</>
 const out:React.ReactNode[]=[];let from=0
 for(const {start,end} of documentMatches(text,query,firstOnly?1:1000,flexibleWhitespace)){
  out.push(text.slice(from,start),<mark key={start}>{text.slice(start,end)}</mark>);from=end
 }
 out.push(text.slice(from));return <>{out}</>
}
type TextDocumentProps={bytes:Uint8Array;csv:boolean;prefix?:never;loadingLabel?:never}
 |{bytes?:never;csv:false;prefix:string;loadingLabel:string}

export function TextDocument({bytes,csv,prefix,loadingLabel}:TextDocumentProps){
 const [encoding,setEncoding]=useState(()=>bytes?.[0]===255&&bytes[1]===254?'utf-16le':bytes?.[0]===254&&bytes[1]===255?'utf-16be':'utf-8')
 const text=useMemo(()=>bytes?new TextDecoder(encoding).decode(bytes).replace(/^\uFEFF/,''):prefix??'',[bytes,encoding,prefix])
 const [progressive]=useState(Boolean(loadingLabel))
 const [query,setQuery]=useState(''),[plain,setPlain]=useState(false)
 const content=useRef<HTMLDivElement>(null),[count,setCount]=useState(0),[selected,setSelected]=useState(0)
 useEffect(()=>{setCount(content.current?.querySelectorAll('mark').length||0);setSelected(0)},[query,plain,bytes,encoding])
 useEffect(()=>{
  const marks=content.current?.querySelectorAll('mark')
  marks?.forEach((mark,i)=>mark.toggleAttribute('data-current',i===selected))
  marks?.[selected]?.scrollIntoView?.({block:'center',inline:'nearest'})
 },[selected,query,plain,bytes,encoding])
 let rows:string[][]=[],truncated=false,problem=''
 if(csv&&!plain){try{({rows,truncated}=csvRows(text))}catch(error){problem=(error as Error).message}}
 return <>
  <div className="document-tools">{loadingLabel?<span role="status">{loadingLabel}</span>:<><label>文書内を検索<input type="search" value={query} onChange={e=>setQuery(e.target.value)} maxLength={200}/></label>
   {query&&<><span role="status">{count?`${selected+1} / ${count}`:'一致なし'}</span>
    <button type="button" aria-label="前の一致箇所" disabled={!count} onClick={()=>setSelected(n=>(n-1+count)%count)}><Icon name="chevron-left" size={16}/></button>
    <button type="button" aria-label="次の一致箇所" disabled={!count} onClick={()=>setSelected(n=>(n+1)%count)}><Icon name="chevron-right" size={16}/></button></>}
   {csv&&<button type="button" onClick={()=>setPlain(value=>!value)}>{plain?'表で表示':'テキストで表示'}</button>}
   <label>文字コード<select value={encoding} onChange={event=>setEncoding(event.target.value)}><option value="utf-8">UTF-8</option><option value="shift_jis">Shift JIS</option><option value="utf-16le">UTF-16 LE</option><option value="utf-16be">UTF-16 BE</option></select></label></>}
  </div>
  {problem&&<p role="alert">{problem}</p>}
  {truncated&&<p role="status">表示上限は5,000行・100列・20,000セルです。全体はダウンロードして確認できます。</p>}
  {query&&<small>テキストは先頭1,000箇所、表は各セルの最初の一致を表示します。</small>}
  <div className={progressive?'document-content document-progressive-text':'document-content'} tabIndex={0} aria-busy={loadingLabel?true:undefined} ref={content}>
   {csv&&!plain&&!problem?<table className="document-csv"><tbody>{rows.map((row,i)=><tr key={i}><th scope="row">{i+1}</th>{row.map((cell,j)=><td key={j}><Highlight text={cell} query={query} firstOnly/></td>)}</tr>)}</tbody></table>
    :<pre className="document-text"><Highlight text={text} query={query}/></pre>}
  </div>
 </>
}
