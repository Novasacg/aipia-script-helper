/**
 * 生成书签脚本:在已登录的 aipiaxi 剧本页执行,等页面文字内容加载稳定后,
 * 把整页 HTML POST 到本服务的 /api/import。口令和服务地址在生成时烘焙进去。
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
  const code = `(()=>{
var H=location.hostname;
if(H!=="aipiaxi.com"&&H!=="www.aipiaxi.com"){alert("请在爱Pia戏剧本页(aipiaxi.com)使用此书签");return;}
var E=${JSON.stringify(endpoint)},T=${JSON.stringify(token)},O=${JSON.stringify(host)};
var b=document.getElementById("__pia_imp");if(b)b.remove();
b=document.createElement("div");b.id="__pia_imp";
b.style.cssText="position:fixed;top:12px;right:12px;z-index:2147483647;background:#b85c38;color:#fff;padding:8px 14px;border-radius:8px;font:14px/1.4 sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.3);max-width:80vw";
b.textContent="爱Pia戏导入:等待页面加载…";document.body.appendChild(b);
function done(msg,ok){b.style.background=ok?"#2f7d52":"#c0392b";b.textContent="爱Pia戏导入:"+msg;setTimeout(function(){b.remove();},ok?4000:10000);}
var n=0,last=-1,stable=0;
var t=setInterval(function(){
  n++;
  var len=(document.body.innerText||"").length;
  if(len>200){if(len===last)stable++;else stable=0;last=len;b.textContent="爱Pia戏导入:读取中("+len+" 字),确认加载完整…";}
  if((len>200&&stable>=2)||n>80){
    clearInterval(t);b.textContent="爱Pia戏导入:上传中…";
    fetch(E,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({url:location.href,title:document.title,html:document.documentElement.outerHTML,token:T})})
    .then(function(r){return r.json().then(function(d){return {s:r.status,d:d};});})
    .then(function(x){var d=x.d;done(d&&d.ok?("已导入《"+d.title+"》"+d.dialogueCount+"句台词"):(x.s===401?"书签已失效(可能已过期、被停用或已重新生成),请到 "+O+" 书架页「书签导入全文」重新生成，并替换书签栏里的旧书签":("失败 — "+((d&&d.error)||("HTTP "+x.s)))),!!(d&&d.ok));})
    .catch(function(e){done("无法连接服务器 — "+e+"(请确认能访问 "+O+")",false);});
  }
},500);
})();`;
  return "javascript:" + encodeURIComponent(code.replace(/\n\s*/g, ""));
}
