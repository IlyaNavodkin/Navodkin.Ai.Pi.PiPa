import type {BrowserAnnotation} from '../contracts/browser'

/** OpenCode GUI notes (d98c6c1, packages/gui-plugins/README.md:143–152): subject is
 * independent of optional comment and localized display labels. No process live reference,
 * DOM text, internal IDs, user profile, query string or image payload is reconstructed. */
export function modelBrowserNote(annotation:BrowserAnnotation){
  const {mark,quote,title,note}=annotation
  const source=new URL(annotation.url)
  const data={
    source:(source.protocol==='pipa-project:'?'project:':source.origin)+source.pathname,
    ...(title?{pageTitle:title}:{}),
    ...(note.trim()?{comment:note.trim()}:{}),
  }
  if(!mark)return {subject:quote?'Selected page text':'Page',...data,...(quote?{quote}:{})}
  const {box,viewportWidth,viewportHeight,capturedAt}=mark
  const role=mark.kind==='region'?'Region':mark.role
  const rank=mark.kind==='element'&&mark.order?
    ' '+mark.order.ordinal+' of '+mark.order.total+' selectable '+role+' targets':''
  return {subject:role+rank+' at ('+box.x+','+box.y+'), size '+box.width+' × '+box.height,
    ...data,...(mark.kind==='element'&&mark.path?{selector:mark.path}:{}),frame:{width:viewportWidth,height:viewportHeight,capturedAt},
    box:{x:box.x,y:box.y,width:box.width,height:box.height}}
}
