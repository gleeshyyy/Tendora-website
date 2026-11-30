const SESSION_SECONDS = 5 * 60;
const PBKDF2_ITERATIONS = 100000;
const json = (data, status=200, headers={}) => new Response(JSON.stringify(data), {status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store",...headers}});
const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g,"-").replace(/\//g,"_").replace(/=+$/,"");
const randomToken = (n=32) => { const b=new Uint8Array(n); crypto.getRandomValues(b); return b64url(b); };
const digest = async value => b64url(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)));
const passwordHash = async (password,salt,iterations=PBKDF2_ITERATIONS) => {
 const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(password),"PBKDF2",false,["deriveBits"]);
 const bits=await crypto.subtle.deriveBits({name:"PBKDF2",salt:new TextEncoder().encode(salt),iterations,hash:"SHA-256"},key,256);
 return b64url(bits);
};
const cookieToken = request => (request.headers.get("Cookie")||"").split(";").map(x=>x.trim()).find(x=>x.startsWith("tendora_admin="))?.slice("tendora_admin=".length)||"";
const cookie = (token,maxAge=SESSION_SECONDS) => `tendora_admin=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
const sameOrigin = request => { const origin=request.headers.get("Origin"); return !origin || origin===new URL(request.url).origin; };
async function currentAdmin(request,env) {
 const token=cookieToken(request); if(!token) return null;
 const tokenHash=await digest(token);
 return await env.DB.prepare("SELECT a.id,a.email,a.display_name,a.role,a.status,a.password_reset_required FROM admin_sessions s JOIN admins a ON a.id=s.admin_id WHERE s.token_hash=? AND s.expires_at>? AND a.status='active'").bind(tokenHash,new Date().toISOString()).first();
}
async function audit(env,adminId,action,type=null,id=null,details={}) {
 await env.DB.prepare("INSERT INTO admin_audit_logs(id,admin_id,action,entity_type,entity_id,details_json) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),adminId,action,type,id,JSON.stringify(details)).run();
}

function decodeEntities(value) {
 return String(value||"").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1").replace(/<[^>]*>/g," ").replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&lt;/gi,"<").replace(/&gt;/gi,">").replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/\s+/g," ").trim();
}
function safePublicUrl(value) {
 try {
  const u=new URL(value);
  if(u.protocol!=="https:" || u.username || u.password || (u.port && u.port!=="443")) return null;
  const h=u.hostname.toLowerCase();
  if(h.startsWith("[") || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(h) || h==="localhost" || h.endsWith(".localhost") || h.endsWith(".internal") || h.endsWith(".local") || h==="metadata.google.internal") return null;
  return u;
 } catch { return null; }
}
function validApplicationTarget(value,request) {
 const target=String(value||"").trim();
 const email=/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target);
 return email || validJobLink(target,request);
}
function validJobLink(value,request) {
 const u=safePublicUrl(value);
 if(!u) return false;
 const siteHost=new URL(request.url).hostname.toLowerCase(), host=u.hostname.toLowerCase();
 if(host===siteHost || host.endsWith("."+siteHost)) return false;
 if(host==="youtube.com" || host.endsWith(".youtube.com") || host==="youtu.be") return false;
 return true;
}
async function boundedText(response,maxBytes=1000000) {
 const declared=Number(response.headers.get("content-length")||0);
 if(declared>maxBytes) throw new Error("Source page is larger than the 1 MB safety limit.");
 if(!response.body) return "";
 const reader=response.body.getReader(), chunks=[]; let size=0;
 try {
  while(true) {
   const {done,value}=await reader.read(); if(done) break;
   size+=value.byteLength; if(size>maxBytes){await reader.cancel();throw new Error("Source page exceeded the 1 MB safety limit.");}
   chunks.push(value);
  }
 } finally { try{reader.releaseLock()}catch{} }
 const all=new Uint8Array(size);let offset=0;for(const chunk of chunks){all.set(chunk,offset);offset+=chunk.byteLength;}
 return new TextDecoder("utf-8",{fatal:false}).decode(all);
}
function extractRssEntries(xml,baseUrl) {
 const blocks=[...xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)].slice(0,30), out=[];
 for(const match of blocks) {
  const block=match[2];
  const titleMatch=block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const linkMatch=block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i);
  const atomLink=block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?\s*>/i);
  const rawLink=(linkMatch?decodeEntities(linkMatch[1]):atomLink?.[1]||"").trim();
  if(!rawLink) continue;
  let url;try{url=safePublicUrl(new URL(rawLink,baseUrl).href)}catch{continue}
  const title=decodeEntities(titleMatch?.[1]||"");
  const desc=decodeEntities((block.match(/<(?:description|summary|content:encoded)\b[^>]*>([\s\S]*?)<\/(?:description|summary|content:encoded)>/i)||[])[1]||"");
  const date=decodeEntities((block.match(/<(?:pubDate|published|updated)\b[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated)>/i)||[])[1]||"");
  if(title.length>=4 && url) out.push({title:title.slice(0,240),url:url.href,description:desc.slice(0,1200),date});
 }
 return out;
}
function isExcludedJobLink(url,title) {
 const p=url.pathname.toLowerCase(), t=String(title||"").toLowerCase();
 return /\/(?:login|log-in|register|signup|sign-up|forgot|reset-password|lost-password|my-account|wp-admin|wp-login|support|help|account|profile|about|contact|terms|privacy|blog|news|search|category|tag|feed|feeds|page)(?:\/|$)/.test(p)
  || /\b(forgot password|reset password|sign in|log in|support system|all feeds|newsletter|privacy policy|terms of use)\b/.test(t);
}
function extractJsonLdJobs(html,baseUrl) {
 const out=[];
 const scripts=[...html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].slice(0,20);
 const visit=value=>{
  if(!value||typeof value!=="object") return;
  if(Array.isArray(value)){for(const item of value)visit(item);return;}
  const type=value["@type"];
  if(type==="JobPosting" || (Array.isArray(type)&&type.includes("JobPosting"))) {
   const title=decodeEntities(value.title||"").slice(0,240);
   const org=value.hiringOrganization;
   const employer=decodeEntities(typeof org==="string"?org:org?.name||"").slice(0,180);
   let target=baseUrl;
   try{target=new URL(value.url||value.sameAs||baseUrl,baseUrl).href}catch{}
   const safe=safePublicUrl(target);
   const description=decodeEntities(value.description||"").slice(0,1200);
   const deadline=String(value.validThrough||"").slice(0,40);
   if(title.length>=5 && safe && !isExcludedJobLink(safe,title)) out.push({title,url:safe.href,employer:employer||null,description,deadline});
  }
  for(const [key,val] of Object.entries(value)) if(key==="@graph" || (val&&typeof val==="object")) visit(val);
 };
 for(const match of scripts) {
  try{visit(JSON.parse(match[1].trim()))}catch{}
 }
 return out;
}
function extractPageLinks(html,baseUrl) {
 const base=new URL(baseUrl), out=[], seen=new Set();
 const host=base.hostname.toLowerCase();
 const re=/<a\b([^>]*?)href\s*=\s*(["'])(.*?)\2([^>]*)>([\s\S]*?)<\/a>/gi;
 for(const m of html.matchAll(re)) {
  const raw=m[3].trim();
  let url;try{url=new URL(raw,base)}catch{continue}
  if(url.protocol!=="https:" || url.hostname!==base.hostname || url.href===base.href || seen.has(url.href)) continue;
  let title=decodeEntities(m[5]).replace(/\s+/g," ").trim();
  const path=url.pathname.toLowerCase();
  if(isExcludedJobLink(url,title)) continue;
  const jobPath=/\/(?:jobs?|careers?|vacanc(?:y|ies)|opportunities|recruitment|positions?|open-roles?|openings?)(?:\/|$)/i.test(path);
  const leaf=path.split("/").filter(Boolean).pop()||"";
  if(/^(?:jobs?|careers?|vacanc(?:y|ies)|opportunities|recruitment|positions?|open-roles?|openings?)$/i.test(leaf)) continue;
  const strongTitle=/\b(intern|internship|trainee|graduate|assistant|analyst|accountant|engineer|technician|officer|manager|director|coordinator|specialist|supervisor|consultant|teacher|driver|nurse|doctor|sales|cashier|developer|designer|pilot|captain|operator|foreman|advisor|adviser|head of|chief)\b/i.test(title);
  if(!jobPath && !strongTitle) continue;
  if(!title || /^(apply|apply now|view|view details|read more|learn more|more|details|open|click here)$/i.test(title)) {
   let slug="";try{slug=decodeURIComponent(path.split("/").filter(Boolean).pop()||"")}catch{}
   if(!slug || !/[a-z]/i.test(slug) || /^(jobs?|careers?|vacancies|opportunities|recruitment|positions?|open-roles?|openings?)$/i.test(slug)) continue;
   title=slug.replace(/[-_]+/g," ").replace(/\s+/g," ").trim().split(" ").map(w=>/^[A-Z0-9]{2,}$/.test(w)?w:w.charAt(0).toUpperCase()+w.slice(1).toLowerCase()).join(" ");
  }
  title=title.replace(/\s+/g," ").trim();
  if(title.length<5 || title.length>240 || isExcludedJobLink(url,title)) continue;
  if(!jobPath && !strongTitle) continue;
  seen.add(url.href);
  out.push({title:title.slice(0,240),url:url.href,employer:null,description:"",date:""});
  if(out.length>=40) break;
 }
 return out;
}
async function discoverFromSource(source) {
 const target=safePublicUrl(source.careers_url);
 if(!target) throw new Error("Source URL is not a permitted public HTTPS address.");
 const response=await fetch(target.href,{method:"GET",redirect:"manual",signal:AbortSignal.timeout(12000),headers:{"User-Agent":"TendoraJobDiscovery/1.1 (+https://tendora.gleesh.workers.dev)","Accept":source.monitoring_method==="rss"?"application/rss+xml, application/atom+xml, application/xml, text/xml":"text/html,application/xhtml+xml"}});
 if(response.status>=300 && response.status<400) throw new Error("Redirected source pages are not followed; update the saved URL to the final HTTPS address.");
 if(!response.ok) throw new Error("Source returned HTTP "+response.status+".");
 const type=(response.headers.get("content-type")||"").toLowerCase(), body=await boundedText(response);
 let entries;
 if(source.monitoring_method==="rss" || /xml|rss|atom/.test(type)) entries=extractRssEntries(body,target.href);
 else entries=[...extractJsonLdJobs(body,target.href),...extractPageLinks(body,target.href)];
 const unique=new Map();
 for(const entry of entries) {
  const key=entry.url.split("#")[0].replace(/\/$/,"");
  if(!unique.has(key)) unique.set(key,entry);
 }
 const result=[...unique.values()].slice(0,40);
 if(!result.length && /enable javascript to run this app|javascript is required|please enable javascript/i.test(body))
  throw new Error("This careers page requires JavaScript. Use manual review or connect an approved public feed/API.");
 return result;
}

async function proxyBackgroundModel(request,url) {
 const modelPath=url.pathname.slice("/hf-models/".length);
 if(!/^(?:d30social\/ormbg-ortweb\/resolve\/main\/(?:config\.json|preprocessor_config\.json|onnx\/model_fp16\.onnx)|Orangebot\/ormbg-ONNX\/resolve\/main\/(?:config\.json|preprocessor_config\.json|onnx\/model_(?:uint8|fp16)\.onnx))$/.test(modelPath)) return new Response("Not found.",{status:404});
 if(!["GET","HEAD"].includes(request.method)) return new Response("Method not allowed.",{status:405,headers:{Allow:"GET, HEAD"}});
 const upstreamUrl=new URL("https://huggingface.co/"+modelPath+url.search);
 const headers=new Headers();
 for(const name of ["range","if-range","if-none-match","if-modified-since"]) { const value=request.headers.get(name);if(value)headers.set(name,value); }
 const upstream=await fetch(upstreamUrl.href,{method:request.method,headers,redirect:"follow"});
 const responseHeaders=new Headers(upstream.headers);
 responseHeaders.set("cache-control","public, max-age=86400");
 responseHeaders.delete("set-cookie");
 return new Response(upstream.body,{status:upstream.status,statusText:upstream.statusText,headers:responseHeaders});
}

let adminNotificationsSchemaPromise=null;
async function ensureAdminNotifications(env){
 if(!adminNotificationsSchemaPromise){adminNotificationsSchemaPromise=(async()=>{
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_notifications (id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, title TEXT NOT NULL, created_at TEXT NOT NULL, read_at TEXT)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_admin_notifications_created ON admin_notifications(created_at DESC)").run();
 })().catch(error=>{adminNotificationsSchemaPromise=null;throw error});}
 return adminNotificationsSchemaPromise;
}
function jobDeadlineTimestamp(value){
 if(!value)return NaN;
 const raw=String(value).trim();
 if(/^\d{4}-\d{2}-\d{2}$/.test(raw))return Date.parse(raw+"T00:00:00+02:00");
 if(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(raw))return Date.parse(raw.replace(" ","T")+(raw.length===16?":00":"")+"+02:00");
 return Date.parse(raw);
}
async function expireDueJobs(env,now=new Date().toISOString()){
 await ensureAdminNotifications(env);
 const rows=await env.DB.prepare("SELECT id,title,deadline FROM jobs WHERE status='published' AND deadline IS NOT NULL AND deadline<>'' ORDER BY deadline ASC LIMIT 500").all();
 const due=(rows.results||[]).filter(job=>{const ts=jobDeadlineTimestamp(job.deadline);return Number.isFinite(ts)&&ts<=Date.parse(now)}).slice(0,40);
 if(!due.length)return 0;
 const statements=[];
 for(const job of due){
  statements.push(env.DB.prepare("UPDATE jobs SET status='expired',updated_at=? WHERE id=? AND status='published'").bind(now,job.id));
  statements.push(env.DB.prepare("INSERT OR IGNORE INTO admin_notifications(id,job_id,title,created_at) SELECT ?,id,title,? FROM jobs WHERE id=? AND status='expired' AND updated_at=?").bind(crypto.randomUUID(),now,job.id,now));
 }
 await env.DB.batch(statements);
 return due.length;
}

let adminLoginNotificationsSchemaPromise=null;
async function ensureAdminLoginNotifications(env){
 if(!adminLoginNotificationsSchemaPromise){adminLoginNotificationsSchemaPromise=(async()=>{
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_login_notifications (id TEXT PRIMARY KEY, admin_id TEXT NOT NULL, display_name TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL)").run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_admin_login_notifications_created ON admin_login_notifications(created_at DESC)").run();
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS admin_notification_reads (notification_id TEXT NOT NULL, admin_id TEXT NOT NULL, read_at TEXT NOT NULL, PRIMARY KEY(notification_id,admin_id))").run();
 })().catch(error=>{adminLoginNotificationsSchemaPromise=null;throw error});}
 return adminLoginNotificationsSchemaPromise;
}

async function api(request,env) {
 const url=new URL(request.url), path=url.pathname, method=request.method;
 if(path==="/api/jobs" && method==="GET") {
  await expireDueJobs(env);
  const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kigali",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  const rows=await env.DB.prepare("SELECT id,slug,title,employer,category,employment_type,location,salary_text,description,qualifications,experience,source_url,application_url,deadline,date_verified,published_at FROM jobs WHERE status='published' AND (deadline IS NULL OR deadline='' OR deadline>=?) ORDER BY published_at DESC,created_at DESC").bind(today).all();
  return json({jobs:rows.results||[],count:(rows.results||[]).length,checkedAt:today},200,{"cache-control":"public, max-age=60, s-maxage=60"});
 }
 if(path==="/api/analytics/click" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  const body=await request.json().catch(()=>null), jobId=String(body?.jobId||"").trim();
  if(!/^[a-f0-9-]{36}$/i.test(jobId)) return json({error:"Invalid vacancy reference."},400);
  const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kigali",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  const job=await env.DB.prepare("SELECT id FROM jobs WHERE id=? AND status='published' AND (deadline IS NULL OR deadline='' OR deadline>=?)").bind(jobId,today).first();
  if(!job) return json({error:"Vacancy is not currently available."},404);
  await env.DB.prepare("INSERT INTO analytics_events(id,event_type,job_id) VALUES(?,'application_click',?)").bind(crypto.randomUUID(),jobId).run();
  return json({ok:true},202);
 }

 if(path==="/api/analytics/track" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  const body=await request.json().catch(()=>null),visitorId=String(body?.visitorId||"").trim(),eventType=String(body?.eventType||""),pagePath=String(body?.pagePath||"").split("?")[0].slice(0,140);
  if(!/^[a-f0-9-]{36}$/i.test(visitorId)||!/^\/[a-z0-9/_-]{0,139}$/i.test(pagePath)||pagePath.includes("..")) return json({error:"Invalid analytics event."},400);
  const toolMap={"/cv-builder.html":"cv-builder","/cover-letter-builder.html":"cover-letter-builder","/merge-pdf.html":"merge-pdf","/split-pdf.html":"split-pdf","/pdf-to-word.html":"pdf-to-word","/pdf-to-images.html":"pdf-to-images","/compress-pdf.html":"compress-pdf","/add-page-numbers.html":"add-page-numbers","/word-to-pdf.html":"word-to-pdf","/excel-to-pdf.html":"word-to-pdf","/text-to-pdf.html":"text-to-pdf","/image-to-pdf.html":"image-to-pdf","/image-converter.html":"image-converter","/image-compressor.html":"image-compressor","/qr-code-generator.html":"qr-code-generator","/png-to-jpg.html":"png-to-jpg"};
  const toolKey=toolMap[pagePath]||null;
  if(!["page_view","tool_use","heartbeat"].includes(eventType)||(eventType==="tool_use"&&!toolKey)) return json({error:"Unsupported analytics event."},400);
  const visitorHash=await digest(visitorId),now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO website_analytics_presence(visitor_hash,current_path,last_seen_at) VALUES(?,?,?) ON CONFLICT(visitor_hash) DO UPDATE SET current_path=excluded.current_path,last_seen_at=excluded.last_seen_at").bind(visitorHash,pagePath,now).run();
  if(eventType==="page_view"||eventType==="tool_use"){
   await env.DB.prepare("INSERT INTO website_analytics_events(id,event_type,visitor_hash,page_path,tool_key) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),eventType,visitorHash,pagePath,toolKey).run();
   if(eventType==="page_view") await env.DB.prepare("DELETE FROM website_analytics_presence WHERE last_seen_at < ?").bind(new Date(Date.now()-86400000).toISOString()).run();
  }
  return json({ok:true},202);
 }
 if(path==="/api/admin/status" && method==="GET") {
  const row=await env.DB.prepare("SELECT COUNT(*) AS count FROM admins").first();
  return json({setupRequired:Number(row.count)===0});
 }
 if(path==="/api/admin/setup" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(!env.ADMIN_SETUP_TOKEN) return json({error:"Initial setup is not enabled."},503);
  const count=await env.DB.prepare("SELECT COUNT(*) AS count FROM admins").first();
  if(Number(count.count)>0) return json({error:"Initial setup has already been completed."},409);
  const body=await request.json().catch(()=>null);
  if(!body || typeof body.setupToken!=="string" || body.setupToken!==env.ADMIN_SETUP_TOKEN) return json({error:"Invalid setup code."},403);
  const email=String(body.email||"").trim().toLowerCase(), name=String(body.name||"").trim(), password=String(body.password||"");
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || name.length<2 || password.length<8) return json({error:"Enter a valid email, name and password of at least 8 characters."},400);
  const salt=randomToken(16), hash=await passwordHash(password,salt);
  const id=crypto.randomUUID();
  await env.DB.prepare("INSERT INTO admins(id,email,display_name,password_hash,password_salt,password_iterations,role,status) VALUES(?,?,?,?,?,?, 'owner','active')").bind(id,email,name,hash,salt,PBKDF2_ITERATIONS).run();
  await audit(env,id,"owner_account_created","admin",id,{email});
  return createSession(id,request,env);
 }
 if(path==="/api/admin/login" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  const ip=request.headers.get("CF-Connecting-IP")||"unknown";
  const ipHash=await digest(ip);
  const attempt=await env.DB.prepare("SELECT attempt_count,window_started_at FROM admin_login_attempts WHERE ip_hash=?").bind(ipHash).first();
  const now=Date.now(), windowStart=attempt?Date.parse(attempt.window_started_at):0;
  if(attempt && now-windowStart<15*60*1000 && Number(attempt.attempt_count)>=8) return json({error:"Too many sign-in attempts. Try again in 15 minutes."},429);
  const body=await request.json().catch(()=>null);
  const email=String(body?.email||"").trim().toLowerCase(), password=String(body?.password||"");
   if(password.length<8) return json({error:"Password must be at least 8 characters."},400);
  const admin=await env.DB.prepare("SELECT * FROM admins WHERE email=? AND status='active'").bind(email).first();
  const candidate=admin?await passwordHash(password,admin.password_salt,admin.password_iterations):"";
  if(!admin || candidate!==admin.password_hash) {
   if(!attempt || now-windowStart>=15*60*1000) await env.DB.prepare("INSERT INTO admin_login_attempts(ip_hash,attempt_count,window_started_at,last_attempt_at) VALUES(?,1,?,?) ON CONFLICT(ip_hash) DO UPDATE SET attempt_count=1,window_started_at=excluded.window_started_at,last_attempt_at=excluded.last_attempt_at").bind(ipHash,new Date().toISOString(),new Date().toISOString()).run();
   else await env.DB.prepare("UPDATE admin_login_attempts SET attempt_count=attempt_count+1,last_attempt_at=? WHERE ip_hash=?").bind(new Date().toISOString(),ipHash).run();
   return json({error:"Email or password is incorrect."},401);
  }
  await env.DB.prepare("DELETE FROM admin_login_attempts WHERE ip_hash=?").bind(ipHash).run();
  return createSession(admin.id,request,env);
 }
 if(path==="/api/admin/logout" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  const sessionAdmin=await currentAdmin(request,env);
  const token=cookieToken(request);
  if(token) await env.DB.prepare("DELETE FROM admin_sessions WHERE token_hash=?").bind(await digest(token)).run();
  if(sessionAdmin) await audit(env,sessionAdmin.id,"user_logged_out","admin",sessionAdmin.id,{display_name:sessionAdmin.display_name,role:sessionAdmin.role});
  return json({ok:true},200, { "set-cookie":cookie("",0) });
 }
 if(path==="/api/tools" && method==="GET") {
  const rows=await env.DB.prepare("SELECT tool_key,display_name,description,category,featured FROM tool_settings WHERE enabled=1 AND tool_key!='background-remover' AND tool_key!='rotate-pdf' ORDER BY category,display_name").all();
  return json({tools:rows.results||[]},200,{"cache-control":"no-store, no-cache, must-revalidate"});
 }

 // Public contact chat: conversation tokens are random, stored only as hashes in D1.
 if(path==="/api/chat/conversations" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  const b=await request.json().catch(()=>null), name=String(b?.name||"").trim().replace(/\\s+/g," ").slice(0,80);
  if(name.length<2) return json({error:"Please enter your name (at least 2 characters)."},400);
  const token=randomToken(32), id=crypto.randomUUID(), now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO chat_conversations(id,visitor_token_hash,visitor_name,last_message_at) VALUES(?,?,?,?)").bind(id,await digest(token),name,now).run();
  return json({conversationId:id,token,name},201);
 }
 const publicChatMatch=path.match(/^\/api\/chat\/(conversations|messages)$/);
 if(publicChatMatch && method==="GET") {
  const id=String(url.searchParams.get("conversationId")||""), token=String(url.searchParams.get("token")||"");
  if(!/^[a-f0-9-]{36}$/i.test(id)||token.length<32) return json({error:"Conversation not found."},404);
  const conversation=await env.DB.prepare("SELECT id,visitor_name,visitor_token_hash FROM chat_conversations WHERE id=?").bind(id).first();
  if(!conversation || conversation.visitor_token_hash!==await digest(token)) return json({error:"Conversation not found."},404);
  await env.DB.prepare("UPDATE chat_conversations SET visitor_unread=0 WHERE id=?").bind(id).run();
  const rows=await env.DB.prepare("SELECT id,sender,body,attachment_type,attachment_name,attachment_size,attachment_expires_at,created_at FROM chat_messages WHERE conversation_id=? ORDER BY created_at ASC LIMIT 300").bind(id).all();
  const messages=(rows.results||[]).map(m=>({...m,imageUrl:m.attachment_type && m.attachment_expires_at && Date.parse(m.attachment_expires_at)>Date.now()?"/api/chat/image/"+m.id+"?conversationId="+encodeURIComponent(id)+"&token="+encodeURIComponent(token):null,imageExpired:!!m.attachment_type&&(!m.attachment_expires_at||Date.parse(m.attachment_expires_at)<=Date.now())}));
  return json({conversation:{id,name:conversation.visitor_name},messages});
 }
 if(path==="/api/chat/messages" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(!env.CHAT_UPLOADS) return json({error:"Chat image storage is not configured."},503);
  const contentType=request.headers.get("content-type")||"";
  let body="",id="",token="",file=null;
  if(contentType.includes("multipart/form-data")) {
   const form=await request.formData();id=String(form.get("conversationId")||"");token=String(form.get("token")||"");body=String(form.get("body")||"").trim();file=form.get("image");
  } else {
   const b=await request.json().catch(()=>null);id=String(b?.conversationId||"");token=String(b?.token||"");body=String(b?.body||"").trim();
  }
  if(!/^[a-f0-9-]{36}$/i.test(id)||token.length<32||(!body&&!file)||body.length>3000) return json({error:"Enter a message or choose an image. Messages must be under 3,000 characters."},400);
  const conversation=await env.DB.prepare("SELECT id,visitor_token_hash FROM chat_conversations WHERE id=?").bind(id).first();
  if(!conversation||conversation.visitor_token_hash!==await digest(token)) return json({error:"Conversation not found."},404);
  const recent=await env.DB.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id=? AND sender='visitor' AND datetime(created_at)>datetime('now','-1 minute')").bind(id).first();
  if(Number(recent?.n||0)>=12) return json({error:"Please wait a moment before sending more messages."},429);
  let key=null,type=null,name=null,size=null,expires=null;
  if(file && typeof file.arrayBuffer==="function" && file.size>0) {
   type=String(file.type||"").toLowerCase();
   if(!["image/jpeg","image/png","image/webp"].includes(type)) return json({error:"Use a JPG, PNG or WebP image."},400);
   if(file.size>5*1024*1024) return json({error:"Images must be 5 MB or smaller."},413);
   key="chat/"+id+"/"+crypto.randomUUID();
   expires=new Date(Date.now()+72*60*60*1000).toISOString();
   await env.CHAT_UPLOADS.put(key,file.stream(),{httpMetadata:{contentType:type,cacheControl:"private, no-store"},customMetadata:{conversationId:id,expiresAt:expires}});
   name=String(file.name||"image").replace(/[\/\\x00-\\x1f]/g,"_").slice(0,120);
   size=file.size;
  }
  const messageId=crypto.randomUUID(),now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO chat_messages(id,conversation_id,sender,body,attachment_key,attachment_type,attachment_name,attachment_size,attachment_expires_at,created_at) VALUES(?,?,'visitor',?,?,?,?,?,?,?)").bind(messageId,id,body,key,type,name,size,expires,now).run();
  await env.DB.prepare("UPDATE chat_conversations SET visitor_unread=0,admin_unread=admin_unread+1,last_message_at=? WHERE id=?").bind(now,id).run();
  return json({ok:true,messageId},201);
 }
 const visitorImageMatch=path.match(/^\/api\/chat\/image\/([a-f0-9-]+)$/i);
 if(visitorImageMatch && method==="GET") {
  const messageId=visitorImageMatch[1],id=String(url.searchParams.get("conversationId")||""),token=String(url.searchParams.get("token")||"");
  const row=await env.DB.prepare("SELECT m.attachment_key,m.attachment_type,m.attachment_expires_at,c.visitor_token_hash FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id WHERE m.id=? AND m.conversation_id=? AND m.sender='visitor'").bind(messageId,id).first();
  if(!row||row.visitor_token_hash!==await digest(token)) return json({error:"Image not found."},404);
  if(!row.attachment_key||!row.attachment_expires_at||Date.parse(row.attachment_expires_at)<=Date.now()) {if(row.attachment_key)await env.CHAT_UPLOADS.delete(row.attachment_key);return json({error:"This image has expired."},410);}
  const object=await env.CHAT_UPLOADS.get(row.attachment_key);if(!object)return json({error:"This image is no longer available."},410);
  return new Response(object.body,{headers:{"content-type":row.attachment_type||"application/octet-stream","cache-control":"private, no-store","x-content-type-options":"nosniff"}});
 }

 const admin=await currentAdmin(request,env);
 if(!admin) return json({error:"Authentication required."},401);
 if(admin.password_reset_required && !(path==="/api/admin/me" && method==="GET") && !(path==="/api/admin/change-password" && method==="POST")) return json({error:"You must change your temporary password before continuing."},403);

 if(path==="/api/admin/notifications" && method==="GET") {
  await expireDueJobs(env);
  await ensureAdminNotifications(env);
  await ensureAdminLoginNotifications(env);
  const limit=15,offset=Math.max(0,Math.min(100000,Number.parseInt(url.searchParams.get("offset")||"0",10)||0));
  const unionSql="SELECT n.id,'expired_job' AS type,n.job_id,NULL AS actor_id,NULL AS actor_name,NULL AS actor_role,n.created_at,COALESCE((SELECT r.read_at FROM admin_notification_reads r WHERE r.notification_id=n.id AND r.admin_id=?),n.read_at) AS read_at,n.title AS job_title FROM admin_notifications n UNION ALL SELECT l.id,'login' AS type,NULL AS job_id,l.admin_id AS actor_id,l.display_name AS actor_name,l.role AS actor_role,l.created_at,r.read_at,NULL AS job_title FROM admin_login_notifications l LEFT JOIN admin_notification_reads r ON r.notification_id=l.id AND r.admin_id=? WHERE (? IN ('owner','admin') OR l.admin_id=?)";
  const rows=await env.DB.prepare("SELECT * FROM ("+unionSql+") ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?").bind(admin.id,admin.id,admin.role,admin.id,limit,offset).all();
  const counts=await env.DB.prepare("SELECT COUNT(*) AS total,SUM(CASE WHEN read_at IS NULL THEN 1 ELSE 0 END) AS unread FROM ("+unionSql+")").bind(admin.id,admin.id,admin.role,admin.id).first();
  const notifications=(rows.results||[]).map(n=>n.type==="login"?{...n,title:n.actor_id===admin.id?"You ("+(n.actor_role==="reviewer"?"Viewer":n.actor_role.charAt(0).toUpperCase()+n.actor_role.slice(1))+") have logged in successfully.":n.actor_name+" ("+(n.actor_role==="reviewer"?"Viewer":n.actor_role.charAt(0).toUpperCase()+n.actor_role.slice(1))+") has logged in successfully."}:{...n,title:n.job_title+" job has expired."});
  return json({notifications,totalCount:Number(counts?.total||0),unreadCount:Number(counts?.unread||0),offset,limit});
 }
 if(path==="/api/admin/notifications/read-all" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  await ensureAdminNotifications(env);
  await ensureAdminLoginNotifications(env);
  const now=new Date().toISOString();
  const expiryResult=await env.DB.prepare("INSERT OR IGNORE INTO admin_notification_reads(notification_id,admin_id,read_at) SELECT n.id,?,? FROM admin_notifications n WHERE COALESCE((SELECT r.read_at FROM admin_notification_reads r WHERE r.notification_id=n.id AND r.admin_id=?),n.read_at) IS NULL").bind(admin.id,now,admin.id).run();
  const loginResult=await env.DB.prepare("INSERT OR IGNORE INTO admin_notification_reads(notification_id,admin_id,read_at) SELECT l.id,?,? FROM admin_login_notifications l WHERE (? IN ('owner','admin') OR l.admin_id=?) AND NOT EXISTS(SELECT 1 FROM admin_notification_reads r WHERE r.notification_id=l.id AND r.admin_id=?)").bind(admin.id,now,admin.role,admin.id,admin.id).run();
  const marked=Number(expiryResult?.meta?.changes||0)+Number(loginResult?.meta?.changes||0);
  await audit(env,admin.id,"notifications_marked_viewed","notifications",null,{marked_count:marked});
  return json({ok:true,markedCount:marked});
 }
 const adminNotificationRead=path.match(/^\/api\/admin\/notifications\/([a-f0-9-]+)\/read$/i);
 if(adminNotificationRead && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  await ensureAdminNotifications(env);
  await ensureAdminLoginNotifications(env);
  const id=adminNotificationRead[1],now=new Date().toISOString();
  const login=await env.DB.prepare("SELECT id,admin_id FROM admin_login_notifications WHERE id=?").bind(id).first();
  let notificationType,readResult;
  if(login){
   if(!["owner","admin"].includes(admin.role)&&login.admin_id!==admin.id)return json({error:"Notification not found."},404);
   notificationType="login";
   readResult=await env.DB.prepare("INSERT OR IGNORE INTO admin_notification_reads(notification_id,admin_id,read_at) VALUES(?,?,?)").bind(id,admin.id,now).run();
  }else{
   const exists=await env.DB.prepare("SELECT id FROM admin_notifications WHERE id=?").bind(id).first();
   if(!exists)return json({error:"Notification not found."},404);
   notificationType="expired_job";
   readResult=await env.DB.prepare("INSERT OR IGNORE INTO admin_notification_reads(notification_id,admin_id,read_at) VALUES(?,?,?)").bind(id,admin.id,now).run();
  }
  if(Number(readResult?.meta?.changes||0)>0)await audit(env,admin.id,"notification_marked_read","notification",id,{type:notificationType});
  return json({ok:true});
 }
 if(path==="/api/admin/messages" && method==="GET") {
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an Owner or Admin can access contact messages."},403);
  const rows=await env.DB.prepare("SELECT c.id,c.visitor_name,c.visitor_unread,c.admin_unread,c.last_message_at,c.created_at,(SELECT body FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_body,(SELECT attachment_type FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_attachment,(SELECT sender FROM chat_messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_sender FROM chat_conversations c ORDER BY c.last_message_at DESC LIMIT 300").all();
  return json({conversations:rows.results||[]});
 }
 const adminChatMatch=path.match(/^\/api\/admin\/messages\/([a-f0-9-]+)(?:\/(reply))?$/i);
 if(adminChatMatch) {
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an Owner or Admin can access contact messages."},403);
  const id=adminChatMatch[1],action=adminChatMatch[2]||null;
  const conversation=await env.DB.prepare("SELECT id,visitor_name FROM chat_conversations WHERE id=?").bind(id).first();
  if(!conversation)return json({error:"Conversation not found."},404);
  if(method==="GET"&&!action) {
   const unread=await env.DB.prepare("SELECT admin_unread FROM chat_conversations WHERE id=?").bind(id).first();
   if(Number(unread?.admin_unread||0)>0){
    await env.DB.prepare("UPDATE chat_conversations SET admin_unread=0 WHERE id=?").bind(id).run();
    await audit(env,admin.id,"contact_conversation_viewed","chat_conversation",id,{visitor_name:conversation.visitor_name,unread_messages:Number(unread.admin_unread)});
   }
   const rows=await env.DB.prepare("SELECT id,sender,body,attachment_type,attachment_name,attachment_size,attachment_expires_at,created_at FROM chat_messages WHERE conversation_id=? ORDER BY created_at ASC LIMIT 300").bind(id).all();
   const messages=(rows.results||[]).map(m=>({...m,imageUrl:m.attachment_type&&m.attachment_expires_at&&Date.parse(m.attachment_expires_at)>Date.now()?"/api/admin/messages/"+id+"/image/"+m.id:null,imageExpired:!!m.attachment_type&&(!m.attachment_expires_at||Date.parse(m.attachment_expires_at)<=Date.now())}));
   return json({conversation,messages});
  }
  if(method==="POST"&&action==="reply") {
   if(!sameOrigin(request))return json({error:"Invalid request origin."},403);
   const b=await request.json().catch(()=>null),body=String(b?.body||"").trim();
   if(!body||body.length>3000)return json({error:"Enter a reply of up to 3,000 characters."},400);
   const recent=await env.DB.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE conversation_id=? AND sender='admin' AND datetime(created_at)>datetime('now','-1 minute')").bind(id).first();
   if(Number(recent?.n||0)>=30)return json({error:"Please wait before sending more replies."},429);
   const now=new Date().toISOString(),messageId=crypto.randomUUID();
   await env.DB.prepare("INSERT INTO chat_messages(id,conversation_id,sender,body,created_at) VALUES(?,?,'admin',?,?)").bind(messageId,id,body,now).run();
   await env.DB.prepare("UPDATE chat_conversations SET admin_unread=0,visitor_unread=visitor_unread+1,last_message_at=? WHERE id=?").bind(now,id).run();
   await audit(env,admin.id,"contact_message_replied","chat_conversation",id,{message_id:messageId});
   return json({ok:true,messageId},201);
  }
  if(method==="DELETE"&&!action) {
   if(!sameOrigin(request))return json({error:"Invalid request origin."},403);
   const files=await env.DB.prepare("SELECT attachment_key FROM chat_messages WHERE conversation_id=? AND attachment_key IS NOT NULL").bind(id).all();
   for(const f of files.results||[])await env.CHAT_UPLOADS.delete(f.attachment_key);
   await env.DB.prepare("DELETE FROM chat_conversations WHERE id=?").bind(id).run();
   await audit(env,admin.id,"contact_conversation_deleted","chat_conversation",id,{});
   return json({ok:true});
  }
 }
 const adminImageMatch=path.match(/^\/api\/admin\/messages\/([a-f0-9-]+)\/image\/([a-f0-9-]+)$/i);
 if(adminImageMatch && method==="GET") {
  if(!["owner","admin"].includes(admin.role))return json({error:"Not authorized."},403);
  const row=await env.DB.prepare("SELECT attachment_key,attachment_type,attachment_expires_at FROM chat_messages WHERE id=? AND conversation_id=? AND sender='visitor'").bind(adminImageMatch[2],adminImageMatch[1]).first();
  if(!row||!row.attachment_key)return json({error:"Image not found."},404);
  if(!row.attachment_expires_at||Date.parse(row.attachment_expires_at)<=Date.now()){await env.CHAT_UPLOADS.delete(row.attachment_key);return json({error:"This image has expired."},410);}
  const object=await env.CHAT_UPLOADS.get(row.attachment_key);if(!object)return json({error:"This image is no longer available."},410);
  return new Response(object.body,{headers:{"content-type":row.attachment_type||"application/octet-stream","cache-control":"private, no-store","x-content-type-options":"nosniff"}});
 }

 if(path==="/api/admin/session/heartbeat" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  const token=cookieToken(request);
  const expires=new Date(Date.now()+SESSION_SECONDS*1000).toISOString();
  await env.DB.prepare("UPDATE admin_sessions SET expires_at=? WHERE token_hash=?").bind(expires,await digest(token)).run();
  return json({ok:true},200,{"set-cookie":cookie(token)});
 }
 if(path==="/api/admin/me" && method==="GET") return json({admin});
 if(path==="/api/admin/change-password" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  const b=await request.json().catch(()=>null), currentPassword=String(b?.currentPassword||""), nextPassword=String(b?.newPassword||"");
  if(nextPassword.length<8 || nextPassword.length>200) return json({error:"Your new password must contain at least 8 characters."},400);
  const record=await env.DB.prepare("SELECT password_hash,password_salt,password_iterations FROM admins WHERE id=? AND status='active'").bind(admin.id).first();
  const currentHash=await passwordHash(currentPassword,record.password_salt,record.password_iterations);
  if(currentHash!==record.password_hash) return json({error:"Current password is incorrect."},400);
  const salt=randomToken(16), hash=await passwordHash(nextPassword,salt);
  await env.DB.prepare("UPDATE admins SET password_hash=?,password_salt=?,password_iterations=?,password_reset_required=0,updated_at=? WHERE id=?").bind(hash,salt,PBKDF2_ITERATIONS,new Date().toISOString(),admin.id).run();
  const token=cookieToken(request), tokenHash=token?await digest(token):"";
  await env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id=? AND token_hash<>?").bind(admin.id,tokenHash).run();
  await audit(env,admin.id,"admin_password_changed","admin",admin.id,{});
  const updated=await env.DB.prepare("SELECT id,email,display_name,role,status,password_reset_required FROM admins WHERE id=?").bind(admin.id).first();
  return json({ok:true,admin:updated});
 }
 if(path==="/api/admin/administrators" && method==="GET") {
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an Owner or Admin can view administrator accounts."},403);
  const rows=await env.DB.prepare("SELECT id,email,display_name,role,status,created_at,last_login_at FROM admins ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'editor' THEN 2 ELSE 3 END,display_name").all();
  return json({administrators:rows.results||[]});
 }
 if(path==="/api/admin/administrators" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(admin.role!=="owner") return json({error:"Only the Owner can create administrator accounts."},403);
  const b=await request.json().catch(()=>null), email=String(b?.email||"").trim().toLowerCase(), name=String(b?.displayName||"").trim(), role=String(b?.role||"");
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || name.length<2 || name.length>100 || !["admin","editor","reviewer"].includes(role)) return json({error:"Enter a valid email, name and permitted role."},400);
  const exists=await env.DB.prepare("SELECT id FROM admins WHERE email=?").bind(email).first();
  if(exists) return json({error:"An administrator with this email already exists."},409);
  const temporaryPassword=randomToken(18), salt=randomToken(16), hash=await passwordHash(temporaryPassword,salt), id=crypto.randomUUID();
  await env.DB.prepare("INSERT INTO admins(id,email,display_name,password_hash,password_salt,password_iterations,role,status,password_reset_required) VALUES(?,?,?,?,?,?,?,'active',1)").bind(id,email,name,hash,salt,PBKDF2_ITERATIONS,role).run();
  await audit(env,admin.id,"admin_created","admin",id,{email,display_name:name,role});
  return json({ok:true,id,temporaryPassword},201);
 }
 const administratorMatch=path.match(/^\/api\/admin\/administrators\/([a-f0-9-]+)(?:\/(reset-password))?$/i);
 if(administratorMatch) {
  if(admin.role!=="owner") return json({error:"Only the Owner can manage administrator accounts."},403);
  const targetId=administratorMatch[1], action=administratorMatch[2]||null;
  const target=await env.DB.prepare("SELECT id,email,display_name,role,status FROM admins WHERE id=?").bind(targetId).first();
  if(!target) return json({error:"Administrator not found."},404);
  if(target.role==="owner") return json({error:"The Owner account cannot be changed or reset here."},403);
  if(method==="PATCH" && !action) {
   if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
   const b=await request.json().catch(()=>null), name=String(b?.displayName??target.display_name).trim(), role=String(b?.role??target.role), status=String(b?.status??target.status);
   if(name.length<2 || name.length>100 || !["admin","editor","reviewer"].includes(role) || !["active","disabled"].includes(status)) return json({error:"Enter a valid name, role and account status."},400);
   if(targetId===admin.id && status!=="active") return json({error:"You cannot disable your own account."},400);
   await env.DB.prepare("UPDATE admins SET display_name=?,role=?,status=?,updated_at=? WHERE id=?").bind(name,role,status,new Date().toISOString(),targetId).run();
   if(status==="disabled") await env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id=?").bind(targetId).run();
   await audit(env,admin.id,"admin_updated","admin",targetId,{email:target.email,display_name:name,role,status});
   return json({ok:true});
  }
  if(method==="POST" && action==="reset-password") {
   if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
   if(targetId===admin.id) return json({error:"Use your own password-change screen to change the Owner password."},400);
   if(target.status!=="active") return json({error:"Enable this account before resetting its password."},409);
   const temporaryPassword=randomToken(18), salt=randomToken(16), hash=await passwordHash(temporaryPassword,salt);
   await env.DB.prepare("UPDATE admins SET password_hash=?,password_salt=?,password_iterations=?,password_reset_required=1,updated_at=? WHERE id=?").bind(hash,salt,PBKDF2_ITERATIONS,new Date().toISOString(),targetId).run();
   await env.DB.prepare("DELETE FROM admin_sessions WHERE admin_id=?").bind(targetId).run();
   await audit(env,admin.id,"admin_password_reset","admin",targetId,{email:target.email});
   return json({ok:true,temporaryPassword});
  }
 }


 if(path==="/api/admin/profile" && method==="GET") {
  const profile=await env.DB.prepare("SELECT id,email,display_name,role,status,avatar_data_url FROM admins WHERE id=?").bind(admin.id).first();
  return json({profile});
 }
 if(path==="/api/admin/profile" && method==="PATCH") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  const b=await request.json().catch(()=>null), name=String(b?.displayName??admin.display_name).trim();
  if(name.length<2 || name.length>100) return json({error:"Display name must contain 2 to 100 characters."},400);
  let avatar=b?.avatarDataUrl;
  if(avatar!==undefined && avatar!==null && (typeof avatar!=="string" || avatar.length>200000 || !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/.test(avatar))) return json({error:"Profile photo must be JPEG, PNG or WebP and no larger than 150 KB after resizing."},400);
  if(avatar===undefined) await env.DB.prepare("UPDATE admins SET display_name=?,updated_at=? WHERE id=?").bind(name,new Date().toISOString(),admin.id).run();
  else await env.DB.prepare("UPDATE admins SET display_name=?,avatar_data_url=?,updated_at=? WHERE id=?").bind(name,avatar,new Date().toISOString(),admin.id).run();
  await audit(env,admin.id,"admin_profile_updated","admin",admin.id,{display_name:name,photo_changed:avatar!==undefined});
  const profile=await env.DB.prepare("SELECT id,email,display_name,role,status,avatar_data_url FROM admins WHERE id=?").bind(admin.id).first();
  return json({ok:true,profile});
 }
 if(path==="/api/admin/tools" && method==="GET") {
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an Owner or Admin can manage document tools."},403);
  const rows=await env.DB.prepare("SELECT tool_key,display_name,description,category,enabled,featured,updated_at FROM tool_settings ORDER BY category,display_name").all();
  return json({tools:rows.results||[]});
 }
 const toolMatch=path.match(/^\/api\/admin\/tools\/([a-z0-9-]+)$/);
 if(toolMatch && method==="PATCH") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an Owner or Admin can manage document tools."},403);
  const key=toolMatch[1], existing=await env.DB.prepare("SELECT * FROM tool_settings WHERE tool_key=?").bind(key).first();
  if(!existing) return json({error:"Document tool not found."},404);
  const b=await request.json().catch(()=>null), enabled=b?.enabled===undefined?existing.enabled:(b.enabled?1:0), featured=b?.featured===undefined?existing.featured:(b.featured?1:0);
  await env.DB.prepare("UPDATE tool_settings SET enabled=?,featured=?,updated_by=?,updated_at=? WHERE tool_key=?").bind(enabled,featured,admin.id,new Date().toISOString(),key).run();
  await audit(env,admin.id,"document_tool_updated","document_tool",key,{enabled,featured});
  return json({ok:true});
 }
 if(path==="/api/admin/settings" && method==="GET") {
  const rows=await env.DB.prepare("SELECT setting_key,setting_value,updated_at FROM site_settings ORDER BY setting_key").all();
  return json({settings:Object.fromEntries((rows.results||[]).map(x=>[x.setting_key,x.setting_value]))});
 }
 if(path==="/api/admin/settings" && method==="PATCH") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(admin.role!=="owner") return json({error:"Only the Owner can change general settings."},403);
  const b=await request.json().catch(()=>null), allowed={site_name:["Tendora"],default_language:["English","Kinyarwanda"],timezone:["Africa/Kigali","UTC"],default_job_location:["Rwanda","Kigali","All Rwanda"]};
  for(const [key,value] of Object.entries(b||{})) if(!allowed[key] || !allowed[key].includes(String(value))) return json({error:"One or more settings contain an unsupported value."},400);
  for(const [key,value] of Object.entries(b||{})) await env.DB.prepare("INSERT INTO site_settings(setting_key,setting_value,updated_by,updated_at) VALUES(?,?,?,?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_by=excluded.updated_by,updated_at=excluded.updated_at").bind(key,String(value),admin.id,new Date().toISOString()).run();
  await audit(env,admin.id,"site_settings_updated","settings",null,b||{});
  const rows=await env.DB.prepare("SELECT setting_key,setting_value FROM site_settings").all();
  return json({ok:true,settings:Object.fromEntries((rows.results||[]).map(x=>[x.setting_key,x.setting_value]))});
 }

 if(path==="/api/admin/overview" && method==="GET") {
  const [jobs,admins,sources,candidates,activeSources,recent,latest]=await Promise.all([
   env.DB.prepare("SELECT status,COUNT(*) AS count FROM jobs GROUP BY status").all(),
   env.DB.prepare("SELECT COUNT(*) AS count FROM admins WHERE status='active'").first(),
   env.DB.prepare("SELECT COUNT(*) AS count FROM job_sources").first(),
   env.DB.prepare("SELECT COUNT(*) AS count FROM discovery_candidates WHERE status IN ('new','reviewing')").first(),
   env.DB.prepare("SELECT COUNT(*) AS count FROM job_sources WHERE monitoring_enabled=1 AND monitoring_method IN ('rss','public_page')").first(),
   env.DB.prepare("SELECT l.action,l.entity_type,l.entity_id,l.created_at,a.display_name AS admin_name FROM admin_audit_logs l LEFT JOIN admins a ON a.id=l.admin_id ORDER BY l.created_at DESC LIMIT 6").all(),
   env.DB.prepare("SELECT id,title,employer,location,published_at FROM jobs WHERE status='published' ORDER BY published_at DESC LIMIT 5").all()
  ]);
  const counts={}; for(const x of jobs.results||[]) counts[x.status]=x.count;
  return json({jobs:counts,admins:admins.count,sources:sources.count,discoveryPending:candidates.count,activeSources:activeSources.count,recentActivity:recent.results||[],latestPublished:latest.results||[]});
 }

 if(path==="/api/admin/analytics" && method==="GET") {
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an Owner or Admin can view analytics."},403);
  const requested=Number.parseInt(url.searchParams.get("days")||"30",10),days=[7,30,90].includes(requested)?requested:30;
  const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kigali",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  const [year,month,day]=today.split("-").map(Number),todayUtc=Date.UTC(year,month-1,day),startDay=new Date(todayUtc-(days-1)*86400000).toISOString().slice(0,10),cutoffUtc=new Date(todayUtc-(days-1)*86400000-2*3600000).toISOString(),onlineCutoff=new Date(Date.now()-300000).toISOString();
  const [jobCounts,clickCounts,clickTrend,publishedTrend,topJobs,sources,candidates,trafficCounts,onlineCounts,trafficTrend,toolUsage,topPages]=await Promise.all([
   env.DB.prepare("SELECT SUM(CASE WHEN status='published' AND (deadline IS NULL OR deadline='' OR deadline>=?) THEN 1 ELSE 0 END) AS live_published,SUM(CASE WHEN status='expired' OR (status='published' AND deadline IS NOT NULL AND deadline<>'' AND deadline<?) THEN 1 ELSE 0 END) AS expired,SUM(CASE WHEN status IN ('pending_verification','pending_approval') THEN 1 ELSE 0 END) AS pending_review,SUM(CASE WHEN status='rejected' THEN 1 ELSE 0 END) AS rejected,SUM(CASE WHEN status='draft' THEN 1 ELSE 0 END) AS drafts,SUM(CASE WHEN status='published' AND published_at>=? THEN 1 ELSE 0 END) AS published_in_period FROM jobs WHERE status<>'archived'").bind(today,today,cutoffUtc).first(),
   env.DB.prepare("SELECT COUNT(*) AS all_time,SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) AS period FROM analytics_events WHERE event_type='application_click'").bind(cutoffUtc).first(),
   env.DB.prepare("SELECT date(created_at,'+2 hours') AS day,COUNT(*) AS clicks FROM analytics_events WHERE event_type='application_click' AND date(created_at,'+2 hours')>=? GROUP BY date(created_at,'+2 hours') ORDER BY day").bind(startDay).all(),
   env.DB.prepare("SELECT date(published_at,'+2 hours') AS day,COUNT(*) AS published FROM jobs WHERE status='published' AND published_at IS NOT NULL AND date(published_at,'+2 hours')>=? GROUP BY date(published_at,'+2 hours') ORDER BY day").bind(startDay).all(),
   env.DB.prepare("SELECT j.id,j.title,j.employer,COUNT(e.id) AS clicks FROM jobs j LEFT JOIN analytics_events e ON e.job_id=j.id AND e.event_type='application_click' AND e.created_at>=? WHERE j.status='published' GROUP BY j.id ORDER BY clicks DESC,j.published_at DESC LIMIT 10").bind(cutoffUtc).all(),
   env.DB.prepare("SELECT name,monitoring_method,monitoring_enabled,last_checked_at,last_status FROM job_sources ORDER BY monitoring_enabled DESC,name LIMIT 30").all(),
   env.DB.prepare("SELECT status,COUNT(*) AS count FROM discovery_candidates GROUP BY status").all(),
   env.DB.prepare("SELECT COUNT(*) AS all_time_views,SUM(CASE WHEN created_at>=? THEN 1 ELSE 0 END) AS period_views,COUNT(DISTINCT visitor_hash) AS all_time_visitors,COUNT(DISTINCT CASE WHEN created_at>=? THEN visitor_hash END) AS period_visitors FROM website_analytics_events WHERE event_type='page_view'").bind(cutoffUtc,cutoffUtc).first(),
   env.DB.prepare("SELECT COUNT(*) AS count FROM website_analytics_presence WHERE last_seen_at>=?").bind(onlineCutoff).first(),
   env.DB.prepare("SELECT date(created_at,'+2 hours') AS day,COUNT(*) AS views,COUNT(DISTINCT visitor_hash) AS visitors FROM website_analytics_events WHERE event_type='page_view' AND date(created_at,'+2 hours')>=? GROUP BY date(created_at,'+2 hours') ORDER BY day").bind(startDay).all(),
   env.DB.prepare("SELECT e.tool_key,COALESCE(t.display_name,e.tool_key) AS tool_name,COUNT(*) AS all_time_uses,SUM(CASE WHEN e.created_at>=? THEN 1 ELSE 0 END) AS period_uses,COUNT(DISTINCT CASE WHEN e.created_at>=? THEN e.visitor_hash END) AS period_users FROM website_analytics_events e LEFT JOIN tool_settings t ON t.tool_key=e.tool_key WHERE e.event_type='tool_use' GROUP BY e.tool_key ORDER BY period_uses DESC,all_time_uses DESC").bind(cutoffUtc,cutoffUtc).all(),
   env.DB.prepare("SELECT page_path,COUNT(*) AS views,COUNT(DISTINCT visitor_hash) AS visitors FROM website_analytics_events WHERE event_type='page_view' AND created_at>=? GROUP BY page_path ORDER BY views DESC LIMIT 12").bind(cutoffUtc).all()
  ]);
  const clickMap=new Map((clickTrend.results||[]).map(x=>[x.day,Number(x.clicks||0)])),publishedMap=new Map((publishedTrend.results||[]).map(x=>[x.day,Number(x.published||0)])),trafficMap=new Map((trafficTrend.results||[]).map(x=>[x.day,{views:Number(x.views||0),visitors:Number(x.visitors||0)}]));
  const dailyClicks=[],dailyPublished=[],dailyTraffic=[];
  for(let i=0;i<days;i++){const date=new Date(todayUtc-(days-1-i)*86400000).toISOString().slice(0,10);dailyClicks.push({day:date,clicks:clickMap.get(date)||0});dailyPublished.push({day:date,published:publishedMap.get(date)||0});const v=trafficMap.get(date)||{};dailyTraffic.push({day:date,views:v.views||0,visitors:v.visitors||0});}
  const discovery={};for(const row of candidates.results||[])discovery[row.status]=Number(row.count||0);
  const c=jobCounts||{},k=clickCounts||{},t=trafficCounts||{};
  return json({days,today,summary:{livePublished:Number(c.live_published||0),expired:Number(c.expired||0),pendingReview:Number(c.pending_review||0),rejected:Number(c.rejected||0),drafts:Number(c.drafts||0),publishedInPeriod:Number(c.published_in_period||0),allTimeClicks:Number(k.all_time||0),periodClicks:Number(k.period||0)},traffic:{allTimeViews:Number(t.all_time_views||0),periodViews:Number(t.period_views||0),allTimeVisitors:Number(t.all_time_visitors||0),periodVisitors:Number(t.period_visitors||0),onlineNow:Number(onlineCounts?.count||0)},dailyClicks,dailyPublished,dailyTraffic,toolUsage:toolUsage.results||[],topPages:topPages.results||[],topJobs:topJobs.results||[],sources:sources.results||[],discovery});
 }
 if(path==="/api/admin/activity" && method==="GET") {
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an owner or administrator can view activity logs."},403);
  const page=Math.max(1,Math.min(10000,Number.parseInt(url.searchParams.get("page")||"1",10)||1));
  const limit=50, search=String(url.searchParams.get("search")||"").trim().slice(0,120), action=String(url.searchParams.get("action")||"").trim().slice(0,80);
  const like="%"+search.toLowerCase()+"%";
  const where=" WHERE (?='' OR l.action=?) AND (?='' OR lower(coalesce(a.display_name,'')||' '||coalesce(a.email,'')||' '||l.action||' '||coalesce(l.entity_type,'')||' '||coalesce(l.entity_id,'')||' '||coalesce(l.details_json,'')) LIKE ?)";
  const binds=[action,action,search,like];
  const totalRow=await env.DB.prepare("SELECT COUNT(*) AS total FROM admin_audit_logs l LEFT JOIN admins a ON a.id=l.admin_id"+where).bind(...binds).first();
  const total=Number(totalRow?.total||0), totalPages=Math.max(1,Math.ceil(total/limit)), safePage=Math.min(page,totalPages), offset=(safePage-1)*limit;
  const rows=await env.DB.prepare("SELECT l.id,l.action,l.entity_type,l.entity_id,l.details_json,l.created_at,a.display_name AS admin_name,a.email AS admin_email,a.role AS admin_role FROM admin_audit_logs l LEFT JOIN admins a ON a.id=l.admin_id"+where+" ORDER BY l.created_at DESC,l.id DESC LIMIT ? OFFSET ?").bind(...binds,limit,offset).all();
  return json({logs:rows.results||[],total,page:safePage,totalPages,limit});
 }
 if(path==="/api/admin/rejected-records" && method==="GET") {
  const rows=await env.DB.prepare("SELECT j.id,j.title,j.employer,j.location,j.status,j.deadline,j.updated_at,(SELECT json_extract(l.details_json,'$.reason') FROM admin_audit_logs l WHERE l.entity_type='job' AND l.entity_id=j.id AND l.action='job_rejected' ORDER BY l.created_at DESC LIMIT 1) AS rejection_reason FROM jobs j WHERE j.status='rejected' ORDER BY j.updated_at DESC LIMIT 500").all();
  return json({jobs:rows.results||[],count:(rows.results||[]).length});
 }
 if(path==="/api/admin/jobs" && method==="GET") {
  const rows=await env.DB.prepare("SELECT id,title,employer,location,source_url,status,deadline,published_at,updated_at FROM jobs WHERE status NOT IN ('archived','rejected','expired') ORDER BY updated_at DESC LIMIT 200").all();
  return json({jobs:rows.results||[]});
 }
 if(path==="/api/admin/recycle-bin" && method==="GET") {
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an owner or administrator can access the Recycle Bin."},403);
  const rows=await env.DB.prepare("SELECT id,title,employer,location,status,updated_at AS deleted_at FROM jobs WHERE status IN ('archived','expired') ORDER BY updated_at DESC LIMIT 500").all();
  return json({jobs:rows.results||[],count:(rows.results||[]).length});
 }
 if(path==="/api/admin/jobs" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(!["owner","admin","editor"].includes(admin.role)) return json({error:"You do not have permission to create jobs."},403);
  const b=await request.json().catch(()=>null);
  const title=String(b?.title||"").trim(), employer=String(b?.employer||"").trim(), description=String(b?.description||"").trim(), source=String(b?.sourceUrl||"").trim(), application=String(b?.applicationUrl||"").trim(), salary=String(b?.salary||"").trim(), salaryValue=!salary||/^nan$/i.test(salary)?null:salary;
  if(!title||!employer||!description||(source&&!validJobLink(source,request))||(application&&!validApplicationTarget(application,request))) return json({error:"Title, employer and description are required; a supplied source URL must be HTTPS and an application target must be a valid HTTPS link or email address."},400);
  const id=crypto.randomUUID(), slug=(title+"-"+employer).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").slice(0,90)+"-"+id.slice(0,8);
  await env.DB.prepare("INSERT INTO jobs(id,slug,title,employer,category,employment_type,location,salary_text,description,qualifications,experience,source_url,application_url,deadline,status,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending_verification',?)").bind(id,slug,title,employer,b.category||null,b.employmentType||null,b.location||null,salaryValue,description,null,null,source,application,b.deadline||null,admin.id).run();
  await audit(env,admin.id,"job_created","job",id,{title,employer,status:"pending_verification"});
  return json({ok:true,id,status:"pending_verification"},201);
 }
 const jobMatch=path.match(/^\/api\/admin\/jobs\/([a-f0-9-]+)(?:\/(publish|reject|delete|restore|permanent-delete))?$/i);
 if(jobMatch) {
  const jobId=jobMatch[1], action=jobMatch[2]||null;
  const job=await env.DB.prepare("SELECT * FROM jobs WHERE id=?").bind(jobId).first();
  if(!job) return json({error:"Vacancy not found."},404);
  if(method==="GET" && !action) return json({job});
  if(method==="PATCH" && !action) {
   if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
   if(!["owner","admin","editor"].includes(admin.role)) return json({error:"You do not have permission to edit vacancies."},403);
   const b=await request.json().catch(()=>null);
   const title=String(b?.title||"").trim(), employer=String(b?.employer||"").trim(), description=String(b?.description||"").trim(), source=String(b?.sourceUrl||"").trim(), application=String(b?.applicationUrl||"").trim(), salary=String(b?.salary||"").trim(), salaryValue=!salary||/^nan$/i.test(salary)?null:salary;
   if(!title||!employer||!description||(source&&!validJobLink(source,request))||(application&&!validApplicationTarget(application,request))) return json({error:"Title, employer and description are required; a supplied source URL must be HTTPS and an application target must be a valid HTTPS link or email address."},400);
   const nextStatus=job.status==="rejected"?"rejected":"pending_verification";
   await env.DB.prepare("UPDATE jobs SET title=?,employer=?,category=?,employment_type=?,location=?,salary_text=?,description=?,qualifications=?,experience=?,source_url=?,application_url=?,deadline=?,date_verified=NULL,status=?,verified_by=NULL,approved_by=NULL,published_at=NULL,updated_at=? WHERE id=?").bind(title,employer,b.category||null,b.employmentType||null,b.location||null,salaryValue,description,null,null,source,application,b.deadline||null,nextStatus,new Date().toISOString(),jobId).run();
   await audit(env,admin.id,"job_updated","job",jobId,{title,previous_status:job.status,new_status:nextStatus});
   return json({ok:true,status:nextStatus});
  }
  if(method==="POST" && action) {
   if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
   const now=new Date().toISOString();
   if(action==="publish") {
    if(!["owner","admin","reviewer"].includes(admin.role)) return json({error:"You do not have permission to publish vacancies."},403);
    if(!["pending_verification","pending_approval","rejected"].includes(job.status)) return json({error:"Only vacancies awaiting review can be published."},409);
    if((job.source_url&&!validJobLink(job.source_url,request)) || (job.application_url&&!validApplicationTarget(job.application_url,request))) return json({error:"A supplied source URL must be HTTPS; an application target must be a valid HTTPS link or email address."},400);
    if(job.deadline && job.deadline<now.slice(0,10)) return json({error:"This vacancy deadline has passed. Update the deadline before publication."},400);
    const publishedDate=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kigali",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
    await env.DB.prepare("UPDATE jobs SET status='published',date_verified=?,verified_by=?,approved_by=?,published_at=?,updated_at=? WHERE id=?").bind(publishedDate,admin.id,admin.id,now,now,jobId).run();
    await audit(env,admin.id,"job_published","job",jobId,{title:job.title});
    return json({ok:true,status:"published"});
   }
   if(action==="delete") {
    if(!["owner","admin"].includes(admin.role)) return json({error:"Only an owner or administrator can move published or rejected vacancies to the Recycle Bin."},403);
    if(job.status==="pending_approval") {
     await env.DB.prepare("UPDATE jobs SET status='expired',updated_at=? WHERE id=?").bind(now,jobId).run();
     await audit(env,admin.id,"job_marked_expired","job",jobId,{title:job.title,method:"admin_review",previous_status:job.status});
     return json({ok:true,status:"expired"});
    }
    if(job.status!=="published" && job.status!=="rejected") return json({error:"Only published, rejected or review-queue vacancies can be moved to the Recycle Bin."},409);
    await env.DB.prepare("UPDATE jobs SET status='archived',updated_at=? WHERE id=?").bind(now,jobId).run();
    await audit(env,admin.id,"job_deleted","job",jobId,{title:job.title,method:"archived",previous_status:job.status});
    return json({ok:true,status:"archived"});
   }
   if(action==="restore") {
    if(!["owner","admin"].includes(admin.role)) return json({error:"Only an owner or administrator can restore archived vacancies."},403);
    if(job.status!=="archived") return json({error:"Expired vacancies cannot be restored. Only ordinary deleted vacancies can be restored."},409);
    await env.DB.prepare("UPDATE jobs SET status='pending_verification',date_verified=NULL,verified_by=NULL,approved_by=NULL,published_at=NULL,updated_at=? WHERE id=?").bind(now,jobId).run();
    await audit(env,admin.id,"job_restored","job",jobId,{title:job.title,new_status:"pending_verification"});
    return json({ok:true,status:"pending_verification"});
   }
   if(action==="permanent-delete") {
    if(!["owner","admin"].includes(admin.role)) return json({error:"Only an owner or administrator can permanently delete vacancies."},403);
    if(job.status!=="archived" && job.status!=="expired") return json({error:"Only vacancies in the Recycle Bin can be permanently deleted."},409);
    await audit(env,admin.id,"job_permanently_deleted","job",jobId,{title:job.title});
    await env.DB.prepare("DELETE FROM jobs WHERE id=? AND status IN ('archived','expired')").bind(jobId).run();
    return json({ok:true,status:"deleted"});
   }
   if(action==="reject") {
    if(!["owner","admin","reviewer"].includes(admin.role)) return json({error:"You do not have permission to reject vacancies."},403);
    if(job.status!=="pending_verification" && job.status!=="rejected") return json({error:"Only vacancies awaiting review can be rejected."},409);
    const b=await request.json().catch(()=>({}));
    const reason=String(b?.reason||"").trim().slice(0,500);
    if(!reason) return json({error:"Provide a rejection reason."},400);
    await env.DB.prepare("UPDATE jobs SET status='rejected',updated_at=? WHERE id=?").bind(now,jobId).run();
    await audit(env,admin.id,"job_rejected","job",jobId,{title:job.title,reason});
    return json({ok:true,status:"rejected"});
   }
  }
  return json({error:"Method not allowed."},405);
 }
 if(path==="/api/admin/sources" && method==="GET") {
  const rows=await env.DB.prepare("SELECT id,name,organization_type,website_url,careers_url,monitoring_method,monitoring_enabled,last_checked_at,last_status,notes,created_at,updated_at FROM job_sources ORDER BY name").all();
  return json({sources:rows.results||[]});
 }
 if(path==="/api/admin/sources" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an owner or administrator can manage recruitment sources."},403);
  const b=await request.json().catch(()=>null);
  const name=String(b?.name||"").trim(), organizationType=String(b?.organizationType||"").trim(), website=String(b?.websiteUrl||"").trim(), careers=String(b?.careersUrl||"").trim(), monitoring=String(b?.monitoringMethod||"manual"), notes=String(b?.notes||"").trim().slice(0,2000);
  const validUrl=value=>{try{const u=new URL(value);return u.protocol==="https:"}catch{return false}};
  if(name.length<2||!validUrl(website)||!validUrl(careers)||!["manual","rss","public_page"].includes(monitoring)) return json({error:"Enter an organization name, valid HTTPS website and careers URLs, and a supported monitoring method."},400);
  const id=crypto.randomUUID();
  await env.DB.prepare("INSERT INTO job_sources(id,name,organization_type,website_url,careers_url,monitoring_method,monitoring_enabled,notes,created_by) VALUES(?,?,?,?,?,?,?,?,?)").bind(id,name,organizationType||null,website,careers,monitoring,b?.monitoringEnabled===false?0:1,notes||null,admin.id).run();
  await audit(env,admin.id,"job_source_created","job_source",id,{name,monitoring_method:monitoring});
  return json({ok:true,id},201);
 }
 const sourcePrefix="/api/admin/sources/";
 const sourceId=path.startsWith(sourcePrefix)?path.slice(sourcePrefix.length):"";
 if(/^[a-f0-9-]+$/i.test(sourceId) && method==="PATCH") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an owner or administrator can manage recruitment sources."},403);
  const id=sourceId, existing=await env.DB.prepare("SELECT * FROM job_sources WHERE id=?").bind(id).first();
  if(!existing) return json({error:"Recruitment source not found."},404);
  const b=await request.json().catch(()=>null);
  const name=String(b?.name??existing.name).trim(), organizationType=String(b?.organizationType??existing.organization_type??"").trim(), website=String(b?.websiteUrl??existing.website_url).trim(), careers=String(b?.careersUrl??existing.careers_url).trim(), monitoring=String(b?.monitoringMethod??existing.monitoring_method), notes=String(b?.notes??existing.notes??"").trim().slice(0,2000);
  const validUrl=value=>{try{const u=new URL(value);return u.protocol==="https:"}catch{return false}};
  if(name.length<2||!validUrl(website)||!validUrl(careers)||!["manual","rss","public_page"].includes(monitoring)) return json({error:"Enter an organization name, valid HTTPS website and careers URLs, and a supported monitoring method."},400);
  const enabled=b?.monitoringEnabled===undefined?existing.monitoring_enabled:(b.monitoringEnabled?1:0);
  await env.DB.prepare("UPDATE job_sources SET name=?,organization_type=?,website_url=?,careers_url=?,monitoring_method=?,monitoring_enabled=?,notes=?,updated_at=? WHERE id=?").bind(name,organizationType||null,website,careers,monitoring,enabled,notes||null,new Date().toISOString(),id).run();
  await audit(env,admin.id,"job_source_updated","job_source",id,{name,monitoring_method:monitoring,monitoring_enabled:enabled});
  return json({ok:true});
 }
 if(path==="/api/admin/discovery" && method==="GET") {
  const rows=await env.DB.prepare("SELECT c.id,c.source_id,c.title,c.employer,c.source_url,c.application_url,c.deadline,c.detected_at,c.status,c.notes,s.name AS source_name FROM discovery_candidates c LEFT JOIN job_sources s ON s.id=c.source_id ORDER BY c.detected_at DESC LIMIT 200").all();
  return json({candidates:rows.results||[]});
 }
 if(path==="/api/admin/discovery/run" && method==="POST") {
  if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
  if(!["owner","admin"].includes(admin.role)) return json({error:"Only an owner or administrator can run source checks."},403);
  const sources=await env.DB.prepare("SELECT * FROM job_sources WHERE monitoring_enabled=1 AND monitoring_method IN ('rss','public_page') ORDER BY last_checked_at IS NOT NULL,last_checked_at LIMIT 8").all();
  const summary={checked:0,discovered:0,duplicates:0,alreadySeen:0,errors:[],sources:[]};
  const results=await Promise.all((sources.results||[]).map(async source=>{
   try {
    const entries=await discoverFromSource(source); let added=0,duplicates=0,alreadySeen=0;
    for(const entry of entries) {
     const normalized=entry.url.split("#")[0].replace(/\/$/,"");
     const prior=await env.DB.prepare("SELECT id FROM discovery_candidates WHERE source_url=? LIMIT 1").bind(normalized).first();
     if(prior){alreadySeen++;continue;}
     const existingJob=entry.employer?await env.DB.prepare("SELECT id FROM jobs WHERE lower(trim(title))=lower(trim(?)) AND lower(trim(employer))=lower(trim(?)) LIMIT 1").bind(entry.title,entry.employer).first():null;
     const id=crypto.randomUUID(), status=existingJob?"duplicate":"new";
     await env.DB.prepare("INSERT INTO discovery_candidates(id,source_id,title,employer,source_url,application_url,deadline,status,notes) VALUES(?,?,?,?,?,?,?,?,?)").bind(id,source.id,entry.title,entry.employer||null,normalized,entry.applicationUrl||normalized,entry.deadline||null,status,entry.description||null).run();
     if(existingJob) duplicates++; else added++;
    }
    const checkedAt=new Date().toISOString();
    const status=entries.length?entries.length+" links: "+added+" new, "+duplicates+" duplicates, "+alreadySeen+" already recorded":"checked: no vacancies found";
    await env.DB.prepare("UPDATE job_sources SET last_checked_at=?,last_status=? WHERE id=?").bind(checkedAt,status,source.id).run();
    return {source:source.name,status,entries:entries.length,discovered:added,duplicates,alreadySeen};
   } catch(error) {
    const message=String(error?.message||error).slice(0,240);
    await env.DB.prepare("UPDATE job_sources SET last_checked_at=?,last_status=? WHERE id=?").bind(new Date().toISOString(),"error: "+message,source.id).run();
    return {source:source.name,status:"error: "+message,error:message,entries:0,discovered:0,duplicates:0,alreadySeen:0};
   }
  }));
  for(const item of results){summary.checked++;summary.discovered+=item.discovered;summary.duplicates+=item.duplicates;summary.alreadySeen+=item.alreadySeen;if(item.error)summary.errors.push({source:item.source,error:item.error});summary.sources.push(item);}
  await audit(env,admin.id,"discovery_sources_checked","discovery",null,summary);
  return json(summary);
 }
 const candidatePrefix="/api/admin/discovery/";
 const candidatePath=path.startsWith(candidatePrefix)?path.slice(candidatePrefix.length):"";
 const candidateMatch=candidatePath.match(/^([a-f0-9-]+)(?:\/(convert|reject|duplicate|review))?$/i);
 if(candidateMatch) {
  const candidateId=candidateMatch[1], action=candidateMatch[2]||null;
  const candidate=await env.DB.prepare("SELECT * FROM discovery_candidates WHERE id=?").bind(candidateId).first();
  if(!candidate) return json({error:"Discovery candidate not found."},404);
  if(method==="POST" && action) {
   if(!sameOrigin(request)) return json({error:"Invalid request origin."},403);
   if(!["owner","admin","editor","reviewer"].includes(admin.role)) return json({error:"You do not have permission to review discovery candidates."},403);
   if(action==="review") {
    await env.DB.prepare("UPDATE discovery_candidates SET status='reviewing' WHERE id=? AND status='new'").bind(candidateId).run();
    await audit(env,admin.id,"discovery_candidate_reviewing","discovery_candidate",candidateId,{title:candidate.title});
    return json({ok:true,status:"reviewing"});
   }
   if(action==="reject" || action==="duplicate") {
    const status=action==="duplicate"?"duplicate":"rejected";
    await env.DB.prepare("UPDATE discovery_candidates SET status=? WHERE id=? AND status IN ('new','reviewing')").bind(status,candidateId).run();
    await audit(env,admin.id,"discovery_candidate_"+status,"discovery_candidate",candidateId,{title:candidate.title});
    return json({ok:true,status});
   }
   if(action==="convert") {
    if(!["owner","admin","editor"].includes(admin.role)) return json({error:"You do not have permission to create vacancies."},403);
    if(!["new","reviewing"].includes(candidate.status)) return json({error:"Only active discovery candidates can be converted."},409);
    const id=crypto.randomUUID(),slug=(candidate.title+"-"+candidate.employer).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"").slice(0,90)+"-"+id.slice(0,8);
    const description="Discovered from an official recruitment source. Review the original vacancy and complete all details before publication.";
    await env.DB.prepare("INSERT INTO jobs(id,slug,title,employer,description,source_url,application_url,status,created_by) VALUES(?,?,?,?,?,?,?,'pending_verification',?)").bind(id,slug,candidate.title,candidate.employer||"Unknown employer",description,candidate.source_url,candidate.application_url||candidate.source_url,admin.id).run();
    await env.DB.prepare("UPDATE discovery_candidates SET status='converted',linked_job_id=? WHERE id=?").bind(id,candidateId).run();
    await audit(env,admin.id,"discovery_candidate_converted","discovery_candidate",candidateId,{job_id:id,title:candidate.title});
    return json({ok:true,jobId:id,status:"pending_verification"});
   }
  }
 }
 return json({error:"Not found."},404);
}
async function createSession(adminId,request,env) {
 const token=randomToken(), tokenHash=await digest(token), id=crypto.randomUUID();
 const expires=new Date(Date.now()+SESSION_SECONDS*1000).toISOString();
 await env.DB.prepare("INSERT INTO admin_sessions(id,admin_id,token_hash,expires_at) VALUES(?,?,?,?)").bind(id,adminId,tokenHash,expires).run();
 await env.DB.prepare("UPDATE admins SET last_login_at=?,updated_at=? WHERE id=?").bind(new Date().toISOString(),new Date().toISOString(),adminId).run();
 const admin=await env.DB.prepare("SELECT id,email,display_name,role,status,password_reset_required FROM admins WHERE id=?").bind(adminId).first();
 if(admin){
  await audit(env,admin.id,"user_logged_in","admin",admin.id,{display_name:admin.display_name,role:admin.role});
  if(admin.role!=="owner"){
   const loggedInAt=new Date().toISOString();
   await ensureAdminLoginNotifications(env);
   await env.DB.prepare("INSERT INTO admin_login_notifications(id,admin_id,display_name,role,created_at) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),admin.id,admin.display_name,admin.role,loggedInAt).run();
  }
 }
 return json({ok:true,admin},200,{"set-cookie":cookie(token)});
}

const analyticsTracker = `<script>
(()=> {
 const toolPages=new Set(["/cv-builder.html","/cover-letter-builder.html","/merge-pdf.html","/split-pdf.html","/pdf-to-word.html","/pdf-to-images.html","/compress-pdf.html","/add-page-numbers.html","/word-to-pdf.html","/excel-to-pdf.html","/text-to-pdf.html","/image-to-pdf.html","/image-converter.html","/image-compressor.html","/qr-code-generator.html","/png-to-jpg.html"]);
 const pagePath=location.pathname||"/";let visitorId="";
 try{visitorId=localStorage.getItem("tendora_visitor_id")||""}catch{}
 if(!/^[a-f0-9-]{36}$/i.test(visitorId)){
  try{visitorId=crypto.randomUUID()}catch{const b=crypto.getRandomValues(new Uint8Array(16));visitorId=[...b].map(x=>x.toString(16).padStart(2,"0")).join("").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,"$1-$2-$3-$4-$5")}
  try{localStorage.setItem("tendora_visitor_id",visitorId)}catch{}
 }
 const send=eventType=>fetch("/api/analytics/track",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({visitorId,eventType,pagePath}),keepalive:true}).catch(()=>{});
 send("page_view");
 if(toolPages.has(pagePath))document.addEventListener("click",event=>{
  const button=event.target.closest("button");if(!button||button.disabled)return;
  const id=(button.id||"").toLowerCase(),label=(button.textContent||"").toLowerCase();
  if(/clear|reset|lang|choose|inspect|cancel/.test(id)||/clear|reset|choose|inspect|kinyarwanda/.test(label))return;
  if(/merge|split|convert|compress|rotate|page.?number|create.?pdf|generate|print|resize|make/.test(id+" "+label))send("tool_use");
 },true);
 setInterval(()=>send("heartbeat"),60000);
})();
</script>`;

const sharedNavigationMarkup = "<header class=\"tendora-shared-header\"><div class=\"wrap nav\"><a class=\"brand\" href=\"/\">tendora<span>.</span></a><button class=\"menu-toggle\" type=\"button\" aria-expanded=\"false\" aria-controls=\"site-menu\" aria-label=\"Open navigation\"><span></span><span></span><span></span></button><nav class=\"links\" id=\"site-menu\" aria-label=\"Main navigation\"><a class=\"nav-link\" href=\"/jobs\">Find jobs</a><details class=\"services-menu\"><summary>All services <span class=\"chevron\">⌄</span></summary><div class=\"mega-menu\"><div class=\"menu-group\"><strong>Career</strong><a href=\"/jobs\">Browse Rwanda jobs</a><a href=\"/cv-builder\" data-tool-key=\"cv-builder\">CV Builder</a><a href=\"/cover-letter-builder\" data-tool-key=\"cover-letter-builder\">Cover Letter Builder</a></div><div class=\"menu-group\"><strong>PDF tools</strong><a href=\"/merge-pdf\" data-tool-key=\"merge-pdf\">Merge PDF</a><a href=\"/split-pdf\" data-tool-key=\"split-pdf\">Split PDF</a><a href=\"/compress-pdf\" data-tool-key=\"compress-pdf\">Compress PDF</a><a href=\"/pdf-to-word\" data-tool-key=\"pdf-to-word\">PDF to Word</a><a href=\"/pdf-to-images\" data-tool-key=\"pdf-to-images\">PDF to Images</a><a href=\"/add-page-numbers\" data-tool-key=\"add-page-numbers\">Add Page Numbers</a><a href=\"/word-to-pdf\" data-tool-key=\"word-to-pdf\">Word/Excel to PDF</a><a href=\"/text-to-pdf\" data-tool-key=\"text-to-pdf\">Text to PDF</a></div><div class=\"menu-group\"><strong>Image tools</strong><a href=\"/background-remover\" data-tool-key=\"background-remover\">Background Remover</a><a href=\"/image-to-pdf\" data-tool-key=\"image-to-pdf\">Image to PDF</a><a href=\"/image-converter\" data-tool-key=\"image-converter\">Image Converter</a><a href=\"/image-compressor\" data-tool-key=\"image-compressor\">Image Compressor</a><a href=\"/qr-code-generator\" data-tool-key=\"qr-code-generator\">QR Code Generator</a><a href=\"/png-to-jpg\" data-tool-key=\"png-to-jpg\">PNG to JPG</a></div></div></details><a class=\"nav-link\" href=\"/#about\">About</a><div class=\"mobile-actions\"><a class=\"btn primary\" href=\"/jobs\">Explore jobs</a></div></nav><div class=\"visitor-controls\"><button class=\"theme-icon\" id=\"tendora-theme-toggle\" type=\"button\" aria-label=\"Switch to dark mode\" title=\"Switch to dark mode\"><svg class=\"sun-icon\" viewBox=\"0 0 24 24\" aria-hidden=\"true\"><circle cx=\"12\" cy=\"12\" r=\"4\"></circle><path d=\"M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42\"></path></svg><svg class=\"moon-icon\" viewBox=\"0 0 24 24\" aria-hidden=\"true\"><path d=\"M20.8 13.1A8.8 8.8 0 0 1 10.9 3.2 9 9 0 1 0 20.8 13.1Z\"></path></svg></button><label class=\"sr-only\" for=\"tendora-language\">Language</label><select id=\"tendora-language\" aria-label=\"Choose language\"><option value=\"en\">EN</option><option value=\"rw\">RW</option></select></div><div class=\"actions desktop-actions\"><a class=\"btn\" href=\"/jobs\">Explore jobs</a><a class=\"btn primary\" href=\"/#tools\">Get started</a></div></div></header>";
const sharedFooterMarkup = "<footer class=\"tendora-shared-footer\"><div class=\"wrap\"><div class=\"tendora-footer-top\"><a class=\"brand\" href=\"/\">tendora<span>.</span></a><p>Jobs and useful document tools, all in one place.</p></div><div class=\"tendora-footer-directory\"><section class=\"tendora-footer-group\"><h3>Career</h3><a href=\"/jobs\">Browse Rwanda jobs</a><a href=\"/cv-builder\" data-tool-key=\"cv-builder\">CV Builder</a><a href=\"/cover-letter-builder\" data-tool-key=\"cover-letter-builder\">Cover Letter Builder</a></section><section class=\"tendora-footer-group\" data-footer-category=\"pdf\"><h3>PDF tools</h3><div class=\"tendora-footer-tool-list\"></div></section><section class=\"tendora-footer-group\" data-footer-category=\"image\"><h3>Image tools</h3><div class=\"tendora-footer-tool-list\"></div></section><section class=\"tendora-footer-group\" data-footer-category=\"other\"><h3>More tools</h3><div class=\"tendora-footer-tool-list\"></div><a href=\"/#about\">About Tendora</a></section></div><div class=\"tendora-footer-bottom\"><span>© 2026 GLEESHYYY. All rights reserved. · A GLEESHYYY platform.</span><div><a href=\"/privacy-policy\" data-footer-privacy>Privacy Policy</a><a href=\"/terms-of-use\" data-footer-terms>Terms of Use</a><a href=\"/#about\">About Tendora</a><a href=\"/jobs\">Find jobs</a></div></div></div></footer>";
const sharedNavigationAssets = '<script>try{const p=document.cookie.split(";").map(x=>x.trim()).find(x=>x.startsWith("tendora_theme="));document.documentElement.dataset.theme=p&&decodeURIComponent(p.slice(14))==="dark"?"dark":"light"}catch{document.documentElement.dataset.theme="light"}</script><link rel="stylesheet" href="/site-navigation.css"><script defer src="/site-navigation.js"></script><script defer src="/chat-widget.js"></script>';

export default {
 async scheduled(controller,env,ctx) {
  const now=new Date().toISOString();
  const today=new Intl.DateTimeFormat("en-CA",{timeZone:"Africa/Kigali",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
  const deadlineExpired=await expireDueJobs(env,now);
  if(controller.cron==="* * * * *"){console.log(JSON.stringify({event:"job_deadline_sweep",deadlineExpired}));return;}
  const noDeadlineReview=env.DB.prepare("UPDATE jobs SET status='pending_approval',updated_at=? WHERE status='published' AND (deadline IS NULL OR deadline='') AND published_at IS NOT NULL AND datetime(published_at)<=datetime('now','-14 days')");
  const reviewResult=await noDeadlineReview.run();
  const expiredImages=await env.DB.prepare("SELECT id,attachment_key FROM chat_messages WHERE attachment_key IS NOT NULL AND attachment_expires_at IS NOT NULL AND attachment_expires_at<=? LIMIT 100").bind(now).all();
  for(const item of expiredImages.results||[]){await env.CHAT_UPLOADS.delete(item.attachment_key);await env.DB.prepare("UPDATE chat_messages SET attachment_key=NULL WHERE id=?").bind(item.id).run();}
  if(expiredImages.results?.length) console.log(JSON.stringify({event:"chat_image_expiry_sweep",deleted:expiredImages.results.length}));
  console.log(JSON.stringify({event:"job_lifecycle_sweep",deadlineExpired,movedToReview:reviewResult?.meta?.changes||0}));
 },
 async fetch(request,env) {
  const url=new URL(request.url);
  if(url.pathname==="/sitemap.xml" && request.method==="GET") {
   const fixed=[
    ["https://tendora.gleesh.workers.dev/","2026-11-20"],
    ["https://tendora.gleesh.workers.dev/jobs","2026-11-20"],
    ["https://tendora.gleesh.workers.dev/privacy-policy","2026-11-21"],
    ["https://tendora.gleesh.workers.dev/terms-of-use","2026-11-21"]
   ];
   const paths={
    "cv-builder":"cv-builder",
    "cover-letter-builder":"cover-letter-builder",
    "merge-pdf":"merge-pdf",
    "split-pdf":"split-pdf",
    "pdf-to-word":"pdf-to-word",
    "pdf-to-images":"pdf-to-images",
    "compress-pdf":"compress-pdf",
    "add-page-numbers":"add-page-numbers",
    "word-to-pdf":"word-to-pdf",
    "text-to-pdf":"text-to-pdf",
    "image-to-pdf":"image-to-pdf",
    "image-converter":"image-converter",
    "image-compressor":"image-compressor",
    "qr-code-generator":"qr-code-generator",
    "png-to-jpg":"png-to-jpg"
   };
   const enabled=await env.DB.prepare("SELECT tool_key FROM tool_settings WHERE enabled=1").all();
   const toolUrls=(enabled.results||[]).map(row=>paths[row.tool_key]).filter(Boolean).map(path=>"https://tendora.gleesh.workers.dev/"+path);
   const entries=[...fixed.map(([loc,lastmod])=>"<url><loc>"+loc+"</loc><lastmod>"+lastmod+"</lastmod></url>"),...toolUrls.map(loc=>"<url><loc>"+loc+"</loc></url>")];
   const xml='<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'+entries.map(entry=>"  "+entry).join("\n")+"\n</urlset>";
   return new Response(xml,{status:200,headers:{"content-type":"application/xml; charset=utf-8","cache-control":"public, max-age=300, s-maxage=300"}});
  }
  if(["/background-remover","/background-remover/","/background-remover.html"].includes(url.pathname)||url.pathname.startsWith("/hf-models/")) return new Response("Not found.",{status:404,headers:{"cache-control":"no-store"}});
  if(url.pathname==="/admin" || url.pathname==="/admin/") { const adminUrl=new URL("/admin-panel",url); const adminRequest=new Request(adminUrl,request); const adminResponse=await env.ASSETS.fetch(adminRequest); const headers=new Headers(adminResponse.headers); headers.set("cache-control","no-store, no-cache, must-revalidate, max-age=0"); headers.set("cdn-cache-control","no-store"); headers.set("cloudflare-cdn-cache-control","no-store"); return new Response(adminResponse.body,{status:adminResponse.status,statusText:adminResponse.statusText,headers}); }
  if(url.pathname.startsWith("/api/")) {
   try { return await api(request,env); }
   catch(error) { console.error(JSON.stringify({event:"admin_api_error",message:String(error),path:url.pathname})); return json({error:"The request could not be completed."},500); }
  }
  const toolPageKeys={
   "/cv-builder":"cv-builder","/cover-letter-builder":"cover-letter-builder",
   "/merge-pdf":"merge-pdf","/split-pdf":"split-pdf","/pdf-to-word":"pdf-to-word",
   "/pdf-to-images":"pdf-to-images","/compress-pdf":"compress-pdf","/add-page-numbers":"add-page-numbers",
   "/word-to-pdf":"word-to-pdf","/excel-to-pdf":"word-to-pdf","/text-to-pdf":"text-to-pdf",
   "/image-to-pdf":"image-to-pdf","/image-converter":"image-converter","/image-compressor":"image-compressor",
   "/qr-code-generator":"qr-code-generator","/png-to-jpg":"png-to-jpg"
  };
  const normalizedToolPath=url.pathname.replace(/\/$/,"").replace(/\.html$/i,"");
  const toolKey=toolPageKeys[normalizedToolPath];
  if(toolKey){
   const setting=await env.DB.prepare("SELECT enabled FROM tool_settings WHERE tool_key=? LIMIT 1").bind(toolKey).first();
   if(!setting || Number(setting.enabled)!==1){
    const toolNames={"cv-builder":"CV Builder","cover-letter-builder":"Cover Letter Builder","merge-pdf":"Merge PDF","split-pdf":"Split PDF","pdf-to-word":"PDF to Word","pdf-to-images":"PDF to Images","compress-pdf":"Compress PDF","add-page-numbers":"Add Page Numbers","word-to-pdf":"Word to PDF","text-to-pdf":"Text to PDF","image-to-pdf":"Image to PDF","image-converter":"Image Converter","image-compressor":"Image Compressor","qr-code-generator":"QR Code Generator","png-to-jpg":"PNG to JPG"};
    const toolName=toolNames[toolKey]||"This tool";
    const unavailablePage = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"theme-color\" content=\"#101b35\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>Well, this is awkward — Tendora</title>\n<style>\n:root{color-scheme:light;--navy:#101b35;--blue:#315cf5;--muted:#68738a;--line:#e7eaf1;--bg:#f5f7fc}*{box-sizing:border-box}\nbody{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:radial-gradient(ellipse at 15% 12%,#e8edff 0,transparent 36%),var(--bg);font-family:Inter,ui-sans-serif,system-ui,-apple-system,\"Segoe UI\",sans-serif;color:var(--navy)}\nmain{width:min(100%,440px);text-align:center;background:#fff;border:1px solid var(--line);border-radius:24px;padding:28px 24px 30px;box-shadow:0 20px 60px #18233b12}.brand{font-size:25px;font-weight:850;letter-spacing:-1.3px;color:var(--navy);text-decoration:none}.brand span{color:var(--blue)}\n.scene{height:190px;width:230px;max-width:100%;margin:7px auto 3px;position:relative;overflow:hidden}\n.ufo{position:absolute;top:23px;left:50%;width:92px;height:38px;transform:translateX(-50%);animation:ufo-float 2.5s ease-in-out infinite;z-index:3}.ufo:before{content:\"\";position:absolute;left:25px;top:0;width:42px;height:23px;border-radius:50% 50% 35% 35%;background:linear-gradient(135deg,#b9eaff,#4d9de8);border:2px solid #2769b8}.ufo:after{content:\"\";position:absolute;left:3px;right:3px;bottom:0;height:17px;border-radius:50%;background:linear-gradient(180deg,#dce7ff,#8199d9);border:2px solid #5572b9;box-shadow:0 4px 0 #d0dafa}\n.light{position:absolute;top:59px;left:50%;width:116px;height:102px;transform:translateX(-50%);background:linear-gradient(180deg,#9db8ff66,#9db8ff05);clip-path:polygon(35% 0,65% 0,100% 100%,0 100%);animation:beam 1.8s ease-in-out infinite}\n.lil-guy{position:absolute;z-index:2;left:50%;bottom:16px;width:48px;height:53px;transform:translateX(-50%);animation:abduct 2.5s ease-in-out infinite}.head{position:absolute;top:0;left:5px;width:38px;height:35px;border-radius:48% 48% 45% 45%;background:#ffc98d;border:2px solid #b9764d}.eye{position:absolute;top:13px;width:5px;height:7px;border-radius:50%;background:#26334d}.eye.left{left:10px}.eye.right{right:10px}.mouth{position:absolute;left:16px;bottom:5px;width:7px;height:8px;border:2px solid #8f4d49;border-radius:50%}.body{position:absolute;left:13px;top:33px;width:22px;height:19px;border-radius:7px 7px 4px 4px;background:#315cf5}.arm{position:absolute;top:36px;width:16px;height:5px;border-radius:5px;background:#ffc98d}.arm.left{left:0;transform:rotate(35deg)}.arm.right{right:0;transform:rotate(-35deg)}\n.spark{position:absolute;color:#f0b544;font-size:19px;font-weight:900;animation:twinkle 1.5s ease-in-out infinite}.s1{left:22px;top:62px}.s2{right:20px;top:90px;animation-delay:.6s}.s3{right:39px;top:12px;animation-delay:1s}\n.code{font-size:11px;font-weight:800;letter-spacing:1.5px;color:var(--blue)}h1{font-size:clamp(27px,6vw,34px);line-height:1.15;letter-spacing:-1px;margin:10px 0 7px}p{font-size:15px;color:var(--muted);margin:0;line-height:1.5}.tool{font-weight:750;color:var(--navy)}\n.home{display:inline-flex;align-items:center;justify-content:center;gap:9px;margin-top:22px;min-height:47px;padding:0 22px;border-radius:11px;background:var(--blue);color:#fff;text-decoration:none;font-size:14px;font-weight:750;box-shadow:0 8px 18px #315cf52b;transition:transform .18s}.home:hover{transform:translateY(-2px)}.home:focus-visible{outline:3px solid #9eb1ff;outline-offset:3px}\n@keyframes ufo-float{0%,100%{translate:0 0;rotate:-3deg}50%{translate:0 -7px;rotate:3deg}}@keyframes abduct{0%,20%,100%{translate:0 0;rotate:-5deg}50%,78%{translate:0 -34px;rotate:8deg}}@keyframes beam{0%,100%{opacity:.35}50%{opacity:.9}}@keyframes twinkle{0%,100%{opacity:.25;scale:.7}50%{opacity:1;scale:1.2}}\n@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation:none!important;transition:none!important}}@media(max-width:400px){main{padding:24px 18px}.scene{height:176px}}\n</style></head><body><main><a class=\"brand\" href=\"/\" aria-label=\"Tendora home\">Tendora<span>.</span></a>\n<div class=\"scene\" aria-hidden=\"true\"><div class=\"spark s1\">✦</div><div class=\"spark s2\">✧</div><div class=\"spark s3\">✦</div><div class=\"ufo\"></div><div class=\"light\"></div><div class=\"lil-guy\"><div class=\"head\"><i class=\"eye left\"></i><i class=\"eye right\"></i><i class=\"mouth\"></i></div><div class=\"body\"></div><i class=\"arm left\"></i><i class=\"arm right\"></i></div></div>\n<div class=\"code\">404 · TEMPORARILY UNAVAILABLE</div><h1>Well, this is awkward.</h1><p><span class=\"tool\">${toolName}</span> is having a moment.</p><a class=\"home\" href=\"/\">← Back to Tendora</a></main></body></html>";
    const renderedUnavailablePage=unavailablePage.replace("${toolName}",toolName);
    return new Response(renderedUnavailablePage,{status:404,headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store","x-robots-tag":"noindex, nofollow"}});
   }
  }
  const assetResponse=await env.ASSETS.fetch(request);
  const pagePath=url.pathname==="/" ? "/index.html" : url.pathname;
  if(request.method!=="GET" || (pagePath==="/admin.html" || pagePath==="/admin-panel" || pagePath==="/admin-panel.html") || !assetResponse.ok || !(assetResponse.headers.get("content-type")||"").includes("text/html")) return assetResponse;
  let html=await assetResponse.text();
  if(!html.includes("</body>")) return assetResponse;
  const hs=html.indexOf("<header"),he=hs>=0?html.indexOf("</header>",hs):-1;
  if(hs>=0&&he>=0)html=html.slice(0,hs)+sharedNavigationMarkup+html.slice(he+9);
  else {const bs=html.indexOf("<body"),be=bs>=0?html.indexOf(">",bs):-1;if(be>=0)html=html.slice(0,be+1)+sharedNavigationMarkup+html.slice(be+1);}
  const fs=html.indexOf("<footer"),fe=fs>=0?html.indexOf("</footer>",fs):-1;
  if(fs>=0&&fe>=0)html=html.slice(0,fs)+sharedFooterMarkup+html.slice(fe+9);
  else html=html.replace("</body>",sharedFooterMarkup+"</body>");
  let pageAssets="";
  if(!html.includes("/site-navigation.css"))pageAssets+='<link rel="stylesheet" href="/site-navigation.css">';
  if(!html.includes("/site-navigation.js"))pageAssets+='<script defer src="/site-navigation.js"></script>';
  if(pageAssets)html=html.replace("</head>",pageAssets+"</head>");
  const headers=new Headers(assetResponse.headers);
  headers.delete("content-length");headers.delete("content-encoding");headers.delete("etag");headers.delete("last-modified");
  headers.set("cache-control","no-store, no-cache, must-revalidate, max-age=0");
  headers.set("cdn-cache-control","no-store");
  headers.set("cloudflare-cdn-cache-control","no-store");
  headers.set("pragma","no-cache");
  headers.set("expires","0");
  html=html.replace(/<script\b[^>]*chat-widget\.js[^>]*>\s*<\/script>/gi,"");
  html=html.replace("</body>",'<script defer src="/chat-widget.js?v=302"></script></body>');
  return new Response(html.replace("</body>",analyticsTracker+"</body>"),{status:assetResponse.status,statusText:assetResponse.statusText,headers});
 }
};
