import React,{useEffect,useRef,useState} from 'react'
import {Icon,type IconName} from './Icon'
import {useT} from '../utils/i18n'
import {composing,attachmentShortcut,formatCombo,isMacPlatform} from '../utils/keys'

type Props={onCamera?:()=>void;onAttach:()=>void;onMention:()=>void;onConnections?:()=>void;onDecision?:()=>void;onSchedule?:()=>void;canDecide?:boolean;canSchedule?:boolean;extraActions?:React.ReactNode;children:React.ReactNode}
export function HarnessComposerMenu({onCamera,onAttach,onMention,onConnections,onDecision,onSchedule,canDecide=false,canSchedule=false,extraActions,children}:Props){
 const t=useT(),root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null)
 const initialFocus=useRef<'first'|'last'>('first')
 const [open,setOpen]=useState(false),[format,setFormat]=useState(false)
 const close=(restore=false)=>{setOpen(false);if(restore)trigger.current?.focus()}
 useEffect(()=>{
  if(!open&&!format)return
  if(open){
   const items=root.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')
   items?.[initialFocus.current==='last'?items.length-1:0]?.focus()
  }else if(format)root.current?.querySelector<HTMLButtonElement>('.hx-composer-format button:not(:disabled)')?.focus()
  const outside=(event:PointerEvent)=>{if(!root.current?.contains(event.target as Node)){close();setFormat(false)}}
  document.addEventListener('pointerdown',outside)
  return()=>document.removeEventListener('pointerdown',outside)
 },[open,format])
 const action=(label:string,icon:IconName,run:()=>void,disabled=false)=><button key={label} type="button" role="menuitem" tabIndex={-1} disabled={disabled} onClick={()=>{close(true);run()}}><Icon name={icon} size={16}/>{t(label)}</button>
 return <div className="hx-composer-add" ref={root} onBlur={event=>{if(event.relatedTarget&&!event.currentTarget.contains(event.relatedTarget as Node)){close();setFormat(false)}}} onKeyDown={event=>{
  if(composing(event))return
  if(attachmentShortcut(event)){event.preventDefault();event.stopPropagation();close(true);setFormat(false);onAttach();return}
  if(!open&&event.target===trigger.current&&['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();initialFocus.current=event.key==='ArrowUp'?'last':'first';setFormat(false);setOpen(true);return}
  if(event.key==='Escape'&&(open||format)){event.preventDefault();event.stopPropagation();close(true);setFormat(false)}
  if(event.key==='Tab'&&open)close(true)
  if(open&&['ArrowDown','ArrowUp','Home','End'].includes(event.key)){
   const items=Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)')||[])
   if(!items.length)return
   event.preventDefault();event.stopPropagation()
   const index=items.indexOf(document.activeElement as HTMLButtonElement)
   const next=event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length
   items[next]?.focus()
  }
 }}>
  <button ref={trigger} type="button" className="slk-attach-btn" aria-label={t('Add to message')} title={t('Add to message')} aria-haspopup="menu" aria-expanded={open} onClick={()=>{initialFocus.current='first';setFormat(false);setOpen(value=>!value)}}><Icon name="plus" size={18}/></button>
  {open&&<div className="hx-composer-add-menu" role="menu" aria-label={t('Add to message')}>
   <button type="button" role="menuitem" tabIndex={-1} aria-keyshortcuts={isMacPlatform()?'Meta+U':'Control+U'} onClick={()=>{close(true);onAttach()}}><Icon name="paperclip" size={16}/>{t('Attach files')}<kbd>{formatCombo('Mod+U',isMacPlatform())}</kbd></button>
   {onCamera && <button type="button" role="menuitem" tabIndex={-1} onClick={()=>{close(true);onCamera()}}><Icon name="camera" size={16}/>{t('Camera')}</button>}
   {action('Mention someone','at',onMention)}
   {onConnections&&action('Manage integrations','plug',onConnections)}
   <div role="separator"/>
   {action('Formatting','edit',()=>setFormat(value=>!value))}
   {extraActions}
   {onDecision&&action('Send as a decision','sparkle',onDecision,!canDecide)}
   {onSchedule&&action('Schedule message','clock',onSchedule,!canSchedule)}
  </div>}
  {format&&<div className="hx-composer-format">{children}</div>}
 </div>
}
