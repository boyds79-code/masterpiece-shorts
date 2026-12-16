import './lib/load-env.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';

import { pickUnusedPainting, downloadImage } from './lib/painting-source.mjs';
import { generateVideoScript, generateHiddenDetailCandidates, evaluatePaintingSuitability } from './lib/anthropic.mjs';
import { generateNarrationAudio } from './lib/gemini-tts.mjs';
import { assembleVideo } from './lib/video-builder.mjs';
import { uploadVideo, uploadCaptions, uploadThumbnail } from './lib/youtube-upload.mjs';
import { loadUsed, saveUsed, appendLog } from './lib/used-log.mjs';

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(import.meta.dirname, '..');

// 영상 맨 앞 "숨은 이야기 훅" 몽타주(video-builder.mjs의 buildHookMontageClip 참고)에서
// 한 번 읽히는 나레이션 문구. 그림마다 다르게 지어내지 않고 몇 가지 고정 문구 중 하나를
// 무작위로 골라 쓰는 이유: (1) 매 영상마다 Claude를 한 번 더 호출할 필요가 없어 비용/실패
// 지점이 늘지 않고, (2) 이 훅은 "이 그림 안에 확대해서 볼 지점들이 있다"는 사실 자체를
// 알리는 범용 멘트라 그림별 맞춤 문구가 굳이 필요하지 않기 때문입니다.
const HOOK_NARRATION_VARIANTS = [
  "This painting is hiding secrets. Let's go find them.",
  "There are hidden details buried in this painting. Let's take a closer look.",
  "Hidden inside this painting are secrets most people miss. Let's dig in.",
];

// Claude에게 보여줄 이미지가 너무 크면(Met 원본은 수천 픽셀) API 제한/비용에 안 좋으니
// 긴 변 기준 1568px로 줄인 사본을 별도로 만듭니다. 영상 제작에는 원본 그대로 씁니다.
async function makeVisionCopy(originalPath, outPath) {
  await execFileAsync('ffmpeg', [
    '-y',
    '-i', originalPath,
    '-vf', "scale='min(1568,iw)':'min(1568,ih)':force_original_aspect_ratio=decrease",
    '-q:v', '3',
    outPath,
  ]);
}

// Wikimedia Commons 등 외부 소스의 원본 이미지가 수천만~수억 픽셀(미술관 초고해상도
// 스캔본)에 달하는 경우가 있습니다 — Met/AIC는 보통 이 정도로 크지 않지만, 혹시 모를
// 경우를 대비해 소스에 관계없이 공통으로 적용합니다. 처음엔 ffmpeg로 줄이려 했지만,
// ffmpeg의 mjpeg 디코더는 아주 큰 이미지(실측: The Birth of Venus 30000x18840, 약
// 5억6500만 픽셀)는 "Picture size ... is invalid"로 아예 열지도 못해 실패했습니다
// (반면 83메가픽셀짜리 Mona Lisa는 열 수 있었지만 프레임별 crop 처리가 5분 넘게 걸려
// FFMPEG_TIMEOUT_MS에 걸렸습니다). sharp(libvips)는 이런 극단적으로 큰 이미지도 문제
// 없이 디코딩하므로, ffmpeg가 원본을 한 번이라도 건드리기 전에 메모리에서 먼저 줄여
// 디스크에 씁니다. 최종 출력이 1080x1920이므로 긴 변 4000px이면 확대(bbox) 구간도
// 충분히 선명하게 나오면서 ffmpeg의 crop 연산량도 크게 줄어듭니다. 이미 더 작은
// 이미지는 그대로 둡니다(withoutEnlargement).
const MAX_IMAGE_DIMENSION = 4000;

async function capImageBuffer(buffer) {
  // limitInputPixels: false — sharp 기본값(약 2억6800만 픽셀)보다 큰, 정상적인
  // 퍼블릭 도메인 초고해상도 스캔본을 악성 "디콤프레션 폭탄"으로 오인해 거부하지
  // 않도록 끕니다.
  return sharp(buffer, { limitInputPixels: false })
    .resize(MAX_IMAGE_DIMENSION, MAX_IMAGE_DIMENSION, { fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 92 })
    .toBuffer();
}

