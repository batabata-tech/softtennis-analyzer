const C='stn-v10',F=['./','index.html','manifest.json','icon.svg','analyzer.js'];
// 姿勢推定のライブラリ・モデル（CDN）は一度読んだら端末に保存し、オフラインでも使えるようにする
const CDN=/^https:\/\/(cdn\.jsdelivr\.net\/npm\/@mediapipe\/|storage\.googleapis\.com\/mediapipe-models\/)/;
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(F))));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C&&k!=='stn-cdn').map(k=>caches.delete(k))))));
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  if(CDN.test(e.request.url)){e.respondWith(caches.open('stn-cdn').then(c=>c.match(e.request).then(r=>r||fetch(e.request).then(res=>{if(res.ok)c.put(e.request,res.clone());return res}))));return}
  e.respondWith(fetch(e.request).then(r=>{const cp=r.clone();if(r.ok&&e.request.url.startsWith(self.location.origin))caches.open(C).then(c=>c.put(e.request,cp));return r}).catch(()=>caches.match(e.request)));
});
