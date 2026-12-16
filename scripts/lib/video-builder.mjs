import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isNearFullImageBbox } from './anthropic.mjs';

const execFileAsync = promisify(execFile);

// WIDTH/HEIGHT는 보통 세로(9:16) 쇼츠 기준 1080x1920입니다. assembleRegularVideo()가
// "두 편으로 나누기"의 가로(16:9) 일반 동영상을 만들 때만 이 값을 LANDSCAPE_WIDTH/
// LANDSCAPE_HEIGHT로 잠깐 바꿔두고 쓰므로(해당 함수 참고), const가 아니라 let입니다.
// 이 모듈은 한 번에 영상 하나만 조립하므로(동시에 여러 영상을 병렬로 조립하지 않음)
// 이렇게 잠깐 바꿔두는 방식이 안전합니다.
let WIDTH = 1080;
let HEIGHT = 1920;
const LANDSCAPE_WIDTH = 1920;
const LANDSCAPE_HEIGHT = 1080;
const FPS = 30;

// Ubuntu(GitHub Actions 포함)에는 fonts-dejavu-core 패키지로 이 경로가 설치됩니다.
// daily-video.yml에서 apt-get install fonts-dejavu-core를 실행합니다.
const FONT_BOLD = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';

// 개별 ffmpeg 호출 하나가 이 시간을 넘기면 강제 종료합니다. 정상적인 경우 이 파이프라인의
// ffmpeg 호출(세그먼트 하나, 드럼 합성, 오디오 믹스 등)은 몇 초~길어야 1~2분이면 끝나므로,
// 5분이면 실제로 멈춘(행업) 경우와 구분하기에 충분히 여유 있는 값입니다. 예전에는 타임아웃이
// 아예 없어서, ffmpeg가 무슨 이유로든(리소스 경합, 알 수 없는 필터 문제 등) 멈추면
// npm run build:review가 오류 메시지 하나 없이 그냥 영원히 멈춘 것처럼 보이는 문제가
// 있었습니다(실제로 겪은 사례) — 이제는 최소한 명확한 에러로 실패해서 다시 시도할 수 있습니다.
const FFMPEG_TIMEOUT_MS = 5 * 60 * 1000;

async function run(cmd, args) {
  try {
    // killSignal 기본값(SIGTERM)은 프로세스가 "정상적으로 종료해달라"는 요청일 뿐이라
    // ffmpeg가 어떤 이유로든(시스템 부하, 알 수 없는 내부 상태 등) 이를 못 받거나
    // 무시하면 타임아웃이 지나도 죽지 않고 계속 돌 수 있습니다 — 실제로 5분 타임아웃을
    // 넘겨 15분 넘게 조용히 계속된 사례가 있었습니다. SIGKILL은 무시될 수 없으므로
    // 타임아웃 시간 안에 반드시 종료되는 걸 보장합니다.
    return await execFileAsync(cmd, args, { maxBuffer: 1024 * 1024 * 64, timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL' });
  } catch (err) {
    if (err.killed && err.signal) {
      throw new Error(
        `${cmd} 실행이 ${FFMPEG_TIMEOUT_MS / 1000}초를 넘겨 멈춘 것으로 보여 강제 종료했습니다 (신호: ${err.signal}). ` +
          '일시적인 시스템 부하일 수 있으니 다시 시도해보세요. 계속 반복되면 알려주세요.'
      );
    }
    throw new Error(`${cmd} 실행 실패: ${err.stderr || err.message}`);
  }
}

export async function getImageDimensions(imagePath) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height',
    '-of', 'csv=s=x:p=0',
    imagePath,
  ]);
  const [width, height] = stdout.trim().split('x').map(Number);
  return { width, height };
}

/**
 * bbox(0~1 비율)에 해당하는 영역만 정지 이미지로 잘라냅니다. anthropic.mjs가 "Claude가
 * 고른 확대 영역이 실제로 의도한 디테일을 보여주는지" 검증할 때, 그 crop 미리보기를
 * 만드는 데 씁니다 (다람쥐를 보라면서 실제로는 손이 확대되는 것 같은 오류를 잡기 위함).
 */
export async function cropStill({ imagePath, bbox, imgWidth, imgHeight, outPath }) {
  const cw = Math.max(2, Math.round(bbox.w * imgWidth));
  const ch = Math.max(2, Math.round(bbox.h * imgHeight));
  const cx = Math.min(imgWidth - cw, Math.max(0, Math.round(bbox.x * imgWidth)));
  const cy = Math.min(imgHeight - ch, Math.max(0, Math.round(bbox.y * imgHeight)));

  await run('ffmpeg', [
    '-y',
    '-i', imagePath,
    '-vf', `crop=${cw}:${ch}:${cx}:${cy}`,
    '-q:v', '3',
    outPath,
  ]);

  return outPath;
}

/**
 * cropStill()과 비슷하게 bbox 영역을 정지 이미지로 잘라내지만, 그 다음 실제 영상
 * 렌더링(buildSegmentClip)과 똑같이 outputWidth:outputHeight를 꽉 채우도록 확대 후
 * 가운데를 추가로 자르는 단계까지 거칩니다. "두 편으로 나누기"의 가로(16:9) 일반
 * 동영상을 만들 때, 세로(9:16)용으로 고른 bbox가 가로로 강제 크롭되면 실제로 어떻게
 * 보이는지 미리보기로 확인해서 bbox를 다시 검증/보정하는 데 씁니다
 * (anthropic.mjs의 verifyAndFixBboxesForAspect() 참고).
 */
export async function cropStillCover({ imagePath, bbox, imgWidth, imgHeight, outputWidth, outputHeight, outPath }) {
  const cw = Math.max(2, Math.round(bbox.w * imgWidth));
  const ch = Math.max(2, Math.round(bbox.h * imgHeight));
  const cx = Math.min(imgWidth - cw, Math.max(0, Math.round(bbox.x * imgWidth)));
  const cy = Math.min(imgHeight - ch, Math.max(0, Math.round(bbox.y * imgHeight)));

  await run('ffmpeg', [
    '-y',
    '-i', imagePath,
    '-vf', `crop=${cw}:${ch}:${cx}:${cy},scale=${outputWidth}:${outputHeight}:force_original_aspect_ratio=increase,crop=${outputWidth}:${outputHeight}`,
    '-q:v', '3',
    outPath,
  ]);

  return outPath;
}

// 자막이 화면 폭을 벗어나지 않도록 대략적인 글자 수 기준으로 줄바꿈합니다.
// (drawtext는 자동 줄바꿈을 지원하지 않아 직접 처리해야 합니다.)
function wrapText(text, maxCharsPerLine = 26) {
  const words = text.split(/\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length > maxCharsPerLine && current) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.join('\n');
}

