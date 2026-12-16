// "숨은 의미" 대본의 각 구간 확대 위치(bbox)를 사람이 직접 드래그/리사이즈로 수정할 수 있는
// 편집기 페이지를 만듭니다. lib/review-server.mjs가 이 HTML을 로컬 서버로 서빙합니다 —
// "저장"/"실행하기" 버튼이 실제로 디스크에 쓰고 빌드를 실행하려면 fetch로 같은 서버의
// /save, /build를 호출해야 하므로, 이 페이지는 file://로 직접 열지 않고 반드시
// review-server.mjs가 띄운 http://127.0.0.1:.../ 로만 접속해야 합니다.

const MIN_SIZE = 0.12; // scripts/lib/anthropic.mjs의 MIN_SIZE와 맞춰둠 — 너무 작은 crop 방지

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * @param {object} params
 * @param {object} params.script - generateVideoScript()가 반환한 전체 대본 객체
 *   ({ youtube, segments: [{ narration, focus, gridPosition, bbox }, ...] })
 * @param {object} params.painting - Met API painting 객체 (title, artistDisplayName 등)
 * @param {string} [params.imageFile] - 서버가 서빙하는 이미지 경로(같은 서버 기준 상대경로). 기본 'original.jpg'.
 * @returns {string} 완성된 편집기 HTML 문자열
 */
