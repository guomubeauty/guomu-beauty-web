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
async function bookingConfig(env){try{const v=await getSetting(env,"booking_config",null);return {...DEFAULT_BOOKING,...(v?JSON.parse(v):{})}}catch{return {...DEFAULT_BOOKING}}}
function mins(t){const[a,b]=String(t||"").split(":").map(Number);return a*60+(b||0)}
function slotList(cfg){const out=[],step=[15,30,60].includes(Number(cfg.step))?Number(cfg.step):30;for(let m=mins(cfg.open);m<=mins(cfg.close);m+=step)out.push(String(Math.floor(m/60)).padStart(2,"0")+":"+String(m%60).padStart(2,"0"));return out}
function dayClosed(cfg,ds){if((cfg.closedDates||[]).includes(ds))return true;const wd=new Date(ds+"T12:00:00").getDay();return (cfg.weeklyOff||[]).map(Number).includes(wd)}
function slotBlocked(cfg,ds,t){if(dayClosed(cfg,ds))return true;return (cfg.blocked||[]).some(b=>b.date===ds&&(!b.time||b.time===t))}
async function ensureTables(env){await env.DB.prepare("CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, customer_id TEXT, name TEXT, phone TEXT, line_user_id TEXT, level TEXT DEFAULT '一般會員', points INTEGER DEFAULT 0, stored_balance INTEGER DEFAULT 0, remaining_sessions INTEGER DEFAULT 0, joined_at TEXT, expires_at TEXT, sessions_expires_at TEXT, status TEXT DEFAULT 'active', note TEXT, created_at TEXT, updated_at TEXT)").run();await env.DB.prepare("CREATE TABLE IF NOT EXISTS member_transactions (id TEXT PRIMARY KEY, member_id TEXT, type TEXT, points_delta INTEGER DEFAULT 0, amount_delta INTEGER DEFAULT 0, sessions_delta INTEGER DEFAULT 0, order_id TEXT, note TEXT, created_at TEXT)").run();await env.DB.prepare("CREATE TABLE IF NOT EXISTS promos (id TEXT PRIMARY KEY,title TEXT,big TEXT,content TEXT,start_date TEXT,end_date TEXT,image_text TEXT,active INTEGER DEFAULT 1,sort INTEGER DEFAULT 99)").run();
 const c=await env.DB.prepare("SELECT COUNT(*) AS n FROM promos").first();if(c&&Number(c.n)===0){const seed=[["promo1","雙人同行保養","各折 $200","好姐妹或帶媽咪一起做客製抗衰保養，兩人各折 200 元。","","","雙人保養",1,1],["promo2","12 月壽星 · 緊緻小 V 臉","$4,888","T1＋T2＋T3 組合，限 12 月生日壽星。","","","壽星小V臉",1,2],["promo3","私密處全除新客","85 折","巴西式全除 V.I.O，新客 85 折。","","","新客85折",1,3]];
 for(const r of seed)await env.DB.prepare("INSERT OR IGNORE INTO promos VALUES (?,?,?,?,?,?,?,?,?)").bind(...r).run();}}