function escapeDrawtextPath(p) {
  // drawtext 필터 옵션 안에서 콜론/백슬래시/작은따옴표는 특수 문자라 이스케이프가 필요합니다.
  return p.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

// segment[0]("그림 전체 소개") 클립 위에 그림 제목/작가 이름 + 배지를 아주 짧게(displaySec)
// 겹쳐 보여주기 위한 drawtext 필터들을 만듭니다. 예전에는 이 텍스트를 위해 별도의 무음
// 타이틀 카드(buildTitleCard)를 영상 맨 앞에 INTRO_DURATION_SEC(2.5초)간 따로 붙였는데,
// 그 동안 나레이션이 전혀 없어 "도입부가 밋밋하다"는 피드백을 받았습니다. 이제는 그 카드를
// 없애고, 나레이션이 처음부터(또는 훅 나레이션 바로 뒤부터) 끊김 없이 흐르는 segment[0]
// 클립 위에 같은 텍스트를 짧게 겹쳐서 보여주는 방식으로 바꿨습니다 — enable='lt(t,displaySec)'
// 덕분에 그 시간이 지나면 텍스트가 사라지고 평소 세그먼트 클립과 동일하게 재생됩니다.
//
// buildTitleCard()와 같은 폰트/배지 스타일을 그대로 재사용해서 두 화면이 시각적으로
// 어색하지 않게 일관되도록 했습니다. 텍스트는 (buildTitleCard와 마찬가지로) 파일로 써서
// textfile=로 넘깁니다 — drawtext의 text= 옵션에 콜론/따옴표/줄바꿈을 직접 넣으면
// 이스케이프가 너무 번거롭고 깨지기 쉽기 때문입니다.
function buildTitleOverlayStage({ lines, badgeText, displaySec, outPath }) {
  const captionFile = `${outPath}.title-overlay.txt`;
  const wrapped = lines.map((line) => wrapText(line, TITLE_CARD_MAX_CHARS_PER_LINE));
  fs.writeFileSync(captionFile, wrapped.join('\n'));

  const enable = `lt(t,${displaySec.toFixed(3)})`;

  const filters = [];
  if (badgeText) {
    filters.push(
      `drawtext=fontfile=${escapeDrawtextPath(FONT_BOLD)}:text='${badgeText.split("'").join("\\'")}':fontsize=48:fontcolor=black:x=(w-text_w)/2:y=90:box=1:boxcolor=0xF5C242@0.95:boxborderw=22:enable='${enable}'`
    );
  }
  filters.push(
    `drawtext=fontfile=${escapeDrawtextPath(FONT_BOLD)}:textfile=${escapeDrawtextPath(captionFile)}:fontsize=58:fontcolor=white:line_spacing=14:x=(w-text_w)/2:y=(h-text_h)/2:box=1:boxcolor=black@0.45:boxborderw=32:enable='${enable}'`
  );

  return { filters, captionFile };
}

/**
 * 원본 그림 이미지에서 bbox 영역으로 크롭한 뒤 9:16으로 채우고, 은은한 Ken Burns
 * 줌 효과를 준 세그먼트 영상(오디오 없음)을 만듭니다.
 *
 * 예전에는 여기서 drawtext로 나레이션 자막을 영상에 직접 태웠지만, 폰트가 딱딱해
 * 보인다는 피드백에 따라 영상에는 자막을 굽지 않습니다. 대신 buildSrt()로 만든
 * SRT 파일을 YouTube 자막(CC) 트랙으로 별도 업로드합니다 — youtube-upload.mjs의
 * uploadCaptions() 참고. 시청자가 CC를 켜면 유튜브 플레이어 자체 폰트로 보입니다.
 *
 * bbox가 전체 그림에 가깝고(IDENTIFY/CONTEXT/CLOSE 등, isNearFullImageBbox() 참고)
 * 그 영역 자체가 화면 비율(9:16)보다 가로로 넓은 경우는 특별 취급합니다. 기본 방식
 * (세로 기준으로 채운 뒤 가운데만 남기고 좌우를 잘라내는 "cover" 크롭)을 그대로 쓰면,
 * 가로로 넓은 그림(예: 마네 "뱃놀이(Boating)")은 "전체 그림"을 보여줘야 할 이 순간에도
 * 좌우 끝부분이 항상 화면 밖으로 잘려나가서, 정작 전체 구도가 한 번도 온전히 나타나지
 * 않는 문제가 있었습니다. 이 경우엔 buildThumbnail()의 letterbox 방식과 동일하게, 그림을
 * 잘라내지 않고 전체를 축소해서 중앙에 배치하고, 남는 위/아래 여백은 같은 그림을
 * 확대·블러 처리한 배경으로 채웁니다 — 그림의 어느 쪽도 잘리지 않고 전체 구도가 한 번은
 * 온전히 화면에 나타나게 하기 위해서입니다. 디테일을 확대하는 일반 세그먼트(bbox가
 * 전체 그림이 아닌 경우)는 이미 특정 영역을 꽉 채워 보여주는 게 목적이므로 이 특별
 * 취급 대상이 아니고, 기존 cover 크롭 방식을 그대로 씁니다.
 */

// bbox -> bboxTo로 이동하는 거리가 가로/세로 둘 다 일정 비율 이상 섞여서 움직이는지
// (대각선인지) 판정합니다. 두 지점(각각 bbox/bboxTo의 중심점)의 가로 이동량과 세로
// 이동량이 각각 이 문턱값을 넘으면 대각선으로 봅니다.
//
// 대각선 패닝이 왜 부자연스러운가: buildPannedSegmentClip()은 crop 필터의 x/y/w/h를
// 매 프레임 선형 보간하는데, crop은 결국 정수 픽셀 좌표로 반올림됩니다. 가로/세로 이동
// 속도가 서로 다르면(대부분 그렇습니다) 한 축은 거의 매 프레임 1픽셀씩 바뀌고 다른 축은
// 몇 프레임에 한 번씩만 1픽셀 바뀌는 식으로 반올림되어, 매끈한 대각선이 아니라 "옆으로
// 한 칸, 위로 한 칸"처럼 번갈아 튀는 계단식 움직임으로 보입니다. 이동이 문턱값보다
// 작으면(가로 또는 세로 위주의 거의 직선 패닝) 반올림 오차가 눈에 덜 띄어서 그냥 기존
// 패닝을 씁니다.
const DIAGONAL_PAN_MIN_SHIFT = 0.06;
// 세그먼트가 너무 짧으면(예: 2초 미만) 장면을 둘로 쪼개 보여주는 방식이 오히려 너무
// 빨리 끊기는 느낌을 줄 수 있어, 이 길이보다 짧으면 대각선이어도 그냥 기존 패닝을 씁니다.
const DIAGONAL_PAN_MIN_DURATION_SEC = 2.4;

function isDiagonalPan(bbox, bboxTo, durationSec) {
  if (durationSec < DIAGONAL_PAN_MIN_DURATION_SEC) return false;
  const cx0 = bbox.x + bbox.w / 2;
  const cy0 = bbox.y + bbox.h / 2;
  const cx1 = bboxTo.x + bboxTo.w / 2;
  const cy1 = bboxTo.y + bboxTo.h / 2;
  const dx = Math.abs(cx1 - cx0);
  const dy = Math.abs(cy1 - cy0);
  return dx >= DIAGONAL_PAN_MIN_SHIFT && dy >= DIAGONAL_PAN_MIN_SHIFT;
}

export async function buildSegmentClip({ imagePath, imgWidth, imgHeight, bbox, bboxTo, cuts, narration, durationSec, outPath, titleOverlay }) {
  // cuts가 주어지면(review-editor.mjs에서 "패닝 대신 컷으로 바꾸기"를 켠 경우) 사람이
  // 직접 고른 전환 지점/장면들로 나눕니다 — isDiagonalPan()의 자동 판정보다 우선합니다.
  if (Array.isArray(cuts) && cuts.length > 0) {
    return buildCutSegmentClip({ imagePath, imgWidth, imgHeight, bbox, cuts, narration, durationSec, outPath, titleOverlay });
  }
  // bboxTo가 주어지면(브라우저 검토 화면에서 사람이 "패닝/틸트"를 켠 경우) 정적인 줌 대신
  // bbox -> bboxTo로 화면이 실제로 이동하는 별도 경로를 씁니다. 가로로 넓은 그림처럼 한
  // 지점 확대만으로는 부족한 구도에 쓰라고 만든 기능이라, 기존 줌 전용 경로(이 함수의
  // 나머지 부분)는 건드리지 않고 완전히 분리했습니다.
  if (bboxTo) {
    if (isDiagonalPan(bbox, bboxTo, durationSec)) {
      return buildSceneCutSegmentClip({ imagePath, imgWidth, imgHeight, bbox, bboxTo, durationSec, outPath, titleOverlay });
    }
    return buildPannedSegmentClip({ imagePath, imgWidth, imgHeight, bbox, bboxTo, durationSec, outPath, titleOverlay });
  }

  const cw = Math.max(2, Math.round(bbox.w * imgWidth));
  const ch = Math.max(2, Math.round(bbox.h * imgHeight));
  const cx = Math.min(imgWidth - cw, Math.max(0, Math.round(bbox.x * imgWidth)));
  const cy = Math.min(imgHeight - ch, Math.max(0, Math.round(bbox.y * imgHeight)));

  const frames = Math.max(1, Math.round(durationSec * FPS));
  const zoomIncrease = 0.1; // 클립 전체에 걸쳐 10% 확대
  const zoomStep = zoomIncrease / frames;
  const zoomExpr = `min(zoom+${zoomStep.toFixed(6)},${(1 + zoomIncrease).toFixed(3)})`;

  const isWholeImage = isNearFullImageBbox(bbox);
  const isLandscapeCrop = cw / ch > WIDTH / HEIGHT;

  // titleOverlay가 주어지면(segment[0] 전용) 제목/배지 텍스트를 짧게 겹쳐 보여줄 drawtext
  // 필터들을 미리 만들어둡니다 — buildTitleOverlayStage() 참고.
  const overlay = titleOverlay ? buildTitleOverlayStage({ ...titleOverlay, outPath }) : null;

  let filterComplex;
  if (isWholeImage && isLandscapeCrop) {
    const lastStage = overlay
      ? `[zoomed]${overlay.filters.join(',')},format=yuv420p[out]`
      : `[zoomed]format=yuv420p[out]`;
    filterComplex = [
      `[0:v]crop=${cw}:${ch}:${cx}:${cy},split=2[bgsrc][fgsrc]`,
      `[bgsrc]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},boxblur=25:5,eq=brightness=-0.08[bg]`,
      `[fgsrc]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease[fg]`,
      `[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto[merged]`,
      `[merged]zoompan=z='${zoomExpr}':d=${frames}:s=${WIDTH}x${HEIGHT}:fps=${FPS}[zoomed]`,
      lastStage,
    ].join(';');
  } else {
    filterComplex = [
      `[0:v]crop=${cw}:${ch}:${cx}:${cy}`,
      `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase`,
      `crop=${WIDTH}:${HEIGHT}`,
      `zoompan=z='${zoomExpr}':d=${frames}:s=${WIDTH}x${HEIGHT}:fps=${FPS}`,
      ...(overlay ? overlay.filters : []),
      `format=yuv420p[out]`,
    ].join(',');
  }

  await run('ffmpeg', [
    '-y',
    '-loop', '1',
    '-i', imagePath,
    '-t', String(durationSec),
    '-r', String(FPS),
    '-filter_complex', filterComplex,
    '-map', '[out]',
    '-an',
    outPath,
  ]);

  if (overlay) fs.rmSync(overlay.captionFile, { force: true });

  return outPath;
}

/**
 * bbox에서 bboxTo로 화면이 실제로 이동(패닝/틸트, 필요하면 확대·축소도 동시에)하는
 * 세그먼트 영상을 만듭니다. buildSegmentClip()의 정적 줌 경로와 달리, crop 필터의
 * w/h/x/y 옵션에 't'(초 단위 타임스탬프)가 들어간 수식을 넘겨서 클립 재생 시간 동안
 * bbox 좌표가 bboxTo 좌표로 선형 보간되도록 합니다. crop 필터의 이 네 옵션은 원래부터
 * 타임라인(시간 변화) 지원 옵션이라 이 정도면 프레임마다 다시 계산됩니다 — ffmpeg의
 * zoompan 대신 crop을 직접 쓰는 이유는 zoompan이 "확대"를 기준으로 설계된 필터라 순수
 * 수평/수직 이동(가로/세로 크기는 그대로 둔 채 위치만 바뀌는 패닝/틸트)을 표현하려면
 * 계산이 오히려 더 꼬이기 때문입니다.
 *
 * 다만 crop 필터는 x/y/w/h를 매 프레임 정수 픽셀로 반올림합니다. 이동 거리가 짧거나
 * 재생 시간이 길면 프레임당 이동량이 1픽셀도 안 되는 경우가 생기고, 그러면 같은
 * 정수로 반올림되는 구간이 몇 프레임씩 이어지다가 갑자기 1픽셀 튀는 식으로 "가다
 * 멈췄다 가다 멈췄다"처럼 보입니다(대각선 패닝의 계단식 현상과 원인이 같고, 축이
 * 하나뿐이거나 확대 비율만 바뀔 때도 똑같이 생깁니다). zoompan의 확대(z)가 매끈한 건
 * 확대는 전체 이미지를 다시 리샘플링하는 연속적인 배율 연산이라 소수점 배율도 그대로
 * 화면에 반영되기 때문이고, crop으로 하는 위치 이동은 "정수 픽셀 창을 고른다"는 연산
 * 자체가 소수점 위치를 표현할 수 없어서 생기는 한계입니다.
 *
 * 그래서 실제로 이동이 일어나는 범위(bbox와 bboxTo의 합집합)만 먼저 잘라내 필요한
 * 만큼 확대해두고("슈퍼샘플링") 그 확대된 좌표 기준으로 패닝 크롭을 한 뒤, 마지막에
 * 다시 원래 출력 크기로 줄입니다. 이렇게 하면 crop이 반올림할 수 있는 "눈금"이
 * 촘촘해져서 거의 매 프레임 실제로 다른 위치가 선택되고, 마지막 축소 단계에서
 * 자연스럽게 보간되어 매끈하게 보입니다. 이동이 이미 충분히 빠르면(프레임당 4픽셀
 * 이상) 슈퍼샘플링 배율은 1이 되어 기존과 동일하게 동작합니다. 원본 전체가 아니라
 * 합집합 영역만 확대하므로 느려지는 건 최소화됩니다(그래도 과도하게 커지는 걸
 * 막기 위해 최종 확대 크기와 배율 모두 상한을 둡니다).
 *
 * bbox/bboxTo는 둘 다 clampBbox()를 거친 값이라고 가정합니다 — 그래야 두 값을 선형
 * 보간한 중간 값들도 항상 이미지 범위 안에 들어온다는 게 수학적으로 보장됩니다(각
 * 좌표가 두 유효한 값의 가중평균이므로).
 */
async function buildPannedSegmentClip({ imagePath, imgWidth, imgHeight, bbox, bboxTo, durationSec, outPath, titleOverlay }) {
  const x0 = bbox.x * imgWidth;
  const y0 = bbox.y * imgHeight;
  const w0 = bbox.w * imgWidth;
  const h0 = bbox.h * imgHeight;
  const x1 = bboxTo.x * imgWidth;
  const y1 = bboxTo.y * imgHeight;
  const w1 = bboxTo.w * imgWidth;
  const h1 = bboxTo.h * imgHeight;

  const frames = Math.max(1, Math.round(durationSec * FPS));

  // 프레임당 이동량(가로/세로 위치, 가로/세로 크기 중 가장 큰 값)이 작을수록 반올림
  // 계단 현상이 심해지므로, 그 역수에 비례해 슈퍼샘플링 배율을 정합니다. 목표는
  // 프레임당 4 "눈금" 이상 움직이게 하는 것이고, 이미 충분히 크면(>=4픽셀/프레임)
  // 배율은 1(끔)입니다.
  // 가로/세로 이동량이 다를 수 있으므로 축별로 따로 슈퍼샘플링 배율을 정합니다.
  // 예전에는 두 축을 하나의 SS로 묶어서, 둘 중 더 넓은 합집합 변 쪽 상한에 반대쪽
  // 축까지 발목 잡혔습니다 — 예를 들어 가로로 넓은 합집합 영역 안에서 세로로만
  // 느리게 움직이는 패닝도, 가로가 넓다는 이유만으로 슈퍼샘플링이 사실상 꺼진 채
  // (SS=1) 렌더링되어 세로 이동이 정수 픽셀 단위로 "덜덜" 끊겨 보였습니다. 축을
  // 분리하면 실제로 정밀도가 필요한 축에만 예산을 몰아줄 수 있습니다.
  const perFrameDeltaX = Math.max(Math.abs(x1 - x0), Math.abs(w1 - w0)) / frames;
  const perFrameDeltaY = Math.max(Math.abs(y1 - y0), Math.abs(h1 - h0)) / frames;
  const rawSSx = perFrameDeltaX > 0 ? Math.ceil(4 / perFrameDeltaX) : 1;
  const rawSSy = perFrameDeltaY > 0 ? Math.ceil(4 / perFrameDeltaY) : 1;

  // 실제로 이동이 일어나는 범위(두 bbox의 합집합)만 잘라서 확대합니다 — 원본 전체를
  // 확대하면 느리고 메모리도 많이 씁니다.
  const unionX = Math.max(0, Math.floor(Math.min(x0, x1)));
  const unionY = Math.max(0, Math.floor(Math.min(y0, y1)));
  const unionRight = Math.min(imgWidth, Math.ceil(Math.max(x0 + w0, x1 + w1)));
  const unionBottom = Math.min(imgHeight, Math.ceil(Math.max(y0 + h0, y1 + h1)));
  const unionW = Math.max(2, unionRight - unionX);
  const unionH = Math.max(2, unionBottom - unionY);

  // 슈퍼샘플링 후 각 변이 지나치게 커지지 않도록 축별로 상한을 둡니다(성능/메모리 보호).
  const MAX_SUPERSAMPLED_DIM = 4000;
  const ssCapX = Math.max(1, Math.floor(MAX_SUPERSAMPLED_DIM / unionW));
  const ssCapY = Math.max(1, Math.floor(MAX_SUPERSAMPLED_DIM / unionH));
  const SSx = Math.max(1, Math.min(rawSSx, 12, ssCapX));
  const SSy = Math.max(1, Math.min(rawSSy, 12, ssCapY));

  // 패닝 크롭에 쓸 좌표를 합집합 영역 기준 상대 좌표로 바꾸고, 축별 슈퍼샘플링
  // 배율을 곱합니다(w는 가로 폭이라 SSx, h는 세로 높이라 SSy를 씁니다).
  const toRelX = (v, origin) => (v - origin) * SSx;
  const toRelY = (v, origin) => (v - origin) * SSy;
  const rx0 = toRelX(x0, unionX), ry0 = toRelY(y0, unionY), rw0 = w0 * SSx, rh0 = h0 * SSy;
  const rx1 = toRelX(x1, unionX), ry1 = toRelY(y1, unionY), rw1 = w1 * SSx, rh1 = h1 * SSy;

  // t는 crop 필터가 프레임마다 자동으로 제공하는, 입력 스트림 기준 초 단위 타임스탬프입니다
  // (w/h/x/y 옵션 자체가 타임라인 지원 옵션이라 별도 eval 설정 없이도 매 프레임 갱신됩니다).
  // 클립 길이를 넘어서는 값이 들어오는 걸 막기 위해 0~1로 clip한 진행률(progress)을 만들어 씁니다.
  const progress = `min(max(t/${durationSec.toFixed(3)}\,0)\,1)`;
  const lerp = (a, b) => (Math.abs(b - a) < 0.01 ? a.toFixed(2) : `(${a.toFixed(2)}+(${(b - a).toFixed(2)})*${progress})`);

  const xExpr = lerp(rx0, rx1);
  const yExpr = lerp(ry0, ry1);
  const wExpr = lerp(rw0, rw1);
  const hExpr = lerp(rh0, rh1);

  // titleOverlay가 주어지면(segment[0]가 패닝/틸트로 설정된 드문 경우) 여기서도 동일하게
  // 제목/배지 텍스트를 짧게 겹쳐 보여줍니다.
  const overlay = titleOverlay ? buildTitleOverlayStage({ ...titleOverlay, outPath }) : null;

  const filterComplex = [
    `[0:v]crop=${unionW}:${unionH}:${unionX}:${unionY}`,
    `scale=${Math.round(unionW * SSx)}:${Math.round(unionH * SSy)}:flags=lanczos`,
    `crop=w='${wExpr}':h='${hExpr}':x='${xExpr}':y='${yExpr}'`,
    `scale=${WIDTH}:${HEIGHT}:flags=lanczos`,
    ...(overlay ? overlay.filters : []),
    `format=yuv420p[out]`,
  ].join(',');

  await run('ffmpeg', [
    '-y',
    '-loop', '1',
    '-i', imagePath,
    '-t', String(durationSec),
    '-r', String(FPS),
    '-filter_complex', filterComplex,
    '-map', '[out]',
    '-an',
    outPath,
  ]);

  if (overlay) fs.rmSync(overlay.captionFile, { force: true });

  return outPath;
}

/**
 * 대각선으로 멀리 이동해야 하는 패닝은 (위 buildPannedSegmentClip 설명대로) 계단식으로
 * 어색하게 보일 수 있습니다. 이 함수는 그 대신 bbox와 bboxTo 두 지점을 각각 정지 화면
 * (은은한 Ken Burns 줌 포함)으로 절반씩 보여주고, 중간에 즉시 컷으로 전환합니다 —
 * 하나의 나레이션 설명 안에 "장면 1 -> 컷 -> 장면 2"가 들어가는 구조입니다. 나레이션
 * 오디오는 세그먼트 단위로 별도로 합쳐지므로 이 컷과 무관하게 끊김 없이 이어집니다.
 *
 * isDiagonalPan()이 true를 반환할 때만 buildSegmentClip()이 이 함수를 부릅니다.
 */
// 장면 여러 개를 "장면당 정지 화면(은은한 Ken Burns 줌 포함) -> 하드 컷"으로 이어붙이는
// 가장 일반적인 형태입니다. 기존 buildSceneCutSegmentClip()(자동 대각선 패닝 대체, 항상
// 2장면 50/50)과 새 buildCutSegmentClip()(사람이 수동으로 지정한, 2개 이상일 수 있는 컷)
// 둘 다 이 함수를 씁니다 — shots 배열의 길이(장면 수)와 각 장면의 길이(durationSec)만
// 다릅니다.
async function buildMultiShotSegmentClip({ imagePath, imgWidth, imgHeight, shots, outPath, titleOverlay }) {
  const n = shots.length;

  const inputArgs = [];
  for (const shot of shots) {
    inputArgs.push('-loop', '1', '-t', shot.durationSec.toFixed(3), '-i', imagePath);
  }

  const overlay = titleOverlay ? buildTitleOverlayStage({ ...titleOverlay, outPath }) : null;

  const filterParts = [];
  const sceneLabels = [];
  for (let i = 0; i < n; i++) {
    const b = shots[i].bbox;
    const frames = Math.max(1, Math.round(shots[i].durationSec * FPS));
    const zoomIncrease = 0.1;
    const zoomStep = zoomIncrease / frames;
    const zoomExpr = `min(zoom+${zoomStep.toFixed(6)},${(1 + zoomIncrease).toFixed(3)})`;
    const cw = Math.max(2, Math.round(b.w * imgWidth));
    const ch = Math.max(2, Math.round(b.h * imgHeight));
    const cx = Math.min(imgWidth - cw, Math.max(0, Math.round(b.x * imgWidth)));
    const cy = Math.min(imgHeight - ch, Math.max(0, Math.round(b.y * imgHeight)));

    const stageFilters = [
      `[${i}:v]crop=${cw}:${ch}:${cx}:${cy}`,
      `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase`,
      `crop=${WIDTH}:${HEIGHT}`,
      `zoompan=z='${zoomExpr}':d=${frames}:s=${WIDTH}x${HEIGHT}:fps=${FPS}`,
      // zoompan은 "입력 프레임 1장당" d장을 만듭니다. -loop 1 -t 로 넣은 입력은 초당 25장이라
      // 이걸 자르지 않으면 장면 하나가 의도한 길이의 약 25배(예: 10초 -> 4분+)로 불어나서
      // ffmpeg가 5분 타임아웃에 걸립니다. 첫 입력 프레임에서 나온 d장(= frames)만 남깁니다.
      // (buildSegmentClip은 출력 쪽 -t 로 길이를 잘라서 이 문제가 없었습니다.)
      `trim=end_frame=${frames}`,
      'setpts=PTS-STARTPTS',
    ];
    if (i === 0 && overlay) stageFilters.push(...overlay.filters);
    stageFilters.push(`format=yuv420p,setsar=1[scene${i}]`);
    filterParts.push(stageFilters.join(','));
    sceneLabels.push(`[scene${i}]`);
  }

  filterParts.push(`${sceneLabels.join('')}concat=n=${n}:v=1:a=0[out]`);

  await run('ffmpeg', [
    '-y',
    ...inputArgs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[out]',
    '-an',
    '-r', String(FPS),
    outPath,
  ]);

  if (overlay) fs.rmSync(overlay.captionFile, { force: true });

  return outPath;
}

// 대각선 패닝을 자동으로 대체하는 기존 동작: bbox -> bboxTo 두 장면을 정확히 절반씩
// 보여줍니다. isDiagonalPan()이 true일 때만 buildSegmentClip()이 이 함수를 부릅니다.
// (사람이 "컷" 체크박스로 직접 지정한 경우는 buildCutSegmentClip()이 대신 나레이션
// 단어 위치 비율로 각 장면 길이를 정합니다 — 아래 참고.)
async function buildSceneCutSegmentClip({ imagePath, imgWidth, imgHeight, bbox, bboxTo, durationSec, outPath, titleOverlay }) {
  const halfDuration = durationSec / 2;
  return buildMultiShotSegmentClip({
    imagePath,
    imgWidth,
    imgHeight,
    shots: [
      { bbox, durationSec: halfDuration },
      { bbox: bboxTo, durationSec: halfDuration },
    ],
    outPath,
    titleOverlay,
  });
}

// 나레이션 텍스트를 공백 기준으로 단어 목록으로 쪼갭니다. 실제 TTS 단어별 타임스탬프가
// 없으므로, 각 컷이 몇 번째 단어에서 전환되는지(atWordIndex)를 전체 단어 수에 대한
// 비율로 바꿔서 장면 길이를 근사합니다 — 정확하지는 않지만, 편집기에서 사람이 고른
// "이 단어쯤에서 전환" 의도를 (단어별 오디오 타임스탬프 없이도) 합리적으로 반영합니다.
function splitNarrationWords(narration) {
  return String(narration || '').trim().split(/\s+/).filter(Boolean);
}

// review-editor.mjs에서 "패닝 대신 컷으로 바꾸기"를 켜고 사람이 직접 지정한, 2개 이상일
// 수 있는 컷 목록(seg.cuts)으로 장면을 나눕니다. isDiagonalPan()의 자동 판정과 무관하게
// 항상 이 경로를 씁니다 — 사람이 명시적으로 고른 결과이기 때문입니다.
async function buildCutSegmentClip({ imagePath, imgWidth, imgHeight, bbox, cuts, narration, durationSec, outPath, titleOverlay }) {
  const words = splitNarrationWords(narration);
  const totalWords = Math.max(1, words.length);
  // boundaries: [0, 컷1 단어 인덱스, 컷2 단어 인덱스, ..., totalWords] — 인접한 두 값
  // 사이가 각 장면이 나레이션에서 차지하는 "단어 구간"입니다. atWordIndex는 1~totalWords
  // 범위로 clamp합니다(0으로 들어오면 첫 장면 길이가 0이 되어버리는 것을 방지).
  const boundaries = [0, ...cuts.map((c) => Math.min(totalWords, Math.max(1, c.atWordIndex))), totalWords];
  const bboxes = [bbox, ...cuts.map((c) => c.bbox)];

  const shots = bboxes.map((b, i) => {
    const startFrac = boundaries[i] / totalWords;
    const endFrac = boundaries[i + 1] / totalWords;
    // 두 컷의 단어 인덱스가 같거나 거의 같으면 길이가 0에 가까워질 수 있으므로 최소
    // 길이를 둡니다 — 아래에서 합이 durationSec이 되도록 다시 비례 조정합니다.
    return { bbox: b, durationSec: Math.max(0.15, (endFrac - startFrac) * durationSec) };
  });

  const sum = shots.reduce((s, x) => s + x.durationSec, 0);
  const scale = durationSec / sum;
  for (const s of shots) s.durationSec *= scale;

  return buildMultiShotSegmentClip({ imagePath, imgWidth, imgHeight, shots, outPath, titleOverlay });
}

// 여러 장의 이미지(예: 스케치/밑칠/마무리 진행 컷 3장)를 이어붙여서 타임랩스처럼 보이게
// 하는데, 두 가지 전환 스타일을 씁니다:
//
// - 'progressive' (스케치 단계용): 슬롯 전체 길이 동안 계속 조금씩 번져 나가며 캔버스를
//   덮어가는 점진적 확장 전환입니다. 매번 새로 생성하는 "붓결 순서 필드"(그레이스케일
//   이미지 한 장 — 저해상도 무작위 노이즈를 확대하고 가로로 길게 블러를 줘서 얼룩덜룩하고
//   가로로 늘어진 무늬를 만듦)를 기준으로, 그 값이 낮은 픽셀부터 먼저 새 이미지로
//   바뀌도록 합니다. 스케치처럼 선이 조금씩 늘어나며 그려지는 느낌을 내는 데 적합합니다.
// - 'wipe' (밑칠/마무리 단계용, 기본값): 화면(구도)은 고정된 채로 다음 진행 단계 이미지가
//   왼쪽에서부터 오른쪽으로 와이퍼처럼 쓸려 나오며 이전 이미지를 덮는, 대부분의 시간은
//   정지 화면이고 단계가 바뀔 때만 아주 짧게(WIPE_TRANSITION_SEC) 넘어가는 전환입니다
//   (ffmpeg xfade의 wiperight). 색을 칠해나가는 단계는 이렇게 또렷하게 딱딱 끊어지는
//   편이 "이전 단계 -> 다음 단계"를 훨씬 명확하게 보여줍니다.
//
// 이 두 스타일을 구분해서 쓰는 이유: 처음엔 'progressive' 하나만 있었는데 실제 붓터치가
// 아니라 화면 군데군데서 색이 스며 나오는 "번짐" 효과처럼 보인다는 피드백을 받아 전체를
// 'wipe'(그 전엔 화면 전체가 밀려나는 슬라이드도 시도했었음)로 바꿨습니다. 이후 다시
// 피드백을 받아, 스케치처럼 "점진적으로 확장되며 그려지는" 단계에는 'progressive'가 더
// 어울리고, 색을 채워나가는 단계에는 또렷하게 끊어지는 'wipe'가 낫다는 것으로 정리되어
// 지금처럼 스테이지별로 다른 스타일을 쓰게 됐습니다 — 호출자(assembleProcessVideo /
// assembleLongformBundle)가 seg.stage를 보고 style을 골라서 넘겨줍니다.
//
// buildSegmentClip()이 이미지 1장을 Ken Burns 줌으로 오래 보여주는 것과 달리, 여기서는
// 이미지 개수(N)만큼을 스타일에 맞게 이어붙입니다. 이미지가 1장뿐이면(예외적인 경우
// 대비) 스타일과 무관하게 buildSegmentClip과 동일하게 전체 화면을 그대로 durationSec만큼
// 보여줍니다.
const WIPE_TRANSITION_SEC = 0.4; // 와이퍼 전환 하나의 길이(초) — 짧고 분명하게, 오래 끌지 않도록
const BRUSH_FEATHER = 40; // progressive 전환의 문턱값 경계를 얼마나 부드럽게(그레이스케일 단계 폭) 만들지
const BRUSH_FIELD_COLS = 18; // 붓결 순서 필드를 만들 때 쓰는 저해상도 그리드(가로) — 작을수록 얼룩이 큼
const BRUSH_FIELD_ROWS = 32; // 저해상도 그리드(세로)

// 저해상도 무작위 노이즈를 만든 뒤 확대 + 가로로 길게 블러를 줘서, 얼룩덜룩하고 가로로
// 늘어진 그레이스케일 "순서 필드"를 생성합니다. 매번 다른 seed로 새로 생성해서 매
// 세그먼트마다 무늬가 달라지게 합니다. 'progressive' 스타일 전용입니다.
async function generateBrushOrderField({ outPath, seed }) {
  const lowResPath = `${outPath}.lowres.png`;
  await run('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', `color=size=${BRUSH_FIELD_COLS}x${BRUSH_FIELD_ROWS}:d=1,geq=lum='random(X+Y*${BRUSH_FIELD_COLS}+${seed}*99991)*255':cb=128:cr=128,format=gray`,
    '-frames:v', '1',
    lowResPath,
  ]);
  await run('ffmpeg', [
    '-y',
    '-i', lowResPath,
    '-vf', `scale=${WIDTH}:${HEIGHT}:flags=bicubic,avgblur=sizeX=60:sizeY=10,gblur=sigma=8,eq=contrast=2.2`,
    outPath,
  ]);
  await fs.promises.unlink(lowResPath).catch(() => {});
  return outPath;
}

