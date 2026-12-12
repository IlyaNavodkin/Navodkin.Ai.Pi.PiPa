// A schema-shaped test double for the SDK double. Production validators are not run here.
const scalar=(type,options={})=>({type,...options});
export const Type={
  String:options=>scalar('string',options),Integer:options=>scalar('integer',options),Boolean:options=>scalar('boolean',options),
  Literal:value=>({const:value}),Optional:schema=>({...schema,fixtureOptional:true}),
  Object:(properties,options={})=>({type:'object',properties,...options}),
};