// 후보 그림 하나가 (a) Claude vision이 민감한 소재(누드가 포함된 종교화/신화화 등)로 보고
// segments를 비운 채 반환하거나, (b) 사전 적합성 심사에서 "다인물/서사/상징이 부족해 파고들
// 디테일이 거의 없다"고 판정되는 경우가 있습니다 — 두 경우 모두 전체 실행을 실패시키는 대신
// 그 그림만 "skipped"로 기록해서 다음에 다시 뽑히지 않게 하고 다른 그림으로 넘어갑니다.
// 적합성 심사로 거절되는 그림이 늘어난 만큼 시도 횟수를 4 -> 6으로 늘립니다.
const MAX_PAINTING_ATTEMPTS = 6;

// 이미지 다운로드/리사이즈 실패(네트워크 순단, 메모리 부족 등으로 추정되는 "terminated"
// 같은 에러)는 소재 부적합과 달리 "진짜로 이 그림을 쓸 수 없다"는 판단이 아니라, 그날의
// 일시적인 자원/네트워크 상태 때문일 수 있습니다. 그래서 소재 부적합(영구 제외)과 분리해서
// transient: true로 기록하고, 아래 횟수만큼은 이후 실행에서 다시 뽑힐 기회를 줍니다. 이
// 횟수를 다 채우고도 계속 실패하면(=진짜로 처리 불가능한 파일일 가능성이 높음) 그때
// 비로소 영구 제외로 전환합니다.
const MAX_TRANSIENT_RETRIES = 3;

function isRetryableTransient(entry) {
  return entry.transient === true && (entry.transientFailCount || 0) < MAX_TRANSIENT_RETRIES;
}

/**
 * 아직 안 쓴 그림을 하나 고르고, 소재가 단조롭거나 민감해서 거절되는 그림은 건너뛰면서
 * produceDeliverable()에게 최종 결과물을 맡기는 공통 재시도 루프입니다.
 * selectPaintingAndScript()(자동 실행 — Claude가 디테일까지 전부 자유롭게 고름)와
 * selectPaintingAndCandidates()(리뷰 화면 — 사람이 고를 후보만 먼저 뽑음)가 그림 선정/
 * 적합성 심사 부분을 중복 없이 공유하기 위해 뽑아냈습니다.
 *
 * produceDeliverable({ candidate, imagePath, visionPath })가 CONTENT_REFUSAL 코드의
 * 에러를 던지면(민감한 소재로 추정) 이 그림만 건너뛰고 다음 후보로 재시도하고, 그 외
 * 에러는(과금/네트워크 등 그림과 무관한 문제) 그대로 위로 던집니다.
 *
 * @returns {Promise<{ painting: object, deliverable: any, imagePath: string, visionPath: string } | null>}
 */
