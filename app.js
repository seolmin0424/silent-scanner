'use strict';
// 무음 스캐너 — 카메라 영상 프레임을 캔버스로 잘라 저장하므로 OS 셔터음이 나지 않는다.

const $ = (s) => document.querySelector(s);
const video = $('#video');
const MAX_SIDE = 2400;          // 결과 이미지 긴 변 최대 픽셀
const MIN_SIDE = 1800;          // 작게 찍힌 종이는 이 크기까지 키움
const PREVIEW_SCALE = 0.85;     // 카메라 미리보기 폭 (화면 대비, 오른쪽 정렬)
const FULL = () => [[0, 0], [1, 0], [1, 1], [0, 1]];
const NATIVE = !!window.Capacitor?.isNativePlatform?.();

const S = {
  pages: [],
  facing: lsGet('facing') || 'environment',
  stream: null,
  starting: false,
  torch: false,
  queue: Promise.resolve(),
  edit: null,
  autoCrop: lsGet('autoCrop') !== 'off',
  live: { q: null, hits: 0, miss: 0 },   // 미리보기에서 찾은 종이 사각형 (프레임 간 평활화)
};

function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

function makeCanvas(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }
const ctx2d = (c) => c.getContext('2d', { willReadFrequently: true });
const toBlob = (c, q) => new Promise((res) => c.toBlob(res, 'image/jpeg', q));
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

// ---------- IndexedDB (앱을 닫아도 스캔 유지) ----------
let dbp;
function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('silent-scanner', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('pages', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction('pages', mode);
    const req = fn(t.objectStore('pages'));
    t.oncomplete = () => res(req?.result);
    t.onerror = () => rej(t.error);
  });
}
function persist(p) {
  const { thumb, ...rest } = p;
  return tx('readwrite', (s) => s.put(rest)).catch(() => {});
}
const unpersist = (id) => tx('readwrite', (s) => s.delete(id)).catch(() => {});
function saveOrder() { S.pages.forEach((p, i) => { p.order = i; persist(p); }); }

// ---------- 화면 전환 ----------
function show(id) {
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === id));
  if (id === 'cam') startCam(); else stopCam();
  if (id === 'review') renderGrid();
}
const isActive = (id) => $('#' + id).classList.contains('active');

// ---------- 카메라 ----------
function camError(msg) { const m = $('#camMsg'); m.textContent = msg; m.hidden = false; }

// 안드로이드 앱에서는 네이티브 카메라(CameraX) 사용: 고해상도 정지 사진 + 제대로 된 자동/터치 초점.
// 미리보기는 웹뷰 뒤에 깔리고 이 화면은 투명해진다. (브라우저에서는 아래 getUserMedia 경로)
const NC = NATIVE ? window.Capacitor.Plugins.NativeCamera : null;
const camOn = () => (NC ? S.nativeOn : !!S.stream);

async function startNativeCam() {
  if (S.nativeOn || S.starting) return;
  S.starting = true;
  $('#camMsg').hidden = true;
  document.documentElement.classList.add('native-cam');
  try {
    const r = await NC.start({ facing: S.facing, scale: PREVIEW_SCALE });
    S.nativeOn = true;
    $('#torchBtn').hidden = !r.hasTorch;
    $('#torchBtn').classList.remove('on');
    NC.frames({ on: S.autoCrop });
  } catch (e) {
    camError(e.code === 'DENIED' ? '카메라 권한을 허용해 주세요.' : '카메라를 열 수 없어요: ' + e.message);
  } finally {
    S.starting = false;
  }
  if (!isActive('cam') || document.hidden) stopCam();
}

let frameBusy = false;
async function onNativeFrame({ data, w, h }) {
  if (frameBusy || !S.nativeOn || !isActive('cam')) return;
  frameBusy = true;
  try {
    S.frameW = w; S.frameH = h;
    if (S.autoCrop && Detector.ready) {
      const img = new Image();
      img.src = 'data:image/jpeg;base64,' + data;
      await img.decode();
      liveSmall.width = w; liveSmall.height = h;
      ctx2d(liveSmall).drawImage(img, 0, 0);
      trackQuad(Detector.find(liveSmall));
    } else {
      S.live = { q: null, hits: 0, miss: 0 };
    }
    drawLive();
  } catch {} finally { frameBusy = false; }
}

async function startCam() {
  $('#facingLabel').textContent = S.facing === 'user' ? '전면' : '후면';
  if (NC) return startNativeCam();
  if (S.stream || S.starting) return;
  $('#camMsg').hidden = true;
  if (!navigator.mediaDevices?.getUserMedia) {
    return camError('카메라를 쓸 수 없어요. https 주소로 열었는지 확인해 주세요.');
  }
  S.starting = true;
  try {
    S.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: S.facing }, width: { ideal: 4096 }, height: { ideal: 3072 } },
    });
  } catch (e) {
    camError(e.name === 'NotAllowedError' ? '카메라 권한을 허용해 주세요.' : '카메라를 열 수 없어요: ' + e.message);
    return;
  } finally {
    S.starting = false;
  }
  if (!isActive('cam') || document.hidden) { stopCam(); return; }
  video.srcObject = S.stream;
  $('#facingLabel').textContent = S.facing === 'user' ? '전면' : '후면';
  const track = S.stream.getVideoTracks()[0];
  const caps = track.getCapabilities?.() || {};
  $('#torchBtn').hidden = !caps.torch;
  $('#torchBtn').classList.remove('on');
  setContinuousFocus(track);
  // 전면 카메라는 가장 넓게(최소 줌) 시작
  if (S.facing === 'user' && caps.zoom && caps.zoom.min < (track.getSettings?.().zoom ?? Infinity)) {
    track.applyConstraints({ advanced: [{ zoom: caps.zoom.min }] }).catch(() => {});
  }
  try { await video.play(); } catch {}
  liveTick();
}

