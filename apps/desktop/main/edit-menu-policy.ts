export type EditRole='undo'|'redo'|'cut'|'copy'|'paste'|'selectAll';
export type EditMenuLine={kind:'spell'|'learn';word:string}|{kind:'role';role:EditRole}|{kind:'separator'};
interface EditingContext {
  isEditable:boolean;formControlType?:string;spellcheckEnabled?:boolean;misspelledWord?:string;dictionarySuggestions?:readonly string[];
  editFlags:{canUndo?:boolean;canRedo?:boolean;canCut?:boolean;canCopy?:boolean;canPaste?:boolean;canSelectAll?:boolean};
}

export function editMenuLines(context:EditingContext):EditMenuLine[] {
  const {editFlags:f}=context;
  if(context.formControlType==='input-password'){
    return context.isEditable&&f.canPaste?[{kind:'role',role:'paste'}]:[];
  }
  const lines:EditMenuLine[]=[];
  // Chromium on Windows can supply a misspelling and suggestions even with spellcheckEnabled=false.
  if(context.isEditable&&context.misspelledWord&&context.misspelledWord.length<=64&&
     !/[\p{Cc}\p{Cf}]/u.test(context.misspelledWord)&&(context.spellcheckEnabled||context.dictionarySuggestions?.length)){
    const choices=new Set<string>();
    for(const word of context.dictionarySuggestions??[]){
      if(typeof word!=='string'||!word.trim()||word.length>64||/[\p{Cc}\p{Cf}]/u.test(word))continue;
      choices.add(word);if(choices.size===6)break;
    }
    for(const word of choices)lines.push({kind:'spell',word});
    lines.push({kind:'learn',word:context.misspelledWord});
  }
  const groups:Array<Array<EditRole|null>>=[
    [context.isEditable&&f.canUndo?'undo':null,context.isEditable&&f.canRedo?'redo':null],
    [context.isEditable&&f.canCut?'cut':null,f.canCopy?'copy':null,context.isEditable&&f.canPaste?'paste':null,
      f.canSelectAll?'selectAll':null],
  ];
  for(const group of groups){
    const roles=group.filter((role):role is EditRole=>role!==null);
    if(!roles.length)continue;
    if(lines.length)lines.push({kind:'separator'});
    for(const role of roles)lines.push({kind:'role',role});
  }
  return lines;
}