async function pickPaintingAndProduce({ workDir, produceDeliverable }) {
  const usedList = loadUsed();
  // 지난 실행에서 "일시적 이미지 처리 실패"로 건너뛴 그림 중 아직 재시도 횟수가 남은
  // 것은, 이번 실행의 제외 목록에서 빼서 다시 뽑힐 수 있게 합니다(소재 부적합/영구 제외
  // 판정은 그대로 유지됩니다). 이번 실행 중에 뽑혔다가 또 실패하면 바로 아래에서 다시
  // 제외 목록에 추가되므로, 같은 실행 안에서 같은 그림이 반복해서 뽑히지는 않습니다.
  const excludedIds = new Set(
    usedList.filter((u) => !isRetryableTransient(u)).map((u) => u.objectID)
  );
  let painting = null;
  let deliverable = null;
  let imagePath, visionPath;

  for (let attempt = 1; attempt <= MAX_PAINTING_ATTEMPTS; attempt++) {
    console.log(`[generate-video] 아직 쓰지 않은 명화를 고르는 중... Met 우선, 차단 시 AIC로 자동 전환 (시도 ${attempt}/${MAX_PAINTING_ATTEMPTS})`);
    const candidate = await pickUnusedPainting(Array.from(excludedIds));

    if (!candidate) {
      console.log('[generate-video] Met과 대체 소스(AIC) 모두에서 쓸 수 있는 새 작품을 찾지 못했습니다. scripts/lib/met-api.mjs의 REGIONS에 부서를 추가하는 것을 고려하세요.');
      return null;
    }

    console.log(`[generate-video] 선정: "${candidate.title}" — ${candidate.artistDisplayName} (${candidate.objectDate})`);
    excludedIds.add(candidate.objectID); // 이번 실행 중에는 같은 그림을 다시 뽑지 않습니다.

    imagePath = path.join(workDir, 'original.jpg');
    visionPath = path.join(workDir, 'vision.jpg');
    try {
      const imageBuffer = await downloadImage(candidate.primaryImage);
      const cappedBuffer = await capImageBuffer(imageBuffer);
      fs.writeFileSync(imagePath, cappedBuffer);
      await makeVisionCopy(imagePath, visionPath);
    } catch (err) {
      const prevEntry = usedList.find((u) => u.objectID === candidate.objectID && u.transient === true);
      const transientFailCount = (prevEntry?.transientFailCount || 0) + 1;
      const isNowPermanent = transientFailCount >= MAX_TRANSIENT_RETRIES;
      console.warn(
        `[generate-video] "${candidate.title}" 이미지 처리(다운로드/리사이즈) 실패(${transientFailCount}/${MAX_TRANSIENT_RETRIES}회째)` +
          `${isNowPermanent ? ' — 재시도 횟수를 넘겨 이번부터 영구 제외합니다' : ' — 일시 제외로 기록해 다음 실행에서 다시 시도될 수 있게 합니다'}: ${err.message}`
      );
      const entry = {
        objectID: candidate.objectID,
        title: candidate.title,
        artistDisplayName: candidate.artistDisplayName,
        skippedAt: new Date().toISOString(),
        skipped: true,
        ...(isNowPermanent ? {} : { transient: true, transientFailCount }),
        reason: `[이미지 처리 실패${isNowPermanent ? ` · ${transientFailCount}회 반복으로 영구 제외` : ''}] ${err.message}`.slice(0, 300),
      };
      const idx = usedList.findIndex((u) => u.objectID === candidate.objectID);
      if (idx >= 0) usedList[idx] = entry; else usedList.push(entry);
      saveUsed(usedList);
      fs.rmSync(imagePath, { force: true });
      fs.rmSync(visionPath, { force: true });
      continue;
    }

    console.log('[generate-video] Claude에게 이 그림이 포맷에 맞는 소재인지(다인물/서사/상징 밀도) 먼저 확인하는 중...');
    let suitability;
    try {
      suitability = await evaluatePaintingSuitability({
        imageBufferForVision: fs.readFileSync(visionPath),
        imageMediaType: 'image/jpeg',
        apiKey: process.env.ANTHROPIC_API_KEY,
        model: process.env.CLAUDE_MODEL,
      });
    } catch (err) {
      // 적합성 판단 자체가 실패해도(네트워크/레이트리밋 등) 이 그림을 억울하게 버리지 않고
      // 그냥 통과시켜서 계속 진행합니다 — 다음 단계인 대본 생성에서 어차피 한 번 더
      // 품질(소재 민감도) 검증이 이뤄집니다.
      console.warn(`[generate-video] 적합성 판단 실패, 건너뛰지 않고 계속 진행합니다: ${err.message}`);
      suitability = { suitable: true };
    }

    if (!suitability.suitable) {
      console.warn(
        `[generate-video] "${candidate.title}" 은(는) 소재가 단조로워(인물 수: ${suitability.figureCount ?? '?'}) 건너뜁니다: ${suitability.reason || ''}`
      );
      usedList.push({
        objectID: candidate.objectID,
        title: candidate.title,
        artistDisplayName: candidate.artistDisplayName,
        skippedAt: new Date().toISOString(),
        skipped: true,
        reason: `[낮은 서사/상징 밀도, 인물 수 ${suitability.figureCount ?? '?'}] ${suitability.reason || ''}`.slice(0, 300),
      });
      saveUsed(usedList); // 같은 그림을 다음 실행에서 또 뽑지 않도록 바로 저장
      fs.rmSync(imagePath, { force: true });
      fs.rmSync(visionPath, { force: true });
      continue;
    }

    try {
      deliverable = await produceDeliverable({ candidate, imagePath, visionPath });
      painting = candidate;
      break;
    } catch (err) {
      if (err.code !== 'CONTENT_REFUSAL') {
        // 이 그림 자체의 문제가 아니라 API 과금/네트워크/인증 등 시스템 차원의 문제입니다
        // (예: "credit balance too low"). 이런 경우 이 그림을 영구히 제외 목록에 넣는 건
        // 억울하므로 블랙리스트에 올리지 않고, 다른 그림으로도 재시도하지 않은 채 바로
        // 에러를 던져서 위(배치 스크립트 등) 호출자가 문제를 알아채게 합니다.
        console.error(`[generate-video] "${candidate.title}" 처리 중 그림과 무관한 오류 발생 — 이 그림은 블랙리스트에 넣지 않고 바로 중단합니다: ${err.message}`);
        fs.rmSync(imagePath, { force: true });
        fs.rmSync(visionPath, { force: true });
        throw err;
      }
      console.warn(`[generate-video] "${candidate.title}" 처리 실패(민감한 소재로 추정), 다른 그림으로 넘어갑니다: ${err.message}`);
      usedList.push({
        objectID: candidate.objectID,
        title: candidate.title,
        artistDisplayName: candidate.artistDisplayName,
        skippedAt: new Date().toISOString(),
        skipped: true,
        reason: String(err.message).slice(0, 300),
      });
      saveUsed(usedList); // 같은 그림을 다음 실행에서 또 뽑지 않도록 바로 저장
      fs.rmSync(imagePath, { force: true });
      fs.rmSync(visionPath, { force: true });
    }
  }

  if (!painting) {
    throw Object.assign(
      new Error(`${MAX_PAINTING_ATTEMPTS}개 그림을 시도했지만 모두 민감한 소재이거나 소재가 단조로워(다인물/서사/상징 부족) 사용하지 못했습니다.`),
      { code: 'CONTENT_REFUSAL' }
    );
  }

  return { painting, deliverable, imagePath, visionPath };
}