// 미리보기 영상의 가로세로 크기 (네이티브는 받은 프레임 기준)
const frameSize = () => (NC ? (S.frameW ? [S.frameW, S.frameH] : null) : (video.videoWidth ? [video.videoWidth, video.videoHeight] : null));

// 미리보기 칸: 화면 폭의 PREVIEW_SCALE 만큼을 오른쪽에 둔다 (왼쪽엔 검은 바). CSS #video 폭과 같은 값.
function previewBox() {
  const w = innerWidth * PREVIEW_SCALE;
  return NC ? { left: innerWidth - w, top: 0, width: w, height: innerHeight } : video.getBoundingClientRect();
}

// 화면에 그려진 영상 영역: 칸 안에서 비율 유지, 왼쪽 위에 붙임 → 결과적으로 오른쪽 위
// 웹: object-fit contain + object-position left top / 네이티브: 오른쪽 칸 + PreviewView FIT_START
function videoRect() {
  const [vw, vh] = frameSize();
  const r = previewBox();
  const s = Math.min(r.width / vw, r.height / vh);
  return { left: r.left, top: r.top, w: vw * s, h: vh * s };
}

// ---------- 실시간 종이 테두리 표시 ----------
const LIVE_W = 360;
const liveSmall = makeCanvas(LIVE_W, 270);
let liveTimer;

function liveTick() {
  clearTimeout(liveTimer);
  if (!S.stream || !isActive('cam') || document.hidden) { clearLive(); return; }
  const t0 = performance.now();
  if (S.autoCrop && Detector.ready && video.videoWidth) {
    liveSmall.height = Math.round((LIVE_W * video.videoHeight) / video.videoWidth);
    ctx2d(liveSmall).drawImage(video, 0, 0, LIVE_W, liveSmall.height);
    trackQuad(Detector.find(liveSmall));
  } else {
    S.live = { q: null, hits: 0, miss: 0 };
  }
  drawLive();
  // 처리 시간과 관계없이 대략 초당 8~9회
  liveTimer = setTimeout(liveTick, Math.max(40, 115 - (performance.now() - t0)));
}

const quadDist = (a, b) => Math.max(...a.map((p, i) => dist(p, b[i])));

// 깜빡임 방지: 비슷한 위치면 부드럽게 따라가고, 몇 프레임 연속 놓쳐야 사라짐
function trackQuad(q) {
  const L = S.live;
  if (q) {
    if (L.q && quadDist(q, L.q) < 0.08) {
      L.q = L.q.map((p, i) => [p[0] * 0.5 + q[i][0] * 0.5, p[1] * 0.5 + q[i][1] * 0.5]);
      L.hits++;
    } else {
      L.q = q; L.hits = 1;
    }
    L.miss = 0;
  } else if (++L.miss > 4) {
    S.live = { q: null, hits: 0, miss: 0 };
  }
}

const liveShown = () => S.autoCrop && S.live.q && S.live.hits >= 2;

function drawLive() {
  const cv = $('#liveCanvas'), dpr = window.devicePixelRatio || 1;
  const W = Math.round(cv.clientWidth * dpr), H = Math.round(cv.clientHeight * dpr);
  if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
  const g = cv.getContext('2d');
  g.clearRect(0, 0, W, H);
  if (!liveShown() || !frameSize()) return;
  const r = videoRect(), base = cv.getBoundingClientRect();
  const pts = S.live.q.map(([x, y]) => [(r.left - base.left + x * r.w) * dpr, (r.top - base.top + y * r.h) * dpr]);
  g.beginPath();
  pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.closePath();
  g.fillStyle = 'rgba(32, 201, 151, 0.22)';
  g.fill();
  g.lineWidth = 3 * dpr;
  g.lineJoin = 'round';
  g.strokeStyle = '#20c997';
  g.stroke();
}

function clearLive() {
  S.live = { q: null, hits: 0, miss: 0 };
  const cv = $('#liveCanvas');
  cv.getContext('2d').clearRect(0, 0, cv.width, cv.height);
}

function syncCropBtn() {
  const b = $('#cropBtn');
  b.textContent = S.autoCrop ? '자동 자르기 켬' : '자동 자르기 끔';
  b.classList.toggle('on', S.autoCrop);
}

// ---------- 초점: 평소엔 연속 자동 초점, 화면을 터치하면 그 지점에 맞춤 ----------
function setContinuousFocus(track) {
  const modes = track.getCapabilities?.().focusMode || [];
  if (modes.includes('continuous')) {
    track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  }
}

let focusTimer, focusWarned = false;
function showFocusRing(x, y) {
  const ring = $('#focusRing');
  ring.style.left = x + 'px';
  ring.style.top = y + 'px';
  ring.className = '';
  void ring.offsetWidth;
  ring.className = 'show';
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => { ring.className = ''; }, 1500);
  return ring;
}

