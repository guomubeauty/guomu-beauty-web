const KEY='gm-rm-20261217-7f3a';
const LIFF='https://liff.line.me/2013246996-PixtEsdg';
export async function onRequestGet(){
const html='<!doctype html><meta charset=utf-8><canvas id=c width=2500 height=843 style="width:100%"></canvas><pre id=o>drawing</pre><script>'+
"const c=document.getElementById('c'),x=c.getContext('2d');"+
"const cells=[['01','線上預約','BOOKING'],['02','價目菜單','MENU'],['03','最新活動','EVENT'],['04','店家資訊','INFO']];"+
"cells.forEach((t,i)=>{const px=i*625;x.fillStyle=i%2?'#f7f1e5':'#ffffff';x.fillRect(px,0,625,843);x.strokeStyle='#c9a86a';x.lineWidth=4;x.strokeRect(px+2,2,621,839);x.textAlign='center';x.fillStyle='#c9a86a';x.font='120px Georgia,serif';x.fillText(t[0],px+312,250);x.fillStyle='#3d3225';x.font='bold 118px sans-serif';x.fillText(t[1],px+312,470);x.fillStyle='#a98c5a';x.font='52px Georgia,serif';x.fillText(t[2],px+312,600);x.fillStyle='#c9a86a';x.fillRect(px+212,660,200,6);});"+
"c.toBlob(async b=>{const r=await fetch(location.pathname+'?key="+KEY+"',{method:'POST',headers:{'Content-Type':'image/png'},body:b});document.getElementById('o').textContent=r.status+' '+await r.text();},'image/png');"+
'</'+'script>';
return new Response(html,{headers:{'Content-Type':'text/html;charset=utf-8'}});}
export async function onRequestPost({request,env}){
const url=new URL(request.url);
if(url.searchParams.get('key')!==KEY)return new Response('forbidden',{status:403});
const img=await request.arrayBuffer();
const tr=await fetch('https://api.line.me/oauth2/v3/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'client_credentials',client_id:env.LINE_CHANNEL_ID,client_secret:env.LINE_CHANNEL_SECRET})});
const tok=await tr.json();
if(!tok.access_token)return Response.json({step:'token',status:tr.status,tok},{status:502});
const H={Authorization:'Bearer '+tok.access_token,'Content-Type':'application/json'};
const areas=[{bounds:{x:0,y:0,width:625,height:843},action:{type:'uri',label:'線上預約',uri:LIFF}},{bounds:{x:625,y:0,width:625,height:843},action:{type:'message',label:'價目菜單',text:'價目'}},{bounds:{x:1250,y:0,width:625,height:843},action:{type:'message',label:'最新活動',text:'活動'}},{bounds:{x:1875,y:0,width:625,height:843},action:{type:'message',label:'店家資訊',text:'資訊'}}];
const cr=await fetch('https://api.line.me/v2/bot/richmenu',{method:'POST',headers:H,body:JSON.stringify({size:{width:2500,height:843},selected:true,name:'果沐美學半高選單202612',chatBarText:'選單',areas})});
const cj=await cr.json().catch(()=>({}));
if(!cj.richMenuId)return Response.json({step:'create',status:cr.status,cj},{status:502});
const up=await fetch('https://api-data.line.me/v2/bot/richmenu/'+cj.richMenuId+'/content',{method:'POST',headers:{Authorization:'Bearer '+tok.access_token,'Content-Type':'image/png'},body:img});
if(!up.ok)return Response.json({step:'upload',status:up.status,body:await up.text(),richMenuId:cj.richMenuId},{status:502});
const def=await fetch('https://api.line.me/v2/bot/user/all/richmenu/'+cj.richMenuId,{method:'POST',headers:H});
return Response.json({ok:def.ok,richMenuId:cj.richMenuId,defaultStatus:def.status});}