async function listPromos(env,publicOnly=false){await ensureTables(env);const today=fmtDate(taipeiNow());const{results}=await env.DB.prepare("SELECT * FROM promos ORDER BY sort").all();return results.map(r=>({...r,active:!!r.active})).filter(r=>!publicOnly||(r.active&&(!r.start_date||r.start_date<=today)&&(!r.end_date||r.end_date>=today)))}
function pausedCard(){return flex("暫停接客",bubble("暫停接客","Uc 目前忙碌中，暫停接受新預約",[txt("請稍後再來，或先看價目與店家資訊。",{size:"sm",color:LC.sub})],[btn("看價目表","a=price"),btn("店家資訊","a=info","secondary")]))}
// ===== LINE Messaging API 原生卡片（與官網同一 D1 同步）=====
// 預約：日期卡→時段卡（扣已訂）→分類→項目（D1 價格）→確認卡→寫入訂單待確認
// 價目/活動/資訊：Flex 卡直接在 LINE 聊天頁呈現，不跳官網
const LC = { bg:"#F7F3EE", head:"#EDE6DA", gold:"#B08D57", rose:"#C48B8B", ink:"#3A332C", sub:"#8A7D6B", line:"#E3D9C8" };
const money = p => p == null ? "店家確認" : "NT$" + Number(p).toLocaleString("zh-TW");
function taipeiNow(){ return new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Taipei"})); }
function fmtDate(d){ return d.getFullYear()+"-"+String(d.getMonth()+1).padStart(2,"0")+"-"+String(d.getDate()).padStart(2,"0"); }
const WD = ["日","一","二","三","四","五","六"];
function dateLabel(ds){ const d=new Date(ds+"T12:00:00"); return (d.getMonth()+1)+"/"+d.getDate()+"（"+WD[d.getDay()]+"）"; }
const txt = (t,o={}) => ({type:"text",text:String(t),wrap:true,color:LC.ink,...o});
// postback 不帶 displayText：點按不插入客人訊息泡泡，畫面不亂跳、不洗版
const btn = (label,data,style="primary") => ({type:"button",style,height:"sm",color:style==="primary"?LC.gold:undefined,action:{type:"postback",label,data}});
const msgBtn = (label,text,style="primary") => ({type:"button",style,height:"sm",color:style==="primary"?LC.gold:undefined,action:{type:"message",label,text}});
const uriBtn = (label,uri,style="primary") => ({type:"button",style,height:"sm",color:style==="primary"?LC.gold:undefined,action:{type:"uri",label,uri}});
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

// 日期：一個月一張小卡（mega，不跑出畫面、高度短），標題 ‹ › 為滑動指示，本月＋未來共 4 個月左右滑切換。
// 左右滑是 LINE 原生 carousel，不送 postback、不等伺服器，切換滑順不頓。
// 可選與否即時連後台：接客時段設定（open/close/step）、休息日、封鎖、已訂訂單、今天已過時間全扣；不可選灰字不可點。
const BOOK_MONTHS=4;
const bookMonths=cfg=>Math.min(6,Math.max(1,Number(cfg&&cfg.bookMonths)||BOOK_MONTHS));
function horizonEnd(now,months){return new Date(now.getFullYear(),now.getMonth()+months,0)}
async function dateCard(env,itemId,page=0){
  let picked=null; if(itemId&&env&&env.DB){try{picked=await env.DB.prepare("SELECT id,code,name,price FROM items WHERE id=? AND active=1").bind(itemId).first()}catch(e){}}
  const cfg=await bookingConfig(env), allSlots=slotList(cfg), months=bookMonths(cfg);
  const now=taipeiNow(), today=fmtDate(now), nowMin=now.getHours()*60+now.getMinutes();
  const end=horizonEnd(now,months), bookedSet=new Set();
  if(env && env.DB){
    const {results}=await env.DB.prepare(
      "SELECT slot_date,slot_time FROM orders WHERE status IN ('待確認','已預約') AND slot_date>=? AND slot_date<=?")
      .bind(today,fmtDate(end)).all();
    for(const r of results) bookedSet.add(r.slot_date+" "+r.slot_time);
  }
  const total=picked?3:4, bubbles=[];
  for(let mi=0;mi<months;mi++){
    const first=new Date(now.getFullYear(),now.getMonth()+mi,1);
    const y=first.getFullYear(), mo=first.getMonth(), days=new Date(y,mo+1,0).getDate(), offset=first.getDay();
    const cells=[];
    for(let i=0;i<offset;i++) cells.push({type:"box",layout:"vertical",flex:1,contents:[txt(" ",{size:"sm",align:"center"})]});
    for(let day=1;day<=days;day++){
      const ds=fmtDate(new Date(y,mo,day)), isToday=ds===today;
      const remain=ds<today||dayClosed(cfg,ds)?0:allSlots.filter(t=>!slotBlocked(cfg,ds,t)&&!bookedSet.has(ds+" "+t)&&(!isToday||mins(t)>nowMin)).length;
      cells.push(remain
        ? {...btn(String(day),"a=slots&d="+ds+(picked?"&i="+picked.id:""),isToday?"primary":"secondary"),flex:1}
        : {type:"box",layout:"vertical",justifyContent:"center",flex:1,contents:[txt(String(day),{size:"sm",color:ds<today?LC.line:LC.sub,align:"center"})]});
    }
    while(cells.length%7) cells.push({type:"box",layout:"vertical",flex:1,contents:[txt(" ",{size:"sm",align:"center"})]});
    const rows=[{type:"box",layout:"horizontal",spacing:"xs",contents:WD.map(w=>({type:"box",layout:"vertical",flex:1,contents:[txt(w,{size:"xs",color:LC.gold,weight:"bold",align:"center"})]}))}];
    for(let i=0;i<cells.length;i+=7) rows.push({type:"box",layout:"horizontal",spacing:"xs",contents:cells.slice(i,i+7)});
    const arrowL=mi>0?"‹ ":"", arrowR=mi<months-1?" ›":"";
    bubbles.push(bubble(arrowL+"1/"+total+" 選日期 · "+y+"年"+(mo+1)+"月"+arrowR,
      "左右滑切換月份（"+(mi+1)+"/"+months+"）· 灰色不可選 · "+cfg.open+"–"+cfg.close+(picked?"\n已選："+(picked.code?picked.code+" ":"")+picked.name+" "+money(picked.price):""),
      rows,null,{compact:true,size:"mega",pad:"6px"}));
  }
  return flex("選擇預約日期（一個月一卡，左右滑切換）",bubbles);
}
function validBookDate(ds,cfg){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(ds||"")) return false;
  const now=taipeiNow();
  return ds>=fmtDate(now) && ds<=fmtDate(horizonEnd(now,bookMonths(cfg)));
}
const PERIODS=[["上午",0,720],["下午",720,1080],["晚上",1080,1440]];
const periodOf=t=>Math.max(0,PERIODS.findIndex(([,lo,hi])=>mins(t)>=lo&&mins(t)<hi));
async function slotsCard(env,ds,itemId,period,page=0){
  const cfg=await bookingConfig(env);
  if(!validBookDate(ds,cfg)) return dateCard(env,itemId);
  const {results}=await env.DB.prepare("SELECT slot_time FROM orders WHERE slot_date=? AND status IN ('待確認','已預約')").bind(ds).all();
  const taken=new Set(results.map(r=>r.slot_time));
  const now=taipeiNow(), isToday=ds===fmtDate(now), nowMin=now.getHours()*60+now.getMinutes();
  const slots=slotList(cfg).filter(t=>!taken.has(t)&&!slotBlocked(cfg,ds,t)&&(!isToday||mins(t)>nowMin));
  const groups=PERIODS.map(([label,lo,hi])=>({label,times:slots.filter(t=>mins(t)>=lo&&mins(t)<hi)}));
  // 上午／下午／晚上左右滑切換（原生 carousel，不等伺服器）；時段多就同期間多張卡，全部保留不刪剪
  const bubbles=[];
  for(const g of groups){
    const chunks=g.times.length?Array.from({length:Math.ceil(g.times.length/12)},(_,i)=>g.times.slice(i*12,(i+1)*12)):[[]];
    chunks.forEach((times,ci)=>{
      const rows=[];
      if(!times.length) rows.push(txt(g.label+"已滿，左右滑看其他時段。",{size:"sm",color:LC.sub,align:"center",margin:"md"}));
      else for(let i=0;i<times.length;i+=4)
        rows.push({type:"box",layout:"horizontal",spacing:"xs",contents:times.slice(i,i+4).map(t=>btn(t,itemId?"a=confirm&d="+ds+"&t="+t+"&i="+itemId+"&s=3":"a=pick&d="+ds+"&t="+t,"secondary"))});
      bubbles.push(bubble("‹ 2/"+(itemId?3:4)+" 選時間 · "+g.label+" ›",
        dateLabel(ds)+" · 共 "+slots.length+" 個時間可選 · 左右滑切換"+(chunks.length>1?"（"+g.label+" "+(ci+1)+"/"+chunks.length+"）":""),
        rows,[btn("換日期","a=date"+(itemId?"&i="+itemId:""),"secondary")],{compact:true,size:"mega",pad:"6px"}));
    });
  }
  return flex("選擇預約時段（左右滑切換）",bubbles);
}
async function cats(env){
  const {results}=await env.DB.prepare("SELECT cat FROM items WHERE active=1 GROUP BY cat ORDER BY MIN(sort)").all();
  return results.map(r=>r.cat);
}
async function catCard(env,ds,t){ return itemsCard(env,ds,t,0,0); }
// 選項目：分類左右滑切換（原生 carousel，不送 postback、滑順不頓），橫式小卡不長，全部項目保留不刪剪
const shortCat=c=>c.replace("全緯度","").replace("系列","").replace("搭配","");
async function groupedItems(env){
  const {results}=await env.DB.prepare("SELECT id,cat,code,name,price FROM items WHERE active=1 ORDER BY sort").all();
  const groups=[]; for(const it of results){let g=groups.find(x=>x.cat===it.cat); if(!g){g={cat:it.cat,items:[]};groups.push(g)} g.items.push(it)}
  return {groups,total:results.length};
}
async function pickCard(env,ds,t){ return itemsCard(env,ds,t,0,0); }
async function itemsCard(env,ds,t,ci,page=0){
  const {groups,total}=await groupedItems(env), PER=6, bubbles=[];
  for(const g of groups){
    const chunks=Array.from({length:Math.ceil(g.items.length/PER)},(_,i)=>g.items.slice(i*PER,(i+1)*PER));
    chunks.forEach((items,pi)=>{
      const rows=items.map(it=>({type:"box",layout:"horizontal",spacing:"xs",alignItems:"center",contents:[
        {type:"box",layout:"vertical",flex:4,contents:[txt((it.code?it.code+" ":"")+it.name,{size:"sm"}),txt(money(it.price),{size:"xs",weight:"bold",color:LC.gold})]},
        {...btn("選","a=confirm&d="+ds+"&t="+t+"&i="+it.id+"&s=4"),flex:1}]}));
      bubbles.push(bubble("‹ 3/4 選項目 · "+shortCat(g.cat)+" ›",
        dateLabel(ds)+" "+t+" · 左右滑切換分類 · 共 "+total+" 項"+(chunks.length>1?"（本類 "+(pi+1)+"/"+chunks.length+"）":""),
        rows,[btn("換時間","a=slots&d="+ds+"&g="+periodOf(t),"secondary")],{compact:true,size:"mega",pad:"6px"}));
    });
  }
  return flex("選擇服務項目（左右滑切換分類）",bubbles.slice(0,12));
}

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
  if(!it) return await slotsCard(env,ds);
  const row=(k,v,bold)=>({type:"box",layout:"horizontal",contents:[txt(k,{size:"sm",color:LC.sub,flex:2}),txt(v,{size:"sm",weight:bold?"bold":undefined,align:"end",flex:3})]});
  return flex("確認預約",bubble(total+"/"+total+" 確認送出","送出後店家回覆確認，才算成功",[
    txt((it.code?it.code+" ":"")+it.name,{size:"md",weight:"bold"}),
    txt(it.cat,{size:"xs",color:LC.sub}),sep(),
    row("日期",fullDateLabel(ds),true),row("時間",t,true),
    {type:"box",layout:"horizontal",contents:[txt("價格",{size:"sm",color:LC.sub,flex:2}),txt(money(it.price),{size:"md",weight:"bold",color:LC.gold,align:"end",flex:3})]}],
    [btn("確認送出預約","a=book&d="+ds+"&t="+t+"&i="+id),
     {type:"box",layout:"horizontal",spacing:"xs",contents:[...(Number(total)===3?[]:[btn("換項目","a=pick&d="+ds+"&t="+t,"secondary")]),btn("換時間","a=slots&d="+ds+"&i="+id+"&g="+periodOf(t),"secondary")]}],
    {compact:true}));
}