/**
 * 아직 안 쓴 그림을 하나 골라서 Claude에게 보여주고 "숨은 의미" 대본(세그먼트별 bbox 포함,
 * 디테일 선정까지 Claude가 전부 자유롭게 판단)을 받아옵니다. generateOneVideo()가 곧바로
 * 영상까지 만들 때 씁니다 — 사람이 디테일을 먼저 고르게 하려면 selectPaintingAndCandidates()
 * -> (리뷰 화면에서 선택) -> generateVideoScript({ selectedDetails }) 흐름을 쓰세요
 * (generate-review.mjs 참고).
 *
 * @param {object} params
 * @param {string} params.workDir - 원본 이미지 등을 저장할 폴더 (호출자가 미리 만들어둬야 함)
 * @returns {Promise<{ painting: object, script: object, imagePath: string }>}
 *   MAX_PAINTING_ATTEMPTS번 다 실패하면 CONTENT_REFUSAL 코드의 에러를 던집니다.
 */
export async function selectPaintingAndScript({ workDir }) {
  const result = await pickPaintingAndProduce({
    workDir,
    produceDeliverable: ({ candidate, visionPath }) =>
      generateVideoScript({
        painting: candidate,
        imageBufferForVision: fs.readFileSync(visionPath),
        imagePath: visionPath,
        imageMediaType: 'image/jpeg',
        apiKey: process.env.ANTHROPIC_API_KEY,
        model: process.env.CLAUDE_MODEL,
      }),
  });
  if (!result) return null;

  const { painting, deliverable: script, imagePath, visionPath } = result;
  fs.rmSync(visionPath, { force: true }); // 대본 생성에만 쓰는 축소 사본, 더 이상 필요 없음
  console.log(`[generate-video] 대본 완성 — 세그먼트 ${script.segments.length}개, 제목: "${script.youtube.title}"`);

  return { painting, script, imagePath };
}

