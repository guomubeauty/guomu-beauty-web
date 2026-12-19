// 果沐美學真同步後台 API — Cloudflare Pages Functions + D1 (binding: DB)
// 路由：
//  GET  /api/items            前台項目與價格（後台改價即同步）
//  GET  /api/slots            已被訂走時段 [{date,time}]
//  POST /api/bookings         客人預約送出寫入訂單（狀態待確認），同時段已被訂回 409
//  GET  /api/admin/status     後台密碼是否已設定
//  POST /api/admin/setup      首次設定後台密碼（只存 SHA-256 雜湊，未設定時才可用）
//  POST /api/admin/login      登入取得 token（7 天）
//  GET  /api/admin/data       後台全部資料（需 token）
//  POST /api/line/webhook     LINE Messaging API webhook（Flex 原生卡片，同一 D1）
//  PUT  /api/admin/state      後台儲存（upsert＋明確刪除清單，不會洗掉新進訂單）

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function hmac(key, text) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}
async function passwordHash(env) {
  if (env.ADMIN_PASSWORD_HASH) return env.ADMIN_PASSWORD_HASH;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key='admin_password_hash'").first();
  return row ? row.value : null;
}
async function makeToken(env) {
  const exp = Date.now() + 7 * 864e5;
  const sig = await hmac((await passwordHash(env)) + (env.SESSION_SECRET || ""), String(exp));
  return exp + "." + sig;
}
async function checkAuth(request, env) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const [exp, sig] = token.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const hash = await passwordHash(env);
  if (!hash) return false;
  return sig === (await hmac(hash + (env.SESSION_SECRET || ""), exp));
}

async function getSetting(env,key,fallback=null){try{const r=await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();return r?r.value:fallback}catch{return fallback}}
async function isAccepting(env){return (await getSetting(env,"accepting","on"))!=="off"}
const DEFAULT_BOOKING={open:"11:00",close:"20:30",step:30,closedDates:[],blocked:[],weeklyOff:[]};
async function itemSeries(env){try{const v=await getSetting(env,"item_series",null);const a=v?JSON.parse(v):[];return Array.isArray(a)?a.filter(x=>typeof x==="string"&&x.trim()).slice(0,50):[]}catch{return[]}}
async function bookingConfig(env){try{const v=await getSetting(env,"booking_config",null);return {...DEFAULT_BOOKING,...(v?JSON.parse(v):{})}}catch{return {...DEFAULT_BOOKING}}}
function mins(t){const[a,b]=String(t||"").split(":").map(Number);return a*60+(b||0)}
function slotList(cfg){const out=[],step=[15,30,60].includes(Number(cfg.step))?Number(cfg.step):30;for(let m=mins(cfg.open);m<=mins(cfg.close);m+=step)out.push(String(Math.floor(m/60)).padStart(2,"0")+":"+String(m%60).padStart(2,"0"));return out}
function dayClosed(cfg,ds){if((cfg.closedDates||[]).includes(ds))return true;const wd=new Date(ds+"T12:00:00").getDay();return (cfg.weeklyOff||[]).map(Number).includes(wd)}
function slotBlocked(cfg,ds,t){if(dayClosed(cfg,ds))return true;return (cfg.blocked||[]).some(b=>b.date===ds&&(!b.time||b.time===t))}
async function ensureTables(env){await env.DB.prepare("CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, customer_id TEXT, name TEXT, phone TEXT, line_user_id TEXT, level TEXT DEFAULT '一般會員', points INTEGER DEFAULT 0, stored_balance INTEGER DEFAULT 0, remaining_sessions INTEGER DEFAULT 0, joined_at TEXT, expires_at TEXT, sessions_expires_at TEXT, status TEXT DEFAULT 'active', note TEXT, created_at TEXT, updated_at TEXT)").run();await env.DB.prepare("CREATE TABLE IF NOT EXISTS member_transactions (id TEXT PRIMARY KEY, member_id TEXT, type TEXT, points_delta INTEGER DEFAULT 0, amount_delta INTEGER DEFAULT 0, sessions_delta INTEGER DEFAULT 0, order_id TEXT, note TEXT, created_at TEXT)").run();await env.DB.prepare("CREATE TABLE IF NOT EXISTS promos (id TEXT PRIMARY KEY,title TEXT,big TEXT,content TEXT,month TEXT,start_date TEXT,end_date TEXT,image_text TEXT,active INTEGER DEFAULT 1,sort INTEGER DEFAULT 99)").run();
 try{await env.DB.prepare("ALTER TABLE promos ADD COLUMN month TEXT").run()}catch(e){}
 const c=await env.DB.prepare("SELECT COUNT(*) AS n FROM promos").first();if(c&&Number(c.n)===0){const seed=[["promo1","雙人同行保養","各折 $200","好姐妹或帶媽咪一起做客製抗衰保養，兩人各折 200 元。","","","雙人保養",1,1],["promo2","12 月壽星 · 緊緻小 V 臉","$4,888","T1＋T2＋T3 組合，限 12 月生日壽星。","","","壽星小V臉",1,2],["promo3","私密處全除新客","85 折","巴西式全除 V.I.O，新客 85 折。","","","新客85折",1,3]];
 for(const r of seed)await env.DB.prepare("INSERT OR IGNORE INTO promos (id,title,big,content,start_date,end_date,image_text,active,sort) VALUES (?,?,?,?,?,?,?,?,?)").bind(...r).run();}}