video.addEventListener('click', async (ev) => {
  if (NC) {
    if (!S.nativeOn) return;
    const box = previewBox();   // 네이티브는 미리보기 칸 기준 0~1 좌표
    const x = (ev.clientX - box.left) / box.width, y = (ev.clientY - box.top) / box.height;
    if (x < 0 || x > 1) return;
    const ring = showFocusRing(ev.clientX, ev.clientY);
    try {
      const r = await NC.focus({ x, y });
      if (!r.success) ring.classList.add('fail');
    } catch { ring.classList.add('fail'); }
    return;
  }
  const track = S.stream?.getVideoTracks()[0];
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!track || !vw) return;
  // 화면에 그려진 영상 영역 안의 좌표(0~1)
  const vr = videoRect();
  const x = (ev.clientX - vr.left) / vr.w;
  const y = (ev.clientY - vr.top) / vr.h;
  if (x < 0 || x > 1 || y < 0 || y > 1) return;

  const ring = $('#focusRing');
  ring.style.left = ev.clientX + 'px';
  ring.style.top = ev.clientY + 'px';
  ring.className = '';
  void ring.offsetWidth;
  ring.className = 'show';

  const modes = track.getCapabilities?.().focusMode || [];
  const c = { pointsOfInterest: [{ x, y }] };
  if (modes.includes('single-shot')) c.focusMode = 'single-shot';
  else if (modes.includes('continuous')) c.focusMode = 'continuous';
  let ok = true;
  try { await track.applyConstraints({ advanced: [c] }); }
  catch {
    // 지점 지정이 안 되는 기기: 초점만 다시 잡게 한다
    ok = false;
    if (c.focusMode) await track.applyConstraints({ advanced: [{ focusMode: c.focusMode }] }).then(() => { ok = true; }, () => {});
  }
  if (!ok) {
    ring.classList.add('fail');
    if (!focusWarned) { focusWarned = true; toast('이 기기에서는 터치 초점을 지원하지 않아요. 자동 초점만 동작해요.'); }
  }
  clearTimeout(focusTimer);
  focusTimer = setTimeout(() => {
    ring.className = '';
    // 한 번 맞춘 뒤 몇 초 지나면 다시 연속 자동 초점으로
    if (c.focusMode === 'single-shot' && S.stream) setContinuousFocus(track);
  }, 2500);
});

function stopCam() {
  if (NC) {
    if (S.nativeOn) NC.stop();
    S.nativeOn = false;
    S.frameW = 0;
    document.documentElement.classList.remove('native-cam');
    clearLive();
  }
  S.stream?.getTracks().forEach((t) => t.stop());
  S.stream = null;
  S.torch = false;
  video.srcObject = null;
}

async function capture() {
  if (S.capturing || !camOn()) return;
  if (!NC && !video.videoWidth) return;
  S.capturing = true;
  // 누른 순간 화면에 보이던 테두리
  const shown = liveShown() ? S.live.q.map((p) => [...p]) : null;
  $('#flash').classList.add('on');
  requestAnimationFrame(() => requestAnimationFrame(() => $('#flash').classList.remove('on')));
  navigator.vibrate?.(15);

  let src, orig, w, h;
  try {
    if (NC) {
      const r = await NC.capture();
      orig = await (await fetch(window.Capacitor.convertFileSrc(r.path))).blob();
      src = await createImageBitmap(orig);
      w = src.width; h = src.height;
    } else {
      w = video.videoWidth; h = video.videoHeight;
      src = makeCanvas(w, h);
      ctx2d(src).drawImage(video, 0, 0, w, h);
      orig = await toBlob(src, 0.92);
    }
  } catch (e) {
    toast('촬영 실패: ' + (e?.message || e));
    S.capturing = false;
    return;
  }
  S.capturing = false;

  // 화면에 테두리가 보일 때만 자른다. 큰 해상도로 한 번 더 찾아 위치를 다듬고, 많이 다르면 화면에 보인 테두리를 쓴다.
  let corners = FULL();
  if (shown) {
    const fine = findQuad(src, 900);
    corners = fine && quadDist(fine, shown) < 0.06 ? fine : shown;
  }
  src.close?.();

  const page = {
    id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()),
    orig,
    w, h,
    corners,
    rot: 0,
    filter: lsGet('filter') || 'scan',
    out: null,
    order: S.pages.length,
  };
  S.pages.push(page);
  persist(page);
  updateCamUI();
  enqueue(page);
}

function enqueue(p) {
  S.queue = S.queue.then(() => processPage(p)).catch((e) => toast('처리 오류: ' + e.message));
}

function updateCamUI() {
  const n = S.pages.length;
  $('#countBadge').textContent = n;
  const last = S.pages[n - 1];
  const img = $('#lastThumb');
  if (last?.thumb) img.src = last.thumb; else img.removeAttribute('src');
}

// ---------- 종이 자동 감지 (밝은 최대 영역의 네 꼭짓점) ----------
function detectCorners(src) {
  const W = 240, H = Math.max(1, Math.round((src.height * W) / src.width));
  const c = makeCanvas(W, H);
  const g = ctx2d(c);
  g.drawImage(src, 0, 0, W, H);
  const d = g.getImageData(0, 0, W, H).data;
  const N = W * H;
  const lum = new Uint8Array(N);
  const hist = new Uint32Array(256);
  for (let i = 0; i < N; i++) {
    const l = (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) | 0;
    lum[i] = l; hist[l]++;
  }
  // Otsu 임계값
  let sum = 0; for (let k = 0; k < 256; k++) sum += k * hist[k];
  let sB = 0, wB = 0, best = 0, t = 128;
  for (let k = 0; k < 256; k++) {
    wB += hist[k]; if (!wB) continue;
    const wF = N - wB; if (!wF) break;
    sB += k * hist[k];
    const diff = sB / wB - (sum - sB) / wF;
    const v = wB * wF * diff * diff;
    if (v > best) { best = v; t = k; }
  }
  // 밝은 영역 중 가장 큰 연결 성분
  const label = new Int32Array(N);
  const stack = new Int32Array(N);
  let bestId = 0, bestCount = 0, id = 0;
  for (let s = 0; s < N; s++) {
    if (label[s] || lum[s] <= t) continue;
    id++; let sp = 0, count = 0;
    stack[sp++] = s; label[s] = id;
    while (sp) {
      const p = stack[--sp]; count++;
      const x = p % W;
      if (x > 0 && !label[p - 1] && lum[p - 1] > t) { label[p - 1] = id; stack[sp++] = p - 1; }
      if (x < W - 1 && !label[p + 1] && lum[p + 1] > t) { label[p + 1] = id; stack[sp++] = p + 1; }
      if (p >= W && !label[p - W] && lum[p - W] > t) { label[p - W] = id; stack[sp++] = p - W; }
      if (p < N - W && !label[p + W] && lum[p + W] > t) { label[p + W] = id; stack[sp++] = p + W; }
    }
    if (count > bestCount) { bestCount = count; bestId = id; }
  }
  if (bestCount < N * 0.12) return null;

  let tl, tr, br, bl, vTl = Infinity, vTr = -Infinity, vBr = -Infinity, vBl = -Infinity;
  for (let p = 0; p < N; p++) {
    if (label[p] !== bestId) continue;
    const x = p % W, y = (p / W) | 0;
    if (x + y < vTl) { vTl = x + y; tl = [x, y]; }
    if (x - y > vTr) { vTr = x - y; tr = [x, y]; }
    if (x + y > vBr) { vBr = x + y; br = [x, y]; }
    if (y - x > vBl) { vBl = y - x; bl = [x, y]; }
  }
  const q = [tl, tr, br, bl].map(([x, y]) => [clamp01((x + 0.5) / W), clamp01((y + 0.5) / H)]);
  // 너무 납작하거나 작은 사각형은 신뢰하지 않음
  const area = Math.abs(
    (q[0][0] * q[1][1] - q[1][0] * q[0][1]) + (q[1][0] * q[2][1] - q[2][0] * q[1][1]) +
    (q[2][0] * q[3][1] - q[3][0] * q[2][1]) + (q[3][0] * q[0][1] - q[0][0] * q[3][1])) / 2;
  return area < 0.1 ? null : q;
}