/**
 * 아직 안 쓴 그림을 하나 골라서 Claude에게 보여주고 "숨은 의미" 후보 디테일을 6~10개
 * 뽑습니다(아직 나레이션 확정 전) — generate-review.mjs가 이 결과를 브라우저에 보여줘서
 * 사람이 몇 개를 고르게 하고, 고른 뒤 generateVideoScript({ selectedDetails })로 최종
 * 대본을 만듭니다.
 *
 * vision 사본(visionPath)은 나중에(사람이 고른 뒤) 최종 대본을 만들 때 같은 그림을 다시
 * 심사하지 않고 재사용할 수 있도록, selectPaintingAndScript()와 달리 여기서는 지우지
 * 않고 그대로 workDir에 남겨둡니다.
 *
 * @param {object} params
 * @param {string} params.workDir - 원본 이미지 등을 저장할 폴더 (호출자가 미리 만들어둬야 함)
 * @returns {Promise<{ painting: object, candidates: object, imagePath: string, visionPath: string }>}
 *   MAX_PAINTING_ATTEMPTS번 다 실패하면 CONTENT_REFUSAL 코드의 에러를 던집니다.
 */
export async function selectPaintingAndCandidates({ workDir }) {
  const result = await pickPaintingAndProduce({
    workDir,
    produceDeliverable: ({ candidate, visionPath }) =>
      generateHiddenDetailCandidates({
        painting: candidate,
        imageBufferForVision: fs.readFileSync(visionPath),
        imageMediaType: 'image/jpeg',
        apiKey: process.env.ANTHROPIC_API_KEY,
        model: process.env.CLAUDE_MODEL,
      }),
  });
  if (!result) return null;

  const { painting, deliverable: candidates, imagePath, visionPath } = result;
  console.log(`[generate-video] 후보 디테일 ${candidates.candidates.length}개 완성 — "${painting.title}"`);

  return { painting, candidates, imagePath, visionPath };
}

/**
 * 영상 하나(그림 선정 -> 대본 -> 나레이션 -> 영상 조립 -> YouTube 업로드)를 처음부터 끝까지
 * 만듭니다. generate-batch.mjs가 이 함수를 여러 번 반복 호출해서 한 번에 여러 개를 만들 때도
 * 쓰고, 이 파일을 직접 실행(`npm run generate`)할 때도 씁니다.
 *
 * 확대 위치를 미리 검토하고 싶다면 이 함수 대신 `npm run generate:review` ->
 * (필요시 editor.html에서 수정) -> `npm run build:review`를 쓰세요. 그 흐름은 이 함수의
 * 앞부분(selectPaintingAndScript)과 뒷부분(buildAndUploadHiddenMeaningVideo)을 사람이 검토하는
 * 단계로 나눠 놓은 것입니다.
 *
 * @returns {Promise<{ painting: object, script: object, uploadResult: object } | null>}
 *   성공하면 결과 정보를 반환하고, 시도 가능한 그림을 다 소진해서 더 만들 게 없으면 null을 반환합니다.
 */