async function listPromos(env,publicOnly=false){await ensureTables(env);const today=fmtDate(taipeiNow());const{results}=await env.DB.prepare("SELECT * FROM promos ORDER BY sort").all();return results.map(r=>({...r,active:!!r.active})).filter(r=>!publicOnly||(r.active&&(!r.month||r.month===today.slice(0,7))&&(!r.start_date||r.start_date<=today)&&(!r.end_date||r.end_date>=today)))}
function pausedCard(){return flex("暫停接客",bubble("暫停接客","Uc 目前忙碌中，暫停接受新預約",[txt("請稍後再來，或先看價目與店家資訊。",{size:"sm",color:LC.sub})],[btn("看價目表","a=price"),btn("店家資訊","a=info","secondary")]))}
// ===== LINE Messaging API 原生卡片（與官網同一 D1 同步）=====
// 預約：一律跳 LIFF 小卡（選日期→選項目），舊 Flex 日期卡已去除、不可再產生
// 最新活動：只顯示活動內容卡，不跳預約、不混價目、無按鈕導引（2026-12-17 使用者定版）
// 價目/活動/資訊：Flex 卡直接在 LINE 聊天頁呈現，不跳官網
const LC = { bg:"#F7F3EE", head:"#EDE6DA", gold:"#B08D57", rose:"#C48B8B", ink:"#3A332C", sub:"#8A7D6B", line:"#E3D9C8" };
const money = p => p == null ? "店家確認" : "NT$" + Number(p).toLocaleString("zh-TW");
function taipeiNow(){ return new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Taipei"})); }
function fmtDate(d){ return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); }
function validBookDate(ds){const now=taipeiNow(),today=fmtDate(now),max=fmtDate(new Date(now.getFullYear(),now.getMonth()+4,0));return ds>=today&&ds<=max}
const WD = ["日","一","二","三","四","五","六"];
function dateLabel(ds){ const d=new Date(ds+"T12:00:00"); return (d.getMonth()+1)+"/"+d.getDate()+"（"+WD[d.getDay()]+"）"; }
const txt = (t,o={}) => ({type:"text",text:String(t),wrap:true,color:LC.ink,...o});
// postback 不帶 displayText：點按不插入客人訊息泡泡，畫面不亂跳、不洗版
const btn = (label,data,style="primary") => ({type:"button",style,height:"sm",color:style==="primary"?LC.gold:undefined,action:{type:"postback",label,data}});
const msgBtn = (label,text,style="primary") => ({type:"button",style,height:"sm",color:style==="primary"?LC.gold:undefined,action:{type:"message",label,text}});
const uriBtn = (label,uri,style="primary") => ({type:"button",style,height:"sm",color:style==="primary"?LC.gold:undefined,action:{type:"uri",label,uri}});
const BOOKING_URI="https://liff.line.me/2013246996-PixtEsdg";
const BOOKING_ITEM_FIRST_URI=BOOKING_URI+"?liff.state="+encodeURIComponent("?flow=item");
const RESPONSE_TIME="回覆時間：每天 11:00–21:00 營業時間內，Uc 看到訊息會親自回覆；施作忙碌時可能稍晚，敬請等候。";
const bookingItemUri=id=>BOOKING_URI+"?liff.state="+encodeURIComponent("?item="+id);
function bookingEntryCard(itemFirst=false,picked=null){
  const pickedText=picked?("已幫妳選好項目："+(picked.code?picked.code+" ":"")+picked.name+"｜"+money(picked.price)+"，點下面選日期就好。"):null;
  return flex("果沐美學線上預約",bubble("線上預約",picked?"項目已帶入，選日期送出":itemFirst?"先選項目，再選日期":"先選日期，再選項目",
    [txt(pickedText||"整月日期完整顯示，左右鍵切換月份；選好送出，業主會親自回覆確認。",{size:"sm",color:LC.sub}),
     txt(RESPONSE_TIME,{size:"xs",color:LC.rose})],
    [uriBtn(picked?"選日期預約":itemFirst?"選項目預約":"開始預約",picked?bookingItemUri(picked.id):itemFirst?BOOKING_ITEM_FIRST_URI:BOOKING_URI)],
    {compact:true}));
}
function welcomeCard(){
  const pair=(a,b)=>({type:"box",layout:"horizontal",spacing:"sm",contents:[a,b]});
  return flex("歡迎加入果沐美學",bubble("歡迎加入果沐美學","熱蠟 · 皮膚管理 · 霧唇 · 育髮",
    [txt("點下面直接預約、看價目與活動；送出後業主會親自回覆確認。",{size:"sm",color:LC.sub}),
     txt(RESPONSE_TIME,{size:"xs",color:LC.rose}),
     pair(uriBtn("線上預約",BOOKING_URI),btn("價目菜單","a=price","secondary")),
     pair(btn("最新活動","a=promo","secondary"),btn("店家資訊","a=info","secondary")),
     btn("我的預約","a=my","secondary")],
    null,{compact:true,size:"kilo"}));
}
async function myBookingsCard(env,userId){
  if(!userId) return flex("我的預約",bubble("我的預約","查詢預約",[txt("目前查不到妳的預約紀錄，請直接私訊告訴我們名字與日期，Uc 會幫妳確認。",{size:"sm",color:LC.sub})],[uriBtn("線上預約",BOOKING_URI)],{compact:true}));
  const today=fmtDate(taipeiNow());
  const {results}=await env.DB.prepare("SELECT id,customer,item,amount,slot_date,slot_time,status FROM orders WHERE note LIKE ? AND status IN ('待確認','已預約') AND slot_date>=? ORDER BY slot_date,slot_time LIMIT 5").bind("%LINE userId："+userId+"%",today).all();
  if(!results.length) return flex("我的預約",bubble("我的預約","目前沒有待確認或已預約的紀錄",[txt("想預約點下面選日期與項目，送出後業主會親自回覆確認。",{size:"sm",color:LC.sub}),txt(RESPONSE_TIME,{size:"xs",color:LC.rose})],[uriBtn("線上預約",BOOKING_URI)],{compact:true}));
  const rows=[];
  results.forEach((o,i)=>{if(i)rows.push(sep());
    rows.push(txt(fullDateLabel(o.slot_date)+" "+(/\d{2}:\d{2}/.test(o.slot_time||"")?o.slot_time:"待回覆確認時間"),{size:"sm",weight:"bold"}));
    rows.push({type:"box",layout:"horizontal",contents:[txt(o.item,{size:"sm",flex:3}),txt(o.status,{size:"sm",weight:"bold",color:o.status==="已預約"?LC.gold:LC.rose,align:"end",flex:2})]});
    rows.push(txt("客人："+o.customer+"｜金額："+(o.amount?money(o.amount):"店家確認"),{size:"xs",color:LC.sub}));});
  rows.push(txt("改期或取消請直接傳訊息告訴我們，Uc 會親自處理。",{size:"xs",color:LC.rose,margin:"md"}));
  return flex("我的預約",bubble("我的預約","待確認／已預約紀錄",rows,[uriBtn("再預約一筆",BOOKING_URI,"secondary")],{compact:true}));
}
// 預約前一天提醒：預設關閉（避免吃 LINE 推播則數），後台設定可開；開啟後由後台開啟/客人訊息觸發檢查明日已預約並推播一次
async function reminderEnabled(env){return (await getSetting(env,"reminder_enabled","off"))==="on"}
async function sendDueReminders(env){
  if(!(await reminderEnabled(env))) return {enabled:false,sent:0,total:0};
  try{await env.DB.prepare("ALTER TABLE orders ADD COLUMN reminder_sent_at TEXT").run()}catch(e){}
  const now=taipeiNow();const tomorrow=fmtDate(new Date(now.getFullYear(),now.getMonth(),now.getDate()+1));
  const {results}=await env.DB.prepare("SELECT id,customer,item,amount,slot_date,slot_time,status,note FROM orders WHERE status='已預約' AND slot_date=? AND (reminder_sent_at IS NULL OR reminder_sent_at='')").bind(tomorrow).all();
  let sent=0;
  for(const o of results){const userId=lineUserIdFromNote(o.note);if(!userId)continue;
    const result={customerName:o.customer,itemText:o.item,ds:o.slot_date,t:o.slot_time,price:o.amount,status:"已預約",orderId:o.id};
    const ok=await linePush(env,userId,[{type:"text",text:"預約提醒：明天就是妳的果沐美學預約，期待見到妳。\n"+bookingResultText(result)},bookingResultCard(result)]);
    if(ok){sent++;await env.DB.prepare("UPDATE orders SET reminder_sent_at=? WHERE id=?").bind(new Date().toISOString(),o.id).run();}}
  return {enabled:true,sent,total:results.length,date:tomorrow};
}
function bubble(title,sub,bodyContents,footerContents,opts={}){
  const compact=!!opts.compact, pad=opts.pad||(compact?"8px":"12px");
  const b={type:"bubble",size:opts.size||"kilo",styles:{header:{backgroundColor:LC.head},body:{backgroundColor:LC.bg},footer:{backgroundColor:LC.bg}},
    header:{type:"box",layout:"vertical",paddingAll:pad,contents:[txt("GUOMU BEAUTY",{size:"xxs",color:LC.gold,weight:"bold"}),txt(title,{size:compact?"md":"lg",weight:"bold",margin:compact?"xs":"sm"}),...(sub?[txt(sub,{size:"xs",color:LC.sub,margin:compact?"xs":"sm"})]:[])]},
    body:{type:"box",layout:"vertical",spacing:compact?"xs":"sm",paddingAll:pad,contents:bodyContents}};
  if(footerContents) b.footer={type:"box",layout:"vertical",spacing:compact?"xs":"sm",paddingAll:pad,contents:footerContents};
  return b;
}
const flex = (alt,bubbles) => ({type:"flex",altText:alt,contents:Array.isArray(bubbles)?{type:"carousel",contents:bubbles}:bubbles});
const sep = () => ({type:"separator",margin:"md",color:LC.line});
// 切換分頁列：卡片做小，但內容不刪剪——靠切換把全部選項分頁呈現，選中金底、未選淺底
const tabRow = tabs => ({type:"box",layout:"horizontal",spacing:"xs",contents:tabs.map(t=>btn(t.label,t.data,t.active?"primary":"secondary"))});
const pageNav = (page,pages,makeData) => pages<=1?null:{type:"box",layout:"horizontal",spacing:"xs",contents:[
  page>0?btn("‹ 上一頁",makeData(page-1),"secondary"):{type:"box",layout:"vertical",justifyContent:"center",flex:1,contents:[txt("‹ 上一頁",{size:"sm",color:LC.line,align:"center"})]},
  {type:"box",layout:"vertical",justifyContent:"center",flex:1,contents:[txt("第 "+(page+1)+" / "+pages+" 頁",{size:"xs",color:LC.sub,align:"center"})]},
  page<pages-1?btn("下一頁 ›",makeData(page+1),"secondary"):{type:"box",layout:"vertical",justifyContent:"center",flex:1,contents:[txt("下一頁 ›",{size:"sm",color:LC.line,align:"center"})]}]};

// ===== 加入行事曆（Google 預填連結 + Apple .ics）=====
// 客人點按鈕自己加入，不需授權、不複雜；時長未提供以 60 分鐘計
const SITE_ORIGIN="https://uc0981878909.com";
const CAL_LOCATION="果沐美學 苗栗縣竹南鎮大埔里科專五路303號";
function calTimes(ds,t){const start=ds.replace(/-/g,"")+"T"+t.replace(":","")+"00";
  const endMin=mins(t)+60,endT=String(Math.floor(endMin/60)%24).padStart(2,"0")+":"+String(endMin%60).padStart(2,"0");
  let endDs=ds; if(endMin>=1440){const d=new Date(ds+"T12:00:00");d.setDate(d.getDate()+1);endDs=fmtDate(d);}
  return {start,end:endDs.replace(/-/g,"")+"T"+endT.replace(":","")+"00",endDs,endT};}
function googleCalendarUrl(o){const {start,end}=calTimes(o.ds,o.t);
  const q=new URLSearchParams({action:"TEMPLATE",text:"果沐美學預約｜"+o.itemText,dates:start+"/"+end,ctz:"Asia/Taipei",
    details:"果沐美學預約\n項目："+o.itemText+"\n金額："+(o.price==null||Number(o.price)===0?"店家確認":money(o.price))+"\n電話：0981-878-909\n請提前 5–10 分鐘到店；改期或取消請傳官方 LINE。",
    location:CAL_LOCATION});
  return "https://calendar.google.com/calendar/render?"+q.toString();}
function icsUrl(o){ if(o.orderId) return SITE_ORIGIN+"/api/calendar/"+encodeURIComponent(o.orderId)+".ics";
  const q=new URLSearchParams({date:o.ds,time:o.t,item:o.itemText,price:o.price==null?"":String(o.price)});
  return SITE_ORIGIN+"/api/calendar/new.ics?"+q.toString();}
function calendarButtons(o){return [
  txt("要加入行事曆提醒嗎？點下面自己加入就好。",{size:"xs",color:LC.sub,align:"center"}),
  {type:"box",layout:"horizontal",spacing:"sm",contents:[
    uriBtn("Google 行事曆",googleCalendarUrl(o),"secondary"),
    uriBtn("Apple 行事曆",icsUrl(o),"secondary")]}];}
