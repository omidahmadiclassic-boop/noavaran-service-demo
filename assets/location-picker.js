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
    const box=root.querySelector("[data-location-links]");
    if(!box)return;
    box.replaceChildren();
    if(!lat.value||!lon.value)return;
    const a=Number(lat.value),b=Number(lon.value);
    if(!Number.isFinite(a)||!Number.isFinite(b))return;
    const shareUrl="https://www.google.com/maps?q="+a+","+b;
    const shareText="موقعیت انتخاب‌شده: "+a.toFixed(6)+", "+b.toFixed(6)+"\\n"+shareUrl;
    const button=document.createElement("button");
    button.type="button";
    button.textContent="اشتراک‌گذاری موقعیت انتخاب‌شده";
    button.style.cssText="display:inline-flex;align-items:center;justify-content:center;margin:8px 0;padding:10px 15px;border:0;border-radius:10px;background:#087f8b;color:#fff;font:inherit;cursor:pointer";
    button.addEventListener("click",async()=>{
      try{
        if(navigator.share){
          await navigator.share({title:"موقعیت",text:"موقعیت انتخاب‌شده در نقشه ایران",url:shareUrl});
          msg("پنجره اشتراک‌گذاری باز شد.");
        }else if(navigator.clipboard&&navigator.clipboard.writeText){
          await navigator.clipboard.writeText(shareText);
          msg("لینک و مختصات موقعیت کپی شد؛ آن را در برنامه دلخواهتان ارسال کنید.");
        }else{
          const field=document.createElement("textarea");
          field.value=shareText;field.style.position="fixed";field.style.opacity="0";
          document.body.append(field);field.select();
          const copied=document.execCommand("copy");field.remove();
          msg(copied?"لینک و مختصات کپی شد؛ آن را در برنامه دلخواهتان ارسال کنید.":"امکان کپی خودکار نیست؛ مختصات: "+a.toFixed(6)+", "+b.toFixed(6));
        }
      }catch(error){
        if(error&&error.name==="AbortError")return;
        msg("اشتراک‌گذاری انجام نشد؛ دوباره تلاش کنید.");
      }
    });
    box.append(button);
  }
  const linkRow=url?.closest(".noavaran-location-tools");
  if(linkRow)linkRow.hidden=true;
  const parseButton=root.querySelector("[data-parse-location-url]");
  if(parseButton)parseButton.addEventListener("click",()=>{
    const point=parse(url?.value);
    if(!point){msg("مختصات از این لینک پیدا نشد. لینک کامل اشتراک‌گذاری مکان را وارد کنید؛ لینک کوتاه ممکن است نیاز به بازشدن در برنامه مبدأ داشته باشد.");return;}
    if(set(point[0],point[1]))links();
  });
  function showMap(){
    if(!modal||!mapNode){msg("پنجره نقشه در این صفحه در دسترس نیست.");return;}
    modal.hidden=false;
    document.body.style.overflow="hidden";
    msg("نقشه در حال بارگذاری است؛ روی محل دقیق خودتان بزنید یا نشانگر را جابه‌جا کنید.");
    leaflet().then(()=>{
      if(!map){
        map=window.L.map(mapNode,{zoomControl:true,scrollWheelZoom:true}).setView([32.4,53.7],5);
        window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{
          maxZoom:19,
          attribution:'&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
        }).addTo(map);
        map.on("click",event=>{
          const p=event.latlng;
          if(marker)marker.setLatLng(p);else marker=window.L.marker(p,{draggable:true}).addTo(map);
          marker.off("dragend").on("dragend",()=>{const p=marker.getLatLng();msg("نقطه انتخابی: "+p.lat.toFixed(6)+", "+p.lng.toFixed(6)+"؛ برای ثبت، «تأیید موقعیت» را بزنید.");});
          msg("نقطه انتخابی: "+p.lat.toFixed(6)+", "+p.lng.toFixed(6)+"؛ برای ثبت، «تأیید موقعیت» را بزنید.");
        });
      }
      const a=Number(lat.value),b=Number(lon.value);
      if(lat.value&&lon.value&&Number.isFinite(a)&&Number.isFinite(b)){
        if(marker)marker.setLatLng([a,b]);else marker=window.L.marker([a,b],{draggable:true}).addTo(map);
        map.setView([a,b],16);
      }else{
        if(marker){map.removeLayer(marker);marker=null;}
        map.setView([32.4,53.7],5);
      }
      setTimeout(()=>map.invalidateSize(true),120);
    }).catch(error=>msg(error.message||"نقشه بارگذاری نشد؛ اتصال اینترنت را بررسی کنید."));
  }
  const openButton=root.querySelector("[data-open-location-map]");
  if(openButton)openButton.addEventListener("click",showMap);
  const save=root.querySelector("[data-location-save]");
  if(save)save.addEventListener("click",()=>{
    if(!marker){msg("ابتدا روی نقشه محل خودتان را انتخاب کنید.");return;}
    const p=marker.getLatLng();
    if(set(p.lat,p.lng)){links();if(modal)modal.hidden=true;document.body.style.overflow="";msg("موقعیت شما تأیید و ثبت شد.");}
  });
  const close=root.querySelector("[data-close-location-map]");
  if(close)close.addEventListener("click",()=>{if(modal)modal.hidden=true;document.body.style.overflow="";});
  root.querySelectorAll("[data-location-gps]").forEach(button=>button.addEventListener("click",()=>{
    if(!navigator.geolocation){msg("موقعیت‌یابی در این مرورگر پشتیبانی نمی‌شود.");return;}
    msg("در حال دریافت موقعیت فعلی...");
    navigator.geolocation.getCurrentPosition(position=>{
      const a=position.coords.latitude,b=position.coords.longitude;
      if(modal&&!modal.hidden){
        if(map&&window.L){
          if(marker)marker.setLatLng([a,b]);else marker=window.L.marker([a,b],{draggable:true}).addTo(map);
          map.setView([a,b],17);
        }
        msg("موقعیت فعلی پیدا شد؛ برای ثبت آن «تأیید موقعیت» را بزنید.");
      }else if(set(a,b)){links();if(map)map.setView([a,b],16);}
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