function fullDateLabel(ds){ const d=new Date(ds+"T12:00:00"); return d.getFullYear()+"年"+(d.getMonth()+1)+"月"+d.getDate()+"日（星期"+WD[d.getDay()]+"）"; }
const SHOP_NAME="果沐美學", SHOP_PHONE="0981-878-909";
// 預約回覆卡：客人送出（待店家確認）與店家後台確認（已預約）共用
// kilo 緊湊版：padding／字體／間距收緊、資訊合併、按鈕兩兩一列，清楚但不佔畫面
function bookingResultCard(o){
  const confirmed=o.status==="已預約";
  const d=new Date(o.ds+"T12:00:00");
  const when=d.getFullYear()+"/"+(d.getMonth()+1)+"/"+d.getDate()+"（"+WD[d.getDay()]+"）"+o.t;
  const pair=(a,b)=>({type:"box",layout:"horizontal",spacing:"xs",contents:[a,b]});
  return flex((confirmed?"預約成功":"預約已送出")+"｜"+fullDateLabel(o.ds)+" "+o.t+" "+o.itemText,
    bubble(confirmed?"預約成功":"預約已送出",
      confirmed?"店家已確認，期待見到妳":"待店家確認，確認後會通知妳",[
      {type:"box",layout:"horizontal",spacing:"sm",contents:[
        txt(o.itemText,{size:"md",weight:"bold",flex:3}),
        txt(o.price==null||Number(o.price)===0?"店家確認":money(o.price),{size:"sm",weight:"bold",color:LC.gold,align:"end",flex:2})]},
      txt(when,{size:"sm",weight:"bold"}),
      {type:"separator",margin:"sm",color:LC.line},
      txt(SHOP_NAME+"｜"+SHOP_PHONE,{size:"xs",color:LC.sub}),
      txt("苗栗縣竹南鎮大埔里科專五路 303 號",{size:"xs",color:LC.sub}),
      txt("請提前 5–10 分鐘到店；改期／取消請傳 LINE 告知。",{size:"xs",color:LC.rose,margin:"sm"})],
      [pair(uriBtn("Google 行事曆",googleCalendarUrl(o),"secondary"),uriBtn("Apple 行事曆",icsUrl(o),"secondary")),
       pair(uriBtn("Google 導航",GOOGLE_NAV),uriBtn("撥打電話","tel:+886981878909","secondary")),
       pair(btn("看價目表","a=price","secondary"),btn("再預約","a=date","secondary"))],
      {compact:true}));
}
function bookingResultText(o){
  const confirmed=o.status==="已預約";
  return (confirmed?"預約成功，店家已確認":"預約已送出，待店家確認")+"\n"
    +"日期："+fullDateLabel(o.ds)+" "+o.t+"\n項目："+o.itemText+"\n"
    +"金額："+(o.price==null||Number(o.price)===0?"店家確認":money(o.price))+"\n"
    +SHOP_NAME+"｜苗栗縣竹南鎮大埔里科專五路 303 號｜"+SHOP_PHONE+"\n"
    +"請提前 5–10 分鐘到店；如需改期或取消，請直接在官方 LINE 傳訊息告知我們。";
}
async function bookFromLine(env,ds,t,id,userId){
  if(!(await isAccepting(env))) return [pausedCard()];
  const cfg=await bookingConfig(env);
  const now=taipeiNow();
  const it=await env.DB.prepare("SELECT id,code,name,price FROM items WHERE id=? AND active=1").bind(id).first();
  if(!it) return [await slotsCard(env,ds)];
  if(userId){
    const dup=await env.DB.prepare("SELECT id,item,amount,status FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約') AND note LIKE ?").bind(ds,t,"%LINE userId："+userId+"%").first();
    if(dup){ const r={itemText:dup.item,ds,t,price:dup.amount,status:dup.status,orderId:dup.id};
      return [{type:"text",text:bookingResultText(r)},bookingResultCard(r)]; }
  }
  if(!validBookDate(ds,cfg)||!slotList(cfg).includes(t)||slotBlocked(cfg,ds,t)||(ds===fmtDate(now)&&mins(t)<=now.getHours()*60+now.getMinutes()))
    return [{type:"text",text:"這個時段目前不開放預約，請換一個時間。"},await slotsCard(env,ds,id)];
  const taken=await env.DB.prepare("SELECT id FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約')").bind(ds,t).first();
  if(taken) return [{type:"text",text:"這個時段剛被預約走了，請換一個時間。"},await slotsCard(env,ds,id)];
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
  const result={itemText,ds,t,price:it.price,status:"待確認",orderId:oid};
  return [{type:"text",text:bookingResultText(result)},bookingResultCard(result)];
}
async function priceCard(env,ci,page=0){
  const {groups,total}=await groupedItems(env), PER=6, bubbles=[];
  for(const g of groups){
    const chunks=Array.from({length:Math.ceil(g.items.length/PER)},(_,i)=>g.items.slice(i*PER,(i+1)*PER));
    chunks.forEach((items,pi)=>{
      const rows=items.map(it=>({type:"box",layout:"horizontal",contents:[txt((it.code?it.code+" ":"")+it.name,{size:"sm",flex:3}),txt(money(it.price),{size:"sm",weight:"bold",color:LC.gold,align:"end",flex:2})]}));
      bubbles.push(bubble("‹ 價目表 · "+shortCat(g.cat)+" ›",
        "左右滑切換分類 · 與官網同步價 · 共 "+total+" 項"+(chunks.length>1?"（本類 "+(pi+1)+"/"+chunks.length+"）":""),
        rows,[btn("線上預約","a=date")],{compact:true,size:"mega",pad:"6px"}));
    });
  }
  return flex("果沐美學價目表（左右滑切換分類）",bubbles.slice(0,12));
}
async function promoCard(env){
  const promos=await listPromos(env,true);
  if(!promos.length) return flex("本月活動",bubble("最新活動","目前沒有進行中的活動",[txt("有新活動會在這裡公布，歡迎先看價目。",{size:"sm",color:LC.sub})],[btn("看價目表","a=price"),btn("線上預約","a=date","secondary")],{compact:true}));
  const bubbles=promos.slice(0,10).map(pr=>bubble(pr.title,(pr.start_date||pr.end_date)?((pr.start_date||"即日起")+" – "+(pr.end_date||"名額有限")):"名額有限，預約時備註活動",[
    ...(pr.big?[txt(pr.big,{size:"xl",weight:"bold",color:LC.rose})]:[]),
    txt(pr.content||"",{size:"sm",color:LC.sub,margin:"md"}),
    ...(pr.image_text?[txt(pr.image_text,{size:"xs",color:LC.gold,margin:"md"})]:[])],
    [btn("線上預約","a=date"),btn("看價目表","a=price","secondary")],{compact:true}));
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
    txt("點下面直接 Google 導航到店，或看商家評論。",{size:"xs",color:LC.sub,margin:"md"})],
    [uriBtn("Google 導航到店",GOOGLE_NAV),
     uriBtn("看 Google 評論／商家",GOOGLE_SHOP,"secondary"),
     {type:"box",layout:"horizontal",spacing:"sm",contents:[
       uriBtn("撥打電話","tel:+886981878909","secondary"),
       uriBtn("官方網站","https://uc0981878909.com","secondary")]},
     btn("線上預約","a=date")],{compact:true}));
}
function menuCard(){
  const pair=(a,b)=>({type:"box",layout:"horizontal",spacing:"xs",contents:[a,b]});
  return flex("果沐美學選單",bubble("果沐美學","熱蠟 · 皮膚管理 · 霧唇",
    [pair(btn("線上預約","a=date"),btn("價目表","a=price","secondary")),
     pair(btn("最新活動","a=promo","secondary"),btn("店家資訊","a=info","secondary"))],
    null,{compact:true,size:"micro"}));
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
// 圖片放站上 /line-menu-half.png；01 連 LIFF 選日期選項目，02/03/04 傳文字觸發原生卡
function richMenuPayload(){
  return {size:{width:2500,height:1430},selected:true,name:"果沐美學白金選單",chatBarText:"選單",areas:[
    {bounds:{x:0,y:0,width:840,height:1430},action:{type:"uri",label:"果沐美學官網",uri:"https://uc0981878909.com"}},
    {bounds:{x:840,y:0,width:830,height:715},action:{type:"uri",label:"線上預約",uri:"https://liff.line.me/2013246996-PixtEsdg"}},
    {bounds:{x:1670,y:0,width:830,height:715},action:{type:"message",label:"價目菜單",text:"價目"}},
    {bounds:{x:840,y:715,width:830,height:715},action:{type:"message",label:"最新活動",text:"活動"}},
    {bounds:{x:1670,y:715,width:830,height:715},action:{type:"message",label:"店家資訊",text:"資訊"}}]};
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
async function linePush(env,userId,messages){
  if(!userId) return false;
  const token=await getLineAccessToken(env);
  if(!token) return false;
  const r=await fetch("https://api.line.me/v2/bot/message/push",{method:"POST",
    headers:{"content-type":"application/json",authorization:"Bearer "+token},
    body:JSON.stringify({to:userId,messages:Array.isArray(messages)?messages:[messages]})});
  return r.ok;
}
function lineUserIdFromNote(note){ const m=String(note||"").match(/LINE userId：([A-Za-z0-9_-]+)/); return m?m[1]:""; }
// 後台把訂單改「已預約」時推播客人確認卡；無 userId（後台新增/官網單）或推播失敗不擋狀態更新
async function notifyOrderConfirmed(env,order){
  const userId=lineUserIdFromNote(order&&order.note);
  if(!userId) return false;
  const result={itemText:order.item,ds:order.slot_date,t:order.slot_time,price:order.amount,status:"已預約",orderId:order.id};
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
  if(ev.type==="follow") return lineReply(env,ev.replyToken,[{type:"text",text:"歡迎加入果沐美學🥑\n點下面直接預約、看價目，店家確認後會在這裡回覆妳。"},menuCard()]);
  if(ev.type==="postback"){
    const p=new URLSearchParams(ev.postback.data||""), a=p.get("a"), d=p.get("d"), t=p.get("t");
    if(["date","slots","cat","items","pick","confirm","book"].includes(a)&&!(await isAccepting(env))) return lineReply(env,ev.replyToken,pausedCard());
    if(a==="date") return lineReply(env,ev.replyToken,await dateCard(env,p.get("i"),p.get("p")));
    if(a==="slots"&&d) return lineReply(env,ev.replyToken,await slotsCard(env,d,p.get("i"),p.get("g"),p.get("p")));
    if(a==="cat"&&d&&t) return lineReply(env,ev.replyToken,await catCard(env,d,t));
    if(a==="pick"&&d&&t) return lineReply(env,ev.replyToken,await pickCard(env,d,t));
    if(a==="items"&&d&&t) return lineReply(env,ev.replyToken,await itemsCard(env,d,t,p.get("c"),p.get("p")));
    if(a==="confirm"&&d&&t) return lineReply(env,ev.replyToken,await confirmCard(env,d,t,p.get("i"),Number(p.get("s"))===3?3:4));
    if(a==="price") return lineReply(env,ev.replyToken,await priceCard(env,p.get("c"),p.get("p")));
    if(a==="promo") return lineReply(env,ev.replyToken,await promoCard(env));
    if(a==="info") return lineReply(env,ev.replyToken,infoCard());
    if(a==="menu") return lineReply(env,ev.replyToken,menuCard());
    if(a==="book"&&d&&t) return lineReply(env,ev.replyToken,await bookFromLine(env,d,t,p.get("i"),userId));
    return lineReply(env,ev.replyToken,menuCard());
  }
  if(ev.type==="message" && ev.message.type==="text"){
    const s=String(ev.message.text||"").trim();
    if(/取消|改期|更改|不要了/.test(s)) return lineReply(env,ev.replyToken,[{type:"text",text:"改期或取消請直接在這裡告訴我們原本的日期時間，Uc 會親自幫妳處理，不用重新預約。"},menuCard()]);
    if(/預約|線上預約|訂位/.test(s)){
      if(!(await isAccepting(env))) return lineReply(env,ev.replyToken,pausedCard());
      let pickedId=null;
      try{ const {results}=await env.DB.prepare("SELECT id,code,name FROM items WHERE active=1 ORDER BY sort").all();
        const hit=results.filter(it=>s.includes(it.name)).sort((a,b)=>b.name.length-a.name.length)[0];
        if(hit) pickedId=hit.id; }catch(e){}
      return lineReply(env,ev.replyToken,await dateCard(env,pickedId));
    }
    if(/價目|價格|菜單|多少錢/.test(s)) return lineReply(env,ev.replyToken,await priceCard(env));
    if(/活動|優惠|折扣/.test(s)) return lineReply(env,ev.replyToken,await promoCard(env));
    if(/資訊|地址|電話|營業|在哪/.test(s)) return lineReply(env,ev.replyToken,infoCard());
    return lineReply(env,ev.replyToken,menuCard());
  }
}
export const _lineTest = { dateCard, slotsCard, catCard, pickCard, itemsCard, confirmCard, bookFromLine, priceCard, promoCard, infoCard, menuCard, pausedCard, bookingResultCard, bookingResultText, googleCalendarUrl, icsUrl, buildIcs, calendarButtons, fullDateLabel, linePush, notifyOrderConfirmed, lineUserIdFromNote, isAccepting, verifyLineSignature, handleLineEvent, getLineAccessToken, lineReply, richMenuPayload, createRichMenu,
  _resetTokenCache(){ _lineTokenCache=null; _lineTokenPromise=null; } };

const uid = () => "x" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clean = (v, n = 200) => String(v ?? "").trim().slice(0, n);

export async function onRequest({ request, env, params }) {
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
      if (b.note) noteParts.push(clean(b.note, 300));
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
    if (route === "admin/rich-menu" && method === "GET") {
        try { return json({ ok: true, ...(await createRichMenu(env, new URL(request.url).origin)) }); }
        catch (e) { return json({ error: String(e && e.message || e) }, 502); }
      }
    if (route.startsWith("admin/")) {
      if (!(await checkAuth(request, env))) return json({ error: "未登入" }, 401);
      if (route === "admin/rich-menu" && method === "POST") {
        try { return json({ ok: true, ...(await createRichMenu(env, new URL(request.url).origin)) }); }
        catch (e) { return json({ error: String(e && e.message || e) }, 502); }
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
          const cleanNote=note.replace(/來源：[^；]+；?/g,"").replace(/LINE userId：[^；]*/g,"").replace(/電話：[^；]+；?/g,"").replace(/^[；\s]+/,"").replace(/；$/,"").trim();
          const {items_json,...rest}=o;
          return {...rest,note:cleanNote,source,category:cats.join("、")||"未分類",item_detail:detail.map(d=>({code:d.code||"",name:d.name||"",price:d.price??null,cat:(itemById.get(d.id)||{}).cat||""}))};
        });
        return json({ items, customers, orders, accepting: await isAccepting(env), booking: await bookingConfig(env), promos: await listPromos(env) });
      }
      if (route === "admin/settings" && method === "GET") return json({accepting:await isAccepting(env),booking:await bookingConfig(env)});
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
        return json({ok:true,accepting:await isAccepting(env),booking:await bookingConfig(env)});
      }
      if (route === "admin/orders" && (method === "POST" || method === "PUT")) {
        const b=await request.json();const id=clean(b.id,40)||uid();
        const date=clean(b.slot_date||b.date,10),time=clean(b.slot_time||b.time,5),status=clean(b.status,10)||"待確認";
        if(!clean(b.customer,50)||!clean(b.item,300))return json({error:"客人與項目必填"},400);
        if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^\d{2}:\d{2}$/.test(time))return json({error:"日期時間不正確"},400);
        if(!["待確認","已預約","已完成","取消"].includes(status))return json({error:"狀態不正確"},400);
        if(["待確認","已預約"].includes(status)){const taken=await env.DB.prepare("SELECT id FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約') AND id<>?").bind(date,time,id).first();if(taken)return json({error:"slot_taken",message:"同時段已有預約"},409);}
        const prev=await env.DB.prepare("SELECT status,note FROM orders WHERE id=?").bind(id).first();
        let note=clean(b.note,500);
        const prevUid=lineUserIdFromNote(prev&&prev.note);
        if(prevUid&&!lineUserIdFromNote(note)) note=(note?note+"；":"")+"來源：官方 LINE 原生卡片；LINE userId："+prevUid;
        await env.DB.prepare("INSERT INTO orders (id,customer,item,amount,when_at,slot_date,slot_time,status,note,phone,items_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET customer=excluded.customer,item=excluded.item,amount=excluded.amount,when_at=excluded.when_at,slot_date=excluded.slot_date,slot_time=excluded.slot_time,status=excluded.status,note=excluded.note,phone=excluded.phone")
        .bind(id,clean(b.customer,50),clean(b.item,300),Number(b.amount)||0,date+"T"+time,date,time,status,note,clean(b.phone,30),"[]",new Date().toISOString()).run();
        const notified=status==="已預約"&&(!prev||prev.status!=="已預約")
          ?await notifyOrderConfirmed(env,{id,item:clean(b.item,300),amount:Number(b.amount)||0,slot_date:date,slot_time:time,note}):false;
        return json({ok:true,id,notified});
      }
      if (route.startsWith("admin/orders/") && method === "DELETE") {
        await env.DB.prepare("DELETE FROM orders WHERE id=?").bind(clean(route.slice(13),40)).run();return json({ok:true});
      }
      if (route === "admin/promos" && (method === "POST" || method === "PUT")) {
        await ensureTables(env);const b=await request.json();const id=clean(b.id,40)||uid();
        if(!clean(b.title,80))return json({error:"活動標題必填"},400);
        await env.DB.prepare("INSERT INTO promos (id,title,big,content,start_date,end_date,image_text,active,sort) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,big=excluded.big,content=excluded.content,start_date=excluded.start_date,end_date=excluded.end_date,image_text=excluded.image_text,active=excluded.active,sort=excluded.sort")
        .bind(id,clean(b.title,80),clean(b.big,40),clean(b.content,500),clean(b.start_date,10),clean(b.end_date,10),clean(b.image_text,120),b.active===false||b.active===0?0:1,b.sort===undefined||b.sort===""?99:Number(b.sort)).run();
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
        const cur=await env.DB.prepare("SELECT id,item,amount,slot_date,slot_time,status,note FROM orders WHERE id=?").bind(oid).first();
        if(!cur) return json({error:"訂單不存在"},404);
        if(["待確認","已預約"].includes(st)){
          const taken=await env.DB.prepare("SELECT id FROM orders WHERE slot_date=? AND slot_time=? AND status IN ('待確認','已預約') AND id<>?").bind(cur.slot_date,cur.slot_time,oid).first();
          if(taken)return json({error:"slot_taken",message:"同時段已有其他預約，不能改回此狀態"},409);
        }
        await env.DB.prepare("UPDATE orders SET status=? WHERE id=?").bind(st,oid).run();
        const notified=st==="已預約"&&cur.status!=="已預約"?await notifyOrderConfirmed(env,cur):false;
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