const icsEscape=v=>String(v||"").replace(/\\/g,"\\\\").replace(/;/g,"\\;").replace(/,/g,"\\,").replace(/\r?\n/g,"\\n");
function buildIcs(o){const {start,end}=calTimes(o.ds,o.t);
  const stamp=new Date().toISOString().replace(/[-:]/g,"").replace(/\.\d{3}/,"");
  return ["BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Guomu Beauty//Booking//ZH-TW","CALSCALE:GREGORIAN","METHOD:PUBLISH",
   "BEGIN:VTIMEZONE","TZID:Asia/Taipei","BEGIN:STANDARD","DTSTART:19700101T000000","TZOFFSETFROM:+0800","TZOFFSETTO:+0800","TZNAME:CST","END:STANDARD","END:VTIMEZONE",
   "BEGIN:VEVENT","UID:"+(o.orderId||("guomu-"+o.ds+"-"+o.t))+"@uc0981878909.com","DTSTAMP:"+stamp,
   "DTSTART;TZID=Asia/Taipei:"+start,"DTEND;TZID=Asia/Taipei:"+end,
   "SUMMARY:"+icsEscape("果沐美學預約｜"+o.itemText),
   "LOCATION:"+icsEscape(CAL_LOCATION),
   "DESCRIPTION:"+icsEscape("項目："+o.itemText+"\n金額："+(o.price==null||Number(o.price)===0?"店家確認":money(o.price))+"\n電話：0981-878-909\n請提前 5–10 分鐘到店；改期或取消請傳官方 LINE。"),
   "BEGIN:VALARM","ACTION:DISPLAY","DESCRIPTION:果沐美學預約提醒","TRIGGER:-PT1H","END:VALARM",
   "END:VEVENT","END:VCALENDAR"].join("\r\n")+"\r\n";}

async function confirmCard(env,ds,t,id,total=4){
  const it=await env.DB.prepare("SELECT id,cat,code,name,price,desc FROM items WHERE id=? AND active=1").bind(id).first();
  if(!it) return bookingEntryCard(false);
  const row=(k,v,bold)=>({type:"box",layout:"horizontal",contents:[txt(k,{size:"sm",color:LC.sub,flex:2}),txt(v,{size:"sm",weight:bold?"bold":undefined,align:"end",flex:3})]});
  return flex("確認預約",bubble(total+"/"+total+" 確認送出","送出後店家回覆確認，才算成功",[
    txt((it.code?it.code+" ":"")+it.name,{size:"md",weight:"bold"}),
    txt(it.cat,{size:"xs",color:LC.sub}),sep(),
    row("日期",fullDateLabel(ds),true),row("時間",t,true),
    {type:"box",layout:"horizontal",contents:[txt("價格",{size:"sm",color:LC.sub,flex:2}),txt(money(it.price),{size:"md",weight:"bold",color:LC.gold,align:"end",flex:3})]}],
    [btn("確認送出預約","a=book&d="+ds+"&t="+t+"&i="+id),
     {type:"box",layout:"horizontal",spacing:"xs",contents:[...(Number(total)===3?[]:[uriBtn("重新預約",BOOKING_URI,"secondary")]),uriBtn("選日期",BOOKING_URI,"secondary")]}],
    {compact:true}));
}