async function buildProgressiveTimelapseSegmentClip({ imagePaths, durationSec, outPath }) {
  const n = imagePaths.length;
  const perSlot = durationSec / n;
  const orderFieldPath = `${outPath}.orderfield.png`;
  await generateBrushOrderField({ outPath: orderFieldPath, seed: Math.floor(Math.random() * 1e6) });

  const inputArgs = [];
  for (let i = 0; i < n; i++) {
    inputArgs.push('-loop', '1', '-t', perSlot.toFixed(3), '-i', imagePaths[i]);
  }
  const orderFieldInputIdx = n;
  inputArgs.push('-loop', '1', '-t', perSlot.toFixed(3), '-i', orderFieldPath);

  const filterParts = [];
  for (let i = 0; i < n; i++) {
    // 슬롯 0의 첫 이미지(정지 화면)와, 뒤이은 전환의 "이전 이미지" 입력으로 각각 한 번씩
    // 쓰이므로(마지막 이미지 제외) split으로 복제해둡니다.
    const needsTwoCopies = i < n - 1;
    if (needsTwoCopies) {
      filterParts.push(
        `[${i}:v]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},format=yuv420p,fps=${FPS},setsar=1,split=2[img${i}held][img${i}prev]`
      );
    } else {
      filterParts.push(
        `[${i}:v]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},format=yuv420p,fps=${FPS},setsar=1[img${i}held]`
      );
    }
  }

  const numTransitions = n - 1;
  filterParts.push(`[${orderFieldInputIdx}:v]scale=${WIDTH}:${HEIGHT},fps=${FPS},format=gray[ordbase]`);
  if (numTransitions > 1) {
    const splitLabels = Array.from({ length: numTransitions }, (_, i) => `[ord${i}]`).join('');
    filterParts.push(`[ordbase]split=${numTransitions}${splitLabels}`);
  } else {
    filterParts.push(`[ordbase]copy[ord0]`);
  }

  const slotLabels = [`img0held`];
  for (let i = 1; i < n; i++) {
    const prevLabel = `img${i - 1}prev`;
    const currLabel = `img${i}held`;
    const maskRaw = `ord${i - 1}`;
    const maskLabel = `mask${i}`;
    filterParts.push(
      `[${maskRaw}]geq=lum='clip((255*T/${perSlot.toFixed(3)} - lum(X,Y) + ${BRUSH_FEATHER / 2})*(255/${BRUSH_FEATHER}),0,255)',format=gray[${maskLabel}]`
    );
    filterParts.push(`[${prevLabel}][${currLabel}][${maskLabel}]maskedmerge[slot${i}]`);
    slotLabels.push(`slot${i}`);
  }

  const concatInputs = slotLabels.map((l) => `[${l}]`).join('');
  filterParts.push(`${concatInputs}concat=n=${n}:v=1:a=0[vout]`);

  await run('ffmpeg', [
    '-y',
    ...inputArgs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[vout]',
    '-an',
    '-r', String(FPS),
    outPath,
  ]);

  await fs.promises.unlink(orderFieldPath).catch(() => {});

  return outPath;
}