// 긴 변 maxW 로 줄여 OpenCV 검출, 아직 로드 전이면 단순 밝기 검출로 대신
function findQuad(src, maxW) {
  if (!Detector.ready) return detectCorners(src);
  const k = Math.min(1, maxW / Math.max(src.width, src.height));
  const c = makeCanvas(Math.round(src.width * k), Math.round(src.height * k));
  ctx2d(c).drawImage(src, 0, 0, c.width, c.height);
  return Detector.find(c);
}

// ---------- 원근 보정 + 필터 ----------
// 단위 정사각형 (0,0)(1,0)(1,1)(0,1) → 사각형 q 로 가는 사영변환 계수
function squareToQuad(q) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const dx3 = x0 - x1 + x2 - x3, dy3 = y0 - y1 + y2 - y3;
  if (Math.abs(dx3) < 1e-9 && Math.abs(dy3) < 1e-9) {
    return [x1 - x0, x3 - x0, x0, y1 - y0, y3 - y0, y0, 0, 0];
  }
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (dx3 * dy2 - dx2 * dy3) / den;
  const h = (dx1 * dy3 - dx3 * dy1) / den;
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
}

function warp(src, q, ow, oh) {
  const sw = src.width, sh = src.height, s = src.data;
  const out = new ImageData(ow, oh), o = out.data;
  const [a, b, c, d, e, f, g, h] = squareToQuad(q);
  const maxX = sw - 1.001, maxY = sh - 1.001;
  for (let j = 0; j < oh; j++) {
    const v = (j + 0.5) / oh;
    for (let i = 0; i < ow; i++) {
      const u = (i + 0.5) / ow;
      const z = g * u + h * v + 1;
      let x = (a * u + b * v + c) / z - 0.5, y = (d * u + e * v + f) / z - 0.5;
      x = x < 0 ? 0 : x > maxX ? maxX : x;
      y = y < 0 ? 0 : y > maxY ? maxY : y;
      const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
      const i00 = (y0 * sw + x0) * 4, i01 = i00 + sw * 4;
      const oi = (j * ow + i) * 4;
      for (let ch = 0; ch < 3; ch++) {
        const top = s[i00 + ch] + (s[i00 + 4 + ch] - s[i00 + ch]) * fx;
        const bot = s[i01 + ch] + (s[i01 + 4 + ch] - s[i01 + ch]) * fx;
        o[oi + ch] = top + (bot - top) * fy;
      }
      o[oi + 3] = 255;
    }
  }
  return out;
}

// 그림자·조명 얼룩을 지우는 배경 추정: 축소 → 최댓값 필터(글자 제거) → 부드럽게 확대
function backgroundOf(img) {
  const { width: w, height: h } = img;
  const bw = Math.max(8, Math.round(w / 24)), bh = Math.max(8, Math.round(h / 24));
  const full = makeCanvas(w, h); ctx2d(full).putImageData(img, 0, 0);
  const small = makeCanvas(bw, bh); const sg = ctx2d(small);
  sg.imageSmoothingQuality = 'high';
  sg.drawImage(full, 0, 0, bw, bh);
  const sd = sg.getImageData(0, 0, bw, bh), a = sd.data, m = new Uint8ClampedArray(a);
  const R = 2;
  for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
    for (let ch = 0; ch < 3; ch++) {
      let mx = 0;
      for (let yy = Math.max(0, y - R); yy <= Math.min(bh - 1, y + R); yy++)
        for (let xx = Math.max(0, x - R); xx <= Math.min(bw - 1, x + R); xx++) {
          const v = a[(yy * bw + xx) * 4 + ch]; if (v > mx) mx = v;
        }
      m[(y * bw + x) * 4 + ch] = mx;
    }
  }
  sg.putImageData(new ImageData(m, bw, bh), 0, 0);
  const big = makeCanvas(w, h); const bg = ctx2d(big);
  bg.imageSmoothingQuality = 'high';
  bg.drawImage(small, 0, 0, w, h);
  return bg.getImageData(0, 0, w, h).data;
}

