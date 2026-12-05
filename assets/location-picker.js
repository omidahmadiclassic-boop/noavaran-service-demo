(()=>{ 
"use strict";
function parse(raw){
  const value=String(raw||"").trim();
  if(!value)return null;
  let decoded=value;
  try{decoded=decodeURIComponent(value)}catch{}
  const patterns=[
    /[?&](?:ll|latlng|destination|q)=(-?\d{1,2}(?:\.\d+)?)[,%2C]+(-?\d{1,3}(?:\.\d+)?)/i,
    /[?&](?:lat|latitude)=(-?\d{1,2}(?:\.\d+)?)[&;](?:lon|lng|longitude)=(-?\d{1,3}(?:\.\d+)?)/i,
    /@(-?\d{1,2}(?:\.\d+)?),\s*(-?\d{1,3}(?:\.\d+)?)/i,
    /(?:^|[/?#])(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)(?:[,/?#]|$)/
  ];
  for(const re of patterns){
    const m=decoded.match(re);
    if(m){
      const a=Number(m[1]),b=Number(m[2]);
      if(Number.isFinite(a)&&Number.isFinite(b)&&Math.abs(a)<=90&&Math.abs(b)<=180)return[a,b];
    }
  }
  try{
    const u=new URL(value);
    const a=u.searchParams.get("lat")||u.searchParams.get("latitude");
    const b=u.searchParams.get("lng")||u.searchParams.get("lon")||u.searchParams.get("longitude");
    if(a!==null&&b!==null){
      const lat=Number(a),lon=Number(b);
      if(Number.isFinite(lat)&&Number.isFinite(lon)&&Math.abs(lat)<=90&&Math.abs(lon)<=180)return[lat,lon];
    }
  }catch{}
  return null;
}
function loadAsset(kind,urls){
  return new Promise((resolve,reject)=>{
    let index=0;
    const next=()=>{
      if(index>=urls.length)return reject(new Error(kind==="css"?"بارگذاری ظاهر نقشه ممکن نشد.":"کتابخانه نقشه بارگذاری نشد؛ اتصال اینترنت را بررسی کنید."));
      const el=document.createElement(kind==="css"?"link":"script");
      if(kind==="css"){el.rel="stylesheet";el.href=urls[index];el.dataset.noavaranLeaflet="1";}
      else{el.src=urls[index];el.async=true;}
      const current=urls[index++];
      let settled=false;
      const timer=setTimeout(()=>{if(settled)return;settled=true;el.remove();next()},12000);
      el.onload=()=>{if(settled)return;settled=true;clearTimeout(timer);resolve()};
      el.onerror=()=>{if(settled)return;settled=true;clearTimeout(timer);el.remove();next()};
      document.head.append(el);
    };
    next();
  });
}
function leaflet(){
  if(window.L)return Promise.resolve();
  if(window.noavaranLeafletPromise)return window.noavaranLeafletPromise;
  const css=["https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.css","https://unpkg.com/leaflet@1.9.4/dist/leaflet.css","https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css"];
  const js=["https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.js","https://unpkg.com/leaflet@1.9.4/dist/leaflet.js","https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js"];
  window.noavaranLeafletPromise=loadAsset("css",css).then(()=>loadAsset("js",js)).then(()=>{
    if(!window.L)throw new Error("کتابخانه نقشه به‌درستی بارگذاری نشد.");
  }).catch(error=>{window.noavaranLeafletPromise=null;throw error});
  return window.noavaranLeafletPromise;
}
function init(root){
  const lat=document.getElementById(root.dataset.lat),lon=document.getElementById(root.dataset.lon);
  if(!lat||!lon)return;
  const status=root.querySelector("[data-location-status]");
  const url=root.querySelector("[data-location-url]");
  const address=root.dataset.address?document.getElementById(root.dataset.address):null;
  const modal=root.querySelector("[data-location-modal]");
  const mapNode=root.querySelector("[data-location-map]");
  let map=null,marker=null,tileFallbackUsed=false;
  const msg=value=>{if(status)status.textContent=value};
  function set(a,b){
    a=Number(a);b=Number(b);
    if(!Number.isFinite(a)||!Number.isFinite(b)||Math.abs(a)>90||Math.abs(b)>180){msg("مختصات معتبر نیست.");return false;}
    lat.value=a.toFixed(6);lon.value=b.toFixed(6);
    if(address&&!address.value.trim())address.value="موقعیت روی نقشه: "+a.toFixed(6)+", "+b.toFixed(6);
    msg("موقعیت انتخاب شد: "+a.toFixed(5)+", "+b.toFixed(5));
    if(map&&window.L){
      if(marker)marker.setLatLng([a,b]);else marker=window.L.marker([a,b]).addTo(map);
      map.setView([a,b],16);
    }
    return true;
  }
  function links(){
    if(!lat.value||!lon.value)return;
    const a=Number(lat.value),b=Number(lon.value);
    if(!Number.isFinite(a)||!Number.isFinite(b))return;
    const box=root.querySelector("[data-location-links]");
    if(!box)return;
    box.replaceChildren();
    [["نشان","https://neshan.org/maps?lat="+a+"&lng="+b],["بلد","https://balad.ir/?latitude="+a+"&longitude="+b],["Waze","https://waze.com/ul?ll="+encodeURIComponent(a+","+b)+"&navigate=yes"],["Google Maps","https://www.google.com/maps?q="+a+","+b]].forEach(([name,href])=>{
      const link=document.createElement("a");link.href=href;link.target="_blank";link.rel="noopener noreferrer";link.textContent=name;
      link.style.cssText="margin:5px;color:#087f8b;text-decoration:underline;display:inline-block";
      box.append(link);
    });
  }
  function appLaunchers(){
    const box=root.querySelector("[data-location-links]");
    if(!box)return;
    if(box.querySelector("[data-location-apps]"))return;
    const group=document.createElement("div");group.dataset.locationApps="1";
    group.style.cssText="display:flex;flex-wrap:wrap;gap:8px;margin:8px 0";
    [["باز کردن نشان","https://neshan.org/maps"],["باز کردن بلد","https://balad.ir"],["باز کردن Waze","https://waze.com/live-map/"]].forEach(([label,href])=>{
      const a=document.createElement("a");a.href=href;a.target="_blank";a.rel="noopener noreferrer";a.textContent=label;
      a.style.cssText="display:inline-block;padding:8px 11px;border:1px solid #9bb9c7;border-radius:9px;color:#087f8b;text-decoration:none;font-size:12px";
      group.append(a);
    });
    box.append(group);
  }
  appLaunchers();
  const parseButton=root.querySelector("[data-parse-location-url]");
  if(parseButton)parseButton.addEventListener("click",()=>{
    const point=parse(url?.value);
    if(!point){msg("مختصات از این لینک پیدا نشد. لینک کامل اشتراک‌گذاری مکان را وارد کنید؛ لینک کوتاه ممکن است نیاز به بازشدن در برنامه مبدأ داشته باشد.");return;}
    if(set(point[0],point[1]))links();
  });
  const openButton=root.querySelector("[data-open-location-map]");
  if(openButton)openButton.addEventListener("click",async()=>{
    if(!modal||!mapNode)return;
    modal.hidden=false;document.body.style.overflow="hidden";msg("در حال بارگذاری نقشه...");
    try{
      await leaflet();
      if(!map){
        map=window.L.map(mapNode,{scrollWheelZoom:true}).setView([35.7,51.4],5);
        let layer=window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:"© OpenStreetMap"}).addTo(map);
        let tileErrors=0;
        layer.on("tileerror",()=>{
          tileErrors++;
          if(tileErrors>=3&&!tileFallbackUsed){
            tileFallbackUsed=true;
            map.removeLayer(layer);
            layer=window.L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png",{maxZoom:19,subdomains:"abcd",attribution:"© OpenStreetMap © CARTO"}).addTo(map);
            layer.on("tileerror",()=>msg("نقشه بارگذاری نشد؛ ممکن است سرویس نقشه در شبکه شما در دسترس نباشد. لینک نشان یا بلد را وارد کنید."));
          }
        });
        map.on("click",event=>set(event.latlng.lat,event.latlng.lng));
      }
      if(lat.value&&lon.value)set(lat.value,lon.value);
      setTimeout(()=>{if(map)map.invalidateSize(true)},250);
      msg("روی نقطه موردنظر در نقشه بزنید تا موقعیت انتخاب شود.");
    }catch(error){msg(error.message||"نقشه باز نشد؛ اتصال اینترنت را بررسی کنید.");}
  });
  const save=root.querySelector("[data-location-save]");
  if(save)save.addEventListener("click",()=>{links();if(modal)modal.hidden=true;document.body.style.overflow="";});
  const close=root.querySelector("[data-close-location-map]");
  if(close)close.addEventListener("click",()=>{if(modal)modal.hidden=true;document.body.style.overflow="";});
  root.querySelectorAll("[data-location-gps]").forEach(button=>button.addEventListener("click",()=>{
    if(!navigator.geolocation){msg("موقعیت‌یابی در این مرورگر پشتیبانی نمی‌شود.");return;}
    msg("در حال دریافت موقعیت فعلی...");
    navigator.geolocation.getCurrentPosition(position=>{
      const a=position.coords.latitude,b=position.coords.longitude;
      if(set(a,b)){links();if(map)map.setView([a,b],16);}
    },error=>{
      const reason=error&&error.code===1?"اجازه دسترسی به موقعیت مکانی داده نشد.":error&&error.code===3?"دریافت موقعیت بیش از حد طول کشید.":"موقعیت فعلی دریافت نشد.";
      msg(reason+" مجوز Location مرورگر و فعال‌بودن GPS را بررسی کنید.");
    },{enableHighAccuracy:true,timeout:15000,maximumAge:30000});
  }));
  if(lat.value&&lon.value){set(lat.value,lon.value);links();}
}
function boot(){document.querySelectorAll("[data-noavaran-location-picker]").forEach(init);}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",boot,{once:true});else boot();
})();