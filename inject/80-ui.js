/* Изолированный поиск восстановленных записей. Не подменяет каталог и DOM Яндекс Музыки. */
(()=>{
  'use strict';
  const MAX_QUERY=160;
  const css=`
  :host{all:initial;--ink:#f4f3ef;--muted:#a6a8ad;--base:#0c0d0f;--layer:#17191c;--edge:#303237;--lime:#d9ff65;position:fixed;left:18px;bottom:calc(54px + env(safe-area-inset-bottom,0px));z-index:2147483646;color:var(--ink);font:13px/1.45 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color-scheme:dark;display:block;pointer-events:none}
  *{box-sizing:border-box}button,input{font:inherit}button{cursor:pointer}button:focus-visible,input:focus-visible{outline:2px solid var(--lime);outline-offset:3px}button:disabled,input:disabled{cursor:default;opacity:.5}[hidden]{display:none!important}.launcher,.panel{pointer-events:auto}
  .launcher{position:relative;width:46px;height:46px;padding:0;border:1px solid #2e2e2e;color:var(--ink);background:var(--base);border-radius:14px;box-shadow:0 6px 24px #0009;display:grid;place-items:center;cursor:pointer;touch-action:none;transition:border-color .15s,background .15s,box-shadow .15s}.launcher:hover{background:#151515;border-color:#4a4a4a}.launcher:active,.launcher.dragging{cursor:grabbing;box-shadow:0 10px 32px #000b}.launcher[aria-expanded=true]{border-color:#4a4a4a;background:#151515}.launcher .mark{width:32px;height:32px;border-radius:9px}.launch-count{position:absolute;top:-7px;right:-7px;font:700 9px/1.2 system-ui;background:#2a1d00;color:#ffb300;border:1px solid #5a3d00;border-radius:999px;padding:1px 4px;min-width:15px;text-align:center;pointer-events:none;box-shadow:0 2px 6px #0008}
  .mark,.brandmark{display:grid;place-items:center;flex:none;border-radius:8px;background:#050505;color:#ffb300;overflow:hidden;box-shadow:inset 0 0 0 1px #2a2a2a} .mark{width:29px;height:29px}.brandmark{width:36px;height:36px;border-radius:10px;box-shadow:inset 0 0 0 1px #333}.waves{display:flex;align-items:center;gap:2px}.waves i{display:block;width:2.5px;border-radius:5px;background:linear-gradient(180deg,#ffd21a,#f0a000);height:9px}.waves i:nth-child(2){height:15px}.waves i:nth-child(3){height:21px}.waves i:nth-child(4){height:10px}.waves i:nth-child(5){height:16px}.waves i:nth-child(6){height:8px}.brandmark .waves{gap:3px}.brandmark .waves i{width:3px;height:13px}.brandmark .waves i:nth-child(2){height:21px}.brandmark .waves i:nth-child(3){height:29px}.brandmark .waves i:nth-child(4){height:14px}.brandmark .waves i:nth-child(5){height:23px}.brandmark .waves i:nth-child(6){height:12px}
  .panel{position:absolute;bottom:calc(100% + 10px);left:var(--panel-shift,0px);width:374px;max-width:calc(100vw - 16px);max-height:min(65vh,560px,calc(100dvh - 156px));display:flex;flex-direction:column;border:1px solid var(--edge);border-radius:14px;background:var(--base);box-shadow:0 14px 54px #000b;overflow:hidden}.panel.below{top:calc(100% + 10px);bottom:auto}.panel.with-player{max-height:min(72vh,620px,calc(100dvh - 156px))}
  header{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding:15px 15px 13px;cursor:grab;touch-action:none}header.dragging{cursor:grabbing}.identity{display:flex;align-items:center;gap:10px;min-width:0}.title{margin:0;font-size:15px;line-height:1.25;font-weight:760;letter-spacing:-.3px}.close{border:1px solid #303237;background:#17191c;color:#bcc0c6;border-radius:7px;width:34px;height:34px;display:grid;place-items:center;flex:none;transition:background .15s,color .15s}.close:hover{background:#292c30;color:#fff}.close-symbol{font-size:20px;line-height:1;font-family:Arial,sans-serif}
  .search{display:flex;flex:none;gap:7px;padding:0 15px 11px}.search-wrap{display:flex;align-items:center;gap:9px;min-width:0;flex:1;background:var(--layer);border:1px solid #303237;border-radius:9px;padding:0 10px}.search-wrap:focus-within{border-color:#a6c45b}.search-icon{width:12px;height:12px;border:1.5px solid #9fa4aa;border-radius:50%;position:relative;flex:none;margin-right:2px;margin-bottom:2px}.search-icon:after{content:'';position:absolute;right:-5px;bottom:-3px;width:6px;height:1.5px;background:#9fa4aa;transform:rotate(45deg);border-radius:2px}.field{min-width:0;flex:1;background:transparent;border:0;color:var(--ink);padding:10px 0;outline:none!important;font-size:12px}.field::placeholder{color:#8e9299}.find{border:0;border-radius:8px;background:var(--lime);color:#161d0f;font-weight:780;padding:8px 13px;font-size:11px;transition:background .15s}.find:hover{background:#e8ffaf}
  .route{margin:0 15px 10px;align-self:flex-start;border:1px solid #34393a;border-radius:6px;background:#17191c;color:var(--lime);padding:5px 8px;font-size:10px;text-align:left}.route:hover{background:#222823}.resultsbar{display:flex;align-items:center;gap:8px;justify-content:space-between;min-height:30px;padding:0 15px 8px;flex:none}.status{color:var(--muted);font-size:11px;min-width:0;line-height:1.3;overflow-wrap:anywhere}.status.error,.play-status.error{color:#ffb5a1}.result-count{font-size:10px;line-height:1.4;font-weight:700;border-radius:6px;padding:3px 7px;border:1px solid #353d29;background:#171e12;color:var(--lime);white-space:nowrap;flex:none}
  .empty{color:var(--muted);margin:2px 15px 13px;padding:13px 10px;border:1px dashed #303237;border-radius:9px;text-align:center;font-size:11px;line-height:1.5}.empty strong{display:block;color:var(--ink);font-size:12px;margin-bottom:2px}
  .list{min-height:0;flex:0 1 auto;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:#373a40 transparent;padding:0 9px 8px}.row{display:flex;align-items:center;gap:10px;border-radius:9px;padding:9px 6px;min-height:61px;border:1px solid transparent;transition:background .12s,border-color .12s}.row+.row{box-shadow:0 -1px 0 #222428}.row:hover{background:#17191c;border-color:#26292e;box-shadow:none}.row:has(.play.active){background:#181d15;border-color:#37412b;box-shadow:none}
  .play{width:40px;height:40px;border:1px solid #33363b;border-radius:9px;background:#202226;color:var(--lime);font-weight:bold;flex:none;font-size:13px;display:grid;place-items:center;transition:background .15s,color .15s}.play:hover,.play.active{background:var(--lime);color:#111b09;border-color:var(--lime)}.glyph{display:inline-block;width:12px;height:12px;position:relative;flex:none}.glyph:before,.glyph:after{content:'';position:absolute}.glyph-play:before{left:3px;top:0;width:0;height:0;border-style:solid;border-width:6px 0 6px 9px;border-color:transparent transparent transparent currentColor}.glyph-pause:before,.glyph-pause:after{width:3px;height:12px;background:currentColor;border-radius:1px;left:2px;top:0}.glyph-pause:after{left:8px}.glyph-stop:before{inset:2px;border-radius:1px;background:currentColor}.glyph-volume:before{width:5px;height:5px;background:currentColor;left:0;top:4px}.glyph-volume:after{width:0;height:0;top:0;left:3px;border-width:6px 6px 6px 0;border-style:solid;border-color:transparent currentColor transparent transparent}.glyph-volume-mute:before{width:5px;height:5px;background:currentColor;left:0;top:4px}.glyph-volume-mute:after{width:13px;height:1.5px;border-radius:2px;background:currentColor;left:-1px;top:6px;transform:rotate(-45deg)}
  .track{overflow:hidden;flex:1;min-width:0}.track-name,.artist{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.track-name{font-weight:680;font-size:12.5px;letter-spacing:-.1px}.artist{font-size:11px;color:var(--muted);margin-top:3px}.meta{display:flex;align-items:flex-end;flex-direction:column;flex:none;gap:4px}.tag{display:flex;align-items:center;gap:4px;font-size:9px;font-weight:700;letter-spacing:.15px;line-height:1.3;border-radius:5px;padding:3px 5px;color:#c3c5ca;background:#23252a;border:1px solid #303237;white-space:nowrap}.tag.synthetic{color:var(--lime);background:#25301b;border-color:#3a4b29}.tag.synthetic:before{content:'';width:5px;height:5px;border-radius:50%;background:var(--lime)}.duration{font-size:10px;color:#a6a8ad;font-variant-numeric:tabular-nums}
  .now{border-top:1px solid #303237;padding:12px 15px 10px;background:var(--layer);flex:none}.now-head{display:flex;align-items:center;gap:8px;min-width:0}.now-info{min-width:0;flex:1}.now-kicker{font-size:9px;font-weight:750;letter-spacing:.7px;color:var(--lime);margin:0 0 3px}.now-name{margin:0;font-weight:720;font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.play-status{font-size:10px;line-height:1.35;color:var(--muted);margin:5px 0 8px;overflow-wrap:anywhere}
  .player-controls{display:flex;align-items:center;gap:9px}.main-play{display:grid;place-items:center;background:var(--lime);color:#17200f;border:0;border-radius:8px;width:40px;height:40px;flex:none}.main-play:hover{background:#e8ffaf}.timeline{display:flex;flex-direction:column;flex:1;min-width:0;gap:3px}.seek,.volume{width:100%;min-width:0;accent-color:var(--lime);cursor:pointer;height:10px;margin:0;padding:0}.time{display:flex;justify-content:space-between;color:var(--muted);font-size:9px;font-variant-numeric:tabular-nums}.control-icon{width:25px;height:25px;border:1px solid #34363b;border-radius:6px;background:#222428;color:#b9bdc2;display:grid;place-items:center;padding:0;flex:none}.control-icon:hover{color:var(--lime);background:#2b3026}.volume-group{display:flex;align-items:center;justify-content:center;gap:6px;flex:none}.volume-panel{display:flex;align-items:center;width:45px}.control-icon{width:30px;height:30px}.stop{width:34px;height:34px;padding:0;display:grid;place-items:center;border:1px solid #303237;background:#212328;border-radius:7px;color:#c2c5ca;flex:none}.stop:hover{color:#fff;background:#34363b}
  @media(max-width:480px){:host{left:8px;bottom:calc(60px + env(safe-area-inset-bottom,0px))}.panel{width:calc(100vw - 16px);max-height:min(58vh,calc(100dvh - 136px))}.panel.with-player{max-height:min(70vh,calc(100dvh - 136px))}.row{gap:8px}.tag{font-size:8px}.play{width:38px;height:38px}.brandmark{width:32px;height:32px}header{padding:12px 12px 10px}.search{padding:0 12px 9px}.resultsbar{padding:0 12px 7px}.now{padding:10px 12px}}
  @media(max-height:500px){.panel{overflow-y:auto}.list{min-height:110px;flex-shrink:0}.panel.with-player .list{min-height:90px}}
  @media(prefers-reduced-motion:reduce){*,*::before,*::after{transition:none!important;animation:none!important;scroll-behavior:auto!important}}
  .toolbar{display:flex;align-items:center;gap:7px;padding:0 15px 11px;flex:none}
  .tool{border:1px solid #34373d;background:#17191c;color:#d7dade;border-radius:8px;padding:7px 10px;font-size:10.5px;font-weight:650;display:inline-flex;align-items:center;gap:7px;transition:border-color .15s,background .15s,color .15s}
  .tool:hover{border-color:#5a7a2f;color:var(--lime)}
  .tool:disabled{opacity:.5;cursor:default}
  .tool.anti:before{content:'';width:6px;height:6px;border-radius:50%;background:#6b6f75;box-shadow:0 0 0 2px #6b6f7522;flex:none}
  .tool.anti[aria-pressed=true]{border-color:#5a7a2f;background:#1d2617;color:var(--lime)}
  .tool.anti[aria-pressed=true]:before{background:var(--lime);box-shadow:0 0 0 2px #d9ff6533}
  .tool.refresh{margin-left:auto}
  `;
  let host,ui,enabled=false,opened=false,dismissed=false,lastRoute='',lastSiteQuery='',lastDirectId='',querySeq=0,playSeq=0,debounce,currentId='',playingRow=null,activeQuery='',lastVolume=1,lastResults=[],nativeTimer=0,suppressClick=false,suppressTimer=0,posApplied=false;
  const DRAG_THRESHOLD=8;
  const POS_KEY='ymu:ui:pos:v1';
  const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=String(text);return n};
  const logo=cls=>{const box=el('span',cls),waves=el('span','waves');box.setAttribute('aria-hidden','true');for(let i=0;i<6;i++)waves.append(el('i'));box.append(waves);return box};
  function glyph(button,name){if(button.dataset.glyph===name)return;button.dataset.glyph=name;const icon=el('span','glyph glyph-'+name);icon.setAttribute('aria-hidden','true');button.replaceChildren(icon)}
  function iconButton(cls,icon,label){const b=el('button',cls);b.type='button';b.setAttribute('aria-label',label);b.title=label;glyph(b,icon);return b}
  const clamp=(v,min,max)=>Math.min(Math.max(v,min),max);
  function moveHost(x,y){if(!host)return;host.style.left=Math.round(x)+'px';host.style.top=Math.round(y)+'px';host.style.right='auto';host.style.bottom='auto'}
  function savePos(x,y){try{localStorage.setItem(POS_KEY,JSON.stringify({x:Math.round(x),y:Math.round(y)}))}catch{}}
  function restorePos(){
    if(!host||posApplied)return;posApplied=true;
    let p=null;try{p=JSON.parse(localStorage.getItem(POS_KEY)||'null')}catch{}
    if(!p||!Number.isFinite(p.x)||!Number.isFinite(p.y))return;
    const w=host.offsetWidth||46,h=host.offsetHeight||46;
    moveHost(clamp(p.x,8,Math.max(8,innerWidth-w-8)),clamp(p.y,8,Math.max(8,innerHeight-h-8)))
  }
  function placePanel(){
    if(!ui?.panel||ui.panel.hidden)return;
    const p=ui.panel,hr=host.getBoundingClientRect();
    p.classList.remove('below');
    p.style.maxHeight='';
    p.style.setProperty('--panel-shift','0px');
    const h=p.offsetHeight,spaceAbove=Math.max(0,hr.top-18),spaceBelow=Math.max(0,innerHeight-hr.bottom-18);
    const below=spaceBelow>spaceAbove;
    p.classList.toggle('below',below);
    const space=below?spaceBelow:spaceAbove;
    if(h>space)p.style.maxHeight=Math.max(180,Math.round(space))+'px';
    const r=p.getBoundingClientRect();
    let shift=0;
    if(r.right>innerWidth-8)shift=innerWidth-8-r.right;
    if(r.left+shift<8)shift=8-r.left;
    p.style.setProperty('--panel-shift',Math.round(shift)+'px')
  }
  function clampHost(){
    if(!host)return;
    const r=host.getBoundingClientRect(),w=host.offsetWidth,h=host.offsetHeight;
    const x=clamp(r.left,8,Math.max(8,innerWidth-w-8)),y=clamp(r.top,8,Math.max(8,innerHeight-h-8));
    if(x!==r.left||y!==r.top)moveHost(x,y);
    placePanel()
  }
  function setupDrag(handle,markClick,ignoreInteractive){
    let st=null;
    handle.addEventListener('pointerdown',(e)=>{
      if(e.button!==0||e.isPrimary===false)return;
      if(ignoreInteractive&&e.target instanceof Element&&e.target.closest('button,input,a,summary,select,textarea'))return;
      if(markClick){suppressClick=false;clearTimeout(suppressTimer)}
      const r=host.getBoundingClientRect();
      st={id:e.pointerId,x:e.clientX,y:e.clientY,left:r.left,top:r.top,moved:false};
      try{handle.setPointerCapture(e.pointerId)}catch{}
    });
    handle.addEventListener('pointermove',(e)=>{
      if(!st||e.pointerId!==st.id)return;
      const dx=e.clientX-st.x,dy=e.clientY-st.y;
      if(!st.moved){
        if(Math.hypot(dx,dy)<DRAG_THRESHOLD)return;
        st.moved=true;handle.classList.add('dragging');document.documentElement.style.userSelect='none'
      }
      e.preventDefault();
      const w=host.offsetWidth,h=host.offsetHeight;
      moveHost(clamp(st.left+dx,8,Math.max(8,innerWidth-w-8)),clamp(st.top+dy,8,Math.max(8,innerHeight-h-8)))
    });
    const finish=(e)=>{
      if(!st||e.pointerId!==st.id)return;
      const moved=st.moved;st=null;
      handle.classList.remove('dragging');document.documentElement.style.userSelect='';
      if(moved){
        if(markClick){
          // Гасим только тот клик, который браузер может выдать сразу после перетаскивания,
          // и снимаем флаг по таймеру, чтобы он не «съел» следующий обычный клик.
          suppressClick=true;clearTimeout(suppressTimer);
          suppressTimer=setTimeout(()=>{suppressClick=false},400)
        }
        const r=host.getBoundingClientRect();
        savePos(r.left,r.top);placePanel()
      }
      try{handle.releasePointerCapture(e.pointerId)}catch{}
    };
    handle.addEventListener('pointerup',finish);
    handle.addEventListener('pointercancel',finish)
  }
  const clean=v=>String(v??'').trim().slice(0,MAX_QUERY);
  const isId=v=>/^\d{1,20}$/.test(String(v??''));
  function routeInfo(){
    try{
      const u=new URL(location.href), match=u.pathname.match(/(?:^|\/)track\/(\d{1,20})(?:\/|$)/);
      if(/^\/search(?:\/|$)/.test(u.pathname))return {query:clean(u.searchParams.get('text')??u.searchParams.get('query')??u.searchParams.get('q')??''),id:''};
      return {query:'',id:match?.[1]||''};
    }catch{return {query:'',id:''}}
  }
  function isSearchField(n){
    if(!(n instanceof HTMLInputElement)||n.disabled||n.readOnly||['password','email','tel','url','number','hidden'].includes(n.type))return false;
    const hint=[n.type,n.getAttribute('role'),n.name,n.id,n.getAttribute('placeholder'),n.getAttribute('aria-label'),n.getAttribute('data-testid')].filter(Boolean).join(' ').toLowerCase();
    return /search|поиск|искать/.test(hint)||(/^\/search(?:\/|$)/.test(location.pathname)&&(n.name==='text'||n.name==='q'))
  }
  function setStatus(s,error=false){ui.status.textContent=s;ui.status.classList.toggle('error',error)}
  function setPlayStatus(s,error=false){ui.playStatus.textContent=s;ui.playStatus.classList.toggle('error',error)}
  function setOpened(on){opened=Boolean(on);ui.panel.hidden=!opened;ui.launcher.setAttribute('aria-expanded',String(opened));if(opened)requestAnimationFrame(placePanel)}
  function compactCount(n){if(n<1000)return String(n);const k=n/1000;return (k>=10?Math.round(k):Math.round(k*10)/10)+'k'}
  function updateLauncher(n){
    n=Math.max(0,Number(n)||0);ui.launchCount.hidden=!n;ui.launchCount.textContent=compactCount(n);
    ui.resultCount.hidden=!n;ui.resultCount.textContent=n.toLocaleString('ru-RU');
    ui.launcher.setAttribute('aria-label',n?'Yunex — найдено '+n+' восстановленных треков':'Yunex — восстановленные треки');
    ui.launcher.title=n?'Yunex — '+n+' восстановленных треков · клик — открыть':'Yunex · клик — открыть, потяни — переместить'
  }
  function showEmpty(show,primary='Запись не найдена',secondary='Попробуй другое название, исполнителя или ID.'){
    ui.empty.hidden=!show;ui.emptyTitle.textContent=primary;ui.emptyBody.textContent=secondary
  }
  function formatTime(s){s=Number(s);s=Number.isFinite(s)?Math.max(0,Math.floor(s)):0;return s>=3600?Math.floor(s/3600)+':'+String(Math.floor(s/60)%60).padStart(2,'0')+':'+String(s%60).padStart(2,'0'):Math.floor(s/60)+':'+String(s%60).padStart(2,'0')}
  function selectPlayer(show){ui.now.hidden=!show;ui.panel.classList.toggle('with-player',show)}
  function nativeState(){try{return __YMU.native?.state()||null}catch{return null}}
  function setRow(button,active,playing){
    if(!button)return;
    button.classList.toggle('active',active);
    button.setAttribute('aria-pressed',String(active));
    const title=button.dataset.trackTitle||'трек';
    if(active){glyph(button,playing?'pause':'play');button.setAttribute('aria-label',(playing?'Пауза: ':'Воспроизвести: ')+title)}
    else{glyph(button,'play');button.setAttribute('aria-label','Воспроизвести: '+title)}
  }
  function updateControls(){
    const s=nativeState(),available=Boolean(enabled&&s&&currentId),playing=Boolean(available&&s.playing);
    ui.playerControls.hidden=!available;ui.mainPlay.disabled=!available;
    glyph(ui.mainPlay,playing?'pause':'play');ui.mainPlay.setAttribute('aria-label',playing?'Пауза':'Воспроизвести');
    ui.mainPlay.setAttribute('aria-pressed',String(playing));
    if(playingRow)setRow(playingRow,true,playing);
    const total=available?Number(s.duration)||0:0,current=available?Number(s.position)||0:0,seekable=total>0;
    ui.seek.disabled=!seekable;ui.seek.value=seekable?String(Math.round(Math.min(1,Math.max(0,current/total))*1000)):'0';
    ui.timeCurrent.textContent=formatTime(current);ui.timeTotal.textContent=seekable?formatTime(total):'0:00';
    const volume=available&&Number.isFinite(Number(s.volume))?Number(s.volume):lastVolume,muted=volume===0;
    ui.volume.value=String(Math.round(Math.max(0,Math.min(1,volume))*100));
    glyph(ui.mute,muted?'volume-mute':'volume');ui.mute.setAttribute('aria-label',muted?'Включить звук':'Выключить звук');ui.mute.setAttribute('aria-pressed',String(muted));
    if(available&&s.title)ui.nowName.textContent=s.title+(s.artists?' · '+s.artists:'')
  }
  async function toggleAudio(){
    if(!enabled||!currentId)return;
    const seq=playSeq;
    try{await __YMU.native.toggle()}catch{}
    if(seq===playSeq&&enabled)setTimeout(updateControls,120)
  }
  function seekAudio(){
    if(!enabled||!currentId)return;
    const s=nativeState(),total=s?Number(s.duration)||0:0,v=Number(ui.seek.value);
    if(!total||!Number.isFinite(v))return;
    try{__YMU.native.seek(total*Math.min(1000,Math.max(0,v))/1000)}catch{}
    updateControls()
  }
  function setVolume(){
    if(!enabled)return;
    const value=Number(ui.volume.value);if(!Number.isFinite(value))return;
    const v=Math.max(0,Math.min(100,value))/100;
    try{__YMU.native.volume(v);if(v>0)lastVolume=v}catch{}
    updateControls()
  }
  function toggleMute(){
    if(!enabled)return;
    const s=nativeState(),cur=s&&Number.isFinite(Number(s.volume))?Number(s.volume):lastVolume;
    try{__YMU.native.volume(cur>0?0:(lastVolume||1));if(cur>0)lastVolume=cur}catch{}
    updateControls()
  }
  function stopAudio(message='',keepNow=false){
    playSeq++;currentId='';
    if(playingRow)setRow(playingRow,false,false);playingRow=null;
    try{__YMU.native?.pause()}catch{}
    selectPlayer(keepNow);updateControls();
    if(message)setPlayStatus(message)
  }
  function markActive(button){
    if(playingRow&&playingRow!==button)setRow(playingRow,false,false);
    playingRow=button;if(button)setRow(button,true,true)
  }
  async function send(msg){
    try{
      if(!msg||typeof msg.type!=='string')return {ok:false};
      if(msg.type==='search')return await __YMU.catalog.search(msg.query);
      return {ok:false,error:'Недопустимый запрос'};
    }catch(e){return {ok:false,error:String(e?.message||e)}}
  }
  async function play(record,button){
    if(!enabled||!isId(record.id))return;
    if(currentId===record.id){await toggleAudio();return}
    const list=lastResults.length?lastResults:[record];
    let index=list.findIndex(x=>String(x.id)===String(record.id));
    if(index<0)index=0;
    stopAudio();
    const seq=playSeq;currentId=record.id;markActive(button);
    selectPlayer(true);ui.nowName.textContent=record.title+(record.artists?' · '+record.artists:'');
    setPlayStatus('Открываем в плеере Яндекс Музыки…');
    const r=await __YMU.native.play(list,index);
    if(seq!==playSeq||!enabled)return;
    if(!r||!r.ok){stopAudio('',true);setPlayStatus(r?.error||'Не удалось запустить трек.',true);return}
    setPlayStatus('Играет в Яндекс Музыке · поток');
    setTimeout(updateControls,150)
  }
  function duration(ms){
    const sec=Math.floor(Number(ms)/1000);
    return Number.isFinite(sec)&&sec>0&&sec<36000?Math.floor(sec/60)+':'+String(sec%60).padStart(2,'0'):''
  }
  function renderResults(results){
    ui.list.replaceChildren();
    lastResults=Array.isArray(results)?results.filter(x=>x&&isId(x.id)).slice(0,200):[];
    for(const item of results){
      if(!item||!isId(item.id))continue;
      const rec={id:String(item.id),title:clean(item.title)||'Трек '+item.id,artists:clean(Array.isArray(item.artists)?item.artists.join(', '):item.artists),synthetic:item.synthetic===true,durationMs:item.durationMs};
      const row=el('div','row'),button=iconButton('play','play','Воспроизвести '+rec.title),track=el('div','track'),name=el('span','track-name',rec.title),artist=el('span','artist',rec.artists||'Неизвестный исполнитель'),meta=el('div','meta'),tag=el('span','tag'+(rec.synthetic?' synthetic':''),rec.synthetic?'ВОССТАНОВЛЕН':'ИЗ БАЗЫ');
      button.dataset.trackTitle=rec.title;button.dataset.trackId=rec.id;button.setAttribute('aria-pressed','false');tag.title=rec.synthetic?'Восстановленная запись из внешней базы, не часть каталога Яндекса':'Альтернативная версия из внешней базы';
      name.title=rec.title;artist.title=rec.artists;track.append(name,artist);meta.append(tag);
      const time=duration(rec.durationMs);if(time)meta.append(el('span','duration',time));
      row.append(button,track,meta);ui.list.append(row);
      if(currentId===rec.id){if(playingRow&&playingRow!==button)setRow(playingRow,false,false);playingRow=button;setRow(button,true,true)}
      button.addEventListener('click',()=>play(rec,button))
    }
  }
  async function search(q,{automatic=false,force=false}={}){
    q=clean(q);if(!enabled||(!opened&&!automatic))return;
    clearTimeout(debounce);
    if(!force&&activeQuery===q&&ui.list.childElementCount>0){if(automatic&&!dismissed)setOpened(true);return}
    activeQuery=q;const seq=++querySeq;
    setStatus('Поиск в базе…');showEmpty(false);ui.list.replaceChildren();updateLauncher(0);
    const r=await send({type:'search',query:q});
    if(seq!==querySeq||!enabled)return;
    if(!r?.ok){setStatus(r?.error||'База недоступна.',true);showEmpty(true,'Не удалось выполнить поиск','Проверь соединение и повтори запрос.');return}
    const rows=Array.isArray(r.results)?r.results.slice(0,50):[],total=Math.max(rows.length,Number.isFinite(r.total)?r.total:0);
    renderResults(rows);updateLauncher(total);
    setStatus(total>0?(total>rows.length?'Показано '+rows.length+' из '+total:'Результаты из локальной базы'):q?'Ничего не найдено':'Каталог пуст');
    showEmpty(!total,q?'Запись не найдена':'Нет доступных записей',q?'Попробуй другое название, исполнителя или ID.':'Обнови базу расширения и повтори поиск.');
    if(automatic&&total>0&&rows.length>0&&!dismissed)setOpened(true)
  }
  function queueSearch(q,automatic=false,force=false){clearTimeout(debounce);querySeq++;debounce=setTimeout(()=>search(q,{automatic,force}),250)}
  function manualOpen(allowEmpty=false){
    dismissed=false;setOpened(true);
    if(!enabled){
      ui.input.value='';updateLauncher(0);ui.list.replaceChildren();
      setStatus('Антицензура выключена');
      showEmpty(true,'Антицензура выключена','Нажми кнопку «Антицензура» выше — база загрузится автоматически.');
      ui.input.focus({preventScroll:true});return
    }
    const route=routeInfo(),q=clean(ui.input.value)||(!allowEmpty?route.id:'')||route.query;
    ui.input.value=q;search(q,{force:true});ui.input.focus({preventScroll:true})
  }
  function syncSite(force=false){
    if(!enabled)return;
    const href=location.href;if(!force&&href===lastRoute)return;lastRoute=href;
    const route=routeInfo();lastDirectId=route.id;
    ui.route.hidden=!lastDirectId;
    if(route.query!==lastSiteQuery||force){
      lastSiteQuery=route.query;
      if(route.query){ui.input.value=route.query;queueSearch(route.query,true,true)}
      else if(opened&&force)queueSearch(ui.input.value,false,true)
      else {clearTimeout(debounce);querySeq++;updateLauncher(0);activeQuery='';ui.list.replaceChildren();if(opened){setStatus('Введи название или артиста');showEmpty(false)}}
    }
  }
  function resetPlayer(){
    playSeq++;currentId='';
    if(playingRow)setRow(playingRow,false,false);playingRow=null;
    selectPlayer(false);updateControls();
  }
  function applyEnabled(on){
    on=on===true;const was=enabled;enabled=on;
    if(host){host.hidden=false;host.style.removeProperty('display')}
    if(!enabled){clearTimeout(debounce);querySeq++;activeQuery='';if(ui){updateLauncher(0);ui.list.replaceChildren();resetPlayer();setStatus('Антицензура выключена');showEmpty(false)}return}
    if(!was)syncSite(true)
  }
  function buildToolbar(){
    const bar=el('div','toolbar');
    const anti=el('button','tool anti');anti.type='button';anti.append(el('span',null,'Антицензура'));
    const refresh=el('button','tool refresh','Обновить базу');refresh.type='button';
    anti.addEventListener('click',()=>__YMU.settings.set({enabled:!__YMU.settings.all().enabled}));
    refresh.addEventListener('click',()=>refreshBase(refresh));
    bar.append(anti,refresh);
    return {bar,anti,refresh};
  }
  async function refreshBase(button){
    if(button.disabled)return;
    button.disabled=true;button.textContent='Обновление…';
    try{await __YMU.catalog.refresh()}catch{}
    button.disabled=false;button.textContent='Обновить базу';
  }
  function updateAnti(on){
    if(!ui?.anti)return;
    on=on===true;
    ui.anti.setAttribute('aria-pressed',String(on));
    ui.anti.title=on?'Антицензура включена':'Антицензура выключена';
  }
  function mount(){
    if(host||!document.documentElement)return;
    host=el('div');host.dataset.fkRestoreRoot='true';host.hidden=true;host.style.setProperty('display','none','important');
    const root=host.attachShadow({mode:'closed'}), style=el('style',null,css);
    const launcher=el('button','launcher'),mark=logo('mark'),launchCount=el('span','launch-count');
    launcher.type='button';launcher.draggable=false;launcher.setAttribute('aria-expanded','false');launcher.setAttribute('aria-label','Yunex — восстановленные треки');launcher.title='Yunex · клик — открыть, потяни — переместить';launchCount.hidden=true;launcher.append(mark,launchCount);
    const panel=el('section','panel');panel.hidden=true;panel.setAttribute('aria-label','Yunex — восстановленные треки');panel.setAttribute('role','region');
    const header=el('header'),identity=el('div','identity'),brand=logo('brandmark'),heading=el('div'),title=el('h2','title','Yunex'),close=el('button','close');
    close.type='button';close.setAttribute('aria-label','Свернуть');close.title='Свернуть (Esc)';const closeSign=el('span','close-symbol','×');closeSign.setAttribute('aria-hidden','true');close.append(closeSign);heading.append(title);identity.append(brand,heading);header.append(identity,close);
    const form=el('form','search'),searchWrap=el('div','search-wrap'),searchIcon=el('span','search-icon'),input=el('input','field'),find=el('button','find','Найти');searchIcon.setAttribute('aria-hidden','true');input.type='search';input.maxLength=MAX_QUERY;input.placeholder='Трек, артист или ID';input.setAttribute('aria-label','Поиск в базе');find.type='submit';searchWrap.append(searchIcon,input);form.append(searchWrap,find);
    const route=el('button','route','Найти текущий трек по ID');route.type='button';route.hidden=true;
    const resultsBar=el('div','resultsbar'),status=el('div','status','Введи название или артиста'),resultCount=el('span','result-count');status.setAttribute('aria-live','polite');resultCount.hidden=true;resultCount.setAttribute('aria-label','Число результатов');resultsBar.append(status,resultCount);
    const list=el('div','list'),empty=el('div','empty'),emptyTitle=el('strong'),emptyBody=el('span');empty.hidden=true;empty.append(emptyTitle,emptyBody);
    const now=el('div','now'),nowHead=el('div','now-head'),nowInfo=el('div','now-info'),nowKicker=el('p','now-kicker','ПЛЕЕР ЯНДЕКС МУЗЫКИ'),nowName=el('p','now-name'),playStatus=el('p','play-status'),stop=iconButton('stop','stop','Остановить');
    now.hidden=true;playStatus.setAttribute('aria-live','polite');nowInfo.append(nowKicker,nowName);nowHead.append(nowInfo,stop);
    const playerControls=el('div','player-controls'),mainPlay=iconButton('main-play','play','Воспроизвести'),timeline=el('div','timeline'),seek=el('input','seek'),time=el('div','time'),timeCurrent=el('span','time-current','0:00'),timeTotal=el('span','time-total','0:00'),volumeGroup=el('div','volume-group'),mute=iconButton('control-icon mute','volume','Выключить звук'),volumePanel=el('div','volume-panel'),volume=el('input','volume');
    mainPlay.disabled=true;mainPlay.setAttribute('aria-pressed','false');seek.type='range';seek.min='0';seek.max='1000';seek.step='1';seek.value='0';seek.disabled=true;seek.setAttribute('aria-label','Позиция воспроизведения');time.append(timeCurrent,timeTotal);timeline.append(seek,time);volume.type='range';volume.min='0';volume.max='100';volume.step='1';volume.value='100';volume.setAttribute('aria-label','Громкость');volumePanel.append(volume);mute.setAttribute('aria-pressed','false');volumeGroup.append(mute,volumePanel);playerControls.append(mainPlay,timeline,volumeGroup);playerControls.hidden=true;
    now.append(nowHead,playStatus,playerControls);
    const toolbar=buildToolbar();
    panel.append(header,form,route,resultsBar,toolbar.bar,list,empty,now);root.append(style,panel,launcher);document.documentElement.append(host);
    ui={panel,launcher,launchCount,resultCount,input,route,status,list,empty,emptyTitle,emptyBody,now,nowName,playStatus,playerControls,mainPlay,seek,timeCurrent,timeTotal,volume,mute,anti:toolbar.anti,refresh:toolbar.refresh};
    launcher.addEventListener('click',()=>{if(suppressClick){suppressClick=false;return}if(opened){dismissed=true;setOpened(false)}else manualOpen()});
    setupDrag(launcher,true,false);
    setupDrag(header,false,true);
    close.addEventListener('click',()=>{dismissed=true;setOpened(false);launcher.focus({preventScroll:true})});
    form.addEventListener('submit',e=>{e.preventDefault();search(input.value,{force:true})});
    input.addEventListener('input',()=>queueSearch(input.value,false,true));
    route.addEventListener('click',()=>{if(lastDirectId){input.value=lastDirectId;search(lastDirectId,{force:true})}});
    stop.addEventListener('click',()=>stopAudio('Остановлено'));mainPlay.addEventListener('click',()=>toggleAudio());seek.addEventListener('input',seekAudio);volume.addEventListener('input',setVolume);mute.addEventListener('click',toggleMute);
    panel.addEventListener('keydown',e=>{if(e.key==='Escape'){dismissed=true;setOpened(false);launcher.focus({preventScroll:true})}});
    updateAnti(__YMU.settings.all().enabled);
    __YMU.settings.onChange((changes)=>{updateAnti(__YMU.settings.all().enabled);if(changes.enabled)applyEnabled(changes.enabled.newValue)});
    applyEnabled(__YMU.settings.all().enabled);
    restorePos();
    __YMU.catalog.onChange(()=>{if(enabled&&(opened||lastSiteQuery))queueSearch(ui.input.value,!!lastSiteQuery,true)});
    document.addEventListener('input',e=>{if(!enabled||!isSearchField(e.target))return;const q=clean(e.target.value);if(!q){lastSiteQuery='';clearTimeout(debounce);querySeq++;activeQuery='';ui.input.value='';ui.list.replaceChildren();updateLauncher(0);if(opened){setStatus('Введи название или артиста');showEmpty(false)};return}lastSiteQuery=q;ui.input.value=q;queueSearch(q,true,true)},true);
    window.addEventListener('popstate',()=>syncSite());window.addEventListener('hashchange',()=>syncSite());
    window.addEventListener('resize',clampHost);
    window.addEventListener('pagehide',()=>stopAudio());
    nativeTimer=setInterval(()=>{if(enabled&&currentId)updateControls()},700);
    setInterval(()=>{if(!host.isConnected&&document.documentElement)document.documentElement.append(host);syncSite()},850);
  }
  if(document.documentElement)mount();else document.addEventListener('DOMContentLoaded',mount,{once:true});
  globalThis.__YMU=globalThis.__YMU||{};
  globalThis.__YMU.uiOpen=()=>manualOpen(true);
  globalThis.__YMU.uiSearch=(q)=>search(q,{force:true,automatic:true});
  globalThis.__YMU.uiPlay=(id)=>{
    const rec=(lastResults||[]).find(x=>String(x.id)===String(id));
    if(!rec)return Promise.resolve({ok:false,error:'Нет в результатах поиска'});
    const btn=ui&&ui.list?[...ui.list.querySelectorAll('.play')].find(b=>b.dataset.trackId===String(id)):null;
    return Promise.resolve(play(rec,btn)).then(()=>({ok:true}),e=>({ok:false,error:String(e?.message||e)}))
  };
  globalThis.__YMU.uiState=()=>{
    const s=nativeState();
    return {
      open:opened, currentId, hasBlob:false,
      paused:s?!(s.playing):null,
      time:s?Number(s.position)||0:0,
      duration:s?Number(s.duration)||0:0,
      error:0,
      status:ui&&ui.playStatus?ui.playStatus.textContent:'',
      native:s
    }
  };
})();