export function buildEditorHtml({ script, painting, imageFile = 'original.jpg' }) {
  const dataJson = JSON.stringify(script).replace(/</g, '\\u003c'); // </script> 조기 종료 방지

  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8" />
<title>확대 위치 검토 — ${escapeHtml(painting?.title || '')}</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Pretendard, sans-serif;
    background: #f5f4f0;
    color: #1f1c17;
  }
  header {
    padding: 14px 20px;
    background: #1f1c17;
    color: #f5f4f0;
  }
  header h1 { font-size: 16px; margin: 0 0 2px; font-weight: 600; }
  header p { margin: 0; font-size: 13px; color: #cfc9bd; }
  .layout {
    display: flex;
    gap: 20px;
    padding: 20px;
    align-items: flex-start;
    flex-wrap: wrap;
  }
  .stage {
    flex: 1 1 480px;
    max-width: 900px;
  }
  .stage-inner {
    position: relative;
    width: 100%;
    background: #000;
    overflow: hidden;
    border-radius: 6px;
    box-shadow: 0 2px 12px rgba(0,0,0,0.25);
    touch-action: none;
  }
  .stage-inner img { display: block; width: 100%; height: 100%; user-select: none; -webkit-user-drag: none; pointer-events: none; }
  .box {
    position: absolute;
    border: 2px solid;
    background: rgba(255,255,255,0.08);
    cursor: move;
  }
  .box.selected { box-shadow: 0 0 0 2px #fff, 0 0 0 4px currentColor; }
  .box .tag {
    position: absolute;
    top: -22px;
    left: -2px;
    font-size: 11px;
    font-weight: 700;
    color: #fff;
    /* 배경색은 JS에서 각 태그마다 직접 지정합니다(el.style.background) — 이 규칙
       안에서 currentColor를 쓰면 바로 위 color:#fff 때문에 흰색 위에 흰색이 되어
       버립니다(자기 자신의 color 값을 참조하므로 부모 박스 색이 아니라 흰색이 됨). */
    background: #333;
    padding: 2px 6px;
    border-radius: 3px;
    white-space: nowrap;
  }
  .box .coords {
    position: absolute;
    bottom: -20px;
    left: -2px;
    font-size: 10px;
    color: #fff;
    background: rgba(0,0,0,0.65);
    padding: 1px 5px;
    border-radius: 3px;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .handle {
    position: absolute;
    right: -7px;
    bottom: -7px;
    width: 14px;
    height: 14px;
    background: currentColor;
    border: 2px solid #fff;
    border-radius: 50%;
    cursor: nwse-resize;
  }
  .box.to-box { background: rgba(255,255,255,0.03); }
  .pan-line {
    position: absolute;
    left: 0;
    top: 0;
    height: 2px;
    transform-origin: 0 0;
    opacity: 0.75;
    pointer-events: none;
  }
  .pan-row { margin-top: 8px; }
  .pan-toggle {
    font-size: 11px;
    font-weight: 600;
    padding: 4px 9px;
    border-radius: 4px;
    border: 1px solid #ccc;
    background: #f5f4f0;
    color: #444;
    cursor: pointer;
  }
  .pan-toggle:hover { background: #ece9e2; }
  .coords-mini.to-mini { color: #888; }
  .cut-check-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: #555;
    margin-top: 6px;
    cursor: pointer;
  }
  .cut-list { margin-top: 6px; }
  .cut-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: #555;
    margin-top: 4px;
  }
  .cut-row-label { flex: 1 1 auto; }
  .cut-pick-btn, .cut-remove-btn, .add-cut-btn {
    font-size: 10.5px;
    font-weight: 600;
    padding: 3px 7px;
    border-radius: 4px;
    border: 1px solid #ccc;
    background: #f5f4f0;
    color: #444;
    cursor: pointer;
  }
  .cut-pick-btn:hover, .cut-remove-btn:hover, .add-cut-btn:hover { background: #ece9e2; }
  .add-cut-btn { margin-top: 4px; }
  .narration .word { cursor: default; }
  .narration.armed .word { cursor: pointer; border-radius: 2px; }
  .narration.armed .word:hover { background: #fff1c2; }
  .narration .word.trigger { font-weight: 700; }
  .sidebar {
    flex: 1 1 340px;
    max-width: 420px;
    max-height: 80vh;
    overflow-y: auto;
    background: #fff;
    border-radius: 6px;
    box-shadow: 0 1px 4px rgba(0,0,0,0.1);
  }
  .seg {
    padding: 12px 14px;
    border-bottom: 1px solid #eee;
    cursor: pointer;
  }
  .seg:hover { background: #faf9f6; }
  .seg.selected { background: #fff6e6; }
  .seg .idx {
    display: inline-block;
    width: 20px;
    height: 20px;
    line-height: 20px;
    text-align: center;
    border-radius: 50%;
    color: #fff;
    font-size: 11px;
    font-weight: 700;
    margin-right: 6px;
  }
  .seg .idx.full { background: #999; }
  .seg .focus { font-weight: 600; font-size: 13.5px; }
  .seg .narration { font-size: 12.5px; color: #555; margin-top: 4px; line-height: 1.4; }
  .seg .full-note { font-size: 11.5px; color: #999; margin-top: 4px; }
  .toolbar {
    padding: 10px 14px;
    display: flex;
    gap: 8px;
    align-items: center;
    position: sticky;
    top: 0;
    background: #fff;
    border-bottom: 1px solid #eee;
    z-index: 2;
    flex-wrap: wrap;
  }
  button {
    font: inherit;
    font-size: 13px;
    font-weight: 600;
    padding: 8px 14px;
    border-radius: 5px;
    border: none;
    cursor: pointer;
  }
  button:disabled { opacity: 0.5; cursor: default; }
  #saveBtn { background: #eee; color: #333; }
  #saveBtn:hover:not(:disabled) { background: #e2e2e2; }
  #resetBtn { background: #fff; color: #a5691a; border: 1px solid #e0c28a; }
  #resetBtn:hover:not(:disabled) { background: #fdf3e3; }
  #buildBtn { background: #1f6f43; color: #fff; }
  #buildBtn:hover:not(:disabled) { background: #185735; }
  #status { font-size: 12.5px; color: #666; margin-left: 2px; }
  #status.ok { color: #1f6f43; }
  #status.err { color: #c0392b; }
  #banner {
    margin: 0 14px 12px;
    padding: 10px 12px;
    border-radius: 5px;
    font-size: 13px;
    line-height: 1.5;
    display: none;
  }
  #banner.show { display: block; }
  #banner.ok { background: #e9f7ef; color: #1f6f43; }
  #banner.err { background: #fdecea; color: #c0392b; }
  #banner a { color: inherit; font-weight: 700; }
  #log {
    display: none;
    margin: 0 14px 14px;
    padding: 10px 12px;
    background: #1f1c17;
    color: #d7d2c7;
    border-radius: 5px;
    font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
    max-height: 220px;
    overflow-y: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }
  #log.show { display: block; }
</style>
</head>
<body>
<header>
  <h1>확대 위치(bbox) 검토 — ${escapeHtml(painting?.title || '(제목 없음)')}${painting?.artistDisplayName ? ' · ' + escapeHtml(painting.artistDisplayName) : ''}</h1>
  <p>박스를 드래그해서 옮기고, 오른쪽 아래 동그란 손잡이로 크기를 조절하세요. 크기를 조절할 때는 항상 실제 영상 화면 비율(9:16)로 고정되므로, 박스 모양 그대로가 최종 영상에서 보일 확대 화면입니다. 겹쳐서 안 잡히면 오른쪽 목록에서 해당 번호를 클릭하면 그 박스가 맨 위로 올라와 바로 조작할 수 있습니다. 회색 점선은 "전체 화면" 구간(도입/맥락/마무리)이라 수정할 필요가 없습니다. 각 구간 아래의 "패닝(이동) 추가" 버튼을 누르면 점선 박스(도착 지점)가 하나 더 생깁니다 — 두 박스를 각각 원하는 위치/크기로 두면 시작 박스에서 도착 박스로 화면이 서서히 이동하는 패닝(또는 틸트) 영상이 만들어집니다. 두 박스를 잇는 얇은 선은 이동 방향을 보여주기 위한 안내선일 뿐, 실제 영상에는 나오지 않습니다. 패닝이 켜진 구간에서 "패닝 대신 화면 전환(컷)으로 바꾸기"를 체크하면, 서서히 이동하는 대신 나레이션 중 원하는 단어 지점에서 화면이 바로 전환되도록 바꿀 수 있습니다 — "+ 컷 추가"로 전환을 여러 번(장면을 3개 이상) 넣을 수도 있습니다.</p>
</header>
<div class="layout">
  <div class="stage">
    <div class="stage-inner" id="stage">
      <img id="img" src="${imageFile}" alt="painting" />
    </div>
  </div>
  <div class="sidebar">
    <div class="toolbar">
      <button id="saveBtn">저장</button>
      <button id="resetBtn">디테일 다시 고르기</button>
      <button id="buildBtn">실행하기 (영상 만들기)</button>
      <span id="status"></span>
    </div>
    <div id="banner"></div>
    <pre id="log"></pre>
    <div id="segList"></div>
  </div>
</div>

<script id="review-data" type="application/json">${dataJson}</script>
<script>
(function () {
  const ORIGINAL = JSON.parse(document.getElementById('review-data').textContent);
  const MIN_SIZE = ${MIN_SIZE};
  const PALETTE = ['#e0554c', '#3f8ee0', '#e0a83f', '#7c4fe0', '#3fae7d', '#e0559c', '#5f7ee0', '#c98a2c'];
  // 최종 영상은 항상 이 크기(scripts/lib/video-builder.mjs의 WIDTH/HEIGHT)로 만들어집니다.
  // bbox로 자른 영역을 이 비율에 맞춰 늘린 뒤 가운데를 기준으로 남는 부분을 잘라내므로,
  // 박스가 이 비율이 아니면 편집기에 보이는 모양과 실제로 영상에 나오는 화면이 달라집니다.
  const OUTPUT_W = 1080;
  const OUTPUT_H = 1920;
  // 리사이즈 중 박스의 x:y(fraction) 비율을 이 값으로 고정하면, 그림 원본 픽셀 기준으로
  // 잘라낸 영역의 실제 가로:세로 픽셀 비율이 정확히 OUTPUT_W:OUTPUT_H가 됩니다 — 그림
  // 자체의 원본 가로/세로 픽셀 비율(imgNaturalWidth/Height)이 1:1이 아니므로 보정이
  // 필요합니다. 이미지가 로드된 뒤 init()에서 실제 값으로 다시 계산합니다.
  let lockedRatio = OUTPUT_W / OUTPUT_H; // w/h, 이미지 로드 전 임시값

  function isFull(b) { return b.w >= 0.9 && b.h >= 0.9; }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function fmt(b) { return 'x=' + b.x.toFixed(2) + ' y=' + b.y.toFixed(2) + ' w=' + b.w.toFixed(2) + ' h=' + b.h.toFixed(2); }

  // working: 화면에서 편집 중인 사본 (bbox만 다룸). narration/focus 등 나머지 필드는
  // 저장 시 ORIGINAL을 deep-copy해서 bbox만 덮어씁니다.
  let working = ORIGINAL.segments.map((s) => ({ ...s.bbox }));
  // cutMode: 구간별로 "패닝 대신 컷(화면 전환)"이 켜져 있는지. 켜져 있으면 workingTo 대신
  // workingCuts를 씁니다(둘은 항상 상호배타적 — 동시에 둘 다 값이 있는 상태는 만들지 않음).
  let cutMode = ORIGINAL.segments.map((s) => Array.isArray(s.cuts) && s.cuts.length > 0);
  // workingCuts: 컷 모드일 때, 두 번째 장면부터의 각 장면 { bbox, atWordIndex(나레이션에서
  // 이 장면으로 전환되는 단어 인덱스, 0부터 시작) } 목록. 컷 모드가 아니면 빈 배열입니다.
  let workingCuts = ORIGINAL.segments.map((s) =>
    Array.isArray(s.cuts) ? s.cuts.map((c) => ({ bbox: { ...c.bbox }, atWordIndex: c.atWordIndex })) : []
  );
  // workingTo: 패닝/틸트가 켜진 구간의 "도착 지점" bbox. 패닝이 꺼진 구간이나 컷 모드인
  // 구간은 null입니다.
  let workingTo = ORIGINAL.segments.map((s) =>
    (s.bboxTo && !(Array.isArray(s.cuts) && s.cuts.length > 0)) ? { ...s.bboxTo } : null
  );
  // armedCutFor: "전환 단어 선택" 버튼을 눌러, 나레이션의 다음 단어 클릭을 기다리는 중인
  // 컷 { seg, cutIndex } | null.
  let armedCutFor = null;

  function splitWords(text) {
    return String(text || '').trim().split(/\\s+/).filter(Boolean);
  }

  function defaultWordIndexFor(i, k, totalCuts) {
    const n = Math.max(1, splitWords(ORIGINAL.segments[i].narration).length);
    return Math.min(n - 1, Math.max(1, Math.round((n * (k + 1)) / (totalCuts + 1))));
  }

  const stage = document.getElementById('stage');
  const img = document.getElementById('img');
  const segList = document.getElementById('segList');
  const statusEl = document.getElementById('status');
  const bannerEl = document.getElementById('banner');
  const logEl = document.getElementById('log');
  const saveBtn = document.getElementById('saveBtn');
  const resetBtn = document.getElementById('resetBtn');
  const buildBtn = document.getElementById('buildBtn');

  // 박스 DOM 엘리먼트는 한 번만 만들고, 이후에는 스타일/텍스트만 갱신합니다 — 드래그 도중
  // 엘리먼트를 통째로 재생성하면 진행 중인 포인터 캡처가 끊겨서 드래그가 중간에 멈춥니다.
  // (패닝이 꺼진 구간은 buildBoxes()가 통째로 다시 그리므로 여기서는 신경쓰지 않습니다.)
  const boxEls = [];   // index -> { from: {el, coordsEl}, to: null|{el, coordsEl}, line: null|HTMLElement }
  const segEls = [];   // index -> sidebar row element

  // 박스가 서로 겹칠 때 항상 "번호가 큰 것"이 위(DOM 순서상 나중에 그려짐)에 오는 문제를
  // 고치기 위해, 선택된 박스의 z-index를 매번 새 최댓값으로 올려서 항상 맨 위로 가져옵니다.
  // 처음엔 박스마다 순서대로 z-index(1..N)를 깔아두므로, 새로 선택한 박스를 "확실히"
  // 모두보다 위로 올리려면 그 최댓값보다 큰 값에서부터 시작해야 합니다.
  let topZ = ORIGINAL.segments.length + 1;

  // kind: 'from'(시작 지점) | 'to'(패닝 도착 지점) | 'cut'(컷 모드의 N번째 장면, cutIndex 필요).
  function boxValue(i, kind, cutIndex) {
    if (kind === 'from') return working[i];
    if (kind === 'to') return workingTo[i];
    return workingCuts[i][cutIndex] ? workingCuts[i][cutIndex].bbox : null;
  }
  function setBoxValue(i, kind, cutIndex, v) {
    if (kind === 'from') { working[i] = v; return; }
    if (kind === 'to') { workingTo[i] = v; return; }
    if (workingCuts[i][cutIndex]) workingCuts[i][cutIndex].bbox = v;
  }
  function findBoxEntry(i, kind, cutIndex) {
    const entry = boxEls[i];
    if (!entry) return null;
    if (kind === 'from') return entry.from;
    return entry.extras.find((ex) => ex.kind === kind && ex.cutIndex === cutIndex) || null;
  }

  function applyBoxStyle(i, kind, cutIndex) {
    const target = findBoxEntry(i, kind, cutIndex);
    const b = boxValue(i, kind, cutIndex);
    if (!target || !b) return;
    const { el, coordsEl } = target;
    el.style.left = (b.x * 100) + '%';
    el.style.top = (b.y * 100) + '%';
    el.style.width = (b.w * 100) + '%';
    el.style.height = (b.h * 100) + '%';
    coordsEl.textContent = fmt(b);
    if (kind === 'to') {
      const toMini = segEls[i]?.querySelector('.to-mini');
      if (toMini) toMini.textContent = '도착: ' + fmt(b);
    } else if (kind === 'from') {
      const mini = segEls[i]?.querySelector('.coords-mini:not(.to-mini)');
      if (mini) mini.textContent = fmt(b);
    }
    updatePanLines(i);
  }

  // from 박스에서 시작해 extras(패닝 도착 지점 1개, 또는 컷 모드의 장면들)를 순서대로 잇는
  // 안내선 체인을 stage의 실제 렌더링 크기(px) 기준으로 계산합니다 — 그림이 정사각형이
  // 아니라서 %만으로는 각도가 틀어지기 때문에 반드시 실제 픽셀 크기로 변환해야 합니다.
  function updatePanLines(i) {
    const entry = boxEls[i];
    if (!entry || !entry.lines || entry.lines.length === 0) return;
    const chain = [working[i], ...entry.extras.map((ex) => boxValue(i, ex.kind, ex.cutIndex))];
    const rect = stage.getBoundingClientRect();
    for (let s = 0; s < entry.lines.length; s++) {
      const bFrom = chain[s];
      const bTo = chain[s + 1];
      const lineEl = entry.lines[s];
      if (!bFrom || !bTo || !lineEl) continue;
      const x0 = (bFrom.x + bFrom.w / 2) * rect.width;
      const y0 = (bFrom.y + bFrom.h / 2) * rect.height;
      const x1 = (bTo.x + bTo.w / 2) * rect.width;
      const y1 = (bTo.y + bTo.h / 2) * rect.height;
      const dx = x1 - x0, dy = y1 - y0;
      const len = Math.sqrt(dx * dx + dy * dy);
      const angle = Math.atan2(dy, dx) * 180 / Math.PI;
      lineEl.style.left = x0 + 'px';
      lineEl.style.top = y0 + 'px';
      lineEl.style.width = len + 'px';
      lineEl.style.transform = 'rotate(' + angle + 'deg)';
    }
  }

  function selectSegment(i) {
    topZ += 1;
    boxEls.forEach((entry, idx) => {
      const isSel = idx === i;
      if (entry.from) {
        entry.from.el.classList.toggle('selected', isSel);
        if (isSel) entry.from.el.style.zIndex = String(topZ);
      }
      entry.extras.forEach((ex) => {
        ex.el.classList.toggle('selected', isSel);
        if (isSel) ex.el.style.zIndex = String(topZ);
      });
    });
    segEls.forEach((el, idx) => el.classList.toggle('selected', idx === i));
  }

  function buildBoxes() {
    stage.querySelectorAll('.box, .pan-line').forEach((el) => el.remove());
    boxEls.length = 0;

    ORIGINAL.segments.forEach((seg, i) => {
      const full = isFull(working[i]);
      const color = PALETTE[i % PALETTE.length];
      const el = document.createElement('div');
      el.className = 'box';
      el.dataset.seg = String(i);
      el.dataset.which = 'from';
      el.style.color = color;
      el.style.zIndex = String(i + 1); // 처음엔 순서대로, 이후 선택할 때마다 앞으로 옴

      if (full) {
        el.style.borderStyle = 'dashed';
        el.style.borderColor = '#bbb';
        el.style.color = '#bbb';
        el.style.cursor = 'default';
        // 전체 화면(도입/맥락/마무리) 박스는 화면 대부분을 덮기 때문에, 클릭을 그냥
        // 통과시키지 않으면 그 아래/뒤에 겹쳐 있는 디테일 박스를 전혀 드래그할 수 없게
        // 됩니다 (특히 CLOSE 구간은 항상 맨 마지막에 그려져서 다른 모든 박스를 덮습니다).
        el.style.pointerEvents = 'none';
      } else {
        el.style.borderColor = color;
      }

      // 전체 화면 박스는 가장자리까지 꽉 차서, 박스 바깥쪽에 붙는 번호표/좌표 라벨이
      // stage-inner의 overflow:hidden에 잘려 보입니다. 어차피 수정 대상도 아니므로 이
      // 라벨들은 디테일(non-full) 박스에만 붙입니다 — 사이드바의 "전체 화면" 표시로 충분.
      const coords = document.createElement('div');
      coords.className = 'coords';

      // extras: from 뒤에 이어지는 박스들. 패닝이면 1개(도착 지점), 컷 모드면 1개 이상
      // (컷마다 하나씩, 순서대로 화면이 전환됨). 둘 다 꺼져 있으면 빈 배열입니다.
      const extras = [];
      const lines = [];

      if (!full) {
        const tag = document.createElement('div');
        tag.className = 'tag';
        tag.style.background = color;
        tag.textContent = String(i + 1) + (cutMode[i] ? ' (컷)' : (workingTo[i] ? ' →' : ''));
        el.appendChild(tag);
        el.appendChild(coords);

        const handle = document.createElement('div');
        handle.className = 'handle';
        el.appendChild(handle);
        attachDrag(el, i, 'from');
        attachResize(handle, i, 'from');

        const specs = cutMode[i]
          ? workingCuts[i].map((_, k) => ({ kind: 'cut', cutIndex: k, label: '컷' + (k + 1) }))
          : (workingTo[i] ? [{ kind: 'to', cutIndex: -1, label: '도착' }] : []);

        specs.forEach((spec) => {
          const extraEl = document.createElement('div');
          extraEl.className = 'box to-box';
          extraEl.dataset.seg = String(i);
          extraEl.dataset.which = spec.kind;
          extraEl.style.color = color;
          extraEl.style.borderColor = color;
          extraEl.style.borderStyle = 'dashed';
          extraEl.style.zIndex = String(i + 1);

          const extraTag = document.createElement('div');
          extraTag.className = 'tag';
          extraTag.style.background = color;
          extraTag.textContent = spec.kind === 'cut' ? (String(i + 1) + '컷 ' + (spec.cutIndex + 1)) : (String(i + 1) + ' ' + spec.label);
          extraEl.appendChild(extraTag);

          const extraCoords = document.createElement('div');
          extraCoords.className = 'coords';
          extraEl.appendChild(extraCoords);

          const extraHandle = document.createElement('div');
          extraHandle.className = 'handle';
          extraEl.appendChild(extraHandle);
          attachDrag(extraEl, i, spec.kind, spec.cutIndex);
          attachResize(extraHandle, i, spec.kind, spec.cutIndex);

          stage.appendChild(extraEl);
          extras.push({ el: extraEl, coordsEl: extraCoords, kind: spec.kind, cutIndex: spec.cutIndex });

          const lineEl = document.createElement('div');
          lineEl.className = 'pan-line';
          lineEl.dataset.seg = String(i);
          lineEl.style.background = color;
          stage.appendChild(lineEl);
          lines.push(lineEl);
        });
      }

      stage.appendChild(el);
      boxEls.push({ from: { el, coordsEl: coords }, extras, lines });
      applyBoxStyle(i, 'from');
      extras.forEach((ex) => applyBoxStyle(i, ex.kind, ex.cutIndex));
    });
  }

  // kind: 'from' | 'to' | 'cut'(cutIndex와 함께) — 드래그 대상이 어느 박스인지.
  function attachDrag(boxEl, i, kind, cutIndex) {
    boxEl.addEventListener('pointerdown', (e) => {
      if (e.target.classList.contains('handle')) return; // 리사이즈 핸들 쪽은 attachResize가 처리
      e.preventDefault();
      selectSegment(i);
      boxEl.setPointerCapture(e.pointerId);
      const rect = stage.getBoundingClientRect();
      const b0 = { ...boxValue(i, kind, cutIndex) };
      const startX = e.clientX, startY = e.clientY;

      function onMove(ev) {
        const dx = (ev.clientX - startX) / rect.width;
        const dy = (ev.clientY - startY) / rect.height;
        setBoxValue(i, kind, cutIndex, {
          ...b0,
          x: clamp(b0.x + dx, 0, 1 - b0.w),
          y: clamp(b0.y + dy, 0, 1 - b0.h),
        });
        applyBoxStyle(i, kind, cutIndex);
      }
      function onUp() {
        boxEl.releasePointerCapture(e.pointerId);
        boxEl.removeEventListener('pointermove', onMove);
        boxEl.removeEventListener('pointerup', onUp);
      }
      boxEl.addEventListener('pointermove', onMove);
      boxEl.addEventListener('pointerup', onUp);
    });
  }

  // kind: 'from' | 'to' | 'cut'(cutIndex와 함께) — 리사이즈 대상이 어느 박스인지.
  // 모든 박스가 같은 lockedRatio(9:16)로 고정되어야 장면이 전환/이동되는 동안
  // 화면 비율이 어긋나지 않습니다.
  function attachResize(handle, i, kind, cutIndex) {
    handle.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      e.preventDefault();
      selectSegment(i);
      handle.setPointerCapture(e.pointerId);
      const rect = stage.getBoundingClientRect();
      const b0 = { ...boxValue(i, kind, cutIndex) };
      const startX = e.clientX, startY = e.clientY;

      function onMove(ev) {
        const dx = (ev.clientX - startX) / rect.width;
        const dy = (ev.clientY - startY) / rect.height;
        const maxW = 1 - b0.x;
        const maxH = 1 - b0.y;
        // 가로/세로 중 사용자가 더 많이 움직인 쪽을 기준으로 크기를 정하고, 나머지 한
        // 변은 lockedRatio(9:16)에 맞춰 그대로 따라오게 합니다 — 대각선으로 자유롭게
        // 끌어도 항상 최종 영상 화면과 같은 비율을 유지합니다.
        const wFromX = b0.w + dx;
        const wFromY = (b0.h + dy) * lockedRatio;
        let w = Math.abs(dx) >= Math.abs(dy) ? wFromX : wFromY;
        w = clamp(w, MIN_SIZE, maxW);
        let h = w / lockedRatio;
        if (h > maxH) {
          h = maxH;
          w = clamp(h * lockedRatio, MIN_SIZE, maxW);
        } else if (h < MIN_SIZE) {
          h = MIN_SIZE;
          w = clamp(h * lockedRatio, MIN_SIZE, maxW);
        }
        setBoxValue(i, kind, cutIndex, { ...b0, w, h });
        applyBoxStyle(i, kind, cutIndex);
      }
      function onUp() {
        handle.releasePointerCapture(e.pointerId);
        handle.removeEventListener('pointermove', onMove);
        handle.removeEventListener('pointerup', onUp);
      }
      handle.addEventListener('pointermove', onMove);
      handle.addEventListener('pointerup', onUp);
    });
  }

  // 패닝을 새로 켤 때 사용할 기본 도착 지점을 제안합니다.
  //  - 이미 잘라둔 디테일 박스: 크기는 그대로 두고 오른쪽으로 옮길 수 있는 만큼
  //    옮긴 위치(오른쪽에 여유가 없으면 왼쪽)를 기본 도착 지점으로 삼습니다.
  //  - "전체 화면" 박스: 패닝 자체가 불가능하므로(이미 꽉 차 있어 이동할 공간이 없음),
  //    먼저 최종 화면 비율(lockedRatio)에 맞는 폭으로 좁혀 왼쪽 끝에 시작 박스를 두고,
  //    오른쪽 끝을 도착 박스로 삼는 좌→우 패닝을 기본값으로 만듭니다.
  function defaultPanTarget(b) {
    if (isFull(b)) {
      let h = 1;
      let w = h * lockedRatio;
      if (w > 1) { w = 1; h = w / lockedRatio; }
      if (w < MIN_SIZE) { w = MIN_SIZE; h = w / lockedRatio; }
      if (h < MIN_SIZE) { h = MIN_SIZE; w = h * lockedRatio; }
      const y = clamp((1 - h) / 2, 0, 1 - h);
      return {
        from: { x: 0, y, w, h },
        to: { x: clamp(1 - w, 0, 1 - w), y, w, h },
      };
    }
    const maxShift = 1 - b.w - b.x;
    const shift = maxShift > 0.02 ? maxShift : -b.x;
    const toX = clamp(b.x + shift, 0, 1 - b.w);
    return { from: b, to: { ...b, x: toX } };
  }

  function togglePan(i) {
    if (workingTo[i] || cutMode[i]) {
      if (cutMode[i] && workingCuts[i].length > 1) {
        const ok = window.confirm('컷이 ' + workingCuts[i].length + '개 지정되어 있습니다. 패닝을 끄면 모두 사라집니다. 계속할까요?');
        if (!ok) return;
      }
      workingTo[i] = null;
      cutMode[i] = false;
      workingCuts[i] = [];
    } else {
      const { from, to } = defaultPanTarget(working[i]);
      working[i] = from;
      workingTo[i] = to;
    }
    armedCutFor = null;
    buildBoxes();
    buildSidebar();
    selectSegment(i);
  }

  // 패닝의 도착 지점을 그대로 "컷 1"로 옮기거나(켤 때), 마지막 컷을 다시 도착 지점으로
  // 되돌립니다(끌 때) — 어느 쪽이든 박스 위치/크기는 그대로 유지됩니다.
  function toggleCutMode(i) {
    if (!workingTo[i] && !cutMode[i]) return; // 방어적: 패닝이 꺼져 있으면 체크박스 자체가 안 보임
    if (cutMode[i]) {
      if (workingCuts[i].length > 1) {
        const ok = window.confirm('컷이 ' + workingCuts[i].length + '개 지정되어 있습니다. 패닝으로 되돌리면 마지막 컷 하나만 남고 나머지는 사라집니다. 계속할까요?');
        if (!ok) return;
      }
      const last = workingCuts[i][workingCuts[i].length - 1];
      if (last) workingTo[i] = { ...last.bbox };
      cutMode[i] = false;
      workingCuts[i] = [];
    } else {
      cutMode[i] = true;
      workingCuts[i] = [{ bbox: { ...workingTo[i] }, atWordIndex: defaultWordIndexFor(i, 0, 1) }];
      workingTo[i] = null;
    }
    armedCutFor = null;
    buildBoxes();
    buildSidebar();
    selectSegment(i);
  }

  // 컷을 하나 더 추가합니다 — 새 박스는 일단 마지막 박스와 같은 위치/크기로 시작해서
  // 사용자가 드래그로 옮기게 하고, 기본 전환 단어는 나레이션 전체에 고르게 분산시킵니다.
  function addCut(i) {
    const cuts = workingCuts[i];
    const lastBbox = cuts.length ? cuts[cuts.length - 1].bbox : working[i];
    const k = cuts.length;
    cuts.push({ bbox: { ...lastBbox }, atWordIndex: defaultWordIndexFor(i, k, k + 1) });
    buildBoxes();
    buildSidebar();
    selectSegment(i);
  }

  // 컷 하나를 삭제합니다. 마지막 남은 컷까지 지우면 컷 모드 자체를 끄고(패닝도 함께
  // 꺼서) "패닝은 켜져 있는데 도착 박스가 없는" 어중간한 상태를 만들지 않습니다.
  function removeCut(i, k) {
    workingCuts[i].splice(k, 1);
    if (workingCuts[i].length === 0) {
      cutMode[i] = false;
      workingTo[i] = null;
    }
    if (armedCutFor && armedCutFor.seg === i) armedCutFor = null;
    buildBoxes();
    buildSidebar();
    selectSegment(i);
  }

  // "전환 단어 선택" 버튼 — 다시 누르면 선택 대기를 취소합니다.
  function armWordPick(i, k) {
    armedCutFor = (armedCutFor && armedCutFor.seg === i && armedCutFor.cutIndex === k) ? null : { seg: i, cutIndex: k };
    buildSidebar();
  }

  function pickWord(i, wordIdx) {
    if (!armedCutFor || armedCutFor.seg !== i) return;
    workingCuts[i][armedCutFor.cutIndex].atWordIndex = wordIdx;
    armedCutFor = null;
    buildSidebar();
  }

  function buildSidebar() {
    segList.innerHTML = '';
    segEls.length = 0;
    ORIGINAL.segments.forEach((seg, i) => {
      const full = isFull(working[i]);
      const hasPan = !!workingTo[i];
      const isCut = cutMode[i];
      const panActive = hasPan || isCut;
      const color = PALETTE[i % PALETTE.length];
      const div = document.createElement('div');
      div.className = 'seg';
      div.innerHTML =
        '<span class="idx' + (full ? ' full' : '') + '" style="' + (full ? '' : 'background:' + color) + '">' + (i + 1) + '</span>' +
        '<span class="focus"></span>' +
        (full ? '<div class="full-note">전체 화면 (도입/맥락/마무리) — 수정 불필요</div>' : '<div class="coords-mini" style="font-size:11px;color:#888;margin-top:2px;"></div>') +
        '<div class="narration"></div>' +
        (full ? '' :
          '<div class="pan-row">' +
          '<button class="pan-toggle" type="button">' + (panActive ? '패닝 끄기' : '패닝(이동) 추가') + '</button>' +
          (hasPan ? '<div class="coords-mini to-mini" style="font-size:11px;margin-top:2px;"></div>' : '') +
          (panActive ?
            '<label class="cut-check-row"><input type="checkbox" class="cut-check"' + (isCut ? ' checked' : '') + '> 패닝 대신 화면 전환(컷)으로 바꾸기</label>'
            : '') +
          '</div>' +
          (isCut ? '<div class="cut-list"></div>' : ''));
      div.querySelector('.focus').textContent = seg.focus || '(focus 없음)';
      const mini = div.querySelector('.coords-mini:not(.to-mini)');
      if (mini) mini.textContent = fmt(working[i]);
      const toMini = div.querySelector('.to-mini');
      if (toMini) toMini.textContent = '도착: ' + fmt(workingTo[i]);

      // 나레이션: 컷 모드일 때는 단어를 클릭 가능한 span으로 감싸서, "전환 단어 선택"으로
      // 무장된 컷이 있으면 클릭한 단어가 그 컷의 트리거가 되도록 합니다.
      const narrationEl = div.querySelector('.narration');
      if (isCut) {
        const words = splitWords(seg.narration);
        const triggerOf = {};
        workingCuts[i].forEach((c, k) => { if (Number.isInteger(c.atWordIndex)) triggerOf[c.atWordIndex] = k; });
        const armed = armedCutFor && armedCutFor.seg === i;
        narrationEl.classList.toggle('armed', !!armed);
        narrationEl.innerHTML = words.map((w, idx) => {
          const k = triggerOf[idx];
          const cls = 'word' + (k !== undefined ? ' trigger' : '');
          const style = k !== undefined ? ' style="border-bottom:3px solid ' + color + '"' : '';
          const title = k !== undefined ? ' title="' + (i + 1) + '컷 ' + (k + 1) + ' 전환 지점"' : '';
          return '<span class="' + cls + '" data-idx="' + idx + '"' + style + title + '>' + escapeForHtml(w) + '</span>';
        }).join(' ');
        narrationEl.querySelectorAll('.word').forEach((wordEl) => {
          wordEl.addEventListener('click', (e) => {
            e.stopPropagation();
            pickWord(i, Number(wordEl.dataset.idx));
          });
        });
      } else {
        narrationEl.textContent = seg.narration || '';
      }

      const panBtn = div.querySelector('.pan-toggle');
      if (panBtn) {
        // 패닝 토글은 행 클릭(선택)과 별개의 동작이므로 클릭 이벤트가 상위 div로
        // 전파되지 않게 막습니다.
        panBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          togglePan(i);
        });
      }
      const cutCheck = div.querySelector('.cut-check');
      if (cutCheck) {
        cutCheck.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleCutMode(i);
        });
      }

      const cutListEl = div.querySelector('.cut-list');
      if (cutListEl) {
        const words = splitWords(seg.narration);
        workingCuts[i].forEach((c, k) => {
          const row = document.createElement('div');
          row.className = 'cut-row';
          const armed = armedCutFor && armedCutFor.seg === i && armedCutFor.cutIndex === k;
          const wordLabel = Number.isInteger(c.atWordIndex) && words[c.atWordIndex]
            ? '"' + words[c.atWordIndex] + '" 지점'
            : '(단어를 선택하세요)';
          row.innerHTML =
            '<span class="cut-row-label">' + (i + 1) + '컷 ' + (k + 1) + ': ' + escapeForHtml(wordLabel) + '</span>' +
            '<button class="cut-pick-btn" type="button">' + (armed ? '단어 클릭 대기 중…' : '전환 단어 선택') + '</button>' +
            (workingCuts[i].length > 1 ? '<button class="cut-remove-btn" type="button">삭제</button>' : '');
          row.querySelector('.cut-pick-btn').addEventListener('click', (e) => {
            e.stopPropagation();
            armWordPick(i, k);
          });
          const removeBtn = row.querySelector('.cut-remove-btn');
          if (removeBtn) {
            removeBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              removeCut(i, k);
            });
          }
          cutListEl.appendChild(row);
        });
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'add-cut-btn';
        addBtn.textContent = '+ 컷 추가';
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          addCut(i);
        });
        cutListEl.appendChild(addBtn);
      }

      // 번호(행 전체)를 클릭하면 해당 박스를 선택 + 맨 위로 올립니다 — 겹쳐서 클릭하기
      // 어려운 박스도 이 목록을 통해 항상 잡을 수 있게 하는 용도입니다.
      div.addEventListener('click', () => selectSegment(i));
      segList.appendChild(div);
      segEls.push(div);
    });
  }

  function buildOutputJson() {
    const out = JSON.parse(JSON.stringify(ORIGINAL));
    out.segments.forEach((seg, i) => {
      seg.bbox = {
        x: Math.round(working[i].x * 10000) / 10000,
        y: Math.round(working[i].y * 10000) / 10000,
        w: Math.round(working[i].w * 10000) / 10000,
        h: Math.round(working[i].h * 10000) / 10000,
      };
      if (cutMode[i] && workingCuts[i].length > 0) {
        seg.cuts = workingCuts[i].map((c) => ({
          bbox: {
            x: Math.round(c.bbox.x * 10000) / 10000,
            y: Math.round(c.bbox.y * 10000) / 10000,
            w: Math.round(c.bbox.w * 10000) / 10000,
            h: Math.round(c.bbox.h * 10000) / 10000,
          },
          atWordIndex: c.atWordIndex,
        }));
        delete seg.bboxTo;
      } else {
        delete seg.cuts;
        if (workingTo[i]) {
          seg.bboxTo = {
            x: Math.round(workingTo[i].x * 10000) / 10000,
            y: Math.round(workingTo[i].y * 10000) / 10000,
            w: Math.round(workingTo[i].w * 10000) / 10000,
            h: Math.round(workingTo[i].h * 10000) / 10000,
          };
        } else {
          delete seg.bboxTo;
        }
      }
    });
    return out;
  }

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = kind || '';
  }

  async function doSave() {
    const res = await fetch('/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(buildOutputJson()),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || ('저장 실패 (' + res.status + ')'));
    }
  }

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    setStatus('저장 중...');
    try {
      await doSave();
      setStatus('저장했습니다 (' + new Date().toLocaleTimeString('ko-KR') + ')', 'ok');
    } catch (err) {
      setStatus(err.message, 'err');
    } finally {
      saveBtn.disabled = false;
    }
  });

  resetBtn.addEventListener('click', async () => {
    const ok = window.confirm('지금 화면의 확대 위치 수정 내용은 사라지고, "숨은 이야기 고르기" 화면으로 돌아갑니다 (직전에 골랐던 디테일은 기본으로 다시 체크되어 있어요). 계속할까요?');
    if (!ok) return;
    resetBtn.disabled = true;
    saveBtn.disabled = true;
    buildBtn.disabled = true;
    setStatus('되돌리는 중...');
    try {
      const res = await fetch('/reset-candidates', { method: 'POST' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || ('되돌리기 실패 (' + res.status + ')'));
      }
      location.reload();
    } catch (err) {
      setStatus(err.message, 'err');
      resetBtn.disabled = false;
      saveBtn.disabled = false;
      buildBtn.disabled = false;
    }
  });

  function showBanner(kind, html) {
    bannerEl.className = 'show ' + kind;
    bannerEl.innerHTML = html;
  }

  function appendLogLine(text) {
    logEl.classList.add('show');
    logEl.textContent += (logEl.textContent ? '\\n' : '') + text;
    logEl.scrollTop = logEl.scrollHeight;
  }

  buildBtn.addEventListener('click', async () => {
    buildBtn.disabled = true;
    saveBtn.disabled = true;
    resetBtn.disabled = true;
    setStatus('저장 후 실행합니다...');
    try {
      await doSave(); // 실행하기는 항상 최신 화면 상태를 먼저 저장한 뒤 그 파일로 빌드합니다.
      setStatus('빌드 시작...', 'ok');
      const res = await fetch('/build', { method: 'POST' });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || ('실행 실패 (' + res.status + ')'));
      }
      logEl.textContent = '';
      logEl.classList.add('show');
    } catch (err) {
      setStatus(err.message, 'err');
      buildBtn.disabled = false;
      saveBtn.disabled = false;
      resetBtn.disabled = false;
    }
  });

  const es = new EventSource('/events');
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'log') {
      appendLogLine(msg.text);
    } else if (msg.type === 'done') {
      setStatus('완료', 'ok');
      const u = msg.uploadResult || {};
      showBanner('ok',
        '완료되었습니다! <a href="' + u.studioUrl + '" target="_blank" rel="noopener">YouTube에서 검토하기</a>' +
        '<br>잠시 후 이 화면의 서버가 종료됩니다 — 탭은 그냥 닫으셔도 됩니다.');
      buildBtn.disabled = true;
      saveBtn.disabled = true;
      resetBtn.disabled = true;
    } else if (msg.type === 'error') {
      setStatus('실패', 'err');
      showBanner('err', '실행 중 오류가 발생했습니다: ' + escapeForHtml(msg.message));
      buildBtn.disabled = false;
      saveBtn.disabled = false;
      resetBtn.disabled = false;
    }
  };

  function escapeForHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Claude가 처음 정한 박스는 이 비율(lockedRatio)에 맞지 않을 수 있습니다 — 리사이즈를
  // 아예 안 건드려도 처음부터 "이 박스 그대로면 최종 화면이 이렇게 나온다"를 정확히
  // 보여주기 위해, 넓이(w*h)는 최대한 유지하면서 모양만 lockedRatio에 맞게 가운데를
  // 기준으로 보정합니다.
  function normalizeToLockedRatio(b) {
    const area = Math.max(b.w * b.h, MIN_SIZE * MIN_SIZE);
    let h = Math.sqrt(area / lockedRatio);
    let w = h * lockedRatio;
    if (w > 1) { w = 1; h = w / lockedRatio; }
    if (h > 1) { h = 1; w = h * lockedRatio; }
    if (w < MIN_SIZE) { w = MIN_SIZE; h = w / lockedRatio; }
    if (h < MIN_SIZE) { h = MIN_SIZE; w = h * lockedRatio; }
    const cx = b.x + b.w / 2;
    const cy = b.y + b.h / 2;
    return {
      x: clamp(cx - w / 2, 0, 1 - w),
      y: clamp(cy - h / 2, 0, 1 - h),
      w,
      h,
    };
  }

  function init() {
    // bbox는 그림 원본 이미지의 가로/세로(fraction)로 저장되는데, 이 원본 이미지 자체가
    // 정사각형이 아니므로(예: 세로로 긴 초상화, 가로로 넓은 풍경화), "잘라낸 픽셀 영역이
    // 9:16이 되는 fraction 비율"은 그림마다 다릅니다. 그림이 로드된 뒤 실제 픽셀 크기
    // (naturalWidth/Height)로 정확히 계산합니다.
    if (img.naturalWidth && img.naturalHeight) {
      lockedRatio = (OUTPUT_W * img.naturalHeight) / (OUTPUT_H * img.naturalWidth);
    }
    working = working.map((b) => (isFull(b) ? b : normalizeToLockedRatio(b)));
    workingTo = workingTo.map((b) => (b ? normalizeToLockedRatio(b) : null));
    workingCuts = workingCuts.map((cuts) => cuts.map((c) => ({ ...c, bbox: normalizeToLockedRatio(c.bbox) })));
    buildBoxes();
    buildSidebar();
  }

  // 창 크기가 바뀌면(브라우저 리사이즈) stage의 실제 픽셀 크기가 달라지므로, 패닝
  // 안내선의 각도/길이도 다시 계산해야 어긋나지 않습니다.
  window.addEventListener('resize', () => {
    ORIGINAL.segments.forEach((_, i) => {
      if (workingTo[i] || (cutMode[i] && workingCuts[i].length)) updatePanLines(i);
    });
  });

  if (img.complete) { init(); } else { img.addEventListener('load', init); }
})();
</script>
</body>
</html>
`;
}
