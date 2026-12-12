// A test-only injection for the unavailable vendor SDK. Never imported by product code.
import { registerHooks } from 'node:module';
const mock = new URL('./sdk-fixture.mjs', import.meta.url).href;
const schema = new URL('./typebox-fixture.mjs', import.meta.url).href;
registerHooks({resolve(specifier,context,next){
  if(specifier==='@earendil-works/pi-coding-agent')return{url:mock,shortCircuit:true};
  if(specifier==='typebox')return{url:schema,shortCircuit:true};
  return next(specifier,context);
}});