async function buildWipeTimelapseSegmentClip({ imagePaths, durationSec, outPath }) {
  const n = imagePaths.length;
  const numTransitions = n - 1;
  // 세그먼트 길이가 아주 짧을 때를 대비해, 전환에 쓰는 총 시간이 durationSec의 40%를
  // 넘지 않도록 필요하면 전환 하나의 길이를 줄입니다.
  const transitionSec = Math.min(WIPE_TRANSITION_SEC, (durationSec * 0.4) / numTransitions);
  const perClipDuration = (durationSec + numTransitions * transitionSec) / n;

  const inputArgs = [];
  for (let i = 0; i < n; i++) {
    inputArgs.push('-loop', '1', '-t', perClipDuration.toFixed(3), '-i', imagePaths[i]);
  }

  const filterParts = [];
  for (let i = 0; i < n; i++) {
    filterParts.push(
      `[${i}:v]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},format=yuv420p,fps=${FPS},setsar=1[img${i}]`
    );
  }

  let prevLabel = 'img0';
  let cumulativeOffset = 0;
  for (let i = 1; i < n; i++) {
    const outLabel = i === numTransitions ? 'vout' : `xf${i}`;
    cumulativeOffset += perClipDuration - transitionSec;
    filterParts.push(
      `[${prevLabel}][img${i}]xfade=transition=wiperight:duration=${transitionSec.toFixed(3)}:offset=${cumulativeOffset.toFixed(3)}[${outLabel}]`
    );
    prevLabel = outLabel;
  }

  await run('ffmpeg', [
    '-y',
    ...inputArgs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[vout]',
    '-an',
    '-r', String(FPS),
    outPath,
  ]);

  return outPath;
}

export async function buildTimelapseSegmentClip({ imagePaths, durationSec, outPath, style = 'wipe' }) {
  const n = imagePaths.length;

  if (n === 1) {
    const { width, height } = await getImageDimensions(imagePaths[0]);
    return buildSegmentClip({
      imagePath: imagePaths[0],
      imgWidth: width,
      imgHeight: height,
      bbox: { x: 0, y: 0, w: 1, h: 1 },
      durationSec,
      outPath,
    });
  }

  if (style === 'progressive') {
    return buildProgressiveTimelapseSegmentClip({ imagePaths, durationSec, outPath });
  }
  return buildWipeTimelapseSegmentClip({ imagePaths, durationSec, outPath });
}

// 타이틀 카드는 fontsize=58, WIDTH=1080px 기준으로 그립니다. drawtext는 자동
// 줄바꿈을 지원하지 않아서, 긴 작품명/작가명(특히 "작가 · 연도"처럼 이어붙인 줄)이
// 그대로 한 줄로 그려지면 text_w가 프레임 폭을 넘어서고, x=(w-text_w)/2가 음수가
// 되면서 양쪽 끝이 잘려 보입니다 — 각 줄을 이 글자수 기준으로 먼저 감싸줍니다.
const TITLE_CARD_MAX_CHARS_PER_LINE = 24;

/**
 * 인트로/아웃트로용 타이틀 카드. 그림 전체를 어둡게 깔고 가운데(또는 하단)에 텍스트를 띄웁니다.
 *
 * topBadgeText가 주어지면(인트로 카드에서만 씁니다) 화면 맨 위에 buildThumbnail()의
 * topBadgeText와 똑같은 스타일(노란 배지)로 얹습니다 — 썸네일이 계정 설정(휴대폰 인증 등)
 * 때문에 실제로 적용 안 되고 YouTube가 영상 앞부분 프레임을 대신 썸네일로 골라도, 이
 * "숨은 의미"/"어떻게 그려졌을까" 구분 배지는 영상 자체에 박혀 있으니 항상 보이게 됩니다.
 */
export async function buildTitleCard({ imagePath, lines, durationSec, outPath, topBadgeText }) {
  const captionFile = `${outPath}.caption.txt`;
  const wrapped = lines.map((line) => wrapText(line, TITLE_CARD_MAX_CHARS_PER_LINE));
  fs.writeFileSync(captionFile, wrapped.join('\n'));

  const vf = [
    `scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase`,
    `crop=${WIDTH}:${HEIGHT}`,
    'boxblur=6:1',
    'eq=brightness=-0.25',
    ...(topBadgeText
      ? [`drawtext=fontfile=${escapeDrawtextPath(FONT_BOLD)}:text='${topBadgeText.split("'").join("\\'")}':fontsize=48:fontcolor=black:x=(w-text_w)/2:y=90:box=1:boxcolor=0xF5C242@0.95:boxborderw=22`]
      : []),
    `drawtext=fontfile=${escapeDrawtextPath(FONT_BOLD)}:textfile=${escapeDrawtextPath(captionFile)}:fontsize=58:fontcolor=white:line_spacing=14:x=(w-text_w)/2:y=(h-text_h)/2:box=1:boxcolor=black@0.45:boxborderw=32`,
    'format=yuv420p',
  ].join(',');

  await run('ffmpeg', [
    '-y',
    '-loop', '1',
    '-i', imagePath,
    '-f', 'lavfi',
    '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', String(durationSec),
    '-r', String(FPS),
    '-vf', vf,
    '-c:v', 'libx264',
    '-c:a', 'aac',
    '-ar', String(AUDIO_SAMPLE_RATE),
    '-ac', String(AUDIO_CHANNELS),
    '-shortest',
    outPath,
  ]);

  fs.rmSync(captionFile, { force: true });
  return outPath;
}

// 썸네일 제목 텍스트는 fontsize=72로 크게 그리므로(작은 화면에서도 읽히도록), 타이틀
// 카드(fontsize=58, 24자)보다 한 줄에 들어가는 글자 수를 더 적게 잡습니다.
const THUMBNAIL_TITLE_MAX_CHARS_PER_LINE = 18;
const THUMBNAIL_BADGE_DEFAULT_TEXT = 'HOW IT WAS PAINTED';

/**
 * YouTube 썸네일용 정지 이미지를 만듭니다. 인트로 카드와 달리 그림을 잘라내지(crop) 않고
 * 전체가 다 보이도록 비율에 맞춰 안쪽에 맞추고(letterbox/pillarbox), 남는 여백은 같은
 * 그림을 흐릿하게 확대한 배경으로 채웁니다 — 검은 여백 없이 그림 전체를 꽉 찬 느낌으로
 * 보여주기 위해서입니다.
 *
 * splitImagePath가 주어지면(제작 과정 상상 재현 파이프라인에서 스케치 단계 이미지를
 * 넘겨줍니다) 위 letterbox 방식 대신, 화면을 정확히 반으로 나눠 왼쪽엔 imagePath(완성작
 * 원본), 오른쪽엔 splitImagePath(스케치 단계 진행 컷)를 각각 꽉 채워 보여주고 그 사이에
 * 얇은 구분선을 긋습니다 — "원본 → 스케치"가 한눈에 대비되도록 하기 위해서입니다.
 * splitImagePath를 안 넘기면 예전과 동일한 letterbox 방식을 씁니다.
 *
 * topBadgeText가 주어지면 화면 맨 위에 눈에 띄는 색 배지로 얹습니다 — 채널에 "숨은 의미"
 * 쇼츠와 "어떻게 그려졌을까" 쇼츠 두 축이 있다는 걸 썸네일만 보고도 바로 구분할 수
 * 있게 하기 위한 용도로, generate-video.mjs는 'HIDDEN MEANING'을, generate-process-
 * video.mjs는 'HOW IT WAS PAINTED'를 넘깁니다.
 *
 * title이 주어지면(현재는 "긴 영상" 롱폼 파이프라인만 씀) 화면 위쪽에 큰 글씨로 얹고,
 * badgeText(기본값 "HOW IT WAS PAINTED")를 아래쪽에 눈에 띄는 색 배지로 얹습니다 —
 * topBadgeText와는 배치가 반대(제목 위/배지 아래)이니 섞어 쓰지 않도록 주의하세요.
 * title/badgeText/topBadgeText를 전부 안 넘기면 텍스트 없이 그림만 꽉 채운 썸네일을
 * 만듭니다.
 */