function enhance(img, mode) {
  if (mode === 'orig') return;
  const o = img.data, b = backgroundOf(img);
  for (let i = 0; i < o.length; i += 4) {
    // 배경 대비 밝기 비율 r: 종이 ≈ 1, 글씨 < 1. 종이만 하얗게 펴고 글씨는 거듭제곱 곡선으로 진하게 남긴다
    // (예전 선형 임계값은 r ≥ 0.9 를 전부 흰색으로 날려서 연필·얇은 획이 사라졌다)
    if (mode === 'scan') {
      const l = 0.299 * o[i] + 0.587 * o[i + 1] + 0.114 * o[i + 2];
      const bl = Math.max(1, 0.299 * b[i] + 0.587 * b[i + 1] + 0.114 * b[i + 2]);
      const v = 255 * clamp01(l / bl / 0.96) ** 2.4;
      o[i] = o[i + 1] = o[i + 2] = v;
    } else {
      for (let ch = 0; ch < 3; ch++) {
        o[i + ch] = 255 * clamp01(o[i + ch] / Math.max(1, b[i + ch]) / 0.96) ** 1.6;
      }
    }
  }
}

// 언샤프 마스크: 원본 + amount × (원본 − 흐린 원본)
function sharpen(img, amount) {
  const c = makeCanvas(img.width, img.height); ctx2d(c).putImageData(img, 0, 0);
  const bc = makeCanvas(img.width, img.height), bg = ctx2d(bc);
  bg.filter = 'blur(1.2px)';
  bg.drawImage(c, 0, 0);
  const o = img.data, b = bg.getImageData(0, 0, img.width, img.height).data;
  for (let i = 0; i < o.length; i += 4) {
    for (let ch = 0; ch < 3; ch++) o[i + ch] = o[i + ch] + amount * (o[i + ch] - b[i + ch]);
  }
}

function rotateCanvas(c, rot) {
  rot = ((rot % 4) + 4) % 4;
  if (!rot) return c;
  const r = makeCanvas(rot % 2 ? c.height : c.width, rot % 2 ? c.width : c.height);
  const g = r.getContext('2d');
  g.translate(r.width / 2, r.height / 2);
  g.rotate((rot * Math.PI) / 2);
  g.drawImage(c, -c.width / 2, -c.height / 2);
  return r;
}

async function origCanvas(p) {
  const bmp = await createImageBitmap(p.orig);
  const c = makeCanvas(bmp.width, bmp.height);
  ctx2d(c).drawImage(bmp, 0, 0);
  bmp.close?.();
  return c;
}

async function processPage(p) {
  if (!S.pages.includes(p)) return;
  const src = await origCanvas(p);
  const sd = ctx2d(src).getImageData(0, 0, src.width, src.height);
  const q = p.corners.map(([x, y]) => [x * src.width, y * src.height]);
  let ow = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
  let oh = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  // 종이가 작게 찍혔으면 최대 2.5배까지 키워 글씨 획이 뭉개지지 않게 (긴 변 MIN_SIDE~MAX_SIDE)
  const m = Math.max(ow, oh);
  const k = Math.min(MAX_SIDE / m, Math.max(1, Math.min(2.5, MIN_SIDE / m)));
  ow = Math.max(1, Math.round(ow * k)); oh = Math.max(1, Math.round(oh * k));
  const out = warp(sd, q, ow, oh);
  if (p.filter !== 'orig') sharpen(out, k > 1.3 ? 0.8 : 0.5);
  enhance(out, p.filter);
  const oc = makeCanvas(ow, oh); ctx2d(oc).putImageData(out, 0, 0);
  const rc = rotateCanvas(oc, p.rot);
  p.out = await toBlob(rc, 0.9);
  p.ow = rc.width; p.oh = rc.height;
  setThumb(p);
  persist(p);
  updateCamUI();
  if (isActive('review')) renderGrid();
  if (isActive('edit') && S.edit?.p === p) refreshViewer();
}

function setThumb(p) {
  if (p.thumb) URL.revokeObjectURL(p.thumb);
  p.thumb = p.out ? URL.createObjectURL(p.out) : null;
}

// ---------- 목록 ----------
function renderGrid() {
  const grid = $('#grid');
  grid.innerHTML = '';
  const n = S.pages.length;
  $('#pageCount').textContent = n;
  $('#emptyMsg').hidden = n > 0;
  $('#shareImgBtn').disabled = $('#saveImgBtn').disabled = n === 0;
  S.pages.forEach((p, i) => {
    const card = document.createElement('div');
    card.className = 'card';
    const pic = document.createElement('button');
    pic.className = 'pic' + (p.out ? '' : ' busy');
    if (p.thumb) pic.style.backgroundImage = `url("${p.thumb}")`;
    onLongPress(card, pic, () => {
      if (!confirm(`${i + 1}쪽을 삭제할까요?`)) return;
      removePage(p);
      renderGrid();
    });
    pic.onclick = () => openEdit(p);
    const meta = document.createElement('div');
    meta.className = 'meta';
    const left = document.createElement('button'); left.textContent = '◀'; left.disabled = i === 0;
    const right = document.createElement('button'); right.textContent = '▶'; right.disabled = i === n - 1;
    const num = document.createElement('span'); num.textContent = `${i + 1}쪽`;
    left.onclick = () => move(i, -1);
    right.onclick = () => move(i, 1);
    meta.append(left, num, right);
    card.append(pic, meta);
    grid.append(card);
  });
}

