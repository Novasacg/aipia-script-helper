/**
 * 生成书签脚本:在已登录的 aipiaxi 剧本页执行,等页面文字内容加载稳定后,
 * 把整页 HTML POST 到本服务的 /api/import。书签凭据和服务地址在生成时烘焙进去;
 * 凭据走 x-pia-bookmarklet-token 请求头,服务端读正文前就能拒绝无效请求。
 *
 * 设计要点(踩坑后的稳健版):
 * - 就绪判定用 body.innerText 长度连续两次不变(内容无关,不依赖具体类名),
 *   避免站点改类名 / SPA 异步渲染导致客户端误判后干脆不发请求。
 * - 无论是否识别到正文结构,稳定后都上传整页,由服务端解析并回报具体原因。
 * - 点击即显示右上角状态角标,失败信息直接显示服务端返回。
 */
export function bookmarkletHref(token) {
  if (!/^pia-b-[a-f0-9]+$/.test(token)) return "#";
  const endpoint = `${location.origin}/api/import`;
  const host = location.host;
  const code = String.raw`(()=>{
function article(){
  if(!["https://aipiaxi.com","https://www.aipiaxi.com","https://m.aipiaxi.com"].includes(location.origin))return "";
  var path=location.pathname;
  var m=path.match(/^\/article-detail\/(\d{1,64})\/?$/)||path.match(/^\/article\/(\d{1,64})\/detail\/?$/)||path.match(/^\/Index\/post\/id\/(\d{1,64})\/?$/i);
  return m?m[1]:"";
}
var id=article(),url=location.origin+location.pathname;
if(!id){alert("请在支持的剧本详情页(aipiaxi.com)使用此书签");return;}
if(globalThis.__piaImportBusy)return;
globalThis.__piaImportBusy=true;
var E=${JSON.stringify(endpoint)},T=${JSON.stringify(token)},O=${JSON.stringify(host)};
var b=document.getElementById("__pia_imp");if(b)b.remove();
b=document.createElement("div");b.id="__pia_imp";
b.style.cssText="position:fixed;top:12px;right:12px;z-index:2147483647;background:#2a2722;color:#fffefb;padding:8px 14px;border-radius:8px;font:14px/1.4 sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.3);max-width:80vw";
b.textContent="走本记导入:等待页面加载…";document.body.appendChild(b);
function done(msg,state){globalThis.__piaImportBusy=false;b.style.background=state==="ok"?"#2f7d52":state==="warn"?"#b7791f":"#c0392b";b.textContent="走本记导入:"+msg;setTimeout(function(){b.remove();},state==="ok"?4000:state==="warn"?6000:10000);}
var n=0,last=-1,stable=0;
var t=setInterval(function(){
  if(article()!==id){clearInterval(t);done("剧本页面已切换，请重新点击书签","warn");return;}
  n++;
  var len=(document.body.innerText||"").length;
  if(len>200){if(len===last)stable++;else stable=0;last=len;b.textContent="走本记导入:读取中("+len+" 字),确认加载完整…";}
  if((len>200&&stable>=2)||n>80){
    clearInterval(t);b.textContent="走本记导入:上传中…";
    fetch(E,{method:"POST",headers:{"content-type":"application/json","x-pia-bookmarklet-token":T},body:JSON.stringify({url:url,title:document.title,html:document.documentElement.outerHTML})})
    .then(function(r){return typeof r.text==="function"?r.text().then(function(txt){var d=null;try{d=JSON.parse(txt);}catch(_){}return {s:r.status,d:d};}):r.json().then(function(d){return {s:r.status,d:d};},function(){return {s:r.status,d:null};});})
    .then(function(x){var d=x.d;if(d&&d.ok&&d.kept){done(d.message||("已加入书架《"+d.title+"》(保留站内已有版本)"),"warn");}else if(d&&d.ok){done("已导入《"+d.title+"》"+d.dialogueCount+"句台词","ok");}else{done(x.s===401?"书签已失效(可能已过期、被停用或已重新生成),请到 "+O+" 书架页「书签导入全文」重新生成，并替换书签栏里的旧书签":("失败 — "+((d&&d.error)||("HTTP "+x.s))),"err");}})
    .catch(function(e){done("无法连接服务器 — "+e+"(请确认能访问 "+O+")","err");});
  }
},500);
})();`;
  return "javascript:" + encodeURIComponent(code.replace(/\n\s*/g, ""));
}