export async function generateOneVideo() {
  // 같은 프로세스 안에서 여러 번 호출될 수 있으므로(배치 실행) 매번 새 작업 폴더를 만듭니다.
  const workDir = path.join(ROOT, 'output', `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(workDir, { recursive: true });

  let selection;
  try {
    selection = await selectPaintingAndScript({ workDir });
  } catch (err) {
    fs.rmSync(workDir, { recursive: true, force: true });
    throw err;
  }

  if (!selection) {
    fs.rmSync(workDir, { recursive: true, force: true });
    return null;
  }

  const { painting, script, imagePath } = selection;
  const { uploadResult } = await buildAndUploadHiddenMeaningVideo({ painting, script, imagePath, workDir });

  const usedList = loadUsed();
  usedList.push({
    objectID: painting.objectID,
    title: painting.title,
    artistDisplayName: painting.artistDisplayName,
    usedAt: new Date().toISOString(),
    videoIdMeaning: uploadResult.videoId,
  });
  saveUsed(usedList);
  appendLog({ painting, uploadResult });

  if (process.env.GITHUB_ENV) {
    fs.appendFileSync(
      process.env.GITHUB_ENV,
      `VIDEO_TITLE=${script.youtube.title}\nVIDEO_ID=${uploadResult.videoId}\nPAINTING_TITLE=${painting.title}\n`
    );
  }

  return { painting, script, uploadResult };
}

/**
 * "숨은 의미" 대본(script) + 이미 선정된 그림/이미지로부터 나레이션 오디오 생성 -> 영상 조립
 * -> YouTube 업로드(영상/자막/썸네일)까지 처리합니다. generateOneVideo()가 내부적으로 이
 * 함수를 쓰며, 그림 선정/대본 생성 로직과 분리해 둔 덕에 그림 선정을 직접 하는 다른
 * 오케스트레이터(build-from-review.mjs 등)도 이미 만든 painting/script/imagePath만 넘겨서
 * 재사용할 수 있습니다.
 *
 * workDir은 호출자가 만들어서 넘겨야 합니다. 기본적으로는 성공/실패와 무관하게 이 함수가
 * 끝나면서(finally) 삭제합니다 — 호출자는 그 안의 파일을 이 함수 호출 이후에 쓰면 안 됩니다.
 *
 * @param {object} params
 * @param {boolean} [params.keepOnFailure] - true면 실패했을 때 workDir을 지우지 않고
 *   남겨둡니다(성공하면 평소처럼 지웁니다). 자동 파이프라인(generateOneVideo/배치)은 이
 *   옵션을 안 쓰는 게 맞습니다 — 재시도 UI가 없는 1회성 실행이라 실패한 산출물이 계속
 *   쌓이기만 하기 때문입니다. build-from-review.mjs처럼 사람이 다시 시도할 수 있는
 *   흐름에서만 true로 씁니다.
 * @param {{ finalVideoPath: string, srtPath: string, thumbnailPath: string }} [params.resumeFrom] -
 *   이전 시도(keepOnFailure로 남겨진)에서 이미 만들어둔 영상/자막/썸네일 경로. 주어지면
 *   나레이션 생성과 ffmpeg 조립을 건너뛰고 바로 업로드부터 재시도합니다 — 업로드 인증
 *   오류처럼 영상 자체는 멀쩡한데 마지막 단계만 실패했을 때 유료 API(Gemini TTS,
 *   Anthropic) 호출을 다시 낭비하지 않기 위한 용도입니다. 호출자가 이 경로들의 파일이
 *   실제로 존재하고 최신 script.json 기준으로 여전히 유효한지 미리 확인해야 합니다.
 * @returns {Promise<{ uploadResult: object }>}
 */
export async function buildAndUploadHiddenMeaningVideo({ painting, script, imagePath, workDir, keepOnFailure = false, resumeFrom = null }) {
  let uploadResult;
  let succeeded = false;
  try {
    let finalVideoPath, srtPath, thumbnailPath;

    if (resumeFrom) {
      ({ finalVideoPath, srtPath, thumbnailPath } = resumeFrom);
      console.log('[generate-video] 이전 시도에서 이미 만들어둔 영상이 있어 나레이션 생성/영상 조립을 건너뛰고 업로드부터 다시 시도합니다.');
    } else {
      // TTS 루프가 segments 배열을 (audioPath/durationSec 추가로) 변형하기 전에, 지금
      // script.json 내용을 스냅샷으로 남겨둡니다. build-from-review.mjs가 다음 재시도 때
      // "이 영상이 지금 script.json과 같은 내용으로 만들어진 게 맞는지"를 mtime이 아니라
      // 내용으로 정확히 판단할 수 있게 하기 위해서입니다 (리뷰 화면의 "실행하기" 버튼은 매번
      // 먼저 /save를 호출해 script.json의 mtime을 새로 갱신하므로, mtime 비교는 신뢰할 수
      // 없습니다).
      const scriptSnapshot = JSON.stringify(script);

      console.log('[generate-video] 각 세그먼트 나레이션 오디오 생성 중 (Gemini TTS)...');
      for (let i = 0; i < script.segments.length; i++) {
        const seg = script.segments[i];
        const audioPath = path.join(workDir, `seg-${i}-audio.wav`);
        const { durationSec } = await generateNarrationAudio({
          text: seg.narration,
          apiKey: process.env.GEMINI_API_KEY,
          model: process.env.GEMINI_TTS_MODEL,
          voice: process.env.GEMINI_TTS_VOICE,
          outPath: audioPath,
        });
        seg.audioPath = audioPath;
        seg.durationSec = durationSec;
        console.log(`[generate-video]   세그먼트 ${i + 1}/${script.segments.length} 오디오 완료 (${durationSec.toFixed(1)}초)`);
      }

      console.log('[generate-video] 영상 맨 앞에 붙일 훅 나레이션 오디오 생성 중 (Gemini TTS)...');
      const hookText = HOOK_NARRATION_VARIANTS[Math.floor(Math.random() * HOOK_NARRATION_VARIANTS.length)];
      const hookAudioPath = path.join(workDir, 'hook-audio.wav');
      const { durationSec: hookDurationSec } = await generateNarrationAudio({
        text: hookText,
        apiKey: process.env.GEMINI_API_KEY,
        model: process.env.GEMINI_TTS_MODEL,
        voice: process.env.GEMINI_TTS_VOICE,
        outPath: hookAudioPath,
      });
      console.log(`[generate-video]   훅 나레이션 오디오 완료 (${hookDurationSec.toFixed(1)}초): "${hookText}"`);

      console.log('[generate-video] ffmpeg로 영상 조립 중 (훅 몽타주, 줌/팬, 자막은 굽지 않고 SRT로 별도 생성, 썸네일 생성)...');
      ({ finalPath: finalVideoPath, srtPath, thumbnailPath } = await assembleVideo({
        imagePath,
        segments: script.segments,
        painting,
        workDir: path.join(workDir, 'assembly'),
        hook: { text: hookText, audioPath: hookAudioPath, durationSec: hookDurationSec },
      }));
      console.log(`[generate-video] 영상 완성: ${finalVideoPath}`);

      // 이 영상이 만들어질 때 실제로 쓰인 script.json 내용을 함께 저장 — 다음 재시도 때
      // build-from-review.mjs가 지금 script.json과 바이트 단위로 비교해서 재사용 가능
      // 여부를 판단합니다.
      fs.writeFileSync(path.join(workDir, 'assembly', 'script-snapshot.json'), scriptSnapshot);
    }

    const privacyStatus = process.env.YOUTUBE_PRIVACY_STATUS || 'private';
    console.log(`[generate-video] YouTube에 "${privacyStatus}" 상태로 업로드 중...`);
    uploadResult = await uploadVideo({
      filePath: finalVideoPath,
      title: script.youtube.title,
      description: script.youtube.description,
      tags: script.youtube.tags,
      privacyStatus,
      clientId: process.env.YOUTUBE_CLIENT_ID,
      clientSecret: process.env.YOUTUBE_CLIENT_SECRET,
      refreshToken: process.env.YOUTUBE_REFRESH_TOKEN,
    });
    console.log(`[generate-video] 업로드 완료! 검토용 링크: ${uploadResult.studioUrl}`);

    console.log('[generate-video] 자막(CC) 트랙 업로드 중...');
    try {
      await uploadCaptions({
        videoId: uploadResult.videoId,
        srtPath,
        clientId: process.env.YOUTUBE_CLIENT_ID,
        clientSecret: process.env.YOUTUBE_CLIENT_SECRET,
        refreshToken: process.env.YOUTUBE_REFRESH_TOKEN,
      });
      console.log('[generate-video] 자막 업로드 완료.');
    } catch (err) {
      // 영상 업로드 자체는 이미 성공했으니, 자막 업로드가 실패해도 전체 실행을 실패시키지
      // 않습니다 — 검수 시 YouTube Studio에서 자막을 수동으로 다시 올릴 수 있습니다.
      console.warn(`[generate-video] 자막 업로드 실패 (영상은 정상 업로드됨): ${err.message}`);
    }

    console.log('[generate-video] 썸네일(그림 전체 화면) 업로드 중...');
    try {
      await uploadThumbnail({
        videoId: uploadResult.videoId,
        thumbnailPath,
        clientId: process.env.YOUTUBE_CLIENT_ID,
        clientSecret: process.env.YOUTUBE_CLIENT_SECRET,
        refreshToken: process.env.YOUTUBE_REFRESH_TOKEN,
      });
      console.log('[generate-video] 썸네일 업로드 완료.');
    } catch (err) {
      // 커스텀 썸네일은 "휴대폰 인증된 채널"만 허용되는 등 계정 설정에 따라 실패할 수 있어서,
      // 여기서도 전체 실행을 실패시키지 않고 경고만 남깁니다 — 필요하면 YouTube Studio에서
      // 수동으로 썸네일을 올릴 수 있습니다 (output/ 폴더가 이미 정리된 뒤라면 다시 생성해야 함).
      console.warn(`[generate-video] 썸네일 업로드 실패 (영상은 정상 업로드됨): ${err.message}`);
    }
    succeeded = true;
  } finally {
    // 성공했으면 로컬 임시 산출물(원본 이미지, 오디오, 중간 영상들)을 정리합니다 —
    // 저장소에는 data/used-paintings.json과 data/log.md만 남습니다. 실패했을 때는
    // keepOnFailure가 아닌 한(자동 파이프라인) 마찬가지로 정리하지만, keepOnFailure가
    // true인데 실패한 경우(리뷰 흐름)에는 지우지 않고 남겨서 다음 실행 때 resumeFrom으로
    // 재사용할 수 있게 합니다.
    if (succeeded || !keepOnFailure) {
      fs.rmSync(workDir, { recursive: true, force: true });
    } else {
      // 최종 영상까지 만들어졌을 때만 다음 실행이 업로드부터 재시도합니다(build-from-review.mjs의
      // resumeFrom 조건). 조립 도중 실패했다면 다음 실행은 처음부터 다시 만듭니다.
      const hasFinal = fs.existsSync(path.join(workDir, 'assembly', 'final.mp4'));
      console.log(
        `[generate-video] 실패했지만 작업 폴더는 남겨뒀습니다: ${workDir} — ` +
          (hasFinal
            ? '최종 영상이 이미 있어서, 같은 명령으로 다시 실행하면 나레이션/영상조립을 건너뛰고 업로드부터 재시도합니다.'
            : '영상 조립이 끝나지 않아서, 같은 명령으로 다시 실행하면 나레이션/영상조립부터 다시 진행합니다.')
      );
    }
  }

  return { uploadResult };
}

// 이 파일을 직접 실행했을 때만(`npm run generate`) 한 번 돌립니다. generate-batch.mjs처럼
// 다른 파일에서 generateOneVideo()를 import해서 쓸 때는 이 블록이 실행되지 않습니다.
const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.dirname, 'generate-video.mjs');
if (isMainModule) {
  generateOneVideo().catch((err) => {
    console.error('[generate-video] 실패:', err);
    process.exit(1);
  });
}