function fullDateLabel(ds){ const d=new Date(ds+"T12:00:00"); return d.getFullYear()+"年"+(d.getMonth()+1)+"月"+d.getDate()+"日（星期"+WD[d.getDay()]+"）"; }
const SHOP_NAME="果沐美學", SHOP_PHONE="0981-878-909";
// 預約回覆卡：客人送出（待店家確認）與店家後台確認（已預約）共用
// kilo 緊湊版：padding／字體／間距收緊、資訊合併、按鈕兩兩一列，清楚但不佔畫面
function bookingResultCard(o){
  const confirmed=o.status==="已預約";
  const d=new Date(o.ds+"T12:00:00");
  const hasTime=/^\d{2}:\d{2}$/.test(o.t||"");
  const when=d.getFullYear()+"/"+(d.getMonth()+1)+"/"+d.getDate()+"（"+WD[d.getDay()]+"）"+(hasTime?o.t:"待回覆確認時間");
  const pair=(a,b)=>({type:"box",layout:"horizontal",spacing:"xs",contents:[a,b]});
  return flex((confirmed?"預約成功":"預約已送出")+"｜"+fullDateLabel(o.ds)+" "+o.t+" "+o.itemText,
    bubble(confirmed?"預約成功":"預約已送出",
      confirmed?"店家已確認，期待見到妳":"待店家確認，確認後會通知妳",[
      txt("客人："+(o.customerName||"LINE 客人"),{size:"md",weight:"bold",color:LC.rose}),
      {type:"box",layout:"horizontal",spacing:"sm",contents:[
        txt(o.itemText,{size:"md",weight:"bold",flex:3}),
        txt(o.price==null||Number(o.price)===0?"店家確認":money(o.price),{size:"sm",weight:"bold",color:LC.gold,align:"end",flex:2})]},
      txt(when,{size:"sm",weight:"bold"}),
      {type:"separator",margin:"sm",color:LC.line},
      txt(SHOP_NAME+"｜"+SHOP_PHONE,{size:"xs",color:LC.sub}),
      txt("苗栗縣竹南鎮大埔里科專五路 303 號",{size:"xs",color:LC.sub}),
      txt("請提前 5–10 分鐘到店；改期／取消請傳 LINE 告知。",{size:"xs",color:LC.rose,margin:"sm"})],
      [...(hasTime?[pair(uriBtn("Google 行事曆",googleCalendarUrl(o),"secondary"),uriBtn("Apple 行事曆",icsUrl(o),"secondary"))]:[]),
       pair(uriBtn("Google 導航",GOOGLE_NAV),uriBtn("撥打電話","tel:+886981878909","secondary")),
       pair(btn("看價目表","a=price","secondary"),uriBtn("再預約",BOOKING_URI,"secondary"))],
      {compact:true}));
}
function bookingResultText(o){
  const confirmed=o.status==="已預約";
  return (confirmed?"預約成功，店家已確認":"預約已送出，待店家確認")+"\n"
    +"客人："+(o.customerName||"LINE 客人")+"\n日期："+fullDateLabel(o.ds)+" "+(/^\d{2}:\d{2}$/.test(o.t||"")?o.t:"待回覆確認時間")+"\n項目："+o.itemText+"\n"
    +"金額："+(o.price==null||Number(o.price)===0?"店家確認":money(o.price))+"\n"
    +SHOP_NAME+"｜苗栗縣竹南鎮大埔里科專五路 303 號｜"+SHOP_PHONE+"\n"
    +"請提前 5–10 分鐘到店；如需改期或取消，請直接在官方 LINE 傳訊息告知我們。";
}
async function bookFromLine(env,ds,t,id,userId){
  if(!(await isAccepting(env))) return [pausedCard()];
  const cfg=await bookingConfig(env);
  const now=taipeiNow();
  const it=await env.DB.prepare("SELECT id,code,name,price FROM items WHERE id=? AND active=1").bind(id).first();
  if(!it) return [bookingEntryCard(false)];
  if(userId){
    const dup=await env.DB.prepare("SELECT id,customer,item,amount,status FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約') AND note LIKE ?").bind(ds,t,"%LINE userId："+userId+"%").first();
    if(dup){ const r={customerName:dup.customer,itemText:dup.item,ds,t,price:dup.amount,status:dup.status,orderId:dup.id};
      return [{type:"text",text:bookingResultText(r)},bookingResultCard(r)]; }
  }
  if(!validBookDate(ds,cfg)||!slotList(cfg).includes(t)||slotBlocked(cfg,ds,t)||(ds===fmtDate(now)&&mins(t)<=now.getHours()*60+now.getMinutes()))
    return [{type:"text",text:"這個時段目前不開放預約，請換一個時間。"},bookingEntryCard(false)];
  const taken=await env.DB.prepare("SELECT id FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約')").bind(ds,t).first();
  if(taken) return [{type:"text",text:"這個時段剛被預約走了，請換一個時間。"},bookingEntryCard(false)];
  let name="LINE 客人";
  const profileToken=userId?await getLineAccessToken(env):null;
  if(userId && profileToken){
    try{ const r=await fetch("https://api.line.me/v2/bot/profile/"+userId,{headers:{authorization:"Bearer "+profileToken}});
      if(r.ok){ const p=await r.json(); if(p.displayName) name=String(p.displayName).slice(0,50); } }catch(e){}
  }
  const oid=uid(), itemText=(it.code?it.code+" ":"")+it.name;
  await env.DB.prepare("INSERT INTO orders (id,customer,item,amount,when_at,slot_date,slot_time,status,note,phone,items_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .bind(oid,name,itemText,it.price||0,ds+"T"+t,ds,t,"待確認","來源：官方 LINE 原生卡片；LINE userId："+(userId||""),"",JSON.stringify([it]),new Date().toISOString()).run();
  const exist=await env.DB.prepare("SELECT id FROM customers WHERE name=?").bind(name).first();
  if(!exist && name!=="LINE 客人") await env.DB.prepare("INSERT INTO customers (id,name,phone,note) VALUES (?,?,?,?)").bind(uid(),name,"","由官方 LINE 預約自動建立").run();
  const result={customerName:name,itemText,ds,t,price:it.price,status:"待確認",orderId:oid};
  await sendAdminPush(env,orderPushPayload({id:oid,customer:name,item:itemText,amount:it.price||0,slot_date:ds,slot_time:t}));
  return [{type:"text",text:bookingResultText(result)},bookingResultCard(result)];
}
// 價目卡資料：讀後台啟用中項目，依分類分組（後台改價/停用即時同步）；舊 Flex 卡刪除時此函式曾被誤刪，導致價目菜單點了沒反應，勿刪
async function groupedItems(env){
  const {results}=await env.DB.prepare("SELECT id,cat,code,name,price,desc,sort FROM items WHERE active=1 ORDER BY sort").all();
  const groups=[],byCat=new Map();
  for(const it of results){ if(!byCat.has(it.cat)){const g={cat:it.cat,items:[]};byCat.set(it.cat,g);groups.push(g);} byCat.get(it.cat).items.push(it); }
  return {groups,total:results.length};
}
function shortCat(cat){ return String(cat||"").replace(/系列$/,"").slice(0,14); }
async function priceCard(env,ci,page=0){
  const {groups,total}=await groupedItems(env), PER=6, bubbles=[];
  const promos=await listPromos(env,true);
  if(promos.length){
    const rows=[];
    for(const pr of promos.slice(0,4)){
      rows.push({type:"box",layout:"horizontal",contents:[txt(pr.title,{size:"sm",weight:"bold",flex:3}),txt(pr.big||"",{size:"md",weight:"bold",color:LC.rose,align:"end",flex:2})]});
      if(pr.month)rows.push(txt(pr.month.replace("-","年")+"月活動",{size:"xs",color:LC.gold}));
      if(pr.content)rows.push(txt(pr.content,{size:"xs",color:LC.sub}));
    }
    bubbles.push(bubble("‹ 價目表 · 本月優惠 ›","優惠與價目同一張表 · 點按鈕直接預約",rows,
      [uriBtn("用優惠直接預約",BOOKING_ITEM_FIRST_URI)],{compact:true,size:"mega",pad:"6px"}));
  }
  for(const g of groups){
    const chunks=Array.from({length:Math.ceil(g.items.length/PER)},(_,i)=>g.items.slice(i*PER,(i+1)*PER));
    chunks.forEach((items,pi)=>{
      const rows=items.map(it=>({type:"box",layout:"horizontal",contents:[txt((it.code?it.code+" ":"")+it.name,{size:"sm",flex:3}),txt(money(it.price),{size:"sm",weight:"bold",color:LC.gold,align:"end",flex:2})]}));
      bubbles.push(bubble("‹ 價目表 · "+shortCat(g.cat)+" ›",
        "左右滑切換分類 · 與官網同步價 · 共 "+total+" 項"+(chunks.length>1?"（本類 "+(pi+1)+"/"+chunks.length+"）":""),
        rows,[uriBtn("線上預約",BOOKING_URI)],{compact:true,size:"mega",pad:"6px"}));
    });
  }
  // 分頁不截分類：每頁最多 10 張卡，超過用上一頁/下一頁 postback 繼續看，全部系列都看得到
  const PAGE=10,pages=Math.max(1,Math.ceil(bubbles.length/PAGE));
  let pg=Math.min(Math.max(parseInt(page)||0,0),pages-1);
  const slice=bubbles.slice(pg*PAGE,(pg+1)*PAGE);
  if(pages>1){
    const nav=bubble("價目表分頁","第 "+(pg+1)+" / "+pages+" 頁 · 全部系列分頁看完",
      [txt("左右滑看本頁分類，點下面換頁看其他系列，不會被截掉。",{size:"sm",color:LC.sub})],
      [{type:"box",layout:"horizontal",spacing:"sm",contents:[
        pg>0?btn("‹ 上一頁","a=price&p="+(pg-1),"secondary"):btn("‹ 上一頁","a=price&p=0","secondary"),
        pg<pages-1?btn("下一頁 ›","a=price&p="+(pg+1)):btn("下一頁 ›","a=price&p="+(pages-1),"secondary")]}],
      {compact:true,size:"mega",pad:"6px"});
    slice.push(nav);
  }
  return flex("果沐美學價目表（左右滑切換分類）",slice.length===1?slice[0]:slice);
}
async function promoCard(env){
  // 最新活動只顯示活動內容：單卡列出全部活動，無預約/價目按鈕，客人看完自己點線上預約
  const promos=await listPromos(env,true);
  if(!promos.length) return flex("最新活動",bubble("最新活動","本月活動",[txt("目前沒有進行中的活動，有新活動會在這裡公布。",{size:"sm",color:LC.sub}),txt("活動內容以店家公告為準",{size:"xs",color:LC.sub,align:"center",margin:"md"})],null,{compact:true}));
  const bubbles=[];
  for(let i=0;i<promos.length;i+=3){
    const rows=[];
    promos.slice(i,i+3).forEach((pr,idx)=>{
      if(idx) rows.push(sep());
      rows.push({type:"box",layout:"horizontal",margin:idx?"md":undefined,contents:[txt(pr.title,{size:"sm",weight:"bold",flex:3}),txt(pr.big||"",{size:"md",weight:"bold",color:LC.rose,align:"end",flex:2})]});
      const period=[pr.month?pr.month.replace("-","年")+"月活動":"",(pr.start_date||pr.end_date)?((pr.start_date||"即日起")+" – "+(pr.end_date||"")):""].filter(Boolean).join(" · ");
      if(period) rows.push(txt(period,{size:"xs",color:LC.gold}));
      if(pr.content) rows.push(txt(pr.content,{size:"xs",color:LC.sub}));
    });
    rows.push(txt("活動內容以店家公告為準",{size:"xs",color:LC.sub,align:"center",margin:"md"}));
    bubbles.push(bubble("最新活動","本月活動",rows,null,{compact:true}));
  }
  return flex("最新活動",bubbles.length===1?bubbles[0]:bubbles);
}
const SHOP_ADDR="苗栗縣竹南鎮大埔里科專五路303號";
const GOOGLE_NAV="https://www.google.com/maps/dir/?api=1&destination="+encodeURIComponent("果沐美學 "+SHOP_ADDR);
const GOOGLE_SHOP="https://share.google/kJIdRhwWz5bi9mPFH"; // Google 商家頁（評論／商家資訊）
function infoCard(){
  return flex("店家資訊",bubble("果沐美學","竹南大埔 · 全預約制 · Google ★5.0",[
    txt("地址",{size:"xs",color:LC.gold,weight:"bold"}),txt("苗栗縣竹南鎮大埔里科專五路 303 號",{size:"sm"}),
    txt("電話",{size:"xs",color:LC.gold,weight:"bold",margin:"md"}),txt("0981-878-909",{size:"sm"}),
    txt("營業時間",{size:"xs",color:LC.gold,weight:"bold",margin:"md"}),txt("每天 11:00–21:00",{size:"sm"}),sep(),
    txt(RESPONSE_TIME,{size:"xs",color:LC.rose,margin:"md"}),txt("點下面直接 Google 導航到店，或看商家評論。",{size:"xs",color:LC.sub,margin:"md"})],
    [uriBtn("Google 導航到店",GOOGLE_NAV),
     uriBtn("看 Google 評論／商家",GOOGLE_SHOP,"secondary"),
     {type:"box",layout:"horizontal",spacing:"sm",contents:[
       uriBtn("撥打電話","tel:+886981878909","secondary"),
       uriBtn("官方網站","https://uc0981878909.com","secondary")]},
     uriBtn("線上預約",BOOKING_URI)],{compact:true}));
}
function menuCard(){
  // kilo 寬度才容得下四字按鈕完整顯示（micro 會截成「線…價…」）；小而清楚、不截斷
  const pair=(a,b)=>({type:"box",layout:"horizontal",spacing:"sm",contents:[a,b]});
  return flex("果沐美學選單",bubble("果沐美學","熱蠟 · 皮膚管理 · 霧唇",
    [pair(uriBtn("線上預約",BOOKING_URI),btn("價目菜單","a=price","secondary")),
     pair(btn("最新活動","a=promo","secondary"),btn("店家資訊","a=info","secondary")),
     btn("我的預約","a=my","secondary")],
    null,{compact:true,size:"kilo"}));
}
// Access token：有 LINE_CHANNEL_ACCESS_TOKEN 直接用；沒有則用 Channel ID＋Secret
// 向 LINE OAuth 換 stateless channel access token，快取至過期前 60 秒。
let _lineTokenCache=null; // {token, exp, key}
let _lineTokenPromise=null;
async function getLineAccessToken(env){
  if(env.LINE_CHANNEL_ACCESS_TOKEN) return env.LINE_CHANNEL_ACCESS_TOKEN;
  if(!env.LINE_CHANNEL_ID || !env.LINE_CHANNEL_SECRET) return null;
  const key=String(env.LINE_CHANNEL_ID);
  if(_lineTokenCache && _lineTokenCache.key===key && _lineTokenCache.exp>Date.now()+60_000)
    return _lineTokenCache.token;
  if(_lineTokenPromise) return _lineTokenPromise;
  _lineTokenPromise=(async()=>{
    try{
      const r=await fetch("https://api.line.me/oauth2/v3/token",{method:"POST",
        headers:{"content-type":"application/x-www-form-urlencoded"},
        body:new URLSearchParams({grant_type:"client_credentials",
          client_id:String(env.LINE_CHANNEL_ID),client_secret:String(env.LINE_CHANNEL_SECRET)}).toString()});
      if(!r.ok) return null;
      const d=await r.json();
      if(!d.access_token) return null;
      const ttl=Number(d.expires_in)>0?Number(d.expires_in):900;
      _lineTokenCache={token:d.access_token,exp:Date.now()+ttl*1000,key};
      return d.access_token;
    }catch(e){ return null; }
    finally{ _lineTokenPromise=null; }
  })();
  return _lineTokenPromise;
}
async function lineReply(env,replyToken,messages){
  if(!replyToken) return;
  const token=await getLineAccessToken(env);
  if(!token) return;
  await fetch("https://api.line.me/v2/bot/message/reply",{method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer "+token},
    body:JSON.stringify({replyToken,messages:Array.isArray(messages)?messages:[messages]})});
}

// 圖文選單（2500x1430，人像放大、整體小一些些）：端點觸發，用既有 Channel ID+Secret 換 token
// 圖片放站上 /line-menu-half.png；01 連 LIFF 選日期選項目，03 最新活動只顯示活動內容卡（postback a=promo，不跳預約），02/04 傳文字觸發原生卡
function richMenuPayload(){
  return {size:{width:2500,height:1430},selected:true,name:"果沐美學白金選單",chatBarText:"選單",areas:[
    {bounds:{x:0,y:0,width:840,height:1430},action:{type:"uri",label:"果沐美學官網",uri:"https://uc0981878909.com"}},
    {bounds:{x:840,y:0,width:830,height:715},action:{type:"uri",label:"線上預約",uri:"https://liff.line.me/2013246996-PixtEsdg"}},
    {bounds:{x:1670,y:0,width:830,height:715},action:{type:"postback",label:"價目菜單",data:"a=price"}},
    {bounds:{x:840,y:715,width:830,height:715},action:{type:"postback",label:"最新活動",data:"a=promo"}},
    {bounds:{x:1670,y:715,width:830,height:715},action:{type:"postback",label:"店家資訊",data:"a=info"}}]};
}
async function createRichMenu(env,origin){
  const token=await getLineAccessToken(env);
  if(!token) throw new Error("LINE token 取得失敗（檢查 LINE_CHANNEL_ID/SECRET）");
  const auth={authorization:"Bearer "+token};
  const imgRes=await fetch(origin+"/line-menu-half.png");
  if(!imgRes.ok) throw new Error("選單圖片讀取失敗 "+imgRes.status);
  const img=await imgRes.arrayBuffer();
  const createRes=await fetch("https://api.line.me/v2/bot/richmenu",{method:"POST",
    headers:{...auth,"content-type":"application/json"},body:JSON.stringify(richMenuPayload())});
  const created=await createRes.json().catch(()=>({}));
  if(!createRes.ok||!created.richMenuId) throw new Error("建立選單失敗 "+createRes.status+" "+(created.message||""));
  const id=created.richMenuId;
  const upRes=await fetch("https://api-data.line.me/v2/bot/richmenu/"+id+"/content",{method:"POST",
    headers:{...auth,"content-type":"image/png"},body:img});
  if(!upRes.ok) throw new Error("上傳選單圖片失敗 "+upRes.status);
  const defRes=await fetch("https://api.line.me/v2/bot/user/all/richmenu/"+id,{method:"POST",headers:auth});
  if(!defRes.ok) throw new Error("設為預設選單失敗 "+defRes.status);
  return {richMenuId:id};
}
// 鎖死（2026-12-17 使用者實測 APP 推播正常）：Web Push 加密/訂閱/SW v3 不可再改。
// LINE 回傳修復：token 失效(401)清快取換新重送一次；Flex 卡被拒(400)改送純文字，客人至少收到預約完成。
async function linePushOnce(env,userId,messages){
  const token=await getLineAccessToken(env);
  if(!token) return {ok:false,status:0};
  try{
    const r=await fetch("https://api.line.me/v2/bot/message/push",{method:"POST",
      headers:{"content-type":"application/json",authorization:"Bearer "+token},
      body:JSON.stringify({to:userId,messages:Array.isArray(messages)?messages:[messages]})});
    return {ok:r.ok,status:r.status};
  }catch(e){ return {ok:false,status:0}; }
}
async function linePush(env,userId,messages){
  if(!userId) return false;
  let r=await linePushOnce(env,userId,messages);
  if(r.ok) return true;
  if(r.status===401){ _lineTokenCache=null; _lineTokenPromise=null; r=await linePushOnce(env,userId,messages); if(r.ok) return true; }
  const arr=Array.isArray(messages)?messages:[messages];
  const textOnly=arr.filter(m=>m&&m.type==="text");
  if(textOnly.length&&textOnly.length<arr.length){ r=await linePushOnce(env,userId,textOnly); return r.ok; }
  return false;
}
function lineUserIdFromNote(note){ const m=String(note||"").match(/LINE userId：([A-Za-z0-9_-]+)/); return m?m[1]:""; }
// 後台把訂單改「已預約」時推播客人確認卡；無 userId（後台新增/官網單）或推播失敗不擋狀態更新
async function notifyOrderConfirmed(env,order){
  const userId=lineUserIdFromNote(order&&order.note);
  if(!userId) return false;
  const result={customerName:order.customer,itemText:order.item,ds:order.slot_date,t:order.slot_time,price:order.amount,status:"已預約",orderId:order.id};
  try{ return await linePush(env,userId,[{type:"text",text:bookingResultText(result)},bookingResultCard(result)]); }
  catch(e){ return false; }
}
async function verifyLineSignature(env,rawBody,signature){
  if(!env.LINE_CHANNEL_SECRET || !signature) return false;
  const k=await crypto.subtle.importKey("raw",new TextEncoder().encode(env.LINE_CHANNEL_SECRET),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const sig=await crypto.subtle.sign("HMAC",k,new TextEncoder().encode(rawBody));
  const b64=btoa(String.fromCharCode(...new Uint8Array(sig)));
  return b64===signature;
}
async function handleLineEvent(env,ev){
  const userId=ev.source && ev.source.userId;
  if(ev.type==="follow") return lineReply(env,ev.replyToken,welcomeCard()); // 歡迎只留一套：程式回一張歡迎卡，OA 後台歡迎訊息須關閉避免重複（舊 /#/booking 連結已清除）
  if(ev.type==="postback"){
    const p=new URLSearchParams(ev.postback.data||""), a=p.get("a"), d=p.get("d"), t=p.get("t");
    if(["date","slots","cat","items","pick","confirm","book"].includes(a)&&!(await isAccepting(env))) return lineReply(env,ev.replyToken,pausedCard());
    if(["date","slots","cat","pick","items","confirm","book"].includes(a)) return lineReply(env,ev.replyToken,bookingEntryCard(false));
    if(a==="price") return lineReply(env,ev.replyToken,await priceCard(env,p.get("c"),p.get("p")));
    if(a==="promo") return lineReply(env,ev.replyToken,await promoCard(env));
    if(a==="info") return lineReply(env,ev.replyToken,infoCard());
    if(a==="menu") return lineReply(env,ev.replyToken,menuCard());
    if(a==="my") return lineReply(env,ev.replyToken,await myBookingsCard(env,userId));
    return; // 未知 postback 不自動跳選單卡
  }
  if(ev.type==="message" && ev.message.type==="text"){
    const s=String(ev.message.text||"").trim();
    const oidMatch=s.match(/訂單編號：([A-Za-z0-9_-]+)/);
    if(oidMatch&&userId){
      const ord=await env.DB.prepare("SELECT id,customer,item,amount,slot_date,slot_time,status,note FROM orders WHERE id=?").bind(oidMatch[1]).first();
      if(ord){
        let displayName="";
        const tk=await getLineAccessToken(env);
        if(tk){try{const pr=await fetch("https://api.line.me/v2/bot/profile/"+userId,{headers:{authorization:"Bearer "+tk}});
          if(pr.ok){const pj=await pr.json();displayName=String(pj.displayName||"").slice(0,50)}}catch(e){}}
        const custName=displayName||(ord.customer&&ord.customer!=="LINE 客人"?ord.customer:"LINE 客人");
        let note=String(ord.note||"");
        note=note.replace(/LINE userId：[A-Za-z0-9_-]+；?/g,"").replace(/；$/,"");note=(note?note+"；":"")+"來源：官方 LINE；LINE userId："+userId; // 一律以聊天室事件的正確識別碼覆蓋，LIFF 識別碼不同 provider 不能推播
        await env.DB.prepare("UPDATE orders SET customer=?,note=? WHERE id=?").bind(custName,note,ord.id).run();
        if(custName!=="LINE 客人"){const ex=await env.DB.prepare("SELECT id FROM customers WHERE name=?").bind(custName).first();
          if(!ex)await env.DB.prepare("INSERT INTO customers (id,name,phone,note) VALUES (?,?,?,?)").bind(uid(),custName,"","由官方 LINE 預約自動建立").run();}
        const result={customerName:custName,itemText:ord.item,ds:ord.slot_date,t:ord.slot_time,price:ord.amount,status:ord.status==="已預約"?"已預約":"待確認",orderId:ord.id};
        return lineReply(env,ev.replyToken,[{type:"text",text:bookingResultText(result)},bookingResultCard(result)]);
      }
    }
    if(/^(取消預約|改期|更改預約)$/.test(s)) return lineReply(env,ev.replyToken,[{type:"text",text:"改期或取消請直接在這裡告訴我們原本的日期時間，Uc 會親自幫妳處理，不用重新預約。"}]);
    if(/^(預約|線上預約|訂位)([\s｜|].*)?$/.test(s)){
      if(!(await isAccepting(env))) return lineReply(env,ev.replyToken,pausedCard());
      let picked=null;
      try{ const {results}=await env.DB.prepare("SELECT id,code,name,price FROM items WHERE active=1 ORDER BY sort").all();
        picked=results.filter(it=>s.includes(it.name)).sort((a,b)=>b.name.length-a.name.length)[0]||null; }catch(e){}
      return lineReply(env,ev.replyToken,bookingEntryCard(false,picked));
    }
    if(/^(價目|價目表|價目菜單|價格|菜單)$/.test(s)) return lineReply(env,ev.replyToken,await priceCard(env));
    if(/^(活動|最新活動|優惠|優惠活動)$/.test(s)) return lineReply(env,ev.replyToken,await promoCard(env));
    if(/^(資訊|店家資訊|地址|電話|營業時間)$/.test(s)) return lineReply(env,ev.replyToken,infoCard());
    if(/^(我的預約|查預約|預約查詢|我的訂單)$/.test(s)) return lineReply(env,ev.replyToken,await myBookingsCard(env,userId));
    if(/^(選單|主選單|menu)$/i.test(s)) return lineReply(env,ev.replyToken,menuCard());
    try{await sendDueReminders(env)}catch(e){} // 提醒開啟時，客人訊息順便觸發明日提醒檢查（預設關閉不吃則數）
    return; // 一般訊息不自動回覆、不跳選單卡，讓業主親自回覆
  }
}
export const _lineTest = { bookingEntryCard, BOOKING_URI, BOOKING_ITEM_FIRST_URI, confirmCard, bookFromLine, priceCard, promoCard, infoCard, menuCard, pausedCard, bookingResultCard, bookingResultText, googleCalendarUrl, icsUrl, buildIcs, calendarButtons, fullDateLabel, linePush, notifyOrderConfirmed, lineUserIdFromNote, isAccepting, verifyLineSignature, handleLineEvent, getLineAccessToken, lineReply, richMenuPayload, createRichMenu, welcomeCard, myBookingsCard, sendDueReminders, reminderEnabled, RESPONSE_TIME,
  _resetTokenCache(){ _lineTokenCache=null; _lineTokenPromise=null; } };


// ===== 後台 APP 推播（Web Push / VAPID）=====
// 業主把後台加入主畫面「預約管理」並開啟通知後，訂閱存在 D1；
// 新訂單進來由伺服器推播，APP 關閉也會跳通知。VAPID 金鑰自動產生存 D1 settings，不進程式碼。
const b64uEnc=buf=>btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const b64uDec=str=>{const b=String(str).replace(/-/g,"+").replace(/_/g,"/");const pad=b.length%4?"=".repeat(4-b.length%4):"";return Uint8Array.from(atob(b+pad),c=>c.charCodeAt(0))};
async function ensurePushTables(env){await env.DB.prepare("CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, p256dh TEXT, auth TEXT, created_at TEXT)").run()}
async function vapidKeys(env){
  await ensurePushTables(env);
  const pub=await getSetting(env,"vapid_public",null), priv=await getSetting(env,"vapid_private_jwk",null);
  if(pub&&priv) return {publicKey:pub,privateJwk:JSON.parse(priv)};
  const kp=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign","verify"]);
  const rawPub=await crypto.subtle.exportKey("raw",kp.publicKey);
  const jwk=await crypto.subtle.exportKey("jwk",kp.privateKey);
  const publicKey=b64uEnc(rawPub);
  await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('vapid_public',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(publicKey).run();
  await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('vapid_private_jwk',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(jwk)).run();
  return {publicKey,privateJwk:jwk};
}
async function vapidJwt(env,endpoint){
  const {publicKey,privateJwk}=await vapidKeys(env);
  const aud=new URL(endpoint).origin;
  const head=b64uEnc(new TextEncoder().encode(JSON.stringify({typ:"JWT",alg:"ES256"})));
  const body=b64uEnc(new TextEncoder().encode(JSON.stringify({aud,exp:Math.floor(Date.now()/1000)+12*3600,sub:"https://uc0981878909.com"})));
  const key=await crypto.subtle.importKey("jwk",privateJwk,{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
  const sig=await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},key,new TextEncoder().encode(head+"."+body));
  return {jwt:head+"."+body+"."+b64uEnc(sig),publicKey};
}
// RFC 5869 HKDF-Expand：只能用 PRK 做 HMAC 展開，不可再跑一次 HKDF-Extract。
// 舊版用 WebCrypto HKDF（salt 空）等於多做一次 extract，手機收到推播也解不開、完全不跳。
async function hkdfExpand(prk,info,len){
  const out=[];let t=new Uint8Array(0),done=0;
  for(let i=1;done<len;i++){
    t=await hmacBytes(prk,new Uint8Array([...t,...info,i]));
    out.push(t);done+=t.length;
  }
  return new Uint8Array(out.flatMap(x=>[...x])).slice(0,len);
}
async function hmacBytes(keyBytes,data){
  const key=await crypto.subtle.importKey("raw",keyBytes,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC",key,data));
}
// RFC 8291 aes128gcm 加密
async function encryptPush(sub,payloadText){
  const clientPub=b64uDec(sub.p256dh), authSecret=b64uDec(sub.auth);
  const eph=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},true,["deriveBits"]);
  const serverPub=new Uint8Array(await crypto.subtle.exportKey("raw",eph.publicKey));
  const clientKey=await crypto.subtle.importKey("raw",clientPub,{name:"ECDH",namedCurve:"P-256"},false,[]);
  const shared=new Uint8Array(await crypto.subtle.deriveBits({name:"ECDH",public:clientKey},eph.privateKey,256));
  const prkKey=await hmacBytes(authSecret,shared);
  const keyInfo=new Uint8Array([...new TextEncoder().encode("WebPush: info\0"),...clientPub,...serverPub]);
  const ikm=await hkdfExpand(prkKey,keyInfo,32);
  const salt=crypto.getRandomValues(new Uint8Array(16));
  const prk=await hmacBytes(salt,ikm);
  const cek=await hkdfExpand(prk,new TextEncoder().encode("Content-Encoding: aes128gcm\0"),16);
  const nonce=await hkdfExpand(prk,new TextEncoder().encode("Content-Encoding: nonce\0"),12);
  const plain=new Uint8Array([...new TextEncoder().encode(payloadText),2]);
  const aesKey=await crypto.subtle.importKey("raw",cek,{name:"AES-GCM"},false,["encrypt"]);
  const cipher=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce},aesKey,plain));
  const rs=new Uint8Array(4);new DataView(rs.buffer).setUint32(0,4096);
  return new Uint8Array([...salt,...rs,serverPub.length,...serverPub,...cipher]);
}
async function sendPushTo(env,sub,payload){
  const {jwt,publicKey}=await vapidJwt(env,sub.endpoint);
  const body=await encryptPush(sub,JSON.stringify(payload));
  const r=await fetch(sub.endpoint,{method:"POST",headers:{
    "authorization":"vapid t="+jwt+", k="+publicKey,
    "content-encoding":"aes128gcm","content-type":"application/octet-stream",
    "ttl":"86400","urgency":"high","topic":"guomu-order"},body});
  if(r.status===404||r.status===410){try{await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint=?").bind(sub.endpoint).run()}catch(e){}}
  let host="";try{host=new URL(sub.endpoint).host}catch(e){}
  return {ok:r.ok,status:r.status,host};
}
async function sendAdminPush(env,payload){
  try{
    await ensurePushTables(env);
    const {results}=await env.DB.prepare("SELECT endpoint,p256dh,auth FROM push_subscriptions").all();
    if(!results.length) return {sent:0,total:0,statuses:[]};
    const settled=await Promise.allSettled(results.map(sub=>sendPushTo(env,sub,payload)));
    const statuses=settled.map(x=>x.status==="fulfilled"?x.value:{ok:false,status:0,host:"",error:String(x.reason&&x.reason.message||x.reason||"send failed").slice(0,120)});
    return {sent:statuses.filter(x=>x.ok).length,total:results.length,statuses};
  }catch(e){return {sent:0,total:0,statuses:[],error:String(e&&e.message||e).slice(0,160)}}
}
function orderPushPayload(o){
  const hasTime=/^\d{2}:\d{2}$/.test(o.slot_time||"");
  const when=o.slot_date?fullDateLabel(o.slot_date)+(hasTime?" "+o.slot_time:" 待回覆確認時間"):"";
  return {title:"新預約進來了｜預約管理",
    body:(o.customer||"LINE 客人")+" · "+(o.item||"")+(when?"\n預約時間："+when:"")+(o.amount?"\n金額："+money(o.amount):""),
    url:"/admin.html",tag:"guomu-order-"+(o.id||""),orderId:o.id||""};
}
export const _pushTest={vapidKeys,encryptPush,sendAdminPush,orderPushPayload,b64uEnc,b64uDec};

const uid = () => "x" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clean = (v, n = 200) => String(v ?? "").trim().slice(0, n);

export async function onRequest({ request, env, params, waitUntil }) {
  if (!env.DB) return json({ error: "D1 binding DB 未設定" }, 500);
  const route = (params.route || []).join("/");
  const method = request.method;
  try {
    if (route === "line/webhook" && method === "POST") {
      const raw = await request.text();
      if (!(await verifyLineSignature(env, raw, request.headers.get("x-line-signature"))))
        return json({ error: "invalid signature" }, 401);
      let payload; try { payload = JSON.parse(raw); } catch { return json({ error: "bad json" }, 400); }
      for (const ev of payload.events || []) await handleLineEvent(env, ev);
      return json({ ok: true });
    }

    if (route.startsWith("calendar/") && route.endsWith(".ics") && method === "GET") {
      const oid = decodeURIComponent(route.slice(9,-4));
      const u = new URL(request.url);
      let o = null;
      if (oid && oid !== "new") {
        const row = await env.DB.prepare("SELECT id,item,amount,slot_date,slot_time,status FROM orders WHERE id=?").bind(clean(oid,60)).first();
        if (!row || row.status === "取消") return json({ error: "訂單不存在" }, 404);
        o = { orderId: row.id, itemText: row.item, ds: row.slot_date, t: row.slot_time, price: row.amount };
      } else {
        const ds = clean(u.searchParams.get("date"),10), t = clean(u.searchParams.get("time"),5);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(ds) || !/^\d{2}:\d{2}$/.test(t)) return json({ error: "日期時間不正確" }, 400);
        const pr = u.searchParams.get("price");
        o = { itemText: clean(u.searchParams.get("item"),120) || "果沐美學預約", ds, t, price: pr===""||pr===null?null:Number(pr) };
      }
      return new Response(buildIcs(o), { status:200, headers:{ "content-type":"text/calendar; charset=utf-8",
        "content-disposition":"inline; filename=\"guomu-booking.ics\"", "cache-control":"no-store" } });
    }
    if (route === "items" && method === "GET") {
      const { results } = await env.DB.prepare("SELECT id,cat,code,name,price,desc,active,sort FROM items ORDER BY sort").all();
      return json({ items: results.map(r => ({ ...r, active: !!r.active })) });
    }
    if (route === "settings" && method === "GET") return json({accepting:await isAccepting(env),booking:await bookingConfig(env)});
    if (route === "promos" && method === "GET") return json({promos:await listPromos(env,true)});
    if (route === "slots" && method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT slot_date AS date, slot_time AS time FROM orders WHERE status IN ('待確認','已預約') AND slot_date >= date('now','+8 hours')").all();
      return json({ booked: results });
    }
    if (route === "bookings" && method === "POST") {
      if(!(await isAccepting(env))) return json({error:"paused",message:"暫停接客"},403);
      const b = await request.json();
      const date = clean(b.date, 10), time = b.dateOnly ? "待回覆" : clean(b.time, 5);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || (!b.dateOnly && !/^\d{2}:\d{2}$/.test(time))) return json({ error: "日期時間不正確" }, 400);
      const cfg=await bookingConfig(env);
      const now=taipeiNow();
      if(!validBookDate(date)||(b.dateOnly ? dayClosed(cfg,date) : !slotList(cfg).includes(time)||slotBlocked(cfg,date,time)||(date===fmtDate(now)&&mins(time)<=now.getHours()*60+now.getMinutes()))) return json({error:"slot_closed",message:"此日期不開放預約"},403);
      const taken = b.dateOnly ? null : await env.DB.prepare(
        "SELECT id FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約')").bind(date, time).first();
      if (taken) return json({ error: "slot_taken" }, 409);
      // 價格以資料庫為準，不信任前端傳來的金額
      const ids = Array.isArray(b.itemIds) ? b.itemIds.slice(0, 20) : [];
      let items = [], total = 0;
      if (ids.length) {
        const ph = ids.map(() => "?").join(",");
        const { results } = await env.DB.prepare(`SELECT id,code,name,price FROM items WHERE id IN (${ph}) AND active=1`).bind(...ids).all();
        items = results;
        total = results.reduce((s, i) => s + (i.price || 0), 0);
      }
      const itemText = items.length
        ? items.map(i => (i.code ? i.code + " " : "") + i.name).join("、")
        : b.dateOnly ? "日期預約（待業主回覆）" : clean(b.keyword) ? "諮詢「" + clean(b.keyword, 50) + "」" : "諮詢預約";
      const name = clean(b.name, 50) || "LINE 客人";
      const phone = clean(b.phone, 30);
      const noteParts = [];
      if (b.date2 && b.time2) noteParts.push("第二志願：" + clean(b.date2, 10) + " " + clean(b.time2, 5));
      if (phone) noteParts.push("電話：" + phone);
      if (b.note) noteParts.push(clean(b.note, 300).replace(/LINE userId：[A-Za-z0-9_-]+；?/g,""));
      if (b.lineUserId) noteParts.push("LIFF識別碼：" + clean(b.lineUserId, 80)); // LIFF 與官方帳號不同 provider，此碼不能推播，正確碼由聊天室訂單編號訊息綁定
      noteParts.push("來源：" + (b.source === "line" ? "官方 LINE" : "官網"));
      const id = uid();
      await env.DB.prepare(
        "INSERT INTO orders (id,customer,item,amount,when_at,slot_date,slot_time,status,note,phone,items_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .bind(id, name, itemText, total, date + "T" + time, date, time, "待確認", noteParts.join("；"), phone,
          JSON.stringify(items), new Date().toISOString()).run();
      // 客人資料自動建檔（同電話或同稱呼不重複）
      const exist = phone
        ? await env.DB.prepare("SELECT id FROM customers WHERE phone=?").bind(phone).first()
        : await env.DB.prepare("SELECT id FROM customers WHERE name=?").bind(name).first();
      if (!exist && name !== "LINE 客人")
        await env.DB.prepare("INSERT INTO customers (id,name,phone,note) VALUES (?,?,?,?)")
          .bind(uid(), name, phone, "由預約訂單自動建立").run();
      const pushPromise=sendAdminPush(env,orderPushPayload({id,customer:name,item:itemText,amount:total,slot_date:date,slot_time:time}));
      if(waitUntil) waitUntil(pushPromise); else await pushPromise;
      return json({ ok: true, id, total });
    }
    if (route === "admin/status" && method === "GET")
      return json({ configured: !!(await passwordHash(env)) });
    if (route === "admin/setup" && method === "POST") {
      if (await passwordHash(env)) return json({ error: "密碼已設定" }, 409);
      const { password } = await request.json();
      if (!password || String(password).length < 6) return json({ error: "密碼至少 6 個字" }, 400);
      await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('admin_password_hash',?)")
        .bind(await sha256(String(password))).run();
      return json({ ok: true, token: await makeToken(env) });
    }
    if (route === "admin/login" && method === "POST") {
      const { password } = await request.json();
      const hash = await passwordHash(env);
      if (!hash) return json({ error: "尚未設定密碼" }, 409);
      if ((await sha256(String(password || ""))) !== hash) return json({ error: "密碼不正確" }, 401);
      return json({ ok: true, token: await makeToken(env) });
    }
    // GET /api/admin/rich-menu 免登入端點已關閉：重建選單一律走下方需後台 token 的 POST
    if (route.startsWith("admin/")) {
      if (!(await checkAuth(request, env))) return json({ error: "未登入" }, 401);
      if (route === "admin/rich-menu" && method === "POST") {
        try { return json({ ok: true, ...(await createRichMenu(env, new URL(request.url).origin)) }); }
        catch (e) { return json({ error: String(e && e.message || e) }, 502); }
      }
      if (route === "admin/reminders/run" && method === "POST") return json({ok:true,...(await sendDueReminders(env))});
      if (route === "admin/push/public-key" && method === "GET") {
        const {publicKey}=await vapidKeys(env);return json({publicKey});
      }
      if (route === "admin/push/status" && method === "GET") {
        await ensurePushTables(env);
        const {results}=await env.DB.prepare("SELECT endpoint,created_at FROM push_subscriptions ORDER BY created_at DESC").all();
        const hosts=[...new Set(results.map(r=>{try{return new URL(r.endpoint).host}catch(e){return ""}}).filter(Boolean))];
        return json({subscriptions:results.length,hosts,latest:results[0]?results[0].created_at:null});
      }
      if (route === "admin/push/subscribe" && method === "POST") {
        await ensurePushTables(env);const b=await request.json();
        const endpoint=clean(b.endpoint,2048),p256dh=clean(b.keys&&b.keys.p256dh,512),auth=clean(b.keys&&b.keys.auth,512);
        let keyOk=false;try{keyOk=b64uDec(p256dh).length===65&&b64uDec(p256dh)[0]===4&&b64uDec(auth).length===16}catch(e){}
        if(!/^https:\/\//.test(endpoint)||!keyOk)return json({error:"訂閱資料不正確"},400);
        await env.DB.prepare("INSERT INTO push_subscriptions (endpoint,p256dh,auth,created_at) VALUES (?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET p256dh=excluded.p256dh,auth=excluded.auth")
          .bind(endpoint,p256dh,auth,new Date().toISOString()).run();
        return json({ok:true});
      }
      if (route === "admin/push/unsubscribe" && method === "POST") {
        await ensurePushTables(env);const b=await request.json();
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint=?").bind(clean(b.endpoint,2048)).run();
        return json({ok:true});
      }
      if (route === "admin/push/test" && method === "POST") {
        const result=await sendAdminPush(env,{title:"預約管理｜通知測試",body:"APP 推播開啟成功，新預約進來會跳出來提醒妳。",url:"/admin.html",tag:"guomu-test-"+Date.now()});
        return json({ok:result.sent>0,...result});
      }
      if (route === "admin/password" && method === "PUT") {
        const b=await request.json();const hash=await passwordHash(env);
        if(!hash)return json({error:"尚未設定密碼"},409);
        if((await sha256(String(b.oldPassword||""))) !== hash)return json({error:"舊密碼不正確"},401);
        if(!b.newPassword||String(b.newPassword).length<6)return json({error:"新密碼至少 6 個字"},400);
        if(String(b.newPassword)===String(b.oldPassword))return json({error:"新密碼不可與舊密碼相同"},400);
        await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('admin_password_hash',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(await sha256(String(b.newPassword))).run();
        return json({ok:true,reauth:true});
      }
      if (route === "admin/data" && method === "GET") {
        const items = (await env.DB.prepare("SELECT id,cat,code,name,price,desc,active,sort FROM items ORDER BY sort").all()).results
          .map(r => ({ ...r, active: !!r.active }));
        const customers = (await env.DB.prepare("SELECT id,name,phone,note FROM customers").all()).results;
        const rawOrders = (await env.DB.prepare(
          "SELECT id,customer,item,amount,when_at AS \"when\",slot_date,slot_time,phone,status,note,items_json,created_at FROM orders ORDER BY when_at ASC").all()).results;
        const itemById=new Map(items.map(i=>[i.id,i]));
        const orders=rawOrders.map(o=>{
          let detail=[];try{detail=JSON.parse(o.items_json||"[]")}catch(e){}
          const cats=[...new Set(detail.map(d=>(itemById.get(d.id)||{}).cat).filter(Boolean))];
          if(!cats.length){const hit=items.find(i=>o.item&&o.item.includes(i.name));if(hit)cats.push(hit.cat);}
          const note=String(o.note||"");
          const source=/官方 LINE|LINE 原生卡片/.test(note)?"官方 LINE":/來源：官網/.test(note)?"官網":"後台新增";
          const cleanNote=note.replace(/來源：[^；]+；?/g,"").replace(/LINE userId：[^；]*/g,"").replace(/LIFF識別碼：[^；]*/g,"").replace(/電話：[^；]+；?/g,"").replace(/^[；\s]+/,"").replace(/；$/,"").trim();
          const {items_json,...rest}=o;
          return {...rest,note:cleanNote,source,category:cats.join("、")||"未分類",item_detail:detail.map(d=>({code:d.code||"",name:d.name||"",price:d.price??null,cat:(itemById.get(d.id)||{}).cat||""}))};
        });
        try{await sendDueReminders(env)}catch(e){} return json({ items, customers, orders, accepting: await isAccepting(env), booking: await bookingConfig(env), promos: await listPromos(env), series: await itemSeries(env), reminder: await reminderEnabled(env) });
      }
      if (route === "admin/settings" && method === "GET") return json({accepting:await isAccepting(env),booking:await bookingConfig(env),series:await itemSeries(env),reminder:await reminderEnabled(env)});
      if (route === "admin/settings" && method === "PUT") {
        const b=await request.json();
        if(b.accepting!==undefined){const val=b.accepting?"on":"off";
        await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('accepting',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(val).run();}
        if(b.booking){const cur=await bookingConfig(env);const cfg={...cur,...b.booking};
          if(!/^\d{2}:\d{2}$/.test(cfg.open)||!/^\d{2}:\d{2}$/.test(cfg.close)||mins(cfg.open)>=mins(cfg.close))return json({error:"可預約起訖時間不正確"},400);
          cfg.closedDates=(cfg.closedDates||[]).filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0,200);
          cfg.blocked=(cfg.blocked||[]).filter(x=>x&&/^\d{4}-\d{2}-\d{2}$/.test(x.date)).map(x=>({date:x.date,time:/^\d{2}:\d{2}$/.test(x.time||"")?x.time:""})).slice(0,500);
          cfg.weeklyOff=(cfg.weeklyOff||[]).map(Number).filter(n=>n>=0&&n<=6);
          await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('booking_config',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(cfg)).run();}
        if(b.reminder!==undefined){await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('reminder_enabled',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(b.reminder?"on":"off").run();}
        if(Array.isArray(b.series)){const list=[...new Set(b.series.map(x=>clean(x,40)).filter(Boolean))].slice(0,50);
          await env.DB.prepare("INSERT INTO settings (key,value) VALUES ('item_series',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").bind(JSON.stringify(list)).run();}
        return json({ok:true,accepting:await isAccepting(env),booking:await bookingConfig(env),series:await itemSeries(env),reminder:await reminderEnabled(env)});
      }
      if (route === "admin/orders" && (method === "POST" || method === "PUT")) {
        const b=await request.json();const id=clean(b.id,40)||uid();
        const date=clean(b.slot_date||b.date,10),time=clean(b.slot_time||b.time,5),status=clean(b.status,10)||"待確認";
        if(!clean(b.customer,50)||!clean(b.item,300))return json({error:"客人與項目必填"},400);
        if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^\d{2}:\d{2}$/.test(time))return json({error:"日期時間不正確"},400);
        if(!["待確認","已預約","已完成","取消"].includes(status))return json({error:"狀態不正確"},400);
        if(["待確認","已預約"].includes(status)){const taken=await env.DB.prepare("SELECT id FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約') AND id<>?").bind(date,time,id).first();if(taken)return json({error:"slot_taken",message:"同時段已有預約"},409);}
        const prev=await env.DB.prepare("SELECT status,note,slot_date,slot_time FROM orders WHERE id=?").bind(id).first();
        let note=clean(b.note,500);
        const prevUid=lineUserIdFromNote(prev&&prev.note);
        if(prevUid&&!lineUserIdFromNote(note)) note=(note?note+"；":"")+"來源：官方 LINE 原生卡片；LINE userId："+prevUid;
        await env.DB.prepare("INSERT INTO orders (id,customer,item,amount,when_at,slot_date,slot_time,status,note,phone,items_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET customer=excluded.customer,item=excluded.item,amount=excluded.amount,when_at=excluded.when_at,slot_date=excluded.slot_date,slot_time=excluded.slot_time,status=excluded.status,note=excluded.note,phone=excluded.phone")
        .bind(id,clean(b.customer,50),clean(b.item,300),Number(b.amount)||0,date+"T"+time,date,time,status,note,clean(b.phone,30),"[]",new Date().toISOString()).run();
        const notified=status==="已預約"&&(!prev||prev.status!=="已預約"||prev.slot_date!==date||prev.slot_time!==time)
          ?await notifyOrderConfirmed(env,{id,customer:clean(b.customer,50),item:clean(b.item,300),amount:Number(b.amount)||0,slot_date:date,slot_time:time,note}):false;
        return json({ok:true,id,notified});
      }
      if (route.startsWith("admin/orders/") && method === "DELETE") {
        await env.DB.prepare("DELETE FROM orders WHERE id=?").bind(clean(route.slice(13),40)).run();return json({ok:true});
      }
      if (route === "admin/promos" && (method === "POST" || method === "PUT")) {
        await ensureTables(env);const b=await request.json();const id=clean(b.id,40)||uid();
        if(!clean(b.title,80))return json({error:"活動標題必填"},400);
        await env.DB.prepare("INSERT INTO promos (id,title,big,content,month,start_date,end_date,image_text,active,sort) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,big=excluded.big,content=excluded.content,month=excluded.month,start_date=excluded.start_date,end_date=excluded.end_date,image_text=excluded.image_text,active=excluded.active,sort=excluded.sort")
        .bind(id,clean(b.title,80),clean(b.big,40),clean(b.content,500),/^\d{4}-\d{2}$/.test(clean(b.month,7))?clean(b.month,7):"",clean(b.start_date,10),clean(b.end_date,10),clean(b.image_text,120),b.active===false||b.active===0?0:1,b.sort===undefined||b.sort===""?99:Number(b.sort)).run();
        return json({ok:true,id});
      }
      if (route.startsWith("admin/promos/") && method === "DELETE") {
        await ensureTables(env);await env.DB.prepare("DELETE FROM promos WHERE id=?").bind(clean(route.slice(13),40)).run();return json({ok:true});
      }
      if (route === "admin/items" && (method === "POST" || method === "PUT")) {
        const i=await request.json(); const id=clean(i.id,40)||uid();
        if(!clean(i.name,80)) return json({error:"項目名稱必填"},400);
        await env.DB.prepare("INSERT INTO items (id,cat,code,name,price,desc,active,sort) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET cat=excluded.cat,code=excluded.code,name=excluded.name,price=excluded.price,desc=excluded.desc,active=excluded.active,sort=excluded.sort")
        .bind(id,clean(i.cat,60)||"其他",clean(i.code,20),clean(i.name,80),i.price===null||i.price===""||i.price===undefined?null:Number(i.price),clean(i.desc,200),i.active===false||i.active===0?0:1,Number(i.sort)||99).run();
        return json({ok:true,id});
      }
      if (route.startsWith("admin/items/") && method === "DELETE") {
        await env.DB.prepare("DELETE FROM items WHERE id=?").bind(clean(route.slice(12),40)).run(); return json({ok:true});
      }
      if (route.startsWith("admin/orders/") && method === "PUT") {
        const b=await request.json(); const st=clean(b.status,10);
        if(!["待確認","已預約","已完成","取消"].includes(st)) return json({error:"狀態不正確"},400);
        const oid=clean(route.slice(13),40);
        const cur=await env.DB.prepare("SELECT id,customer,item,amount,slot_date,slot_time,status,note FROM orders WHERE id=?").bind(oid).first();
        if(!cur) return json({error:"訂單不存在"},404);
        if(["待確認","已預約"].includes(st)){
          const taken=await env.DB.prepare("SELECT id FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約') AND id<>?").bind(cur.slot_date,cur.slot_time,oid).first();
          if(taken)return json({error:"slot_taken",message:"同時段已有其他預約，不能改回此狀態"},409);
        }
        await env.DB.prepare("UPDATE orders SET status=? WHERE id=?").bind(st,oid).run();
        const notified=st==="已預約"?await notifyOrderConfirmed(env,cur):false;
        return json({ok:true,status:st,notified});
      }
      if (route === "admin/state" && method === "PUT") {
        const s = await request.json();
        const stmts = [];
        for (const i of s.items || [])
          stmts.push(env.DB.prepare("INSERT INTO items (id,cat,code,name,price,desc,active,sort) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET cat=excluded.cat,code=excluded.code,name=excluded.name,price=excluded.price,desc=excluded.desc,active=excluded.active,sort=excluded.sort")
            .bind(clean(i.id, 40), clean(i.cat, 60), clean(i.code, 20), clean(i.name, 80),
              i.price === null || i.price === "" ? null : Number(i.price), clean(i.desc, 200), i.active ? 1 : 0, Number(i.sort) || 99));
        for (const c of s.customers || [])
          stmts.push(env.DB.prepare("INSERT INTO customers (id,name,phone,note) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,phone=excluded.phone,note=excluded.note")
            .bind(clean(c.id, 40), clean(c.name, 50), clean(c.phone, 30), clean(c.note, 300)));
        for (const o of s.orders || []) {
          const when = clean(o.when, 16), [d, t] = when.split("T");
          stmts.push(env.DB.prepare("INSERT INTO orders (id,customer,item,amount,when_at,slot_date,slot_time,status,note,created_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET customer=excluded.customer,item=excluded.item,amount=excluded.amount,when_at=excluded.when_at,slot_date=excluded.slot_date,slot_time=excluded.slot_time,status=excluded.status,note=excluded.note")
            .bind(clean(o.id, 40), clean(o.customer, 50), clean(o.item, 300), Number(o.amount) || 0, when,
              d || "", (t || "").slice(0, 5), clean(o.status, 10) || "待確認", clean(o.note, 500), new Date().toISOString()));
        }
        const del = s.deleted || {};
        for (const [table, ids] of [["items", del.items], ["customers", del.customers], ["orders", del.orders]])
          for (const id of ids || [])
            stmts.push(env.DB.prepare(`DELETE FROM ${table} WHERE id=?`).bind(clean(id, 40)));
        if (stmts.length) await env.DB.batch(stmts);
        return json({ ok: true });
      }
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: String(e && e.message || e) }, 500);
  }
}
