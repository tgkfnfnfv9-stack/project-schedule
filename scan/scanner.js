/* バーコード読取（barcode-scan のスキャン部分と同じ処理）
   - 読み取りエンジン：zxing-wasm 3.1.0（scan/zxing-reader.js ＋ scan/zxing_reader.wasm、このサイト内）
   - 中央の帯（等倍）と全体を、未加工・明暗補正で交互に読む
   - 同じ番号を別フレームで2回読んでから決定
   - ピント（連続AF・中央）、動画で読めない時は高画質の静止画で補助
   読めた番号は scanFound(code)（index.html）へ渡す。 */
(function(){
'use strict';
const MACHINE_CODE_RE=/^[A-Z][0-9]{6}$/;
const READER_OPTS={
  formats:['Code128','Code39'],
  tryHarder:true,
  tryRotate:true,
  tryInvert:true,
  tryDownscale:true,
  downscaleFactor:2,
  downscaleThreshold:1800,
  tryDenoise:true,
  minLineCount:1,
  maxNumberOfSymbols:4,
};
const el=id=>document.getElementById(id);
const scanner=el('scanner'), cameraVideo=el('cameraVideo'), scannerMessage=el('scannerMessage');
const scanBtn=el('scanBtn');
let readBarcodes=null, libLoading=null;
let decoderQueue=Promise.resolve();
let cameraSession=null;
let fileScanBusy=false, fileScanSession=null;

function say(text){ const m=el('msg'); if(m) m.textContent=text; }

/* エンジンは最初に1回だけ読み込む（同じサイト内のファイル。以後はブラウザが保存） */
const scriptBase=(document.currentScript&&document.currentScript.src)||location.href;
function initLib(){
  if(readBarcodes) return Promise.resolve();
  if(!libLoading){
    libLoading=(async()=>{
      const mod=await import(new URL('zxing-reader.js',scriptBase).href);
      const res=await fetch(new URL('zxing_reader.wasm',scriptBase).href);
      if(!res.ok) throw new Error('wasm '+res.status);
      const wasmBytes=new Uint8Array(await res.arrayBuffer());
      await mod.prepareZXingModule({overrides:{wasmBinary:wasmBytes},fireImmediately:true});
      readBarcodes=mod.readBarcodes;
    })().catch(error=>{libLoading=null;throw error;});
  }
  return libLoading;
}

// 写真とカメラ、終了直後の再スキャンでWASMを同時実行しない。
function decodeBarcodes(input,options){
  const result=decoderQueue.then(()=>readBarcodes(input,options));
  decoderQueue=result.catch(()=>{});
  return result;
}
function normalizeCode(value){ return String(value??'').normalize('NFKC').toUpperCase().replace(/\s+/g,''); }
function pickMachineBarcode(results){
  for(const result of results||[]){
    const code=normalizeCode(result&&result.text);
    if(MACHINE_CODE_RE.test(code)) return {text:code,format:result.format||''};
  }
  return null;
}
function addScan(code){ if(typeof window.scanFound==='function') window.scanFound(code); }

async function loadScanImage(file){
  if(typeof createImageBitmap==='function') return createImageBitmap(file);
  return new Promise((resolve,reject)=>{
    const url=URL.createObjectURL(file);
    const image=new Image();
    image.onload=()=>{ URL.revokeObjectURL(url); resolve(image); };
    image.onerror=()=>{ URL.revokeObjectURL(url); reject(new Error('画像を開けませんでした')); };
    image.src=url;
  });
}

function enhanceContrast(imageData){
  const data=imageData.data, count=data.length/4;
  if(!count) return imageData;
  const gray=new Uint8Array(count), histogram=new Uint32Array(256);
  for(let i=0,p=0;i<data.length;i+=4,p++){
    const value=Math.round(data[i]*.299+data[i+1]*.587+data[i+2]*.114);
    gray[p]=value;histogram[value]++;
  }
  // 固定の明るさを基準にせず、その銘板の明暗を使う。白飛び・黒潰れを避ける。
  const tail=count*.001;
  let low=0,high=255,total=0;
  for(;low<255;low++){total+=histogram[low];if(total>tail)break;}
  total=0;
  for(;high>low;high--){total+=histogram[high];if(total>tail)break;}
  if(high-low<8) return imageData; // ほぼ無地の映像ではノイズを増幅しない。
  const midpoint=(low+high)/2, gain=Math.min(4,255/(high-low));
  for(let i=0,p=0;i<data.length;i+=4,p++){
    const value=Math.max(0,Math.min(255,Math.round((gray[p]-midpoint)*gain+128)));
    data[i]=value;data[i+1]=value;data[i+2]=value;
  }
  return imageData;
}

async function scanCrop(source,crop,highContrast){
  const sourceWidth=source.naturalWidth||source.width;
  const sourceHeight=source.naturalHeight||source.height;
  const sx=Math.round(sourceWidth*crop.x);
  const sy=Math.round(sourceHeight*crop.y);
  const sw=Math.max(1,Math.round(sourceWidth*crop.width));
  const sh=Math.max(1,Math.round(sourceHeight*crop.height));
  const maxSide=2400;
  const scale=Math.min(1,maxSide/Math.max(sw,sh));
  const canvas=document.createElement('canvas');
  canvas.width=Math.max(1,Math.round(sw*scale));
  canvas.height=Math.max(1,Math.round(sh*scale));
  try{
    const context=canvas.getContext('2d',{willReadFrequently:true});
    context.drawImage(source,sx,sy,sw,sh,0,0,canvas.width,canvas.height);
    let imageData=context.getImageData(0,0,canvas.width,canvas.height);
    if(highContrast) imageData=enhanceContrast(imageData);
    const results=await decodeBarcodes(imageData,{...READER_OPTS,tryDownscale:false});
    return pickMachineBarcode(results);
  }finally{canvas.width=0;canvas.height=0;}
}

async function scanDetailedAreas(file,session,isActive=()=>fileScanSession===session){
  const source=await loadScanImage(file);
  const crops=[
    {x:0,y:.45,width:1,height:.55},
    {x:0,y:.225,width:1,height:.55},
    {x:0,y:0,width:1,height:.55},
  ];
  try{
    for(const crop of crops){
      if(!isActive())return null;
      const normal=await scanCrop(source,crop,false);
      if(!isActive())return null;
      if(normal) return normal;
      const enhanced=await scanCrop(source,crop,true);
      if(!isActive())return null;
      if(enhanced) return enhanced;
    }
  }finally{
    if(typeof source.close==='function') source.close();
  }
  return null;
}

/* カメラは1回の起動につき1件だけ。古い非同期処理は終了後に反映しない。 */
async function applyCameraSetting(session,setting){
  if(cameraSession!==session || !session.track?.applyConstraints) return false;
  try{
    // 画質補助は端末が対応する場合のみ。失敗しても通常のスキャンを続ける。
    let constraints=session.appliedConstraints||session.captureConstraints||{};
    // 一部Chromeでは getConstraints が直前の advanced だけを返すため、成功済みの制約を保持する。
    if(!session.appliedConstraints){
      try{constraints={...constraints,...session.track.getConstraints?.()};}catch{}
    }
    // applyConstraints は制約全体を置き換えるため、解像度とオートフォーカスも維持する。
    const advanced=(constraints.advanced||[]).map(entry=>Object.fromEntries(
      Object.entries(entry).filter(([key])=>!(key in setting))
    )).filter(entry=>Object.keys(entry).length);
    const next={...constraints,advanced:[...advanced,setting]};
    await session.track.applyConstraints(next);
    if(cameraSession!==session) return false;
    session.appliedConstraints=next;
    return true;
  }catch{return false;}
}
async function configureCamera(session,track){
  let caps={};
  try{caps=track?.getCapabilities?.()||{};}catch{}
  if(cameraSession!==session) return;
  const focusModes=Array.isArray(caps.focusMode)?caps.focusMode:[];
  let continuousFocus=false;
  if(focusModes.includes('continuous')){
    continuousFocus=await applyCameraSetting(session,{focusMode:'continuous'});
  }
  if(cameraSession!==session) return;
  // focus と exposure を分け、一方の非対応で他方も失敗することを防ぐ。
  if(Array.isArray(caps.exposureMode) && caps.exposureMode.includes('continuous')){
    await applyCameraSetting(session,{exposureMode:'continuous'});
  }
  if(cameraSession!==session) return;
  if(continuousFocus || focusModes.includes('single-shot')){
    let supportsCenter=false;
    try{supportsCenter=navigator.mediaDevices.getSupportedConstraints?.().pointsOfInterest===true;}catch{}
    // 読み取り枠は映像の中央。ブラウザが認識する場合だけ中央を自動調整の対象にする。
    if(supportsCenter){
      await applyCameraSetting(session,{pointsOfInterest:[{x:0.5,y:0.5}]});
    }
  }
  if(cameraSession!==session) return;
  // 連続AFが使えない場合だけ単発AFを要求する。後続の設定で再発火させないよう最後に行う。
  if(!continuousFocus && focusModes.includes('single-shot')){
    await applyCameraSetting(session,{focusMode:'single-shot'});
  }
}

// 動画では細部を読めない場合だけ、同じカメラの静止画経路を補助に使う。
// 撮影条件は端末の対応範囲内、フラッシュなし。非対応なら通常の動画読取を続ける。
async function prepareCameraPhoto(session){
  if(cameraSession!==session || typeof ImageCapture!=='function') return;
  try{
    const capture=new ImageCapture(session.track);
    if(typeof capture.getPhotoCapabilities!=='function' || typeof capture.takePhoto!=='function') return;
    const caps=await capture.getPhotoCapabilities();
    if(cameraSession!==session || !Array.isArray(caps.fillLightMode) || !caps.fillLightMode.includes('off')) return;
    const ranges=[caps.imageWidth,caps.imageHeight];
    if(ranges.some(range=>!range || !Number.isFinite(range.min) || !Number.isFinite(range.max) || range.min<=0 || range.max<range.min)) return;
    const scale=Math.min(1,2560/Math.max(caps.imageWidth.max,caps.imageHeight.max));
    const imageWidth=Math.floor(caps.imageWidth.max*scale),imageHeight=Math.floor(caps.imageHeight.max*scale);
    if(imageWidth<caps.imageWidth.min || imageHeight<caps.imageHeight.min) return;
    session.photo={capture,settings:{fillLightMode:'off',imageWidth,imageHeight},attempts:0,busy:false,disabled:false,
      capturePending:false,timeout:null,nextAt:0,frameAfter:0,candidate:'',candidateAt:0,candidateAttempt:0};
  }catch{} // 任意の静止画APIが失敗しても動画スキャンは止めない。
}

async function cameraPhotoSize(blob){
  // 要求サイズより大きいJPEGが返る端末もある。画像を展開する前に圧縮ヘッダーを確認する。
  if(!blob || !Number.isFinite(blob.size) || blob.size<=0 || blob.size>12*1024*1024 || typeof blob.slice!=='function') return null;
  const bytes=new Uint8Array(await blob.slice(0,256*1024).arrayBuffer());
  const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let width=0,height=0;
  if(bytes.length>=24 && bytes[0]===137 && bytes[1]===80 && bytes[2]===78 && bytes[3]===71 &&
     bytes[4]===13 && bytes[5]===10 && bytes[6]===26 && bytes[7]===10 &&
     bytes[12]===73 && bytes[13]===72 && bytes[14]===68 && bytes[15]===82){
    width=view.getUint32(16);height=view.getUint32(20);
  }else if(bytes[0]===255 && bytes[1]===216){
    let offset=2;
    while(offset+4<=bytes.length){
      if(bytes[offset++]!==255) return null;
      while(bytes[offset]===255) offset++;
      const marker=bytes[offset++];
      if(marker===217 || marker===218 || offset+2>bytes.length) break;
      if(marker===1 || (marker>=208 && marker<=215)) continue;
      const length=view.getUint16(offset);
      if(length<2 || offset+length>bytes.length) return null;
      if(marker>=192 && marker<=207 && ![196,200,204].includes(marker)){
        if(length<8) return null;
        height=view.getUint16(offset+3);width=view.getUint16(offset+5);break;
      }
      offset+=length;
    }
  }
  return width>0 && height>0 && width<=8192 && height<=8192 && width*height<=8000000?{width,height}:null;
}

function armCameraMuteTimer(session){
  if(cameraSession!==session || !session.trackMuted || session.muteTimer) return;
  // 撮影中の一時停止だけ猶予する。撮影完了または5秒の期限後は通常の3秒判定に戻す。
  if(session.photo?.capturePending && !session.photo.disabled) return;
  session.muteTimer=setTimeout(()=>{
    session.muteTimer=null;
    if(cameraSession===session && session.trackMuted) failScanner(session,'カメラが一時停止しました。「スキャン」から再開してください。');
  },3000);
}

function maybeCaptureCameraPhoto(session){
  const photo=session.photo;
  if(cameraSession!==session || !photo || photo.disabled || photo.busy || photo.attempts>=3 ||
     session.misses<4 || Date.now()-session.startedAt<2000 || Date.now()<photo.nextAt ||
     session.frames<=photo.frameAfter || session.trackMuted || session.track?.muted || session.track?.readyState!=='live') return;
  captureCameraPhoto(session,photo);
}

async function captureCameraPhoto(session,photo){
  photo.busy=true;photo.capturePending=true;
  const attempt=++photo.attempts;
  const active=()=>cameraSession===session && !photo.disabled;
  photo.timeout=setTimeout(()=>{
    photo.timeout=null;photo.disabled=true;photo.capturePending=false;
    // takePhoto は中断できない。応答が遅れても再撮影を重ねず、この起動中の補助を終了する。
    armCameraMuteTimer(session);
  },5000);
  try{
    const blob=await photo.capture.takePhoto(photo.settings);
    clearTimeout(photo.timeout);photo.timeout=null;photo.capturePending=false;
    armCameraMuteTimer(session);
    if(!active()) return;
    const size=await cameraPhotoSize(blob);
    if(!active()) return;
    if(!size){photo.disabled=true;return;}
    let result=pickMachineBarcode(await decodeBarcodes(blob,READER_OPTS));
    if(!active()) return;
    if(!result) result=await scanDetailedAreas(blob,session,active);
    if(!active()) return;
    const now=Date.now();
    if(result){
      // 同じ写真の加工違いは1回と数える。別々の撮影で同じ番号を確認してから決定する。
      if(photo.candidate===result.text && photo.candidateAttempt!==attempt && now-photo.candidateAt<10000){
        stopScanner(false);addScan(result.text);return;
      }
      photo.candidate=result.text;photo.candidateAt=now;photo.candidateAttempt=attempt;
    }else if(now-photo.candidateAt>=10000){photo.candidate='';}
  }catch{photo.disabled=true;}
  finally{
    clearTimeout(photo.timeout);photo.timeout=null;photo.capturePending=false;photo.busy=false;
    photo.nextAt=Date.now()+1500;photo.frameAfter=session.frames;
    armCameraMuteTimer(session);
  }
}

function cameraFrameArea(width,height,fullFrame=false){
  if(fullFrame){
    return {sx:0,sy:0,sw:width,sh:height,
      scale:Math.min(1,1920/Math.max(width,height),Math.sqrt(1200000/(width*height)))};
  }
  // 細いバーを縮小で消さないよう、中央の帯は元の画素のまま読む。
  const sw=Math.min(width,3840);
  const sh=Math.max(1,Math.min(Math.floor(height*.4),Math.floor(1200000/sw)));
  return {sx:Math.floor((width-sw)/2),sy:Math.floor((height-sh)/2),sw,sh,scale:1};
}
function updateCameraGuide(width,height){
  const view=el('cameraView'), guide=el('cameraGuide');
  const vw=view.clientWidth, vh=view.clientHeight;
  if(!vw || !vh) return;
  // ガイドを実際に等倍で読む帯の内側に配置する。黒帯・端末の向きにも追従する。
  const crop=cameraFrameArea(width,height);
  const scale=Math.min(vw/width,vh/height), dw=width*scale, dh=height*scale;
  guide.style.left=((vw-dw)/2+(crop.sx+crop.sw*.06)*scale)+'px';
  guide.style.top=((vh-dh)/2+(crop.sy+crop.sh*.125)*scale)+'px';
  guide.style.width=(crop.sw*.88*scale)+'px';guide.style.height=(crop.sh*.75*scale)+'px';
}

function stopScanner(restoreFocus=true){
  const session=cameraSession;
  cameraSession=null;
  if(session){
    clearTimeout(session.timer);
    clearTimeout(session.startupTimer);
    clearTimeout(session.muteTimer);
    if(session.photo){session.photo.disabled=true;clearTimeout(session.photo.timeout);}
    if(session.frameCallback!=null && cameraVideo.cancelVideoFrameCallback) cameraVideo.cancelVideoFrameCallback(session.frameCallback);
    if(session.stream) session.stream.getTracks().forEach(track=>track.stop());
    session.canvas.width=0; session.canvas.height=0;
  }
  cameraVideo.pause();
  cameraVideo.srcObject=null;
  if(scanner.open) scanner.close();
  document.body.classList.remove('scanner-open');
  if(restoreFocus && session) scanBtn.focus({preventScroll:true});
}
function failScanner(session,message){
  if(cameraSession!==session) return;
  stopScanner(false);
  say(message);
}
function cameraErrorMessage(error){
  if(error&&['NotAllowedError','SecurityError'].includes(error.name)) return 'カメラを使うには、このサイトのカメラ使用を許可してください。番号の直接入力も使えます。';
  if(error&&['NotFoundError','OverconstrainedError'].includes(error.name)) return '利用できるカメラが見つかりません。番号を直接入力してください。';
  return 'カメラを起動できませんでした。他のカメラアプリを閉じて、もう一度スキャンしてください。番号の直接入力も使えます。';
}
async function scanCameraFrame(session){
  if(cameraSession!==session) return;
  try{
    const frameTime=session.usesFrameCallback?session.presentedFrames:cameraVideo.currentTime;
    if(readBarcodes && (!session.usesFrameCallback || session.presentedFrames>0) &&
       cameraVideo.readyState>=2 && cameraVideo.videoWidth && cameraVideo.videoHeight &&
       (!Number.isFinite(frameTime) || frameTime!==session.lastFrameTime)){
      session.lastFrameTime=frameTime;
      clearTimeout(session.startupTimer);
      const width=cameraVideo.videoWidth, height=cameraVideo.videoHeight;
      updateCameraGuide(width,height);
      // 中央の等倍画像と全体を、それぞれ未加工・明暗補正で読む。
      // さらに（この工程表で追加）中央を白黒の分け方を変えて読む：ぼけ・小さいバーコード用。
      const pass=session.frames++%6;
      const {sx,sy,sw,sh,scale}=cameraFrameArea(width,height,pass===2||pass===3);
      const canvas=session.canvas;
      const cw=Math.max(1,Math.floor(sw*scale)), ch=Math.max(1,Math.floor(sh*scale));
      if(canvas.width!==cw) canvas.width=cw;
      if(canvas.height!==ch) canvas.height=ch;
      const context=canvas.getContext('2d',{willReadFrequently:true});
      context.drawImage(cameraVideo,sx,sy,sw,sh,0,0,cw,ch);
      let frame=context.getImageData(0,0,cw,ch);
      if(pass===1||pass===3) frame=enhanceContrast(frame);
      const extra=pass===4?{binarizer:'GlobalHistogram'}:pass===5?{binarizer:'FixedThreshold'}:{};
      const result=pickMachineBarcode(await decodeBarcodes(frame,{...READER_OPTS,tryDownscale:false,...extra}));
      if(cameraSession!==session) return;
      session.errors=0;
      session.misses=result?0:session.misses+1;
      const now=Date.now();
      if(result){
        // 別の映像フレームで確認。低速端末の解析時間にも余裕を持たせる。
        if(session.candidate===result.text && now-session.candidateAt<5000){
          stopScanner(false);
          addScan(result.text);
          return;
        }
        session.candidate=result.text; session.candidateAt=now;
        scannerMessage.textContent='番号を確認中…そのままかざしてください';
      }else if(now-session.candidateAt>=5000){
        session.candidate='';
        scannerMessage.textContent='バーコードにかざしてください';
      }
    }
  }catch(error){
    if(cameraSession!==session) return;
    session.candidate='';
    if(++session.errors>=3){
      failScanner(session,'読み取り処理に失敗しました。もう一度スキャンするか、番号を直接入力してください。');
      return;
    }
  }
  if(cameraSession===session){
    maybeCaptureCameraPhoto(session);
    session.timer=setTimeout(()=>scanCameraFrame(session),220);
  }
}
async function startScanner(){
  if(cameraSession || fileScanBusy) return;
  if(!navigator.mediaDevices?.getUserMedia || typeof scanner.showModal!=='function'){
    say('この環境ではカメラで読めません。SafariまたはChromeで開くか、番号を直接入力してください。');
    return;
  }
  const session={stream:null,track:null,timer:null,startupTimer:null,muteTimer:null,trackMuted:false,startedAt:Date.now(),misses:0,canvas:document.createElement('canvas'),frames:0,errors:0,candidate:'',candidateAt:0};
  cameraSession=session;
  say('');
  scannerMessage.textContent=readBarcodes?'カメラを起動しています…':'準備しています…';
  try{
    scanner.showModal();
    document.body.classList.add('scanner-open');
    // エンジンの読み込みとカメラ起動を同時に進める。
    const libReady=initLib();
    cameraVideo.muted=true;
    const selection={facingMode:{ideal:'environment'}};
    let stream;
    session.captureConstraints={...selection,width:{ideal:1920},height:{ideal:1080},frameRate:{ideal:30},resizeMode:{ideal:'none'}};
    try{
      stream=await navigator.mediaDevices.getUserMedia({audio:false,video:session.captureConstraints});
    }catch(error){
      if(cameraSession!==session) return;
      if(error?.name!=='OverconstrainedError') throw error;
      session.captureConstraints=selection;
      stream=await navigator.mediaDevices.getUserMedia({audio:false,video:selection});
    }
    // 許可ダイアログを待っている間に閉じた場合も、届いたストリームを確実に停止する。
    if(cameraSession!==session){stream.getTracks().forEach(track=>track.stop()); return;}
    session.stream=stream;
    session.track=stream.getVideoTracks()[0];
    stream.getVideoTracks().forEach(track=>{
      track.addEventListener('ended',()=>failScanner(session,'カメラが停止しました。「スキャン」で再開してください。'));
      track.addEventListener('mute',()=>{
        if(cameraSession!==session) return;
        session.trackMuted=true;
        armCameraMuteTimer(session);
      });
      track.addEventListener('unmute',()=>{session.trackMuted=false;clearTimeout(session.muteTimer);session.muteTimer=null;});
    });
    cameraVideo.srcObject=stream;
    session.startupTimer=setTimeout(()=>failScanner(session,'カメラ映像を表示できませんでした。もう一度スキャンするか、番号を直接入力してください。'),15000);
    await cameraVideo.play();
    if(cameraSession!==session) return;
    if(typeof cameraVideo.requestVideoFrameCallback==='function'){
      session.usesFrameCallback=true;session.presentedFrames=0;
      const onFrame=()=>{
        if(cameraSession!==session) return;
        session.presentedFrames++;
        session.frameCallback=cameraVideo.requestVideoFrameCallback(onFrame);
      };
      session.frameCallback=cameraVideo.requestVideoFrameCallback(onFrame);
    }
    if(!readBarcodes){
      scannerMessage.textContent='準備しています…';
      try{await libReady;}catch{failScanner(session,'読み取りの準備ができませんでした。電波を確認して、もう一度スキャンしてください。');return;}
      if(cameraSession!==session) return;
    }
    scannerMessage.textContent='バーコードにかざしてください';
    // ピント調整の応答が遅くても、映像の読み取りは開始する。
    configureCamera(session,session.track).then(()=>prepareCameraPhoto(session)).catch(()=>{});
    scanCameraFrame(session);
  }catch(error){
    if(cameraSession===session) failScanner(session,cameraErrorMessage(error));
  }
}

/* 写真から読む（カメラで読めない時の予備） */
async function handleFile(file){
  if(!file || fileScanBusy) return;
  stopScanner(false);
  const session={};fileScanSession=session;
  fileScanBusy=true;
  say('写真を読んでいます…');
  try{
    await initLib();
    let result=pickMachineBarcode(await decodeBarcodes(file,READER_OPTS));
    if(fileScanSession!==session)return;
    if(!result){
      say('細部を読み直しています…');
      result=await scanDetailedAreas(file,session);
    }
    if(fileScanSession!==session)return;
    if(result) addScan(result.text);
    else say('写真から読めませんでした。バーコードを大きく写して撮り直すか、番号を直接入力してください。');
  }catch(e){if(fileScanSession===session)say('写真を読めませんでした。番号を直接入力してください。');}
  finally{if(fileScanSession===session){fileScanSession=null;fileScanBusy=false;}}
}

scanBtn.addEventListener('click',()=>startScanner());
el('closeScanner').addEventListener('click',()=>stopScanner());
scanner.addEventListener('cancel',event=>{event.preventDefault(); stopScanner();});
scanner.addEventListener('close',()=>{if(!scanner.open && cameraSession) stopScanner();});
el('scannerManual').addEventListener('click',()=>{stopScanner(false); const c=el('code'); if(c) c.focus();});
el('scannerPhoto').addEventListener('click',()=>el('scannerFile').click());
el('scannerFile').addEventListener('change',e=>{const f=e.target.files[0]; e.target.value=''; handleFile(f);});
document.addEventListener('visibilitychange',()=>{if(document.hidden){stopScanner(false);fileScanSession=null;fileScanBusy=false;}});
window.addEventListener('pagehide',()=>{stopScanner(false);});
// ログイン後、使う前にエンジンを読み込んでおく（失敗してもスキャン時にもう一度試す）
const warm=()=>{initLib().catch(()=>{});};
if('requestIdleCallback' in window) requestIdleCallback(warm,{timeout:4000}); else setTimeout(warm,1500);
})();
