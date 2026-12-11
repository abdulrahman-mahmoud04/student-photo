/* كاش بسيط بيخلّي الصفحة تفتح أوفلاين بعد أول زيارة.
   لو عدّلت الموقع وغيّرت رقم النسخة، الكاش القديم بيتمسح.
   الملفات اللي بتتغير مع كل بناء (JS وCSS وJSON) بتتجاب من الشبكة الأول
   عشان نسخة قديمة ما تعلقش على الموبايل؛ الصور والخطوط والموديلات بتتجاب من الكاش. */
var CACHE='exam-photo-v6';
var SHELL=['./','./index.html','./manifest.webmanifest','./icons/icon-192.png','./icons/icon-512.png','./icons/apple-touch-icon.png'];

self.addEventListener('install',function(e){
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(function(c){return c.addAll(SHELL);}).catch(function(){}));
});
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(ks){
    return Promise.all(ks.map(function(k){return k===CACHE?null:caches.delete(k);}));
  }).then(function(){return self.clients.claim();}));
});

function isStableAsset(url){
  return /\.(png|jpe?g|webp|gif|svg|ico|bmp|woff2?|ttf|otf|onnx|wasm)$/i.test(url.pathname);
}

function put(req,res){
  if(!res||res.status!==200||res.type==='opaque')return res;
  var c=res.clone();
  caches.open(CACHE).then(function(x){x.put(req,c);}).catch(function(){});
  return res;
}

function networkFirst(req,isHTML){
  return fetch(req,{cache:'no-store'}).then(function(r){
    return put(req,r);
  }).catch(function(){
    return caches.match(req).then(function(hit){
      if(hit)return hit;
      if(isHTML)return caches.match('./index.html');
      return Response.error();
    });
  });
}

function cacheFirst(req){
  return caches.match(req).then(function(hit){
    if(hit)return hit;
    return fetch(req).then(function(r){return put(req,r);});
  });
}

self.addEventListener('fetch',function(e){
  var req=e.request;
  if(req.method!=='GET')return;
  var url;
  try{url=new URL(req.url);}catch(err){return;}
  if(url.origin!==location.origin)return;
  var isHTML=req.mode==='navigate'||(req.headers.get('accept')||'').indexOf('text/html')>=0;
  if(isHTML){e.respondWith(networkFirst(req,true));return;}
  if(isStableAsset(url)){e.respondWith(cacheFirst(req));return;}
  e.respondWith(networkFirst(req,false));
});
