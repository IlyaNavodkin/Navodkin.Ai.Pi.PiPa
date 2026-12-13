import {useState} from 'react'
import {Menu} from '@mantine/core'
import {Icon} from './lucide'

export function MenuSelect<T extends string>({label,value,options,onChange}:{
  label:string
  value:T
  options:readonly {value:T;label:string}[]
  onChange:(value:T)=>void
}){
  // Keep the popup above the native page, which is painted over the DOM.
  const [opened,setOpened]=useState(false)
  return <Menu opened={opened} onChange={setOpened} position="top-start" width="target" returnFocus offset={5}
    middlewares={{flip:false,shift:{padding:8},size:{
      padding:{top:48,right:8,left:8},
      apply({elements,availableHeight}) {
        elements.floating.style.maxHeight=Math.max(0,Math.floor(availableHeight))+'px'
      },
    }}}>
    <Menu.Target>
      <button type="button" className="pp-button pp-menu-select" aria-label={label}
        onKeyDown={event=>{
          if(opened&&event.key==='Escape'){event.stopPropagation();setOpened(false)}
        }}>
        <span>{options.find(item=>item.value===value)?.label}</span><Icon name="chevron-down" size={14}/>
      </button>
    </Menu.Target>
    <Menu.Dropdown className="pipa-menu-surface pp-select-options" onKeyDown={event=>event.stopPropagation()}>
      {options.map(item=><Menu.Item key={item.value} role="menuitemradio" aria-checked={value===item.value}
        rightSection={value===item.value && <Icon name="check" size={15}/>} onClick={()=>onChange(item.value)}>
        {item.label}
      </Menu.Item>)}
    </Menu.Dropdown>
  </Menu>
}
