export function offsets(keys:readonly string[],known:ReadonlyMap<string,number>,estimate=140):number[]{
  const out=[0]
  for(const key of keys)out.push(out.at(-1)!+(known.get(key)??estimate))
  return out
}
export function rowAt(positions:readonly number[],y:number):number{
  let lo=0,hi=Math.max(0,positions.length-2)
  while(lo<hi){const mid=(lo+hi+1)>>>1;if(positions[mid]<=y)lo=mid;else hi=mid-1}
  return lo
}
export function virtualRange(positions:readonly number[],top:number,height:number){
  const count=positions.length-1,overscan=520
  if(count<=48)return {start:0,end:count,before:0,after:0}
  const start=Math.max(0,rowAt(positions,Math.max(0,top-overscan))-1)
  const end=Math.min(count,start+96,Math.max(start+8,rowAt(positions,top+height+overscan)+2))
  return {start,end,before:positions[start],after:positions[count]-positions[end]}
}
export function anchoredOffset(oldKeys:readonly string[],oldPositions:readonly number[],newKeys:readonly string[],newPositions:readonly number[],top:number){
  if(!oldKeys.length||!newKeys.length)return top
  const before=rowAt(oldPositions,top),key=oldKeys[before],after=newKeys.indexOf(key)
  return after<0?top:Math.max(0,newPositions[after]+top-oldPositions[before])
}
