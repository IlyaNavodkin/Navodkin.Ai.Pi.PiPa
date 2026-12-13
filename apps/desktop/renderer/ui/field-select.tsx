import {Select,type SelectProps} from '@mantine/core'
import {Icon} from './lucide'
import './field-select.css'

type Props=Omit<SelectProps,'onChange'|'value'> & {value:string;onChange:(value:string)=>void}

export function FieldSelect({onChange,value,className='',...props}:Props){
  return <Select {...props} className={'pp-field-select '+className} value={value}
    data-selected-value={value} allowDeselect={false} onChange={next=>{if(next!==null)onChange(next)}}
    rightSection={<Icon name="chevron-down" size={14}/>}
    comboboxProps={{withinPortal:true,offset:5,middlewares:{flip:true,shift:{padding:8},size:{padding:{top:48,bottom:10}}}}}
    classNames={{dropdown:'pp-field-options'}} maxDropdownHeight={260} withScrollArea={false}
    renderOption={({option,checked})=><><span data-option-value={option.value}>{option.label}</span>
      {checked&&<Icon name="check" size={15}/>}</>}/>
}
