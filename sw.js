/* كاش بسيط بيخلّي الصفحة تفتح أوفلاين بعد أول زيارة.
   لو عدّلت الموقع وغيّرت رقم النسخة، الكاش القديم بيتمسح. */
var CACHE='exam-photo-v5';

self.addEventListener('install',function(e){
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function(c){return c.addAll(['./','./index.html','./manifest.webmanifest','./icons/icon-192.png','./icons/icon-512.png','./icons/apple-touch-icon.png']);}).catch(function(){}));
});
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(ks){
    return Promise.all(ks.map(function(k){return k===CACHE?null:caches.delete(k);}));
  }).then(function(){return self.clients.claim();}));
});
self.addEventListener('fetch',function(e){
  var req=e.request;
  if(req.method!=='GET')return;
  var url;
  try{url=new URL(req.url);}catch(err){return;}
  if(url.origin!==location.origin)return;
  var isHTML=req.mode==='navigate'||(req.headers.get('accept')||'').indexOf('text/html')>=0;
  if(isHTML){
    e.respondWith(fetch(req).then(function(r){
      var c=r.clone();caches.open(CACHE).then(function(x){x.put(req,c);});
      return r;
    }).catch(function(){
      return caches.match(req).then(function(r){return r||caches.match('./index.html');});
    }));
    return;
  }
  e.respondWith(caches.match(req).then(function(hit){
    if(hit)return hit;
    return fetch(req).then(function(r){
      if(r&&r.status===200){var c=r.clone();caches.open(CACHE).then(function(x){x.put(req,c);});}
      return r;
    });
  }));
});