export async function buildThumbnail({ imagePath, splitImagePath, title, badgeText, topBadgeText, outPath }) {
  const resolvedBadgeText = badgeText !== undefined ? badgeText : (title ? THUMBNAIL_BADGE_DEFAULT_TEXT : null);

  const inputArgs = ['-i', imagePath];
  let filterParts;

  if (splitImagePath) {
    inputArgs.push('-i', splitImagePath);
    const halfWidth = WIDTH / 2;
    filterParts = [
      `[0:v]scale=${halfWidth}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${halfWidth}:${HEIGHT}[splitleft]`,
      `[1:v]scale=${halfWidth}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${halfWidth}:${HEIGHT}[splitright]`,
      `[splitleft][splitright]hstack=inputs=2[stacked]`,
      `[stacked]drawbox=x=${halfWidth - 2}:y=0:w=4:h=${HEIGHT}:color=white@0.85:t=fill[merged]`,
    ];
  } else {
    filterParts = [
      `[0:v]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=increase,crop=${WIDTH}:${HEIGHT},boxblur=25:5,eq=brightness=-0.08[bg]`,
      `[0:v]scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease[fg]`,
      `[bg][fg]overlay=(W-w)/2:(H-h)/2:format=auto[merged]`,
    ];
  }

  let lastLabel = 'merged';
  if (topBadgeText) {
    const escapedTopBadge = topBadgeText.split("'").join("\\'");
    filterParts.push(
      `[${lastLabel}]drawtext=fontfile=${escapeDrawtextPath(FONT_BOLD)}:text='${escapedTopBadge}':fontsize=58:fontcolor=black:x=(w-text_w)/2:y=90:box=1:boxcolor=0xF5C242@0.95:boxborderw=26[topbadged]`
    );
    lastLabel = 'topbadged';
  }
  let titleCaptionFile = null;
  if (title) {
    titleCaptionFile = `${outPath}.title.txt`;
    fs.writeFileSync(titleCaptionFile, wrapText(title, THUMBNAIL_TITLE_MAX_CHARS_PER_LINE));
    filterParts.push(
      `[${lastLabel}]drawtext=fontfile=${escapeDrawtextPath(FONT_BOLD)}:textfile=${escapeDrawtextPath(titleCaptionFile)}:fontsize=72:fontcolor=white:line_spacing=16:x=(w-text_w)/2:y=90:box=1:boxcolor=black@0.55:boxborderw=30[titled]`
    );
    lastLabel = 'titled';
  }
  if (resolvedBadgeText) {
    const escapedBadge = resolvedBadgeText.split("'").join("\\'");
    filterParts.push(
      `[${lastLabel}]drawtext=fontfile=${escapeDrawtextPath(FONT_BOLD)}:text='${escapedBadge}':fontsize=46:fontcolor=black:x=(w-text_w)/2:y=h-190:box=1:boxcolor=0xF5C242@0.95:boxborderw=24[badged]`
    );
    lastLabel = 'badged';
  }
  filterParts.push(`[${lastLabel}]format=yuv420p[out]`);

  await run('ffmpeg', [
    '-y',
    ...inputArgs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[out]',
    '-frames:v', '1',
    '-q:v', '2',
    outPath,
  ]);

  if (titleCaptionFile) fs.rmSync(titleCaptionFile, { force: true });

  return outPath;
}

// Gemini TTS는 세그먼트마다 샘플레이트/채널이 살짝 다를 수 있는데(예: 24kHz 모노), 인트로/아웃트로는
// 44.1kHz 스테레오 무음 트랙입니다. concat demuxer는 모든 입력 파일의 오디오 스트림 규격이 완전히
// 동일하다고 가정하고 그냥 패킷을 이어붙이는 방식이라, 규격이 섞이면 디코더가 깨져서
// "channel element ... is not allocated" 같은 알아보기 힘든 에러를 뱉습니다. 그래서 모든 클립의
// 오디오를 여기서 명시적으로 같은 샘플레이트/채널로 강제 통일합니다.
const AUDIO_SAMPLE_RATE = 44100;
const AUDIO_CHANNELS = 2;

// 인트로 카드 길이 (초). assembleVideo()의 intro 클립과 buildSrt()의 자막 시작 시각
// 계산 둘 다에서 이 값을 써서 서로 어긋나지 않게 합니다.
const INTRO_DURATION_SEC = 2.5;

// "숨은 이야기 훅" 몽타주(assembleVideo() 맨 앞, buildHookMontageClip() 참고) 설정값.
// 사람이 고른 디테일(reveal 세그먼트)마다 짧게 휙휙 넘어가는 미리보기를 총
// HOOK_TARGET_TOTAL_SEC초 안팎으로 맞추되, 디테일 개수가 아주 적거나 많을 때도 한 장면이
// 너무 길게 늘어지거나(지루함) 너무 짧아 안 보이지(HOOK_MIN_SLICE_SEC 미만) 않도록
// 장면당 길이를 이 범위 안으로 clamp합니다.
const HOOK_TARGET_TOTAL_SEC = 10;
const HOOK_MIN_SLICE_SEC = 1.2;
const HOOK_MAX_SLICE_SEC = 2.5;
// 장면이 넘어갈 때마다 넣는 "둥" 소리 하나의 길이(초). 실제 타악기 샘플 파일을 두는 대신
// ffmpeg만으로 그때그때 합성합니다 — 라이선스/저작권 걱정 없이, 어떤 환경(로컬/GitHub
// Actions)에서도 별도 에셋 파일 없이 항상 똑같이 재현됩니다.
const HOOK_DRUM_DURATION_SEC = 0.35;
// 두 reveal 세그먼트의 bbox가 이 값 이상 겹치면(IoU 기준) "사실상 같은 곳"으로 보고
// 훅 몽타주에서 한 장면으로 합칩니다. 초반 10초 안에 비슷한 위치/크기를 두세 번 연속
// 보여주는 게 지루하다는 피드백에 따라 추가한 값 - 몽타주에서만 적용되고, 본문
// 나레이션 세그먼트(segments 원본)에는 영향이 없습니다(각 디테일 설명은 그대로 유지).
const HOOK_MERGE_IOU_THRESHOLD = 0.5;

