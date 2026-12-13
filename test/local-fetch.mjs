import {randomBytes} from 'node:crypto';
// Real owner credential shared by isolated test servers; production has no test bypass.
// 集成测试保留令牌校验前提，专门覆盖默认免验证行为的用例见 owner-access-default.test.mjs。
process.env.APIX_OWNER_TOKEN??=randomBytes(32).toString('hex');
process.env.APIX_OWNER_TOKEN_REQUIRED??='1';
export async function fetch(input,init={}){
  const url=new URL(input instanceof Request?input.url:input),headers=new Headers(init.headers??(input instanceof Request?input.headers:undefined));
  // Isolate fixture requests from idle keep-alive expiry during synchronous server work.
  if(['127.0.0.1','localhost'].includes(url.hostname)&&url.protocol==='http:'&&!headers.has('Connection'))headers.set('Connection','close');
  if(['127.0.0.1','localhost'].includes(url.hostname)&&!url.pathname.startsWith('/api/agent/')&&(url.pathname.startsWith('/api/')||['/','/index.html'].includes(url.pathname))&&!headers.has('Authorization'))headers.set('Authorization','Bearer '+process.env.APIX_OWNER_TOKEN);
  return globalThis.fetch(input,{...init,headers});
}
export async function authorizePage(page,origin){await page.context().addCookies([{name:'apix_owner_'+new URL(origin).port,value:process.env.APIX_OWNER_TOKEN,url:origin,httpOnly:true,sameSite:'Strict'}]);}
