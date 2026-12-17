export async function onRequestGet({request,env}){
const u=new URL(request.url);
if(u.searchParams.get('key')!=='gm-rm-20261217-7f3a')return new Response('forbidden',{status:403});
const tr=await fetch('https://api.line.me/oauth2/v3/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'client_credentials',client_id:env.LINE_CHANNEL_ID,client_secret:env.LINE_CHANNEL_SECRET})});
const tok=await tr.json();
if(!tok.access_token)return Response.json({step:'token',status:tr.status},{status:502});
const H={Authorization:'Bearer '+tok.access_token};
const cancel=await fetch('https://api.line.me/v2/bot/user/all/richmenu',{method:'DELETE',headers:H});
const del=await fetch('https://api.line.me/v2/bot/richmenu/richmenu-dc6a05bb4cfdd8d2a24c0d9b6e1cd7e3',{method:'DELETE',headers:H});
return Response.json({cancelStatus:cancel.status,deleteStatus:del.status});}