function formatSrtTimestamp(totalSeconds) {
  const ms = Math.max(0, Math.round(totalSeconds * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const msec = ms % 1000;
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(msec, 3)}`;
}

function buildSrtBlock(index, startSec, endSec, text) {
  return `${index}\n${formatSrtTimestamp(startSec)} --> ${formatSrtTimestamp(endSec)}\n${wrapText(text, 42)}\n`;
}

/**
 * 각 세그먼트의 나레이션 텍스트 + 재생 시간(durationSec)을 바탕으로 SRT 자막 파일
 * 내용을 만듭니다. 인트로 카드 동안에는 나레이션이 없으므로 첫 세그먼트 자막은
 * introDurationSec 이후부터 시작합니다.
 */
export function buildSrt(segments, introDurationSec = INTRO_DURATION_SEC) {
  let t = introDurationSec;
  const blocks = segments.map((seg, i) => {
    const start = t;
    const end = t + seg.durationSec;
    t = end;
    return buildSrtBlock(i + 1, start, end, seg.narration);
  });
  return blocks.join('\n');
}

// bbox a/b가 얼마나 겹치는지를 0~1 사이 IoU(Intersection over Union)로 계산합니다.
// bbox는 모두 이미지 전체를 1로 보는 비율 좌표(x,y,w,h)라서 이미지 크기와 무관하게
// 비교할 수 있습니다. 완전히 같은 위치/크기면 1, 전혀 안 겹치면 0입니다.
function bboxIou(a, b) {
  const ax2 = a.x + a.w;
  const ay2 = a.y + a.h;
  const bx2 = b.x + b.w;
  const by2 = b.y + b.h;
  const ix1 = Math.max(a.x, b.x);
  const iy1 = Math.max(a.y, b.y);
  const ix2 = Math.min(ax2, bx2);
  const iy2 = Math.min(ay2, by2);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const interArea = iw * ih;
  const unionArea = a.w * a.h + b.w * b.h - interArea;
  return unionArea > 0 ? interArea / unionArea : 0;
}

/**
 * 훅 몽타주에 넣을 reveal 세그먼트 목록에서, 이미 앞서 채택된 것과 위치/크기가 비슷한
 * (IoU >= HOOK_MERGE_IOU_THRESHOLD) 세그먼트는 건너뜁니다. 예를 들어 초상화의 손과
 * 얼굴을 각각 디테일로 골랐는데 실제로는 거의 같은 영역을 가리킨다면, 몽타주에서는
 * 한 장면만 보여줍니다 - 같은 곳을 초반 10초 안에 두세 번 연속으로 비춰봤자 지루하기만
 * 하고 새로운 정보가 없기 때문입니다. 순서상 먼저 나온 세그먼트를 대표로 남기고 이후
 * 것만 걸러냅니다. 본문 나레이션(assembleVideo의 segments 순회)에는 전혀 영향을 주지
 * 않습니다 - 각 디테일은 본문에서 여전히 모두 따로 설명됩니다.
 */
function mergeSimilarRevealSegments(revealSegments) {
  const merged = [];
  for (const seg of revealSegments) {
    const isSimilarToExisting = merged.some((m) => bboxIou(m.bbox, seg.bbox) >= HOOK_MERGE_IOU_THRESHOLD);
    if (!isSimilarToExisting) merged.push(seg);
  }
  return merged;
}

/**
 * 타악기 샘플 없이 ffmpeg 오디오 합성만으로 짧은 "둥" 타격음 하나를 만듭니다. 저음(85Hz)
 * 사인파로 몸통(무게감)을, 그보다 짧게 감쇠하는 150Hz 사인파로 타격 순간의 존재감을 얹은
 * 뒤 둘을 섞습니다 — 실제 킥드럼/전통 북 합성에서 흔히 쓰는 "저음 톤 + 빠른 지수 감쇠"
 * 구조를 단순화한 버전입니다. anoisesrc처럼 덜 흔한 필터 대신 sine/afade/amix만 써서,
 * 로컬(macOS)과 GitHub Actions(Ubuntu) 양쪽의 표준 ffmpeg 빌드에서 항상 동작하게 했습니다.
 */
async function buildDrumHit({ outPath }) {
  const dur = HOOK_DRUM_DURATION_SEC;
  await run('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', `sine=frequency=85:duration=${dur}`,
    '-f', 'lavfi', '-i', `sine=frequency=150:duration=${dur}`,
    '-filter_complex', [
      `[0:a]afade=t=out:st=0:d=${dur}:curve=exp,volume=1.0[low]`,
      `[1:a]afade=t=out:st=0:d=${(dur * 0.5).toFixed(3)}:curve=exp,volume=0.5[hi]`,
      `[low][hi]amix=inputs=2:duration=longest:dropout_transition=0,alimiter=limit=0.95[out]`,
    ].join(';'),
    '-map', '[out]',
    '-ar', String(AUDIO_SAMPLE_RATE),
    '-ac', String(AUDIO_CHANNELS),
    outPath,
  ]);
  return outPath;
}

/**
 * 영상 맨 앞에 붙는 "숨은 이야기 훅" 몽타주를 만듭니다. 사람이 고른 디테일(reveal
 * 세그먼트, bbox가 전체 화면이 아닌 것들)의 확대 위치를 장면당 1.2~2.5초씩 휙휙 이어붙여
 * 총 10초 안팎으로 보여주면서, 장면이 바뀔 때마다 buildDrumHit()의 "둥" 소리를 얹어
 * 시선을 붙잡는 짧은 티저입니다. 오디오는 (1) 처음부터 흐르는 훅 나레이션 한 줄(보통
 * 몽타주 전체 길이보다 짧게 끝남)과 (2) 각 장면 전환 시점마다 켜지는 드럼 히트들을 함께
 * 섞은 뒤, 영상 길이에 맞춰 자르거나 무음으로 채웁니다 — 나레이션이 먼저 끝나도 남은
 * 시간 동안 드럼 소리와 화면 전환만으로 긴장감을 유지합니다.
 *
 * @returns {Promise<{ clipPath: string, totalDurationSec: number }|null>} revealSegments가
 *   비어있으면(이론상 최소 2개가 보장되지만 방어적으로) null을 반환해 호출자가 훅 없이
 *   기존 방식대로 진행하게 합니다.
 */
async function buildHookMontageClip({ imagePath, imgWidth, imgHeight, revealSegments, hookAudioPath, hookDurationSec, hookText, workDir }) {
  const n = revealSegments.length;
  if (n === 0) return null;

  const perSlice = Math.min(HOOK_MAX_SLICE_SEC, Math.max(HOOK_MIN_SLICE_SEC, HOOK_TARGET_TOTAL_SEC / n));
  const totalDurationSec = perSlice * n;
  console.log(`[video-builder] 훅 몽타주: 디테일 ${n}개, 장면당 ${perSlice.toFixed(2)}초 (총 ${totalDurationSec.toFixed(1)}초)`);

  const sliceClipPaths = [];
  for (let i = 0; i < n; i++) {
    const slicePath = path.join(workDir, `hook-slice-${i}.mp4`);
    await buildSegmentClip({
      imagePath,
      imgWidth,
      imgHeight,
      bbox: revealSegments[i].bbox,
      durationSec: perSlice,
      outPath: slicePath,
    });
    sliceClipPaths.push(slicePath);
    console.log(`[video-builder]   훅 장면 ${i + 1}/${n} 완료`);
  }

  const montageVideoPath = path.join(workDir, 'hook-video.mp4');
  await concatClips(sliceClipPaths, montageVideoPath);
  for (const p of sliceClipPaths) fs.rmSync(p, { force: true });
  console.log('[video-builder]   훅 장면 이어붙이기 완료');

  // "첫 1초 규칙" — 훅 몽타주에만 자막을 태웁니다. 본문 세그먼트는 그대로 CC 자막
  // 트랙(buildSrt())만 쓰고 영상에는 굽지 않습니다(buildSegmentClip() 위 주석 참고).
  // 여기서는 훅 나레이션 전체를 몽타주 길이 내내 떠 있는 자막으로 태웁니다 —
  // buildTitleOverlayStage()와 동일한 textfile= 패턴(콜론/따옴표/줄바꿈 이스케이프를
  // 피하려고 파일로 씁니다)을 재사용하되, enable 구간 없이 몽타주 전체에 계속 보이게 둡니다.
  if (hookText && hookText.trim()) {
    const hookCaptionFile = `${montageVideoPath}.hook-caption.txt`;
    fs.writeFileSync(hookCaptionFile, wrapText(hookText.trim(), TITLE_CARD_MAX_CHARS_PER_LINE));
    const hookCaptionedPath = path.join(workDir, 'hook-video-captioned.mp4');
    await run('ffmpeg', [
      '-y',
      '-i', montageVideoPath,
      '-vf', `drawtext=fontfile=${escapeDrawtextPath(FONT_BOLD)}:textfile=${escapeDrawtextPath(hookCaptionFile)}:fontsize=52:fontcolor=white:line_spacing=12:x=(w-text_w)/2:y=h-text_h-140:box=1:boxcolor=black@0.45:boxborderw=28`,
      hookCaptionedPath,
    ]);
    fs.rmSync(hookCaptionFile, { force: true });
    fs.rmSync(montageVideoPath, { force: true });
    fs.renameSync(hookCaptionedPath, montageVideoPath);
    console.log('[video-builder]   훅 자막 번인 완료');
  }

  const drumHitPath = path.join(workDir, 'hook-drum.wav');
  await buildDrumHit({ outPath: drumHitPath });
  console.log('[video-builder]   드럼 효과음 합성 완료');

  // 훅 나레이션(입력 0) + 장면 전환마다(t=0, perSlice, 2*perSlice, ...) 같은 드럼 히트를
  // adelay로 밀어 넣은 사본들(입력 1..n)을 한 번에 섞습니다. amix 결과를 몽타주 영상
  // 길이(totalDurationSec)에 정확히 맞춰 자르거나(나레이션+드럼이 그보다 짧으면) 무음으로
  // 채웁니다(apad) — muxSegmentAudio()의 -shortest가 영상을 나레이션 길이로 잘라버리는
  // 일이 없도록, 오디오 트랙 길이를 영상 길이와 미리 맞춰두는 것입니다.
  const inputArgs = ['-i', hookAudioPath];
  for (let i = 0; i < n; i++) inputArgs.push('-i', drumHitPath);
  const delayFilters = [];
  for (let i = 0; i < n; i++) {
    const delayMs = Math.round(i * perSlice * 1000);
    delayFilters.push(`[${i + 1}:a]adelay=${delayMs}|${delayMs}[drum${i}]`);
  }
  const mixInputs = '[0:a]' + Array.from({ length: n }, (_, i) => `[drum${i}]`).join('');
  const audioFilterComplex = [
    ...delayFilters,
    // amix를 기본값(normalize=1)으로 두면 입력 개수(나레이션 1개 + 드럼 n개)만큼 전체
    // 볼륨을 자동으로 나눠버려서, 본문 세그먼트 나레이션(muxSegmentAudio는 믹싱 없이
    // 그대로 사용)보다 훅 나레이션이 눈에 띄게 작게 들렸습니다. normalize=0으로 이를
    // 끄고, 그 대신 드럼 히트와 나레이션 피크가 겹치는 순간 소리가 깨지지 않도록
    // alimiter로 윗부분만 눌러줍니다(buildDrumHit() 내부에서 쓰는 것과 같은 패턴).
    `${mixInputs}amix=inputs=${n + 1}:duration=longest:dropout_transition=0:normalize=0[mixedraw]`,
    `[mixedraw]alimiter=limit=0.95[mixed]`,
    `[mixed]apad,atrim=0:${totalDurationSec.toFixed(3)}[out]`,
  ].join(';');

  const mixedAudioPath = path.join(workDir, 'hook-audio-mixed.wav');
  await run('ffmpeg', [
    '-y',
    ...inputArgs,
    '-filter_complex', audioFilterComplex,
    '-map', '[out]',
    '-ar', String(AUDIO_SAMPLE_RATE),
    '-ac', String(AUDIO_CHANNELS),
    mixedAudioPath,
  ]);
  fs.rmSync(drumHitPath, { force: true });
  console.log('[video-builder]   훅 오디오 믹싱 완료');

  const clipPath = path.join(workDir, 'hook-final.mp4');
  await muxSegmentAudio({ videoPath: montageVideoPath, audioPath: mixedAudioPath, outPath: clipPath });
  fs.rmSync(montageVideoPath, { force: true });
  fs.rmSync(mixedAudioPath, { force: true });
  console.log('[video-builder]   훅 몽타주 완성');

  return { clipPath, totalDurationSec };
}

export async function muxSegmentAudio({ videoPath, audioPath, outPath }) {
  await run('ffmpeg', [
    '-y',
    '-i', videoPath,
    '-i', audioPath,
    '-c:v', 'libx264',
    '-c:a', 'aac',
    '-ar', String(AUDIO_SAMPLE_RATE),
    '-ac', String(AUDIO_CHANNELS),
    '-b:a', '128k',
    '-shortest',
    outPath,
  ]);
  return outPath;
}

export async function concatClips(clipPaths, outPath) {
  const listPath = `${outPath}.list.txt`;
  const listContent = clipPaths.map((p) => `file '${path.resolve(p)}'`).join('\n');
  fs.writeFileSync(listPath, listContent);

  await run('ffmpeg', [
    '-y',
    '-f', 'concat',
    '-safe', '0',
    '-i', listPath,
    '-c:v', 'libx264',
    '-c:a', 'aac',
    '-pix_fmt', 'yuv420p',
    outPath,
  ]);

  fs.rmSync(listPath, { force: true });
  return outPath;
}

// 로열티프리 배경음악(BGM) 파일을 넣어두는 폴더입니다(프로젝트 루트 기준 assets/bgm/).
// 여기에 mp3/wav/m4a 등 파일을 몇 개 넣어두면, assembleVideo()가 영상을 만들 때마다 그중
// 하나를 무작위로 골라 아주 작은 볼륨으로 전체 영상에 깔아줍니다. 폴더가 없거나 비어
// 있으면 BGM 없이 예전처럼 나레이션만 있는 영상을 만듭니다 — 이 기능이 없던 때와 완전히
// 동일하게 안전하게 동작합니다.
const BGM_DIR = path.resolve(import.meta.dirname, '..', '..', 'assets', 'bgm');
const BGM_VOLUME = 0.06; // "아주 작은 소리" — 나레이션을 방해하지 않을 정도로 낮게. 필요하면 조절하세요.
const BGM_EXTENSIONS = /\.(mp3|wav|m4a|ogg|aac)$/i;

function pickRandomBgmFile() {
  if (!fs.existsSync(BGM_DIR)) return null;
  const files = fs.readdirSync(BGM_DIR).filter((f) => BGM_EXTENSIONS.test(f));
  if (files.length === 0) return null;
  return path.join(BGM_DIR, files[Math.floor(Math.random() * files.length)]);
}

/**
 * 완성된 영상(videoPath, 이미 나레이션 오디오가 합쳐진 상태)에 배경음악을 아주 작은
 * 볼륨으로 깔아서 outPath에 씁니다. BGM_DIR에 쓸 수 있는 파일이 없으면 아무것도 하지
 * 않고 false를 반환합니다 — 호출자가 원본(videoPath)을 그대로 쓰면 됩니다.
 *
 * `-stream_loop -1`로 BGM 파일을 영상보다 짧아도 끝까지 반복시키고, amix의
 * duration=first가 믹스 결과를 정확히 영상(나레이션) 길이에 맞춰 자릅니다 — 영상 길이를
 * 따로 ffprobe로 재서 맞출 필요가 없습니다. normalize=0을 반드시 줘야 하는데, 안 그러면
 * amix가 입력 개수(2개)만큼 전체 볼륨을 자동으로 나눠버려 나레이션 볼륨까지 작아집니다.
 * aformat으로 BGM 파일의 샘플레이트/채널이 무엇이든 나레이션과 같은 포맷으로 맞춥니다.
 */
async function addBackgroundMusic({ videoPath, outPath }) {
  const bgmPath = pickRandomBgmFile();
  if (!bgmPath) {
    console.warn(`[video-builder] BGM 파일이 없어(${BGM_DIR}) 배경음악 없이 진행합니다.`);
    return false;
  }
  console.log(`[video-builder] 배경음악 적용 중: ${path.basename(bgmPath)}`);
  await run('ffmpeg', [
    '-y',
    '-i', videoPath,
    '-stream_loop', '-1',
    '-i', bgmPath,
    '-filter_complex',
    `[1:a]volume=${BGM_VOLUME},aformat=sample_rates=${AUDIO_SAMPLE_RATE}:channel_layouts=stereo[bgm];[0:a][bgm]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]`,
    '-map', '0:v',
    '-map', '[aout]',
    '-c:v', 'copy',
    '-c:a', 'aac',
    '-ar', String(AUDIO_SAMPLE_RATE),
    '-ac', String(AUDIO_CHANNELS),
    '-shortest',
    outPath,
  ]);
  return true;
}

/**
 * 전체 파이프라인: (있으면) 훅 몽타주 -> 인트로/아웃트로 -> 세그먼트별 클립 생성 -> 오디오
 * 합성 -> 이어붙이기 -> SRT 자막 파일 생성 -> 썸네일 이미지 생성. segments 각 항목은
 * { narration, bbox, audioPath, durationSec }를 가지고 있어야 합니다.
 *
 * @param {{ text: string, audioPath: string, durationSec: number }} [hook] - 영상 맨 앞에 붙일
 *   "숨은 이야기 훅" 몽타주(buildHookMontageClip() 참고)의 나레이션 텍스트/오디오. 주어지고
 *   segments 안에 실제 확대 디테일(bbox가 전체 화면이 아닌 세그먼트)이 하나 이상 있으면
 *   그 디테일들을 훑는 10초 안팎의 미리보기를 맨 앞에 추가합니다. 생략하거나 확대 디테일이
 *   하나도 없으면(이론상 최소 2개가 보장되지만 방어적으로) 훅 없이 기존과 동일하게 동작합니다.
 * @returns {{ finalPath: string, srtPath: string, thumbnailPath: string }} finalPath는 자막이
 *   굽지 않은(burned-in caption 없는) 영상이고, srtPath는 YouTube 자막(CC) 트랙으로 별도
 *   업로드할 SRT 파일, thumbnailPath는 그림 전체가 잘리지 않고 다 보이는 썸네일 이미지입니다.
 */
export async function assembleVideo({ imagePath, segments, painting, workDir, hook }) {
  fs.mkdirSync(workDir, { recursive: true });
  const { width: imgWidth, height: imgHeight } = await getImageDimensions(imagePath);

  const clipPaths = [];

  // 훅 몽타주는 "사람이 실제로 확대하기로 고른 부분"만 대상으로 하므로, IDENTIFY/CONTEXT/
  // CLOSE처럼 전체 화면을 보여주는 세그먼트는 isNearFullImageBbox()로 걸러냅니다.
  let hookResult = null;
  if (hook) {
    // 위치/크기가 비슷한 reveal 세그먼트는 mergeSimilarRevealSegments()로 한 장면만
    // 남깁니다 - 같은 곳을 초반 10초 안에 두세 번 연속으로 비추지 않도록 하기 위함이며,
    // 본문 세그먼트(segments)는 그대로 두므로 나레이션에서는 각 디테일이 전부 따로
    // 설명됩니다.
    const revealSegments = mergeSimilarRevealSegments(segments.filter((seg) => !isNearFullImageBbox(seg.bbox)));
    if (revealSegments.length > 0) {
      hookResult = await buildHookMontageClip({
        imagePath,
        imgWidth,
        imgHeight,
        revealSegments,
        hookAudioPath: hook.audioPath,
        hookDurationSec: hook.durationSec,
        hookText: hook.text,
        workDir,
      });
      clipPaths.push(hookResult.clipPath);
    } else {
      console.warn('[video-builder] 확대 디테일 세그먼트가 없어 훅 몽타주를 건너뜁니다.');
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const rawVideo = path.join(workDir, `seg-${i}-video.mp4`);
    const finalSeg = path.join(workDir, `seg-${i}-final.mp4`);
    console.log(`[video-builder] 세그먼트 ${i + 1}/${segments.length} 영상 조립 중... ("${seg.focus || seg.narration.slice(0, 20)}")`);

    // segment[0]("그림 전체 소개")은 예전에 이 자리에서 별도의 무음 타이틀 카드
    // (INTRO_DURATION_SEC = 2.5초, 나레이션 없음)로 먼저 보여준 뒤에야 이어졌는데, 그 동안
    // 소리가 전혀 나지 않아 도입부가 늘어진다는 피드백을 받았습니다. 이제 그 무음 카드를
    // 없애고, segment[0] 클립 위에 같은 제목/배지 텍스트를 짧게(titleOverlay.displaySec)
    // 겹쳐서 보여줍니다 — 나레이션은 (훅이 있다면 훅 나레이션이 끝나자마자, 없다면 영상
    // 맨 처음부터) 끊김 없이 바로 흐릅니다.
    const titleOverlay = i === 0
      ? {
          lines: [painting.title, `${painting.artistDisplayName}${painting.objectDate ? ' · ' + painting.objectDate : ''}`],
          badgeText: 'HIDDEN MEANING',
          displaySec: Math.min(INTRO_DURATION_SEC, seg.durationSec),
        }
      : undefined;

    await buildSegmentClip({
      imagePath,
      imgWidth,
      imgHeight,
      bbox: seg.bbox,
      bboxTo: seg.bboxTo,
      cuts: seg.cuts,
      narration: seg.narration,
      durationSec: seg.durationSec,
      outPath: rawVideo,
      titleOverlay,
    });
    await muxSegmentAudio({ videoPath: rawVideo, audioPath: seg.audioPath, outPath: finalSeg });
    fs.rmSync(rawVideo, { force: true });
    clipPaths.push(finalSeg);
    console.log(`[video-builder] 세그먼트 ${i + 1}/${segments.length} 완료`);
  }

  console.log('[video-builder] 아웃트로 카드 만드는 중...');
  const outroPath = path.join(workDir, 'outro.mp4');
  await buildTitleCard({
    imagePath,
    lines: ['Look closer next time.', 'Follow for more hidden details\nin famous paintings.'],
    durationSec: 3,
    outPath: outroPath,
  });
  clipPaths.push(outroPath);
  console.log('[video-builder] 아웃트로 카드 완료');

  console.log(`[video-builder] 전체 클립 ${clipPaths.length}개 이어붙이는 중...`);
  const finalPath = path.join(workDir, 'final.mp4');
  await concatClips(clipPaths, finalPath);
  console.log('[video-builder] 전체 영상 조립 완료');

  // 배경음악(BGM)을 아주 작은 볼륨으로 깔아줍니다. assets/bgm/에 쓸 수 있는 파일이 없으면
  // (아직 안 넣어뒀거나 폴더가 없으면) 조용히 건너뛰고 예전처럼 나레이션만 있는 영상
  // 그대로 둡니다 — 이 기능이 없던 때와 완전히 동일하게 안전하게 동작합니다.
  const bgmMixedPath = path.join(workDir, 'final-with-bgm.mp4');
  const bgmApplied = await addBackgroundMusic({ videoPath: finalPath, outPath: bgmMixedPath });
  if (bgmApplied) {
    fs.rmSync(finalPath, { force: true });
    fs.renameSync(bgmMixedPath, finalPath);
    console.log('[video-builder] 배경음악 적용 완료');
  }

  // 훅 몽타주가 있으면, 그 나레이션도 CC 자막에 포함시키고(시각 몽타주 자체보다 먼저
  // 끝나는 게 보통이므로 hook.durationSec까지만) 이후 세그먼트들의 시작 시각을 훅 몽타주
  // 길이(totalDurationSec)만큼만 밀어냅니다. 예전에는 여기에 INTRO_DURATION_SEC(무음
  // 타이틀 카드 길이)도 더했지만, 그 카드를 없앴으므로(segment[0]가 훅 직후 바로 이어짐)
  // 더 이상 더하지 않습니다.
  const srtPath = path.join(workDir, 'captions.srt');
  if (hookResult) {
    const hookBlock = buildSrtBlock(1, 0, hook.durationSec, hook.text);
    const restOffset = hookResult.totalDurationSec;
    let t = restOffset;
    const restBlocks = segments.map((seg, i) => {
      const start = t;
      const end = t + seg.durationSec;
      t = end;
      return buildSrtBlock(i + 2, start, end, seg.narration);
    });
    fs.writeFileSync(srtPath, [hookBlock, ...restBlocks].join('\n'));
  } else {
    // segment[0]가 영상 맨 처음(0초)부터 바로 시작하므로 더 이상 INTRO_DURATION_SEC
    // 오프셋 없이 자막을 만듭니다.
    fs.writeFileSync(srtPath, buildSrt(segments, 0));
  }

  const thumbnailPath = path.join(workDir, 'thumbnail.jpg');
  await buildThumbnail({ imagePath, topBadgeText: 'HIDDEN MEANING', outPath: thumbnailPath });
  console.log('[video-builder] 썸네일 완료');

  return { finalPath, srtPath, thumbnailPath };
}

/**
 * "두 편으로 나누기"로 만든 1부/2부 쇼츠 대본을 하나로 합친 뒤, 가로(16:9) 일반
 * 동영상 하나로 조립합니다 (scripts/build-split-regular-video.mjs가 호출). assembleVideo()
 * 와 거의 같은 구조지만, 쇼츠 전용 "훅 몽타주"는 넣지 않고, WIDTH/HEIGHT를 이 함수가
 * 끝날 때까지만 LANDSCAPE_WIDTH/LANDSCAPE_HEIGHT로 바꿔둡니다 — buildSegmentClip/
 * buildPannedSegmentClip/buildSceneCutSegmentClip/buildTitleCard/buildThumbnail이 모두
 * 이 모듈 레벨 WIDTH/HEIGHT를 그대로 참조하므로, 따로 손대지 않고도 가로 화면으로
 * 렌더링됩니다. 이 모듈은 한 번에 하나의 영상만 조립하므로(병렬 실행 없음) 안전합니다.
 *
 * segments의 각 항목은 bbox가 이미 가로용으로 검증/보정되어 있고, audioPath/durationSec도
 * 이미 채워져 있다고 가정합니다(호출자가 TTS를 먼저 생성해둡니다).
 *
 * @returns {{ finalPath: string, srtPath: string, thumbnailPath: string }}
 */
export async function assembleRegularVideo({ imagePath, segments, painting, workDir }) {
  const savedWidth = WIDTH;
  const savedHeight = HEIGHT;
  WIDTH = LANDSCAPE_WIDTH;
  HEIGHT = LANDSCAPE_HEIGHT;

  try {
    fs.mkdirSync(workDir, { recursive: true });
    const { width: imgWidth, height: imgHeight } = await getImageDimensions(imagePath);

    const clipPaths = [];

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const rawVideo = path.join(workDir, `seg-${i}-video.mp4`);
      const finalSeg = path.join(workDir, `seg-${i}-final.mp4`);
      console.log(`[video-builder] (일반 동영상) 세그먼트 ${i + 1}/${segments.length} 영상 조립 중... ("${seg.focus || seg.narration.slice(0, 20)}")`);

      const titleOverlay = i === 0
        ? {
            lines: [painting.title, `${painting.artistDisplayName}${painting.objectDate ? ' · ' + painting.objectDate : ''}`],
            badgeText: 'HIDDEN MEANING',
            displaySec: Math.min(INTRO_DURATION_SEC, seg.durationSec),
          }
        : undefined;

      await buildSegmentClip({
        imagePath,
        imgWidth,
        imgHeight,
        bbox: seg.bbox,
        bboxTo: seg.bboxTo,
        cuts: seg.cuts,
        narration: seg.narration,
        durationSec: seg.durationSec,
        outPath: rawVideo,
        titleOverlay,
      });
      await muxSegmentAudio({ videoPath: rawVideo, audioPath: seg.audioPath, outPath: finalSeg });
      fs.rmSync(rawVideo, { force: true });
      clipPaths.push(finalSeg);
      console.log(`[video-builder] (일반 동영상) 세그먼트 ${i + 1}/${segments.length} 완료`);
    }

    console.log('[video-builder] (일반 동영상) 아웃트로 카드 만드는 중...');
    const outroPath = path.join(workDir, 'outro.mp4');
    await buildTitleCard({
      imagePath,
      lines: ['Look closer next time.', 'Follow for more hidden details\nin famous paintings.'],
      durationSec: 3,
      outPath: outroPath,
    });
    clipPaths.push(outroPath);
    console.log('[video-builder] (일반 동영상) 아웃트로 카드 완료');

    console.log(`[video-builder] (일반 동영상) 전체 클립 ${clipPaths.length}개 이어붙이는 중...`);
    const finalPath = path.join(workDir, 'final.mp4');
    await concatClips(clipPaths, finalPath);
    console.log('[video-builder] (일반 동영상) 전체 영상 조립 완료');

    const bgmMixedPath = path.join(workDir, 'final-with-bgm.mp4');
    const bgmApplied = await addBackgroundMusic({ videoPath: finalPath, outPath: bgmMixedPath });
    if (bgmApplied) {
      fs.rmSync(finalPath, { force: true });
      fs.renameSync(bgmMixedPath, finalPath);
      console.log('[video-builder] (일반 동영상) 배경음악 적용 완료');
    }

    const srtPath = path.join(workDir, 'captions.srt');
    fs.writeFileSync(srtPath, buildSrt(segments, 0));

    const thumbnailPath = path.join(workDir, 'thumbnail.jpg');
    await buildThumbnail({ imagePath, topBadgeText: 'HIDDEN MEANING', outPath: thumbnailPath });
    console.log('[video-builder] (일반 동영상) 썸네일 완료');

    return { finalPath, srtPath, thumbnailPath };
  } finally {
    WIDTH = savedWidth;
    HEIGHT = savedHeight;
  }
}


/**
 * "제작 과정 상상 재현" 영상 전용 조립 함수. 기존 assembleVideo()와 달리 세그먼트마다
 * 서로 다른 이미지(실제 사진 또는 AI가 생성한 스케치/밑칠/마무리 직전 단계 이미지)를 쓸 수
 * 있습니다. segments 각 항목은 { narration, audioPath, durationSec, imagePaths, bbox }를
 * 가지고 있어야 합니다:
 * - imagePaths: 이 세그먼트에서 보여줄 이미지 경로 배열. 실사진 세그먼트(identify/reference/
 *   finish)는 보통 1장(원본 사진)이라 buildSegmentClip()으로 bbox Ken Burns 줌을 적용합니다.
 *   생성 이미지 세그먼트(sketch/underpainting/refine)는 여러 장(진행 컷)이라
 *   buildTimelapseSegmentClip()으로 타임랩스를 적용합니다 — sketch는 'progressive'
 *   (점진적 확장), underpainting/refine은 'wipe'(짧은 와이퍼) 스타일입니다.
 * - bbox: imagePaths가 1장일 때만 의미가 있고, 없으면 전체 화면(x:0,y:0,w:1,h:1)으로 간주합니다.
 *
 * 인트로 카드에는 "AI-Imagined Creation Process"라는 문구를 항상 고정으로 넣어서, 이 영상이
 * 실제 제작 기록이 아니라 AI가 상상으로 재구성한 것임을 시청자가 나레이션을 듣기도 전에
 * 화면에서부터 알 수 있게 합니다 (대본 나레이션에만 의존하지 않는 코드 레벨 안전장치).
 *
 * 인트로 카드와 썸네일 맨 위에는 항상 "HOW IT WAS PAINTED" 배지를 고정으로 얹습니다 —
 * assembleVideo()가 만드는 "숨은 의미" 쇼츠와 채널에서 한눈에 구분되도록 하기 위해서입니다.
 *
 * @returns {{ finalPath: string, srtPath: string, thumbnailPath: string }}
 */
export async function assembleProcessVideo({ finishedImagePath, segments, painting, workDir }) {
  fs.mkdirSync(workDir, { recursive: true });

  const clipPaths = [];

  const introPath = path.join(workDir, 'intro.mp4');
  await buildTitleCard({
    imagePath: finishedImagePath,
    lines: [
      painting.title,
      `${painting.artistDisplayName}${painting.objectDate ? ' · ' + painting.objectDate : ''}`,
      'AI-Imagined Creation Process',
    ],
    durationSec: INTRO_DURATION_SEC,
    outPath: introPath,
    topBadgeText: 'HOW IT WAS PAINTED',
  });
  clipPaths.push(introPath);

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const rawVideo = path.join(workDir, `seg-${i}-video.mp4`);
    const finalSeg = path.join(workDir, `seg-${i}-final.mp4`);

    if (seg.imagePaths.length > 1) {
      // sketch 단계는 점진적으로 확장되며 그려지는 'progressive' 스타일, underpainting/
      // refine("색칠") 단계는 또렷하게 끊어지는 'wipe' 스타일을 씁니다.
      await buildTimelapseSegmentClip({
        imagePaths: seg.imagePaths,
        durationSec: seg.durationSec,
        outPath: rawVideo,
        style: seg.stage === 'sketch' ? 'progressive' : 'wipe',
      });
    } else {
      const bbox = seg.bbox || { x: 0, y: 0, w: 1, h: 1 };
      const { width: imgWidth, height: imgHeight } = await getImageDimensions(seg.imagePaths[0]);
      await buildSegmentClip({
        imagePath: seg.imagePaths[0],
        imgWidth,
        imgHeight,
        bbox,
        bboxTo: seg.bboxTo,
        durationSec: seg.durationSec,
        outPath: rawVideo,
      });
    }
    await muxSegmentAudio({ videoPath: rawVideo, audioPath: seg.audioPath, outPath: finalSeg });
    fs.rmSync(rawVideo, { force: true });
    clipPaths.push(finalSeg);
  }

  const outroPath = path.join(workDir, 'outro.mp4');
  await buildTitleCard({
    imagePath: finishedImagePath,
    lines: ['A speculative recreation,', 'imagined from the finished piece.'],
    durationSec: 3,
    outPath: outroPath,
  });
  clipPaths.push(outroPath);

  const finalPath = path.join(workDir, 'final.mp4');
  await concatClips(clipPaths, finalPath);

  const srtPath = path.join(workDir, 'captions.srt');
  fs.writeFileSync(srtPath, buildSrt(segments, INTRO_DURATION_SEC));

  // 썸네일 왼쪽 절반에 쓸 "스케치" 이미지: sketch 단계의 마지막(가장 완성도 높은) 진행
  // 컷을 씁니다 — 첫 번째 컷은 너무 러프해서 작게 보이는 썸네일에서는 무엇인지 잘 안
  // 보일 수 있기 때문입니다. sketch 단계를 못 찾거나 이미지가 없으면(스키마상 항상 있어야
  // 하지만 방어적으로) 2분할 없이 기존 letterbox 썸네일로 자동 대체됩니다.
  const sketchSegment = segments.find((seg) => seg.stage === 'sketch');
  const sketchImagePath = sketchSegment?.imagePaths?.length
    ? sketchSegment.imagePaths[sketchSegment.imagePaths.length - 1]
    : null;

  const thumbnailPath = path.join(workDir, 'thumbnail.jpg');
  await buildThumbnail({
    imagePath: finishedImagePath,
    splitImagePath: sketchImagePath,
    topBadgeText: 'HOW IT WAS PAINTED',
    outPath: thumbnailPath,
  });

  return { finalPath, srtPath, thumbnailPath };
}

// 티저 쇼츠 전용 인트로/아웃트로 카드 길이(초). 긴 영상의 INTRO_DURATION_SEC(2.5초)과 굳이
// 다르게 둘 이유는 없어서 인트로는 그대로 재사용하지만, 아웃트로는 "긴 영상 제목을 화면에서
// 읽고 기억할 시간"이 더 필요하므로 조금 더 길게(4초) 잡습니다.
const LONGFORM_TEASER_OUTRO_DURATION_SEC = 4;

/**
 * 그림 하나에 대해 만든 "긴 영상 대본"(scripts/lib/longform-script.mjs의
 * generateLongformScript, 10개 세그먼트) 하나로부터 세 개의 완성된 영상을 조립합니다:
 *   1. full — 긴 영상(10개 세그먼트 전부, 3분 이상)
 *   2. processTeaser — "그리는 방법" 쇼츠(sketch/underpainting/refine 3개 세그먼트만)
 *   3. meaningTeaser — "숨은 의미" 쇼츠(reveal 4개 세그먼트만)
 *
 * 핵심 설계: 세그먼트별 영상 클립(줌/타임랩스 + 나레이션 오디오 합성)은 딱 한 번씩만
 * 만들고, 그 결과물을 세 조립 결과가 나눠서 재사용합니다 — 같은 그림을 대상으로 ffmpeg
 * 렌더링을 세 번씩 중복해서 돌릴 필요가 없습니다.
 *
 * 유튜브 쇼츠는 설명란/댓글에 클릭 가능한 링크를 넣을 수 없고 Data API로는 최종 화면(end
 * screen)/카드도 지원하지 않으므로, 두 티저 모두 아웃트로 카드에 긴 영상의 정확한 제목을
 * 화면 텍스트로 못박아 둡니다(titles.full) — 쇼츠를 우연히 본 사람이 그 제목으로 채널을
 * 검색해서 긴 영상을 찾아볼 수 있게 하기 위해서입니다. 이게 이 함수가 존재하는 핵심 이유이며,
 * 호출자(generate-longform-video.mjs)는 titles.full에 실제로 유튜브에 업로드될 최종 제목
 * (고지 문구 등을 이미 다 붙인 상태)을 그대로 넘겨야 화면 문구와 실제 검색 결과가 어긋나지
 * 않습니다.
 *
 * @param {object} params
 * @param {string} params.finishedImagePath - 완성작 원본 사진 경로 (실사진 세그먼트와
 *   인트로/아웃트로/썸네일 배경으로 씀).
 * @param {Array} params.segments - 정확히 10개, longform-script.mjs가 만든 순서(identify,
 *   reference, sketch, underpainting, refine, reveal x4, finish)를 그대로 유지해야 합니다.
 *   각 항목은 { narration, audioPath, durationSec, imagePaths, bbox? }를 가지고 있어야
 *   합니다 — imagePaths는 실사진 세그먼트면 [finishedImagePath] 1장, 생성 이미지
 *   세그먼트(sketch/underpainting/refine)면 진행 컷 여러 장(steps 개수만큼)이어야 하고,
 *   bbox는 imagePaths가 1장일 때만 의미가 있습니다(process-video.mjs의 관례와 동일).
 * @param {object} params.painting - Met API의 object 응답(title, artistDisplayName, objectDate).
 * @param {{ full: string, processTeaser: string, meaningTeaser: string }} params.titles -
 *   화면 카드/썸네일에 쓸 최종 제목 문자열 3종. full은 두 티저의 아웃트로 CTA에도 그대로
 *   노출되므로, 실제 유튜브 업로드 제목과 완전히 같은 문자열이어야 합니다.
 * @param {string} params.workDir
 * @returns {Promise<{
 *   full: { finalPath: string, srtPath: string, thumbnailPath: string },
 *   processTeaser: { finalPath: string, srtPath: string, thumbnailPath: string },
 *   meaningTeaser: { finalPath: string, srtPath: string, thumbnailPath: string },
 * }>}
 */
export async function assembleLongformBundle({ finishedImagePath, segments, painting, titles, workDir }) {
  if (!Array.isArray(segments) || segments.length !== 10) {
    throw new Error(`assembleLongformBundle은 정확히 10개의 segments가 필요한데 ${segments?.length}개를 받았습니다.`);
  }

  fs.mkdirSync(workDir, { recursive: true });
  const segmentsDir = path.join(workDir, 'segments');
  fs.mkdirSync(segmentsDir, { recursive: true });

  const artistLine = `${painting.artistDisplayName}${painting.objectDate ? ' · ' + painting.objectDate : ''}`;

  // 1) 세그먼트별 클립(줌/타임랩스 + 나레이션 오디오)을 딱 한 번씩 만들어 둡니다. 이후
  // full/processTeaser/meaningTeaser 세 조립 모두 여기서 만든 파일들을 인덱스로 골라
  // 재사용하기만 합니다.
  const segClipPaths = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const rawVideo = path.join(segmentsDir, `seg-${i}-video.mp4`);
    const finalSeg = path.join(segmentsDir, `seg-${i}-final.mp4`);

    if (seg.imagePaths.length > 1) {
      // sketch 단계는 점진적으로 확장되며 그려지는 'progressive' 스타일, underpainting/
      // refine("색칠") 단계는 또렷하게 끊어지는 'wipe' 스타일을 씁니다(process-recreation
      // 파이프라인과 동일한 규칙).
      await buildTimelapseSegmentClip({
        imagePaths: seg.imagePaths,
        durationSec: seg.durationSec,
        outPath: rawVideo,
        style: seg.stage === 'sketch' ? 'progressive' : 'wipe',
      });
    } else {
      const bbox = seg.bbox || { x: 0, y: 0, w: 1, h: 1 };
      const { width: imgWidth, height: imgHeight } = await getImageDimensions(seg.imagePaths[0]);
      await buildSegmentClip({
        imagePath: seg.imagePaths[0],
        imgWidth,
        imgHeight,
        bbox,
        bboxTo: seg.bboxTo,
        durationSec: seg.durationSec,
        outPath: rawVideo,
      });
    }
    await muxSegmentAudio({ videoPath: rawVideo, audioPath: seg.audioPath, outPath: finalSeg });
    fs.rmSync(rawVideo, { force: true });
    segClipPaths.push(finalSeg);
  }

  // 2) 세 결과물을 각각 조립하는 공용 헬퍼. introLines/outroLines가 없으면(티저 아웃트로처럼
  // 문구만 다른 경우) 호출부에서 매번 다르게 넘깁니다.
  async function buildOutput({ name, introLines, introDurationSec, segmentIndices, outroLines, outroDurationSec, thumbnailTitle, thumbnailBadge }) {
    const outDir = path.join(workDir, name);
    fs.mkdirSync(outDir, { recursive: true });

    const introPath = path.join(outDir, 'intro.mp4');
    await buildTitleCard({ imagePath: finishedImagePath, lines: introLines, durationSec: introDurationSec, outPath: introPath });

    const outroPath = path.join(outDir, 'outro.mp4');
    await buildTitleCard({ imagePath: finishedImagePath, lines: outroLines, durationSec: outroDurationSec, outPath: outroPath });

    const clipPaths = [introPath, ...segmentIndices.map((i) => segClipPaths[i]), outroPath];
    const finalPath = path.join(outDir, 'final.mp4');
    await concatClips(clipPaths, finalPath);

    const subsetSegments = segmentIndices.map((i) => segments[i]);
    const srtPath = path.join(outDir, 'captions.srt');
    fs.writeFileSync(srtPath, buildSrt(subsetSegments, introDurationSec));

    const thumbnailPath = path.join(outDir, 'thumbnail.jpg');
    await buildThumbnail({ imagePath: finishedImagePath, title: thumbnailTitle, badgeText: thumbnailBadge, outPath: thumbnailPath });

    return { finalPath, srtPath, thumbnailPath };
  }

  // 3) full — 10개 세그먼트 전부. 인트로에 "AI가 상상한 제작 과정을 포함합니다" 고지를
  // 넣어서, 재생 시작부터 이 영상 일부가 추정 재구성임을 화면에서부터 알 수 있게 합니다.
  const full = await buildOutput({
    name: 'full',
    introLines: [painting.title, artistLine, 'Includes an AI-imagined creation process'],
    introDurationSec: INTRO_DURATION_SEC,
    segmentIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    outroLines: ['Follow for more hidden stories', 'behind famous paintings.'],
    outroDurationSec: 3,
    thumbnailTitle: titles.full,
    thumbnailBadge: 'FULL STORY',
  });

  // 4) processTeaser — sketch(2)/underpainting(3)/refine(4) 세그먼트만. 아웃트로에 긴 영상의
  // 정확한 제목을 화면 텍스트로 고정 노출합니다(클릭 가능한 링크를 쇼츠에 넣을 수 없으므로).
  const processTeaser = await buildOutput({
    name: 'process-teaser',
    introLines: [painting.title, 'How was this painted?', 'AI-Imagined Creation Process'],
    introDurationSec: INTRO_DURATION_SEC,
    segmentIndices: [2, 3, 4],
    outroLines: ['Full story on this channel:', `"${titles.full}"`],
    outroDurationSec: LONGFORM_TEASER_OUTRO_DURATION_SEC,
    thumbnailTitle: titles.processTeaser,
    thumbnailBadge: 'HOW IT WAS PAINTED',
  });

  // 5) meaningTeaser — reveal 4개(5,6,7,8) 세그먼트만. 아웃트로는 processTeaser와 동일한
  // CTA 문구(같은 긴 영상을 가리킴)를 씁니다.
  const meaningTeaser = await buildOutput({
    name: 'meaning-teaser',
    introLines: [painting.title, "What's hidden inside?"],
    introDurationSec: INTRO_DURATION_SEC,
    segmentIndices: [5, 6, 7, 8],
    outroLines: ['Full story on this channel:', `"${titles.full}"`],
    outroDurationSec: LONGFORM_TEASER_OUTRO_DURATION_SEC,
    thumbnailTitle: titles.meaningTeaser,
    thumbnailBadge: 'HIDDEN MEANING',
  });

  return { full, processTeaser, meaningTeaser };
}