// 0.55초 꾹 누르기. 손가락이 움직이면(스크롤) 취소, 발동하면 뒤따르는 클릭은 무시
function onLongPress(card, el, fn) {
  let timer, sx, sy, fired = false;
  const cancel = () => { clearTimeout(timer); card.classList.remove('pressing'); };
  el.addEventListener('pointerdown', (e) => {
    fired = false; sx = e.clientX; sy = e.clientY;
    card.classList.add('pressing');
    timer = setTimeout(() => { fired = true; card.classList.remove('pressing'); navigator.vibrate?.(30); fn(); }, 550);
  });
  el.addEventListener('pointermove', (e) => { if (Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => el.addEventListener(t, cancel));
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('click', (e) => { if (fired) { fired = false; e.stopImmediatePropagation(); } }, true);
}

function move(i, dir) {
  const j = i + dir;
  [S.pages[i], S.pages[j]] = [S.pages[j], S.pages[i]];
  saveOrder();
  renderGrid();
  updateCamUI();
}

function removePage(p) {
  S.pages = S.pages.filter((x) => x !== p);
  if (p.thumb) URL.revokeObjectURL(p.thumb);
  unpersist(p.id);
  saveOrder();
  updateCamUI();
}

// ---------- 편집 ----------
// 페이지 화면: 기본은 결과 보기(필터·회전은 바로 적용), "자르기"를 눌러야 모서리 편집
function openEdit(p) {
  S.edit = { p, mode: 'view', drag: -1 };
  $('#editTitle').textContent = `${S.pages.indexOf(p) + 1}쪽 · ${p.w}×${p.h}`;
  setEditMode('view');
  show('edit');
  resetZoom();
  refreshViewer();
}

function setEditMode(mode) {
  const E = S.edit;
  E.mode = mode;
  const crop = mode === 'crop';
  $('#viewer').hidden = crop;
  $('#viewTools').hidden = crop;
  $('#stage').hidden = !crop;
  $('#cropTools').hidden = !crop;
  if (crop) {
    E.corners = E.p.corners.map((c) => [...c]);
    E.rot = E.p.rot;
    const img = $('#editImg');
    if (img.src) URL.revokeObjectURL(img.src);
    img.onload = layoutEdit;
    img.src = URL.createObjectURL(E.p.orig);
  }
  syncEditTools();
}

function syncEditTools() {
  const p = S.edit.p;
  document.querySelectorAll('#filterSeg button').forEach((b) => b.classList.toggle('sel', b.dataset.f === p.filter));
  $('#rotBtn').textContent = p.rot % 4 ? `회전 ${(p.rot % 4) * 90}°` : '회전 ↻';
}

function refreshViewer() {
  const E = S.edit; if (!E) return;
  $('#viewBusy').hidden = !!E.p.out;
  const img = $('#viewImg');
  if (E.p.thumb && img.getAttribute('src') !== E.p.thumb) {
    img.onload = layoutViewer;
    img.src = E.p.thumb;
  } else {
    layoutViewer();
  }
}

// 바뀐 설정으로 다시 처리 (보기 화면은 처리 끝나면 processPage 가 갱신)
function reprocess(p) {
  p.out = null;
  setThumb(p);
  persist(p);
  enqueue(p);
  refreshViewer();
}

// ---------- 결과 보기 확대/축소: 두 손가락 핀치, 한 손가락 이동, 두 번 탭 ----------
const Z = { s: 1, tx: 0, ty: 0, fw: 0, fh: 0, ox: 0, oy: 0 };
const viewer = $('#viewer'), viewImg = $('#viewImg');

function layoutViewer() {
  const v = viewer.getBoundingClientRect(), iw = viewImg.naturalWidth, ih = viewImg.naturalHeight;
  if (!iw || !v.width) return;
  const pad = 8, k = Math.min((v.width - pad * 2) / iw, (v.height - pad * 2) / ih);
  Z.fw = iw * k; Z.fh = ih * k;
  Z.ox = (v.width - Z.fw) / 2; Z.oy = (v.height - Z.fh) / 2;
  Object.assign(viewImg.style, { width: Z.fw + 'px', height: Z.fh + 'px', left: Z.ox + 'px', top: Z.oy + 'px' });
  applyZoom();
}

function resetZoom() { Z.s = 1; Z.tx = 0; Z.ty = 0; applyZoom(); }

// 확대된 사진이 화면보다 작으면 가운데, 크면 가장자리가 화면 안으로 들어오지 않게
function applyZoom() {
  const v = viewer.getBoundingClientRect();
  Z.s = Math.min(6, Math.max(1, Z.s));
  const fit = (t, size, o, view) => {
    const W = size * Z.s;
    return W <= view ? view / 2 - o - W / 2 : Math.min(-o, Math.max(view - o - W, t));
  };
  if (v.width) { Z.tx = fit(Z.tx, Z.fw, Z.ox, v.width); Z.ty = fit(Z.ty, Z.fh, Z.oy, v.height); }
  viewImg.style.transform = `translate(${Z.tx}px, ${Z.ty}px) scale(${Z.s})`;
}

const ptrs = new Map();
let gesture = null, lastTap = { t: 0, x: 0, y: 0 };

function startGesture() {
  const pts = [...ptrs.values()];
  if (!pts.length) { gesture = null; return; }
  const r = viewer.getBoundingClientRect();
  const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length - r.left;
  const my = pts.reduce((a, p) => a + p[1], 0) / pts.length - r.top;
  gesture = { s: Z.s, mx, my, d: pts.length > 1 ? dist(pts[0], pts[1]) : 0,
    cx: (mx - Z.ox - Z.tx) / Z.s, cy: (my - Z.oy - Z.ty) / Z.s };   // 손가락 아래 사진 위치
}

viewer.addEventListener('pointerdown', (e) => {
  try { viewer.setPointerCapture(e.pointerId); } catch {}
  ptrs.set(e.pointerId, [e.clientX, e.clientY]);
  viewImg.classList.remove('anim');
  startGesture();
  if (ptrs.size === 1) {
    const now = Date.now();
    if (now - lastTap.t < 300 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
      const r = viewer.getBoundingClientRect(), px = e.clientX - r.left, py = e.clientY - r.top;
      const s = Z.s > 1.05 ? 1 : 2.5;
      const cx = (px - Z.ox - Z.tx) / Z.s, cy = (py - Z.oy - Z.ty) / Z.s;
      Z.s = s; Z.tx = px - Z.ox - cx * s; Z.ty = py - Z.oy - cy * s;
      viewImg.classList.add('anim');
      applyZoom();
      lastTap.t = 0;
    } else {
      lastTap = { t: now, x: e.clientX, y: e.clientY };
    }
  }
});
viewer.addEventListener('pointermove', (e) => {
  if (!ptrs.has(e.pointerId) || !gesture) return;
  ptrs.set(e.pointerId, [e.clientX, e.clientY]);
  const pts = [...ptrs.values()], r = viewer.getBoundingClientRect();
  const mx = pts.reduce((a, p) => a + p[0], 0) / pts.length - r.left;
  const my = pts.reduce((a, p) => a + p[1], 0) / pts.length - r.top;
  Z.s = Math.min(6, Math.max(1, pts.length > 1 && gesture.d ? (gesture.s * dist(pts[0], pts[1])) / gesture.d : gesture.s));
  Z.tx = mx - Z.ox - gesture.cx * Z.s;
  Z.ty = my - Z.oy - gesture.cy * Z.s;
  applyZoom();
});
const endPointer = (e) => { ptrs.delete(e.pointerId); startGesture(); };
viewer.addEventListener('pointerup', endPointer);
viewer.addEventListener('pointercancel', endPointer);

function layoutEdit() {
  const E = S.edit; if (!E) return;
  const st = $('#stage').getBoundingClientRect();
  const odd = E.rot % 2 === 1;
  const pad = 28;
  const s = Math.min((st.width - pad * 2) / (odd ? E.p.h : E.p.w), (st.height - pad * 2) / (odd ? E.p.w : E.p.h));
  E.fw = E.p.w * s; E.fh = E.p.h * s;
  const fr = $('#frame');
  fr.style.width = E.fw + 'px';
  fr.style.height = E.fh + 'px';
  fr.style.transform = `rotate(${E.rot * 90}deg)`;
  drawOverlay();
}

function drawOverlay() {
  const E = S.edit, svg = $('#overlay');
  const pts = E.corners.map(([x, y]) => [x * E.fw, y * E.fh]);
  const poly = pts.map((p) => p.join(',')).join(' ');
  const r = 16;
  svg.setAttribute('viewBox', `0 0 ${E.fw} ${E.fh}`);
  svg.innerHTML =
    `<path class="shade" d="M0,0H${E.fw}V${E.fh}H0Z M${pts.map((p) => p.join(',')).join(' L')} Z"/>` +
    `<polygon class="edge" points="${poly}"/>` +
    pts.map(([x, y]) => `<circle class="knob" cx="${x}" cy="${y}" r="${r}"/>`).join('');
}

// 화면 좌표 → 회전 전 이미지 기준 정규화 좌표
function pointerToNorm(ev) {
  const E = S.edit, r = $('#frame').getBoundingClientRect();
  let dx = ev.clientX - (r.left + r.width / 2), dy = ev.clientY - (r.top + r.height / 2);
  for (let i = 0; i < E.rot % 4; i++) [dx, dy] = [dy, -dx];
  return [clamp01(dx / E.fw + 0.5), clamp01(dy / E.fh + 0.5)];
}

const overlay = $('#overlay');
overlay.addEventListener('pointerdown', (ev) => {
  const E = S.edit; if (!E) return;
  const [nx, ny] = pointerToNorm(ev);
  let best = -1, bd = 48;
  E.corners.forEach(([x, y], i) => {
    const dd = Math.hypot((x - nx) * E.fw, (y - ny) * E.fh);
    if (dd < bd) { bd = dd; best = i; }
  });
  if (best < 0) return;
  E.drag = best;
  overlay.setPointerCapture(ev.pointerId);
  ev.preventDefault();
});
overlay.addEventListener('pointermove', (ev) => {
  const E = S.edit; if (!E || E.drag < 0) return;
  E.corners[E.drag] = pointerToNorm(ev);
  drawOverlay();
});
const endDrag = () => { if (S.edit) S.edit.drag = -1; };
overlay.addEventListener('pointerup', endDrag);
overlay.addEventListener('pointercancel', endDrag);

$('#filterSeg').addEventListener('click', (ev) => {
  const f = ev.target.closest('button')?.dataset.f;
  const p = S.edit?.p;
  if (!f || !p || p.filter === f) return;
  p.filter = f;
  lsSet('filter', f);
  syncEditTools();
  reprocess(p);
});
$('#rotBtn').onclick = () => {
  const p = S.edit.p;
  p.rot = (p.rot + 1) % 4;
  syncEditTools();
  resetZoom();
  reprocess(p);
};
$('#openCropBtn').onclick = () => setEditMode('crop');
$('#fullBtn').onclick = () => { S.edit.corners = FULL(); drawOverlay(); };
$('#autoBtn').onclick = async () => {
  await Detector.load().catch(() => {});
  const c = findQuad(await origCanvas(S.edit.p), 900);
  if (c) { S.edit.corners = c; drawOverlay(); } else toast('종이를 찾지 못했어요. 모서리를 직접 맞춰 주세요.');
};
$('#delBtn').onclick = () => {
  if (!confirm('이 페이지를 삭제할까요?')) return;
  removePage(S.edit.p);
  S.edit = null;
  show('review');
};
$('#editBack').onclick = () => { S.edit = null; show('review'); };
$('#cropCancel').onclick = () => setEditMode('view');
$('#cropApply').onclick = () => {
  const E = S.edit;
  E.p.corners = E.corners;
  setEditMode('view');
  resetZoom();
  reprocess(E.p);
};
window.addEventListener('resize', () => {
  if (!isActive('edit') || !S.edit) return;
  if (S.edit.mode === 'crop') layoutEdit(); else layoutViewer();
});

// ---------- 공유 ----------
function stamp() {
  const d = new Date(), z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}`;
}

async function download(files) {
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f); a.download = f.name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    if (i < files.length - 1) await new Promise((r) => setTimeout(r, 700));
  }
}

const blobToBase64 = (blob) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result).split(',')[1]);
  r.onerror = () => rej(r.error);
  r.readAsDataURL(blob);
});

// 안드로이드 앱(WebView)에는 Web Share API가 없어서 캐시에 파일을 쓰고 네이티브 공유 시트를 띄운다.
async function shareNative(files) {
  const { Filesystem, Share } = window.Capacitor.Plugins;
  try {
    const uris = [];
    for (const f of files) {
      const w = await Filesystem.writeFile({ path: f.name, data: await blobToBase64(f), directory: 'CACHE' });
      uris.push(w.uri);
    }
    await Share.share({ files: uris, dialogTitle: '스캔 보내기' });
  } catch (e) {
    if (!/cancel/i.test(e?.message || '')) toast('공유 실패: ' + (e?.message || e));
  }
}

async function shareFiles(files) {
  if (NATIVE) return shareNative(files);
  if (navigator.canShare?.({ files })) {
    try { await navigator.share({ files }); }
    catch (e) { if (e.name !== 'AbortError') toast('공유 실패: ' + e.message); }
    return;
  }
  if (files.length > 1 && navigator.canShare?.({ files: [files[0]] })) {
    toast('이미지가 많아 한 번에 공유할 수 없어요. "이미지 저장"으로 저장한 뒤 보내 주세요.', 4000);
    return;
  }
  download(files);
  toast('이 브라우저는 파일 공유를 지원하지 않아 기기에 저장했어요.');
}

function ready() {
  if (S.pages.some((p) => !p.out)) { toast('아직 처리 중인 페이지가 있어요. 잠시 후 다시 눌러 주세요.'); return false; }
  return S.pages.length > 0;
}

const pageFiles = () => {
  const t = stamp();
  return S.pages.map((p, i) =>
    new File([p.out], `scan_${t}_${String(i + 1).padStart(2, '0')}.jpg`, { type: 'image/jpeg' }));
};

$('#shareImgBtn').onclick = () => {
  if (!ready()) return;
  shareFiles(pageFiles());
};

// 이미지 저장: 앱에서는 갤러리(사진/무음스캐너)에, 브라우저에서는 다운로드로
$('#saveImgBtn').onclick = async () => {
  if (!ready()) return;
  const files = pageFiles();
  if (!NC) {
    // 웹은 공유 창 없이 파일로 내려받는다 (아이폰: 파일 앱 > 다운로드, 안드로이드: 다운로드 폴더).
    // 사파리가 연속 다운로드를 막지 않도록 한 장씩 간격을 둔다
    await download(files);
    toast(/iPhone|iPad/.test(navigator.userAgent)
      ? `${files.length}장을 파일 앱 "다운로드" 폴더에 저장했어요`
      : `${files.length}장을 다운로드했어요`, 3500);
    return;
  }
  const btn = $('#saveImgBtn');
  btn.disabled = true;
  let saved = 0;
  try {
    for (const f of files) {
      btn.textContent = `저장 중 ${saved + 1}/${files.length}`;
      await NC.saveImage({ data: await blobToBase64(f), name: f.name });
      saved++;
    }
    toast(`${saved}장을 갤러리 "무음스캐너" 앨범에 저장했어요`);
  } catch (e) {
    toast(`${saved}장 저장 후 실패: ${e?.message || e}`, 4000);
  } finally {
    btn.textContent = '이미지 저장';
    btn.disabled = S.pages.length === 0;
  }
};

// ---------- 버튼 연결 ----------
$('#shutterBtn').onclick = capture;
$('#flipBtn').onclick = () => {
  S.facing = S.facing === 'user' ? 'environment' : 'user';
  lsSet('facing', S.facing);
  stopCam(); startCam();
};
$('#torchBtn').onclick = async () => {
  if (NC) {
    if (!S.nativeOn) return;
    S.torch = !S.torch;
    await NC.torch({ on: S.torch }).catch(() => { S.torch = false; });
    $('#torchBtn').classList.toggle('on', S.torch);
    return;
  }
  const t = S.stream?.getVideoTracks()[0]; if (!t) return;
  S.torch = !S.torch;
  try { await t.applyConstraints({ advanced: [{ torch: S.torch }] }); } catch { S.torch = false; }
  $('#torchBtn').classList.toggle('on', S.torch);
};
$('#cropBtn').onclick = () => {
  S.autoCrop = !S.autoCrop;
  lsSet('autoCrop', S.autoCrop ? 'on' : 'off');
  syncCropBtn();
  if (NC && S.nativeOn) NC.frames({ on: S.autoCrop });
  toast(S.autoCrop ? '초록 테두리 안쪽만 잘라서 저장해요' : '화면 전체를 그대로 저장해요');
};
$('#reviewBtn').onclick = () => show('review');
$('#backToCam').onclick = () => show('cam');
$('#clearBtn').onclick = () => {
  if (!S.pages.length || !confirm(`스캔 ${S.pages.length}장을 모두 삭제할까요?`)) return;
  [...S.pages].forEach(removePage);
  renderGrid();
};

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopCam();
  else if (isActive('cam')) startCam();
});

// ---------- 시작 ----------
(async () => {
  try {
    const all = (await tx('readonly', (s) => s.getAll())) || [];
    S.pages = all.sort((a, b) => a.order - b.order);
    S.pages.forEach((p) => (p.out ? setThumb(p) : enqueue(p)));
  } catch {}
  updateCamUI();
  syncCropBtn();
  startCam();
  Detector.load().catch((e) => console.warn(e));
})();

if (NATIVE) {
  NC.addListener('frame', onNativeFrame);
  // 안드로이드 뒤로 가기: 편집 → 목록 → 촬영 → 앱 종료
  window.Capacitor.Plugins.App?.addListener('backButton', () => {
    if (isActive('edit') && S.edit?.mode === 'crop') setEditMode('view');
    else if (isActive('edit')) { S.edit = null; show('review'); }
    else if (isActive('review')) show('cam');
    else window.Capacitor.Plugins.App.exitApp();
  });
} else if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
