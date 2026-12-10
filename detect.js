'use strict';
// 문서(종이) 사각형 검출 — 스캔 앱들이 쓰는 고전 파이프라인을 OpenCV.js로 구현.
//   1) 회색조 + 채도 채널 각각 블러 → Canny 경계 (임계값은 Otsu로 자동)  → 색 있는 노트·흐린 대비에도 강함
//   2) 밝기 Otsu 이진화 마스크도 후보로 추가 (흰 종이 + 어두운 바닥)
//   3) 경계 팽창 → 윤곽선 → 볼록 껍질 → 다각형 근사로 꼭짓점 4개인 볼록 사각형만
//   4) 넓이·각도·화면 가장자리 접촉으로 점수 매겨 최고 후보 선택
// 결과: 정규화 좌표 [[x,y] TL, TR, BR, BL] 또는 null

const Detector = (() => {
  let cv = null, loading = null;

  function load() {
    return loading ||= new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = 'vendor/opencv.js';
      s.async = true;
      s.onerror = () => rej(new Error('opencv.js 로드 실패'));
      s.onload = async () => {
        try {
          const m = window.cv;
          // 주의: emscripten 모듈은 then 을 가진 "가짜 Promise"라서 await 하면 자기 자신으로 무한 재귀한다.
          // 콜백으로만 기다리고, resolve 에는 아무 값도 넘기지 않는다.
          if (!m.Mat) {
            await new Promise((r) => {
              if (typeof m.then === 'function') m.then(() => r());
              else m.onRuntimeInitialized = () => r();
            });
          }
          cv = window.cv.Mat ? window.cv : m;
          res();
        } catch (e) { rej(e); }
      };
      document.head.append(s);
    });
  }

  // 시계방향 정렬 후 x+y 최소인 점(좌상단)부터 시작
  function order(pts) {
    const cx = pts.reduce((a, p) => a + p[0], 0) / 4, cy = pts.reduce((a, p) => a + p[1], 0) / 4;
    pts = [...pts].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let k = 0;
    pts.forEach((p, i) => { if (p[0] + p[1] < pts[k][0] + pts[k][1]) k = i; });
    return [...pts.slice(k), ...pts.slice(0, k)];
  }

  const polyArea = (q) => Math.abs(q.reduce((a, p, i) => { const n = q[(i + 1) % 4]; return a + p[0] * n[1] - n[0] * p[1]; }, 0)) / 2;

  function score(q, W, H) {
    const area = polyArea(q) / (W * H);
    if (area < 0.06 || area > 0.985) return 0;
    // 내각이 너무 뾰족/납작하면 종이가 아님 (원근 고려해 넉넉하게)
    let angleScore = 1;
    for (let i = 0; i < 4; i++) {
      const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
      const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) + 1e-9);
      const deg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
      if (deg < 45 || deg > 135) return 0;
      angleScore *= 1 - Math.abs(deg - 90) / 120;
    }
    // 화면 가장자리에 붙은 꼭짓점 = 프레임 밖으로 잘린 물체(노트북 화면 등)일 가능성
    const m = 0.015 * Math.max(W, H);
    const onEdge = q.filter(([x, y]) => x < m || y < m || x > W - m || y > H - m).length;
    if (onEdge === 4) return 0;
    // 책상·노트북처럼 프레임에 걸친 큰 면이 실제 종이보다 넓게 잡히는 일이 많아 강하게 깎는다
    const edgeFactor = [1, 0.6, 0.15, 0.05][onEdge];
    return area * angleScore * edgeFactor;
  }

  // 윤곽선 → 볼록 사각형 후보
  function quadsFrom(bin, W, H, out) {
    const contours = new cv.MatVector(), hier = new cv.Mat();
    cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      if (cv.contourArea(cnt) < 0.05 * W * H) { cnt.delete(); continue; }
      const hull = new cv.Mat();
      cv.convexHull(cnt, hull);
      const peri = cv.arcLength(hull, true);
      for (const eps of [0.02, 0.035, 0.05, 0.07]) {
        const ap = new cv.Mat();
        cv.approxPolyDP(hull, ap, eps * peri, true);
        if (ap.rows === 4 && cv.isContourConvex(ap)) {
          const d = ap.data32S;
          const q = order([[d[0], d[1]], [d[2], d[3]], [d[4], d[5]], [d[6], d[7]]]);
          const s = score(q, W, H);
          if (s > 0) out.push({ q, s });
          ap.delete();
          break;
        }
        const tooFew = ap.rows < 4;
        ap.delete();
        if (tooFew) break;
      }
      hull.delete(); cnt.delete();
    }
    contours.delete(); hier.delete();
  }

  // 블러 → Otsu 값을 기준으로 Canny
  function autoCanny(ch, dst) {
    const blur = new cv.Mat(), tmp = new cv.Mat();
    cv.GaussianBlur(ch, blur, new cv.Size(5, 5), 0);
    const otsu = cv.threshold(blur, tmp, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.Canny(blur, dst, Math.max(10, otsu * 0.5), Math.max(30, otsu));
    blur.delete(); tmp.delete();
  }

  function find(canvas, debug = false) {
    if (!cv) return null;
    const W = canvas.width, H = canvas.height;
    const mats = [];
    const M = () => { const m = new cv.Mat(); mats.push(m); return m; };
    try {
      const rgba = cv.imread(canvas); mats.push(rgba);
      const gray = M(), rgb = M(), hsv = M(), e1 = M(), e2 = M(), edges = M(), mask = M(), blur = M();
      cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
      cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
      cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
      const ch = new cv.MatVector(); cv.split(hsv, ch);
      const sat = ch.get(1); mats.push(sat); ch.delete();

      autoCanny(gray, e1);
      autoCanny(sat, e2);
      cv.bitwise_or(e1, e2, edges);
      const k = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)); mats.push(k);
      cv.dilate(edges, edges, k, new cv.Point(-1, -1), 2);

      const cands = [];
      quadsFrom(edges, W, H, cands);

      // 밝은 종이 마스크 (닫힘 연산으로 글자 구멍 메우기)
      cv.GaussianBlur(gray, blur, new cv.Size(7, 7), 0);
      cv.threshold(blur, mask, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      const k2 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9)); mats.push(k2);
      cv.morphologyEx(mask, mask, cv.MORPH_CLOSE, k2);
      quadsFrom(mask, W, H, cands);

      if (!cands.length) return null;
      cands.sort((a, b) => b.s - a.s);
      if (debug) return cands.map((c) => ({ s: +c.s.toFixed(3), q: c.q.map(([x, y]) => [+(x / W).toFixed(3), +(y / H).toFixed(3)]) }));
      return cands[0].q.map(([x, y]) => [x / W, y / H]);
    } catch (e) {
      console.warn('detect', e);
      return null;
    } finally {
      mats.forEach((m) => m.delete());
    }
  }

  return { load, find, get ready() { return !!cv; } };
})();
