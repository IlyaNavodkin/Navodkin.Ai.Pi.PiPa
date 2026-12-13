export const productGuides=["pipa-agents","pipa-workflows","pipa-browser","pipa-artifacts","pipa-skills","pipa-interface","pipa-diagnostics"] as const;

export const productActions={
  pipa_capabilities:['list','guide'],
  pipa_agents:['list','get','propose'],
  pipa_workflows:['list','get','propose'],
  pipa_runs:['list','get','start'],
  pipa_artifacts:['list','read','preview','capture'],
  pipa_skills:['list','get'],
  pipa_projects:['current'],
  pipa_settings:['get'],
  pipa_diagnostics:['recent'],
} as const;
export type ProductTool=keyof typeof productActions;
export const productTools=Object.keys(productActions) as ProductTool[];
export interface ProductAccess {agents:boolean;workflows:boolean;workspace?:boolean;capture?:boolean}
export function grantedProductTools(access:ProductAccess){
  return productTools.filter(name=>{
    if(name==='pipa_capabilities')return access.agents||access.workflows||access.workspace;
    if(name==='pipa_agents')return access.agents;
    if(name==='pipa_workflows')return access.workflows;
    return access.workspace;
  });
}

export function actionsFor(name:ProductTool,capture:boolean):readonly string[]{
  return name==='pipa_artifacts'&&!capture?productActions[name].filter(a=>a!=='capture'):productActions[name];
}
