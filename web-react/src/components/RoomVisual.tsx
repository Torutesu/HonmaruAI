import React,{useEffect,useRef,useState} from 'react'
type Api={httpBase:string;orgId:string;sessionToken:string}
export function RoomVisual({api,channel,version,fallback,lazy=false}:{api:Api;channel:string;version?:number;fallback:React.ReactNode;lazy?:boolean}){
 const anchor=useRef<HTMLSpanElement>(null)
 const [seen,setSeen]=useState(false)
 const observe=lazy&&typeof IntersectionObserver!=='undefined'
 const ready=!observe||seen
 const waiting=!!version&&!ready
 useEffect(()=>{
  const target=anchor.current
  if(!waiting||!target)return
  let active=true
  // Start just ahead of the scroll viewport and keep the visual when the row scrolls away.
  const observer=new IntersectionObserver(([entry])=>{
   if(active&&entry?.isIntersecting)setSeen(true)
  },{root:target.closest('.slk-side'),rootMargin:'48px 0px'})
  observer.observe(target)
  return()=>{active=false;observer.disconnect()}
 },[waiting])

 const scope=JSON.stringify([api.httpBase,api.orgId,api.sessionToken,channel,version])
 const [image,setImage]=useState<{scope:string;url:string}|null>(null)
 useEffect(()=>{
  if(!version||!ready)return
  let active=true,url:string|undefined
  const controller=new AbortController()
  const timer=setTimeout(()=>{active=false;controller.abort()},15000)
  void (async()=>{
   try{
    const response=await fetch(`${api.httpBase}/hx/rooms/visual?${new URLSearchParams({orgId:api.orgId,channel,version:String(version)})}`,{headers:{'x-session-token':api.sessionToken},signal:controller.signal,cache:'no-store'})
    if(!response.ok)return
    const blob=await response.blob()
    if(!active||!['image/png','image/jpeg','image/webp','image/gif'].includes(blob.type))return
    url=URL.createObjectURL(blob);setImage({scope,url})
   }catch{}finally{clearTimeout(timer)}
  })()
  return()=>{active=false;clearTimeout(timer);controller.abort();if(url)URL.revokeObjectURL(url)}
 },[scope,ready])
 const content=image?.scope===scope?<img src={image.url} alt="" className="room-visual" onError={()=>setImage(null)}/>:fallback
 return observe&&version
  ? <span ref={anchor} style={{display:'grid',placeItems:'center',width:'100%',height:'100%',borderRadius:'inherit'}}>{content}</span>
  : <>{content}</>
}
