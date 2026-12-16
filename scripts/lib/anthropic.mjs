import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getImageDimensions, cropStill, cropStillCover } from './video-builder.mjs';

export const API_URL = 'https://api.anthropic.com/v1/messages';

// TODO: 최신 모델 ID를 확인하고 필요하면 교체하세요.
// https://docs.claude.com/en/docs/about-claude/models
export const DEFAULT_MODEL = 'claude-sonnet-5-5';

const MIN_SIZE = 0.12;

// Anthropic API 호출 공통 함수. 일시적인 문제(네트워크 끊김 — "fetch failed"/EPIPE/ECONNRESET,
// 429 레이트리밋, 5xx/529 과부하)는 잠깐 기다렸다가 자동으로 다시 시도합니다. 이런 일시적
// 오류 때문에 그림 고르기부터 전체 실행이 통째로 멈추는 일을 막기 위함입니다. 재시도해도
// 안 되거나 재시도할 의미가 없는 오류(400/401/403 등)는 기존과 같은 형식의 에러를 던집니다.
const RETRYABLE_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);
const MAX_API_ATTEMPTS = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function callClaude(body, apiKey, { label = 'Claude API' } = {}) {
  for (let attempt = 1; attempt <= MAX_API_ATTEMPTS; attempt++) {
    const wait = 2000 * 2 ** (attempt - 1); // 2초, 4초, 8초
    let res;
    try {
      res = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      if (attempt < MAX_API_ATTEMPTS) {
        console.warn(`[anthropic]   ${label} 네트워크 오류(${err.cause?.code || err.message}), ${wait / 1000}초 후 재시도 (${attempt}/${MAX_API_ATTEMPTS - 1})...`);
        await sleep(wait);
        continue;
      }
      throw err;
    }
    if (res.ok) return res.json();

    const text = await res.text();
    if (RETRYABLE_STATUS.has(res.status) && attempt < MAX_API_ATTEMPTS) {
      console.warn(`[anthropic]   ${label} 일시 오류(${res.status}), ${wait / 1000}초 후 재시도 (${attempt}/${MAX_API_ATTEMPTS - 1})...`);
      await sleep(wait);
      continue;
    }
    throw new Error(`${label} 호출 실패 (${res.status}): ${text}`);
  }
}

// Claude가 지시를 완벽히 안 지켰을 경우를 대비한 안전장치 — bbox를 이미지 범위 안으로
// clamp하고, 너무 작은 crop을 최소 크기로 보정합니다. (ffmpeg 단계에서 이상한 값으로
// 죽는 것보다 여기서 미리 방어하는 게 낫습니다.)
export function clampBbox(b) {
  const w = Math.max(MIN_SIZE, Math.min(1, b.w));
  const h = Math.max(MIN_SIZE, Math.min(1, b.h));
  const x = Math.max(0, Math.min(1 - w, b.x));
  const y = Math.max(0, Math.min(1 - h, b.y));
  return { x, y, w, h };
}

// Claude가 tool 입력의 중첩 필드(youtube 객체, reveals/segments 배열 등)를 가끔 객체가
// 아니라 JSON "문자열"로 감싸서 돌려줍니다. 그런 경우 여기서 다시 파싱합니다. 파싱이
// 안 되면 원래 값을 그대로 돌려줍니다.
export function parseIfJsonString(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

// YouTube 메타데이터(title/description/tags)를 업로드 가능한 형태로 정규화합니다.
// - 문자열로 온 경우 JSON.parse를 시도하고, 설명 안의 이스케이프 안 된 따옴표(예:
//   painting "Broken Eggs") 때문에 파싱이 깨지면 필드별로 직접 추출합니다.
// - 제목이 비면 그림 제목/작가로 대체하고, YouTube 제한(제목 100자, < > 금지)에 맞춥니다.
// 대본 단계에서 여기서 바로잡아 두면, TTS/영상 조립까지 다 끝난 뒤 업로드 단계에서
// "Cannot read properties of undefined" 같은 오류로 죽는 일을 막을 수 있습니다.
export function normalizeYoutube(raw, painting, { fallbackTitle } = {}) {
  let y = parseIfJsonString(raw);

  if (typeof y === 'string') {
    const s = y;
    const unescape = (t) => (t == null ? t : t.replace(/\\n/g, '\n').replace(/\\"/g, '"'));
    const title = s.match(/"title"\s*:\s*"([\s\S]*?)"\s*,\s*"description"/)?.[1];
    const description = s.match(/"description"\s*:\s*"([\s\S]*?)"\s*,\s*"tags"/)?.[1];
    let tags = [];
    try {
      tags = JSON.parse(s.match(/"tags"\s*:\s*(\[[\s\S]*?\])/)?.[1] ?? '[]');
    } catch {
      tags = [];
    }
    y = { title: unescape(title), description: unescape(description), tags };
    console.warn('[anthropic]   youtube 메타데이터가 깨진 JSON 문자열로 와서 필드별로 복구했습니다.');
  }

  if (!y || typeof y !== 'object' || Array.isArray(y)) y = {};

  const clean = (t) => String(t ?? '').replace(/[<>]/g, '').trim();
  const paintingTitle = painting?.title || 'This Painting';
  const artist = painting?.artistDisplayName;

  let title = clean(y.title);
  if (!title) {
    title = clean(fallbackTitle || `The Hidden Meaning of ${paintingTitle}${artist ? ` (${artist})` : ''}`);
    console.warn(`[anthropic]   YouTube 제목이 비어 있어 기본 제목으로 대체합니다: "${title}"`);
  }
  if (title.length > 100) title = title.slice(0, 97).trimEnd() + '...';

  let description = clean(y.description);
  if (!description) {
    description = clean(
      `${paintingTitle}${artist ? ` by ${artist}` : ''} — the hidden meanings most viewers miss.\n\nPublic domain image via ${painting?.sourceMuseumName || 'The Metropolitan Museum of Art (metmuseum.org)'}, CC0.`
    );
  }

  let tags = parseIfJsonString(y.tags);
  if (!Array.isArray(tags)) tags = [];
  tags = tags
    .filter((t) => typeof t === 'string')
    .map((t) => clean(t).replace(/^#/, ''))
    .filter(Boolean);

  return { title, description, tags };
}

// 그림 후보 하나가 애초에 이 포맷(숨은 디테일 여러 개를 파고드는 영상)에 쓸 만한
// 소재인지를 대본 생성 전에 미리 판단합니다. 인스타그램 "@paintingsanalyzed" 벤치마크처럼
// 다인물/서사/상징이 풍부한 그림을 선호하고, 배경이 단순한 1인 초상화 흉상처럼 파고들
// 디테일이 거의 없는 그림은 걸러냅니다 (단, 상징적 소품이 많거나 잘 알려진 숨은 의미가
// 있는 1인 초상화는 인원 수와 무관하게 통과시킵니다). 실제 대본 생성(세그먼트별 bbox까지
// 포함하는 무거운 호출)을 하기 전에 가벼운 호출 하나로 먼저 걸러내서, 단조로운 그림에
// 전체 파이프라인 비용을 쓰지 않게 하기 위함입니다.
const SUITABILITY_SYSTEM_PROMPT = `You are screening candidate paintings for a YouTube Shorts channel that decodes HIDDEN MEANINGS inside famous paintings — several genuinely distinct, discoverable symbols/secrets/narrative details per painting, similar in spirit to the Instagram art-explainer account @paintingsanalyzed. That account rarely covers plain single-sitter portrait busts with nothing but a face and a blank background; it thrives on paintings packed with things to notice: multiple figures interacting, a narrative or mythological/religious/historical scene, group compositions, or a figure surrounded by richly meaningful, documented symbolic objects.

Look at the actual image (not just the title/metadata) and judge whether this specific painting has enough real, visually-verifiable material to sustain 5 or more genuinely distinct "hidden detail" reveals — not padding, not five ways of restating the same single observation.

STRONG candidates (suitable = true): multiple interacting figures; a narrative/mythological/religious/genre scene; a group portrait; a scene or interior dense with symbolic objects; a single figure whose clothing/objects/setting carry multiple well-documented symbolic meanings.

WEAK candidates (suitable = false): a plain single-sitter portrait bust with a bare or simple background and no other notable objects, symbols, or narrative context — essentially just "a picture of a person's face/shoulders" with nothing else to discover.

Count the number of distinct human/animal figures you can actually see in the image (figureCount). A painting can still be marked suitable with figureCount of 1 if it is visually rich in symbolic objects or has well-documented hidden meaning — the real test is total discoverable material, not headcount alone.

You must respond by calling "evaluate_suitability" exactly once.`;

/**
 * 그림 후보 하나를 대본 생성 전에 미리 심사합니다. 네트워크/레이트리밋 등으로 이 호출
 * 자체가 실패하면 호출자가 그 그림을 그냥 통과시킬 수 있도록 에러를 그대로 던집니다.
 *
 * @returns {Promise<{ suitable: boolean, figureCount?: number, reason?: string }>}
 */
export async function evaluatePaintingSuitability({ imageBufferForVision, imageMediaType, apiKey, model }) {
  apiKey = apiKey?.trim();
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY가 설정되어 있지 않습니다. GitHub Actions Secret 또는 로컬 .env를 확인하세요.');
  }

  const body = {
    model: model || DEFAULT_MODEL,
    max_tokens: 1536,
    output_config: { effort: 'low' },
    system: SUITABILITY_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: imageMediaType,
              data: imageBufferForVision.toString('base64'),
            },
          },
          { type: 'text', text: 'Evaluate this painting for the channel.' },
        ],
      },
    ],
    tools: [
      {
        name: 'evaluate_suitability',
        description: 'Report whether this painting has enough discoverable material (figures/narrative/symbols) for the format.',
        strict: true,
        input_schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            suitable: { type: 'boolean' },
            figureCount: { type: 'integer' },
            reason: { type: 'string' },
          },
          required: ['suitable', 'figureCount', 'reason'],
        },
      },
    ],
    tool_choice: { type: 'auto' },
  };

  const data = await callClaude(body, apiKey, { label: 'Claude 적합성 판단 API' });
  const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'evaluate_suitability');
  if (!toolUse) {
    throw new Error('적합성 판단 응답에서 evaluate_suitability tool 호출을 찾지 못했습니다. 응답: ' + JSON.stringify(data));
  }

  return toolUse.input;
}

// generateVideoScript()와 generateHiddenDetailCandidates()가 공통으로 쓰는 메타데이터
// 텍스트 블록을 만듭니다 — 두 곳에서 똑같은 형식을 유지하려고 한 곳으로 모았습니다.
function buildMetadataBlock(painting) {
  return [
    `Title: ${painting.title}`,
    `Artist: ${painting.artistDisplayName || 'Unknown'}`,
    painting.artistDisplayBio ? `Artist bio: ${painting.artistDisplayBio}` : null,
    `Date: ${painting.objectDate || 'Unknown'}`,
    `Medium: ${painting.medium || 'Unknown'}`,
    painting.culture ? `Culture: ${painting.culture}` : null,
    painting.department ? `Department: ${painting.department}` : null,
    painting.creditLine ? `Credit line: ${painting.creditLine}` : null,
    painting.dimensions ? `Dimensions: ${painting.dimensions}` : null,
    `Source: ${painting.sourceMuseumName || 'The Metropolitan Museum of Art (metmuseum.org)'}, object #${painting.objectID}, ${painting.objectURL}`,
  ]
    .filter(Boolean)
    .join('\n');
}

// 리뷰 화면에서 "이 그림의 숨은 이야기들"을 사람이 먼저 보고 몇 개를 고를 수 있게 하기
// 위해, 최종 대본(narration까지 확정)을 한 번에 만들지 않고 먼저 "후보" 디테일을
// 넉넉하게(6~10개) 뽑기만 합니다. teaser는 최종 시청자용 나레이션이 아니라, 이 화면을
// 보는 제작자(사람)가 "이거 넣을 만한가?"를 판단할 수 있게 실제 해석(payoff)까지
// 담아서 씁니다 — 애매하게 궁금증만 유발하는 문구면 판단이 안 되니까요.
const CANDIDATE_DETAILS_SYSTEM_PROMPT = `You are brainstorming candidate hidden-meaning "reveal" details for a YouTube Shorts video about a painting — for a human creator to screen BEFORE the final script is written. This is a menu of options, not the final narration, so each one must include the actual payoff (what it means / why it matters), not just a vague tease, so the human can judge genuine interest.

You will be shown an actual photo of the painting, plus its museum metadata. Look closely at the image itself — real details you can actually see (facial expressions, gestures, hidden symbols, background elements, brushwork, light source, composition) — and propose details that are ACTUALLY visible, not generic art-history filler.

Be especially careful with well-known religious/mythological/allegorical subjects that many different artists have painted (e.g. "Penitence of Saint Jerome", "Temptation of Saint Anthony", any saint with a traditional attribute animal or object). Do NOT assume a subject's textbook-standard iconography (a saint's usual companion animal, a symbolic object, a discarded item) appears in THIS specific painting just because it's traditional for that subject — different artists' depictions of the same theme often omit, relocate, or replace the standard elements. Verify every candidate against the actual pixels in front of you, not against your general knowledge of how that subject is "usually" painted.

Propose 6 to 10 candidate details. Each one must be a single, specific, visually-locatable detail (never "the overall mood" or "the color palette as a whole") with a genuine interpretive payoff: what it symbolizes, what it reveals about the subject/artist/era, a secret or joke or warning it encodes, or why art historians find it significant. Avoid five variations on the same observation — vary what kind of detail you pick. Only propose things you're reasonably confident about from the given metadata or well-established, uncontroversial art history; flag genuine scholarly debate ("some art historians believe...") rather than asserting it as settled fact; never invent anecdotes unsupported by evidence.

For each candidate:
- "focus": a short label (3-6 words) for what the crop shows, e.g. "her folded hands".
- "gridPosition": mentally divide the image into a 3x3 grid (top/middle/bottom x left/center/right) and name the cell(s) containing the detail. Do this BEFORE picking bbox numbers.
- "bbox": fractions 0.0-1.0 of the full image (x,y = top-left corner, w,h = width/height). Constraints: 0<=x, 0<=y, x+w<=1, y+h<=1, w>=0.12, h>=0.12 (never absurdly tiny). Double-check it's actually consistent with the gridPosition you named.
- "teaser": 1-3 sentences written FOR THE CREATOR who is deciding whether to include this in the video — explain what the detail is AND its actual interpretive payoff, so they can judge real interest without having to guess what you meant.
- "focusKo": a natural Korean translation of "focus" (same short label, in Korean) — the creator screening these options reads Korean.
- "teaserKo": a natural, fluent Korean translation of "teaser" conveying the exact same content and payoff — NOT a stiff word-for-word translation. This is shown ONLY on the screening screen; the final video narration stays in English regardless of what the creator picks.
- "recommended": true for the details you would personally pick first if you could only choose five — your best, most surprising, most confidently-sourced ones, weighting genuine drama and stakes (danger, death, punishment, scandal, deception, taboo) above purely decorative or technical details when both are well-supported; this is a tiebreaker, never a license to invent drama that isn't actually there — a calm/contemplative painting with no such material should still get its best genuinely-interesting details recommended.

You must respond by calling "submit_candidates" exactly once.`;

// 검증 단계(verifyCandidateDetails)에서 "실제로 없다"고 판정된 후보는 통째로 버려지므로,
// 원래 6~10개를 받아도 등장인물/구성 요소가 많고 복잡한 그림(예: "야경")일수록 절반 이상
// 탈락해 사람이 고를 폭이 너무 좁아지는 경우가 있었습니다(실제로 겪은 사례: 7개 중 3개만
// 생존). 검증 통과분이 이 숫자보다 적으면, 이미 제안했던 것과 겹치지 않는 새 후보를 추가로
// 더 요청해서 보충합니다.
const MIN_DESIRED_CANDIDATES = 5;
const MAX_BACKFILL_ROUNDS = 2;

// generateHiddenDetailCandidates()의 1차 요청과 보충 요청(requestMoreCandidates)이 공유하는,
// Claude 응답의 raw candidate 하나를 화면에 쓸 수 있는 형태로 정규화하는 로직입니다.
function normalizeRawCandidate(c, id) {
  const candidate = {
    id,
    focus: c.focus,
    focusKo: c.focusKo || c.focus,
    gridPosition: c.gridPosition,
    bbox: clampBbox(parseIfJsonString(c.bbox)),
    teaser: c.teaser,
    teaserKo: c.teaserKo || c.teaser,
    recommended: !!c.recommended,
  };
  reconcileBboxWithGridPosition(candidate); // bbox가 gridPosition 라벨과 어긋나면 여기서 바로 보정
  return candidate;
}

function buildSubmitCandidatesTool() {
  return {
    name: 'submit_candidates',
    description: 'Submit candidate hidden-meaning details for a human to screen before the final script is written.',
    strict: true,
    input_schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        candidates: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              focus: { type: 'string' },
              focusKo: { type: 'string', description: 'Natural Korean translation of focus, for the screening screen.' },
              gridPosition: { type: 'string' },
              bbox: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  x: { type: 'number' },
                  y: { type: 'number' },
                  w: { type: 'number' },
                  h: { type: 'number' },
                },
                required: ['x', 'y', 'w', 'h'],
              },
              teaser: { type: 'string' },
              teaserKo: { type: 'string', description: 'Natural, fluent Korean translation of teaser, for the screening screen.' },
              recommended: { type: 'boolean' },
            },
            required: ['focus', 'focusKo', 'gridPosition', 'bbox', 'teaser', 'teaserKo', 'recommended'],
          },
        },
      },
      required: ['candidates'],
    },
  };
}

/**
 * 검증 통과분이 MIN_DESIRED_CANDIDATES에 못 미칠 때, 이미 제안했던 focus 라벨을 피해서
 * 새 후보를 추가로 요청합니다. 요청 자체가 실패하거나(네트워크 등) 배열이 아닌 응답이
 * 오면 빈 배열을 반환해서 전체 실행을 멈추지 않고 지금까지 모은 후보만으로 진행하게
 * 합니다.
 */
async function requestMoreCandidates({ metadataBlock, imageBufferForVision, imageMediaType, apiKey, model, avoidFocuses, nextIdStart }) {
  const avoidText = avoidFocuses.length > 0
    ? `\n\nYou already proposed these in a previous round for this same painting (some were later confirmed as not actually visible in the image and rejected, others are just already covered) — propose DIFFERENT details this time, not reworded repeats of any of these:\n${avoidFocuses.map((f) => `- ${f}`).join('\n')}`
    : '';

  const body = {
    model: model || DEFAULT_MODEL,
    max_tokens: 8192,
    output_config: { effort: 'low' },
    system: CANDIDATE_DETAILS_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: imageMediaType,
              data: imageBufferForVision.toString('base64'),
            },
          },
          {
            type: 'text',
            text: `Here is the painting's museum metadata:\n\n${metadataBlock}\n\nPropose the candidate hidden-meaning details now.${avoidText}`,
          },
        ],
      },
    ],
    tools: [buildSubmitCandidatesTool()],
    tool_choice: { type: 'auto' },
  };

  let rawExtra;
  try {
    const data = await callClaude(body, apiKey, { label: 'Claude 후보 디테일 보충 API' });
    const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'submit_candidates');
    rawExtra = parseIfJsonString(toolUse?.input?.candidates);
  } catch (err) {
    console.warn(`[anthropic]   후보 보충 요청 실패, 지금까지 모은 후보만으로 진행합니다: ${err.message}`);
    return [];
  }
  if (!Array.isArray(rawExtra)) return [];

  return rawExtra.map((c, i) => normalizeRawCandidate(c, `d${nextIdStart + i + 1}`));
}

/**
 * 그림 하나에 대해 "숨은 의미" 후보 디테일을 6~10개 뽑습니다 (최종 나레이션은 아직 없음).
 * 사람이 이 중 몇 개를 고르면, 그 선택으로 generateVideoScript()를 다시 불러서 최종
 * 대본(나레이션 확정)을 만듭니다 — 두 단계로 나눈 이유는 review-editor.mjs의 안내를
 * 참고하세요.
 *
 * @returns {Promise<{ candidates: Array<{id,focus,focusKo,gridPosition,bbox,teaser,teaserKo,recommended}> }>}
 */
export async function generateHiddenDetailCandidates({ painting, imageBufferForVision, imageMediaType, apiKey, model }) {
  apiKey = apiKey?.trim();
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY가 설정되어 있지 않습니다. GitHub Actions Secret 또는 로컬 .env를 확인하세요.');
  }

  const metadataBlock = buildMetadataBlock(painting);

  const body = {
    model: model || DEFAULT_MODEL,
    max_tokens: 8192,
    output_config: { effort: 'low' },
    system: CANDIDATE_DETAILS_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: imageMediaType,
              data: imageBufferForVision.toString('base64'),
            },
          },
          {
            type: 'text',
            text: `Here is the painting's museum metadata:\n\n${metadataBlock}\n\nPropose the candidate hidden-meaning details now.`,
          },
        ],
      },
    ],
    tools: [
      {
        name: 'submit_candidates',
        description: 'Submit candidate hidden-meaning details for a human to screen before the final script is written.',
        strict: true,
        input_schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            candidates: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  focus: { type: 'string' },
                  focusKo: { type: 'string', description: 'Natural Korean translation of focus, for the screening screen.' },
                  gridPosition: { type: 'string' },
                  bbox: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      x: { type: 'number' },
                      y: { type: 'number' },
                      w: { type: 'number' },
                      h: { type: 'number' },
                    },
                    required: ['x', 'y', 'w', 'h'],
                  },
                  teaser: { type: 'string' },
                  teaserKo: { type: 'string', description: 'Natural, fluent Korean translation of teaser, for the screening screen.' },
                  recommended: { type: 'boolean' },
                },
                required: ['focus', 'focusKo', 'gridPosition', 'bbox', 'teaser', 'teaserKo', 'recommended'],
              },
            },
          },
          required: ['candidates'],
        },
      },
    ],
    tool_choice: { type: 'auto' },
  };

  // 후보 10개 + 한국어 번역까지 쓰다 보면 응답이 길어져 중간에 잘리거나(max_tokens),
  // candidates가 빠진 채로 오는 경우가 있습니다. 그럴 땐 한 번 더 요청하고, 그래도 안 되면
  // CONTENT_REFUSAL로 표시해 이 그림만 건너뛰고 다른 그림으로 넘어가게 합니다 (전체 실행을
  // 멈추지 않도록).
  const MAX_CANDIDATE_ATTEMPTS = 2;
  let rawCandidates;
  let lastProblem = '';
  for (let attempt = 1; attempt <= MAX_CANDIDATE_ATTEMPTS; attempt++) {
    const data = await callClaude(body, apiKey, { label: 'Claude 후보 디테일 API' });
    const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'submit_candidates');
    // candidates 배열이 문자열로 감싸져 오는 경우도 방어합니다.
    rawCandidates = parseIfJsonString(toolUse?.input?.candidates);
    if (Array.isArray(rawCandidates) && rawCandidates.length > 0) break;

    lastProblem = !toolUse
      ? 'submit_candidates tool 호출 없음'
      : `candidates가 배열이 아님 (stop_reason: ${data.stop_reason}, 받은 키: ${Object.keys(toolUse.input || {}).join(', ') || '없음'})`;
    console.warn(`[anthropic]   후보 디테일 응답이 비정상입니다 (${lastProblem}) — ${attempt < MAX_CANDIDATE_ATTEMPTS ? '다시 요청합니다.' : '이 그림은 건너뜁니다.'}`);
    rawCandidates = undefined;
  }
  if (!Array.isArray(rawCandidates)) {
    throw Object.assign(new Error(`Claude가 후보 디테일을 제대로 반환하지 않았습니다: ${lastProblem}`), { code: 'CONTENT_REFUSAL' });
  }

  const candidates = rawCandidates.map((c, i) => normalizeRawCandidate(c, `d${i + 1}`));

  // 사람이 고르기 전에, 각 후보가 실제로 그림에 있는 디테일인지 한 번 더 검증합니다.
  // 위 프롬프트에서 "텍스트북 도상학을 가정하지 말라"고 이미 지시했지만, 그것만으로는
  // 표범/빨간 책처럼 그 주제에 흔히 곁들여지는 전통적 요소를 실제로 없는데도 있다고
  // 착각하는 경우를 완전히 막지 못했습니다(실제로 겪은 사례). bbox를 크롭해서 다시
  // 보여주고 "진짜 보이느냐"만 판정하게 하면, 이런 상상 속 디테일을 사람이 보기 전에
  // 걸러낼 수 있습니다.
  console.log(`[anthropic]   후보 디테일 ${candidates.length}개가 실제로 그림에 있는지 검증 중...`);
  let verifiedCandidates = await verifyCandidateDetails({ candidates, imageBufferForVision, imageMediaType, apiKey, model });
  console.log(`[anthropic]   검증 통과 ${verifiedCandidates.length}/${candidates.length}개`);

  // 등장인물/구성 요소가 많고 복잡한 그림(예: "야경")일수록 검증 단계에서 절반 이상
  // 탈락해 사람이 고를 폭이 너무 좁아지는 경우가 있었습니다. 통과분이 부족하면, 이미
  // 제안했던 것과 겹치지 않는 새 후보를 추가로 요청해서 보충합니다(최대 MAX_BACKFILL_ROUNDS회).
  let allIds = candidates.map((c) => c.id);
  let allFocuses = candidates.map((c) => c.focus);
  for (let round = 1; round <= MAX_BACKFILL_ROUNDS && verifiedCandidates.length < MIN_DESIRED_CANDIDATES; round++) {
    console.log(`[anthropic]   검증 통과한 후보가 ${verifiedCandidates.length}개뿐이라 추가로 더 요청합니다 (보충 ${round}/${MAX_BACKFILL_ROUNDS}회차)...`);
    const nextIdStart = allIds.length;
    const extra = await requestMoreCandidates({
      metadataBlock,
      imageBufferForVision,
      imageMediaType,
      apiKey,
      model,
      avoidFocuses: allFocuses,
      nextIdStart,
    });
    if (extra.length === 0) {
      console.log('[anthropic]   보충 후보를 받지 못해 지금까지 모은 것만으로 진행합니다.');
      break;
    }
    allIds = allIds.concat(extra.map((c) => c.id));
    allFocuses = allFocuses.concat(extra.map((c) => c.focus));
    console.log(`[anthropic]   보충 후보 ${extra.length}개가 실제로 그림에 있는지 검증 중...`);
    const verifiedExtra = await verifyCandidateDetails({ candidates: extra, imageBufferForVision, imageMediaType, apiKey, model });
    console.log(`[anthropic]   보충분 검증 통과 ${verifiedExtra.length}/${extra.length}개`);
    verifiedCandidates = verifiedCandidates.concat(verifiedExtra);
  }

  return { candidates: verifiedCandidates };
}

const VERIFY_CANDIDATE_SYSTEM_PROMPT = `You are fact-checking a list of candidate "hidden detail" ideas for a painting, before they are shown to a human to pick from. For each one, you'll see the full painting, then a cropped preview of the exact region proposed for that detail, along with the claimed focus/teaser text.

Be strict and skeptical, especially for well-known religious/mythological/allegorical subjects that many different artists have painted with traditional, textbook iconography (a saint's usual companion animal, a symbolic object, a discarded item). A candidate idea may describe something that is traditional for the SUBJECT in general but is simply not present in THIS specific painting - that is exactly the mistake you're checking for. Judge only by the actual pixels in the crop (and, if needed, the full painting), never by what would be typical or expected for the subject.

Reply "present": true only if the cropped region genuinely, unambiguously shows the described detail. Reply "present": false if the crop shows a different object, shows nothing resembling the description, or the described thing simply is not visible in the painting - even if it would be a traditional or expected element for this subject.

You must respond by calling "confirm_candidate" exactly once.`;

/**
 * 후보 디테일 목록에서, 그림에 실제로 보이는지 다시 한 번 확인합니다. 예전에는
 * present:false로 판정된 후보를 통째로 제거했지만, bbox 자체가 틀려서(모델이 말한
 * gridPosition과 실제 bbox가 어긋나는 경우가 가끔 있음) 엉뚱한 영역을 보고 "없다"고
 * 잘못 판정해 실제로 있는 디테일까지 같이 버려지는 문제가 있었습니다. 이제는 후보를
 * 지우지 않고 locationUnsure 플래그만 남겨서, 사람이 선택 화면에서 전부 보고 직접
 * 고르게 하고, 의심스러운 건 "위치 다시 확인" 버튼으로 재검토할 수 있게 합니다.
 *
 * 검증 API 호출 자체가 실패하면(네트워크/레이트리밋 등) 그 후보는 플래그 없이 그냥
 * 통과시킵니다.
 */
async function verifyCandidateDetails({ candidates, imageBufferForVision, imageMediaType, apiKey, model }) {
  if (candidates.length === 0) return candidates;

  // cropStill()은 ffmpeg으로 파일 경로를 크롭하므로, 후보 생성에 쓴 이미지 버퍼를
  // 임시 파일로 한 번 저장해두고 재사용합니다.
  const tmpImagePath = path.join(os.tmpdir(), `candidate-verify-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
  fs.writeFileSync(tmpImagePath, imageBufferForVision);

  const fullImageBase64 = imageBufferForVision.toString('base64');
  const result = [];

  try {
    const { width: imgWidth, height: imgHeight } = await getImageDimensions(tmpImagePath);

    for (const candidate of candidates) {
      const cropPath = path.join(os.tmpdir(), `candidate-crop-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
      try {
        await cropStill({ imagePath: tmpImagePath, bbox: candidate.bbox, imgWidth, imgHeight, outPath: cropPath });
        const cropBase64 = fs.readFileSync(cropPath).toString('base64');

        const body = {
          model: model || DEFAULT_MODEL,
          max_tokens: 1536,
          output_config: { effort: 'low' },
          system: VERIFY_CANDIDATE_SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Full painting, for reference:' },
                { type: 'image', source: { type: 'base64', media_type: imageMediaType, data: fullImageBase64 } },
                {
                  type: 'text',
                  text: `Cropped preview proposed for this candidate detail. Focus: "${candidate.focus}". Teaser: "${candidate.teaser}"`,
                },
                { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: cropBase64 } },
                { type: 'text', text: 'Is this candidate detail genuinely, visibly present in the crop?' },
              ],
            },
          ],
          tools: [
            {
              name: 'confirm_candidate',
              description: 'Confirm whether the candidate detail is genuinely visible, or reject it as not actually present.',
              strict: true,
              input_schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  present: { type: 'boolean' },
                  reason: { type: 'string', description: 'One short sentence on what the crop actually shows, especially when present=false.' },
                },
                required: ['present'],
              },
            },
          ],
          tool_choice: { type: 'auto' },
        };

        const data = await callClaude(body, apiKey, { label: '후보 디테일 검증 API' });
        const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'confirm_candidate');
        if (!toolUse) throw new Error('검증 응답에서 confirm_candidate tool 호출을 찾지 못했습니다.');

        if (toolUse.input.present === false) {
          const reason = toolUse.input.reason || '(사유 없음)';
          console.log(`[anthropic]   위치 확인 필요로 표시 (크롭에서 확인 안 됨): "${candidate.focus}" - ${reason}`);
          result.push({ ...candidate, locationUnsure: true, locationUnsureReason: reason });
        } else {
          result.push(candidate);
        }
      } catch (err) {
        console.warn(`[anthropic]   후보 검증 실패, 그대로 유지 ("${candidate.focus}"): ${err.message}`);
        result.push(candidate);
      } finally {
        fs.rmSync(cropPath, { force: true });
      }
    }
  } finally {
    fs.rmSync(tmpImagePath, { force: true });
  }

  return result;
}

const RELOCATE_CANDIDATE_SYSTEM_PROMPT = `A candidate "hidden detail" idea was proposed for a painting, with a specific crop region selected for it. The person reviewing it suspects the crop region may be pointing at the wrong place (for example: the detail is actually on the right side of the painting but the current crop shows the left side) - not necessarily that the detail doesn't exist, but that its location may have been mis-identified.

You will see the full painting, then the currently-selected crop region, along with the candidate's focus/teaser text describing what it claims to show.

Look carefully at the FULL painting and find where this described detail actually is. If you can locate it, provide a corrected bbox for it (fractions 0.0-1.0 of the full image: x,y = top-left corner, w,h = width/height; constraints: 0<=x, 0<=y, x+w<=1, y+h<=1, w>=0.12, h>=0.12). If the current crop is already correct, you can return the same bbox. If, after looking carefully at the whole painting, the described detail genuinely does not exist anywhere in it, set found to false instead of guessing at a location.

You must respond by calling "relocate_candidate" exactly once.`;

/**
 * 선택 화면에서 사람이 "이 후보의 위치가 이상한 것 같다"고 느껴 수동으로 "위치 다시
 * 확인" 버튼을 눌렀을 때 호출됩니다(review-server.mjs의 POST /recheck-candidate-location).
 * verifyCandidateDetails()의 자동 검증과 달리 사람이 직접 지목한 건이라, 다시 그림
 * 전체를 보고 실제 위치를 찾아 bbox를 보정하거나(found:true), 정말 없다고 판단되면
 * found:false로 알립니다 - 어느 쪽이든 후보를 통째로 지우지는 않고, 결과를 사람에게
 * 보여주고 최종 포함 여부는 계속 사람이 정합니다.
 */
export async function recheckCandidateLocation({ focus, teaser, currentBbox, imageBufferForVision, imageMediaType, apiKey, model }) {
  apiKey = apiKey?.trim();
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY가 설정되어 있지 않습니다.');
  }

  const tmpImagePath = path.join(os.tmpdir(), `candidate-recheck-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
  fs.writeFileSync(tmpImagePath, imageBufferForVision);
  const cropPath = path.join(os.tmpdir(), `candidate-recheck-crop-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);

  try {
    const { width: imgWidth, height: imgHeight } = await getImageDimensions(tmpImagePath);
    await cropStill({ imagePath: tmpImagePath, bbox: currentBbox, imgWidth, imgHeight, outPath: cropPath });
    const fullImageBase64 = imageBufferForVision.toString('base64');
    const cropBase64 = fs.readFileSync(cropPath).toString('base64');

    const body = {
      model: model || DEFAULT_MODEL,
      max_tokens: 1536,
      output_config: { effort: 'low' },
      system: RELOCATE_CANDIDATE_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Full painting:' },
            { type: 'image', source: { type: 'base64', media_type: imageMediaType, data: fullImageBase64 } },
            {
              type: 'text',
              text: `Candidate detail. Focus: "${focus}". Teaser: "${teaser}". Currently-selected crop region (may be wrong):`,
            },
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: cropBase64 } },
            { type: 'text', text: 'Where is this detail actually located in the full painting? Provide a corrected bbox, or report it is not present.' },
          ],
        },
      ],
      tools: [
        {
          name: 'relocate_candidate',
          description: 'Provide the corrected location for this candidate detail, or report that it is not actually present anywhere in the painting.',
          strict: true,
          input_schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              found: { type: 'boolean' },
              bbox: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  x: { type: 'number' },
                  y: { type: 'number' },
                  w: { type: 'number' },
                  h: { type: 'number' },
                },
                required: ['x', 'y', 'w', 'h'],
              },
              note: { type: 'string', description: 'One short sentence explaining what you found or why it could not be located.' },
            },
            required: ['found'],
          },
        },
      ],
      tool_choice: { type: 'auto' },
    };

    const data = await callClaude(body, apiKey, { label: '후보 위치 재확인 API' });
    const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'relocate_candidate');
    if (!toolUse) {
      throw new Error('재확인 응답에서 relocate_candidate tool 호출을 찾지 못했습니다.');
    }

    const result = toolUse.input;
    if (result.found === false) {
      return { found: false, note: result.note || null };
    }
    return { found: true, bbox: clampBbox(result.bbox), note: result.note || null };
  } finally {
    fs.rmSync(cropPath, { force: true });
    fs.rmSync(tmpImagePath, { force: true });
  }
}

/**
 * generateVideoScript()가 selectedDetails를 받았을 때 위임하는 내부 함수입니다. 이미
 * 사람이 고른 디테일들의 focus/gridPosition/bbox는 그대로 두고(이 함수는 손대지 않음),
 * Claude에게는 (1) 보여줄 순서, (2) 각 디테일의 실제 나레이션 문장, (3) IDENTIFY/CONTEXT/
 * CLOSE 나레이션, (4) YouTube 메타데이터만 맡깁니다 — 자유 선택 경로보다 스키마가 훨씬
 * 단순해서 실패 여지가 적고, 사람이 확인한 확대 위치가 뒤에서 바뀌는 일도 없습니다.
 */
async function generateNarrationForSelectedDetails({ painting, imageBufferForVision, imageMediaType, apiKey, model, metadataBlock, selectedDetails }) {
  const detailsBlock = selectedDetails
    .map((d, i) => `${i + 1}. id="${d.id}" — focus: "${d.focus}" (region: ${d.gridPosition})\n   Payoff to convey: ${d.teaser}`)
    .join('\n\n');

  const systemPrompt = `You are a scriptwriter for a YouTube Shorts channel that decodes the HIDDEN MEANINGS inside famous public-domain paintings — symbols, secrets, jokes, political messages, and psychological details that most viewers would walk right past — similar in spirit to popular Instagram art-explainer accounts, but written to be read aloud as narration over a video.

A human editor has ALREADY chosen exactly which hidden details this specific video will reveal (listed below, each with the region of the painting it zooms into and its interpretive payoff). Your job now is ONLY to:
1. Pick the best storytelling order for these details (in the "reveals" you return) — usually accessible-to-surprising, or a thread that connects them, rather than leaving them in the order listed.
2. Write the actual spoken narration for each of them, plus an opening IDENTIFY line, a CONTEXT line, and a closing CLOSE line that ties everything together.
3. Write the YouTube title/description/tags.

Do NOT introduce new details, drop any of the given details, or change which regions are shown — the crop regions are already fixed and out of scope here. Just write the words, in a good order.

CRITICAL — this exact subject may have been painted by many different artists across centuries (e.g. "Coronation of the Virgin", "Madonna and Child", "The Last Supper" all have dozens of famous, visually very different versions). When writing IDENTIFY and CONTEXT especially, describe ONLY what THIS specific attached image actually shows. Never state a material, object, pose, light source, or color just because it is typical/traditional for this subject in general — if you're tempted to write something because paintings of this subject "usually" have it, stop and check the actual pixels instead; if you can't confirm it in the image, leave it out.

THE MOST IMPORTANT RULE — avoid flat description: never just describe what a detail looks like. Every reveal narration must explain WHY it matters, using the payoff you were given for it, in your own natural spoken voice — not a dry restatement.

- IDENTIFY narration: clearly state what the painting is, who painted it, roughly when, and a hook that promises a hidden layer about to be discovered.
- CONTEXT narration: the bigger picture — what scene/moment this is, why it was painted, historical/cultural context. Scene-setting, not a detail zoom. Base any claim about what's depicted strictly on the image and the given metadata, never on generic conventions of the genre.
- Each reveal narration: ONE to THREE short sentences, must stand alone as a natural spoken chunk (no "as we discussed before" type references).
- CLOSE narration: pull back out, tie the hidden meanings together into one closing thought, then (only if it fits naturally) a light non-salesy nudge like "next time you see a painting, look for what it's not saying out loud."
- Only state facts you're reasonably confident about from the given metadata, the payoffs you were given, or well-established uncontroversial facts about the artist/period/movement (nationality, era, style, patronage) — never a visual/compositional claim about what's actually depicted unless it's confirmed by the image itself or by the given payoffs. Flag genuine scholarly debate rather than asserting it as settled fact; never invent anecdotes.
- Tone: curious, a little conspiratorial — like a knowledgeable friend leaning in to tell you a secret hiding in plain sight, not a dry textbook or museum placard. Short punchy sentences. Rhetorical questions sparingly.
- Narration total length across IDENTIFY + CONTEXT + every reveal + CLOSE: roughly 170-230 words total (this becomes ~70-95 seconds of spoken narration) regardless of how many reveal details there are — do not go far outside this range.
- Write a scroll-stopping YouTube Shorts title (under 90 characters) shaped like: a punchy phrase naming the dramatic scene, danger, or stakes actually visible or revealed in the painting, then an em dash and a short twist/hook phrase, then a pipe and the artist's name at the very end — e.g. "She Poisoned Her Own Father — And Got Away With It | Artemisia Gentileschi". Lead with the visible drama or secret, not the painting's title; only include the painting's own title if it is genuinely well-known and adds curiosity. The drama must be real and paid off in the video — never clickbait-dishonest.
- Write a YouTube description in exactly this structure, each part separated by a blank line, in this order:
  1. A 3-4 sentence summary of the painting and the hidden meanings the video reveals (no heading, just the sentences).
  2. One line with the artwork's info: "Artwork: <title> by <artist>, c. <year>."
  3. A sources/credit line using the museum and license given in the "Source:" line above (e.g. "Source: Public domain image via <museum name>, CC0.").
  4. One short engagement question inviting the viewer to imagine themselves in the scene or situation shown, in the spirit of "Would you have...?", ending in a question mark and tailored to the actual secret/danger/choice revealed in this specific video.
  5. A final subscribe line, e.g. "Follow for more hidden stories hiding in plain sight."
- Write 8-15 relevant YouTube tags (lowercase, no # symbol) mixing the artist name, painting name, art movement/period, and general art-content discovery terms.
- The "youtube" field must be a JSON object with title/description/tags fields, not a string.

You must respond by calling the "submit_narration" tool exactly once.`;

  function buildBody(extraNote) {
    return {
      model: model || DEFAULT_MODEL,
      max_tokens: 8192,
      output_config: { effort: 'low' },
      system: systemPrompt,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: imageMediaType,
                data: imageBufferForVision.toString('base64'),
              },
            },
            {
              type: 'text',
              text: `Here is the painting's museum metadata:\n\n${metadataBlock}\n\nHere are the hidden details a human editor already selected for this video (do not change their regions — just write narration for them and put them in a good order):\n\n${detailsBlock}\n\n${extraNote ? extraNote + '\n\n' : ''}Write the narration now.`,
            },
          ],
        },
      ],
      tools: [
        {
          name: 'submit_narration',
          description: 'Submit narration, ordering, and YouTube metadata for the pre-selected hidden details.',
          strict: true,
          input_schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              youtube: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  title: { type: 'string' },
                  description: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                },
                required: ['title', 'description', 'tags'],
              },
              identifyNarration: { type: 'string' },
              contextNarration: { type: 'string' },
              reveals: {
                type: 'array',
                description: `Every given detail id, exactly once each (must contain exactly ${selectedDetails.length} items), in the chosen storytelling order, with its narration.`,
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    id: { type: 'string' },
                    narration: { type: 'string' },
                  },
                  required: ['id', 'narration'],
                },
              },
              closeNarration: { type: 'string' },
            },
            required: ['youtube', 'identifyNarration', 'contextNarration', 'reveals', 'closeNarration'],
          },
        },
      ],
      tool_choice: { type: 'auto' },
    };
  }

  // 같은 제목의 그림이 매우 흔한 주제(대관식, 최후의 만찬 등)일 때, Claude가 이 특정
  // 이미지가 아니라 "이 주제를 그린 그림들에 흔한" 내용(재질/자세/조명 등)을 섞어 쓰는
  // 경우가 있습니다. 선택된 디테일(bbox 크롭 검증 완료)과 달리 IDENTIFY/CONTEXT/CLOSE는
  // 크롭 검증을 거치지 않으므로, 나레이션 전체를 실제 이미지와 한 번 더 대조하고, 문제가
  // 있으면 구체적으로 지적해서 다시 쓰게 합니다.
  const MAX_NARRATION_ATTEMPTS = 2;
  let result;
  let segments;
  let feedbackNote = '';

  for (let attempt = 1; attempt <= MAX_NARRATION_ATTEMPTS; attempt++) {
    const data = await callClaude(buildBody(feedbackNote), apiKey, { label: 'Claude 대본(선택된 디테일) API' });
    const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'submit_narration');
    if (!toolUse) {
      throw new Error('Claude 응답에서 submit_narration tool 호출을 찾지 못했습니다. 응답: ' + JSON.stringify(data));
    }

    result = toolUse.input;
    // reveals 배열이 문자열로 감싸져 오는 경우 — 파싱해서 정상 경로로 처리합니다.
    result.reveals = parseIfJsonString(result.reveals);

    // Claude가 id를 빠뜨리거나 중복 반환해도 죽지 않도록 방어적으로 재구성합니다 — 주어진
    // selectedDetails 전부가, 정확히 한 번씩, 최종 segments에 반영되는 것을 보장합니다.
    const byId = new Map(selectedDetails.map((d) => [d.id, d]));
    const seen = new Set();
    const reveals = [];
    for (const r of Array.isArray(result.reveals) ? result.reveals : []) {
      if (r && byId.has(r.id) && !seen.has(r.id) && typeof r.narration === 'string' && r.narration.trim()) {
        reveals.push({ detail: byId.get(r.id), narration: r.narration.trim() });
        seen.add(r.id);
      }
    }
    for (const d of selectedDetails) {
      if (!seen.has(d.id)) {
        console.warn(`[anthropic]   Claude가 detail id "${d.id}"의 narration을 빠뜨려 teaser로 대체합니다.`);
        reveals.push({ detail: d, narration: d.teaser });
        seen.add(d.id);
      }
    }

    const fullImageBbox = { x: 0, y: 0, w: 1, h: 1 };
    segments = [
      { narration: result.identifyNarration, focus: '그림 전체 소개', gridPosition: 'full image', bbox: { ...fullImageBbox } },
      { narration: result.contextNarration, focus: '배경/맥락 설명', gridPosition: 'full image', bbox: { ...fullImageBbox } },
      ...reveals.map(({ detail, narration }) => ({
        narration,
        focus: detail.focus,
        gridPosition: detail.gridPosition,
        bbox: { ...detail.bbox },
      })),
      { narration: result.closeNarration, focus: '마무리', gridPosition: 'full image', bbox: { ...fullImageBbox } },
    ];

    console.log(`[anthropic]   나레이션이 실제 그림과 맞는지 검증 중... (시도 ${attempt}/${MAX_NARRATION_ATTEMPTS})`);
    const issues = await verifyNarrationGrounding({ segments, imageBufferForVision, imageMediaType, apiKey, model });

    if (issues.length === 0) {
      if (attempt > 1) console.log('[anthropic]   재작성 후 검증 통과.');
      break;
    }

    console.warn(`[anthropic]   나레이션에서 그림과 맞지 않는 주장 ${issues.length}건 발견:`);
    for (const issue of issues) {
      console.warn(`[anthropic]     - segment ${issue.segmentIndex}: "${issue.problemClaim}" (실제: ${issue.whatImageActuallyShows})`);
    }

    if (attempt >= MAX_NARRATION_ATTEMPTS) {
      console.warn('[anthropic]   재시도 횟수를 다 써서, 지적된 문제가 남아있을 수 있는 채로 진행합니다 (리뷰 화면에서 한 번 더 확인하세요).');
      break;
    }

    feedbackNote = `IMPORTANT CORRECTION NEEDED: your previous attempt included these visual claims that do NOT match the actual image — do not repeat them, and do not substitute another unverified guess; describe only what's actually visible instead:\n${issues
      .map((i) => `- "${i.problemClaim}" — the image actually shows: ${i.whatImageActuallyShows}`)
      .join('\n')}`;
  }

  return { youtube: normalizeYoutube(result.youtube, painting), segments };
}

const NARRATION_GROUNDING_SYSTEM_PROMPT = `You are fact-checking narration written for a YouTube Shorts video about one specific painting, to catch any sentence that asserts a concrete visual fact (a material, an object, a pose, a light source, a color, a surface texture) that is not actually visible in the attached image.

This subject or composition may have been painted many times by many different artists across history. The narration writer sometimes reaches for a detail that is traditional or common for depictions of this subject in general — or simply confuses this specific painting with a different, more famous version of the same subject — rather than describing what this exact attached image actually shows. Your job is to catch exactly that failure mode.

For each numbered narration segment given, decide whether it contains a specific, falsifiable visual claim, and if so, whether that claim is actually true of the attached image. Ignore claims that cannot be checked by looking (the artist's name, the date, why the painting was made, symbolic meaning/interpretation) — only flag claims about what is literally depicted (materials, objects, poses, lighting, colors, textures, composition) that contradict or are not supported by the image. Do not flag a segment just because it is vague or non-visual; only flag genuine contradictions with what you can see.

You must respond by calling "report_grounding_issues" exactly once.`;

/**
 * generateNarrationForSelectedDetails()가 만든 나레이션 세그먼트(특히 bbox 크롭 검증이
 * 없는 IDENTIFY/CONTEXT/CLOSE)에 실제 그림에 없는 구체적 시각 주장이 섞여 있는지 다시
 * 한 번 이미지와 대조합니다. verifyCandidateDetails()는 크롭 하나 대 후보 하나를 보지만,
 * 여기서는 전체 이미지 하나 대 나레이션 전체 문장을 한 번에 봅니다 — 포즈/구도처럼 작은
 * 크롭 하나로는 판단하기 어려운 주장도 있기 때문입니다.
 *
 * API 호출 자체가 실패하면(네트워크/레이트리밋 등) 빈 배열을 돌려줘서 호출자가 그냥
 * 다음 단계로 넘어가게 합니다 — 이 단계는 명백한 오류를 줄이는 안전망이지, 이게 실패했다고
 * 전체 생성을 막을 정도로 중요하진 않습니다.
 */
async function verifyNarrationGrounding({ segments, imageBufferForVision, imageMediaType, apiKey, model }) {
  const narrationBlock = segments
    .map((s, i) => `${i + 1}. [${s.focus}] ${s.narration}`)
    .join('\n\n');

  const body = {
    model: model || DEFAULT_MODEL,
    max_tokens: 2048,
    output_config: { effort: 'low' },
    system: NARRATION_GROUNDING_SYSTEM_PROMPT,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: imageMediaType,
              data: imageBufferForVision.toString('base64'),
            },
          },
          {
            type: 'text',
            text: `Here are the narration segments for this specific painting:\n\n${narrationBlock}\n\nFlag any segment with a visual claim not actually supported by this image.`,
          },
        ],
      },
    ],
    tools: [
      {
        name: 'report_grounding_issues',
        description: 'Report narration segments containing visual claims not supported by the actual image.',
        strict: true,
        input_schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            issues: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  segmentIndex: { type: 'integer', description: '1-based index matching the numbered list given.' },
                  problemClaim: { type: 'string', description: 'The specific false/unsupported claim, quoted or closely paraphrased.' },
                  whatImageActuallyShows: { type: 'string' },
                },
                required: ['segmentIndex', 'problemClaim', 'whatImageActuallyShows'],
              },
            },
          },
          required: ['issues'],
        },
      },
    ],
    tool_choice: { type: 'auto' },
  };

  try {
    const data = await callClaude(body, apiKey, { label: '나레이션 사실확인 API' });
    const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'report_grounding_issues');
    const issues = parseIfJsonString(toolUse?.input?.issues);
    return Array.isArray(issues) ? issues : [];
  } catch (err) {
    console.warn(`[anthropic]   나레이션 사실확인 호출 실패, 건너뜁니다: ${err.message}`);
    return [];
  }
}



/**
 * Claude(vision)에게 실제 그림 이미지 + 메타데이터를 보여주고, 숏폼 영상 대본을 받아옵니다.
 *
 * 왜 이미지를 직접 보여주나요? 인스타그램에서 봤다는 "명화의 세부를 파고드는" 포맷을
 * 제대로 재현하려면, 실제로 그 그림에 어떤 디테일(표정, 손, 배경의 상징물, 붓터치 등)이
 * 있는지 알아야 어디를 확대할지 의미 있게 정할 수 있습니다. 메타데이터(제목/작가/연도)만
 * 가지고는 "그럴듯하지만 실제 그림과 무관한" 대본이 나올 위험이 있습니다.
 *
 * @param {object} painting - Met API의 object 응답 (title, artistDisplayName, objectDate,
 *   medium, department, culture, creditLine, objectURL 등)
 * @param {Buffer} imageBufferForVision - Claude에게 보여줄 (리사이즈된) 이미지 바이너리
 * @param {string} imageMediaType - 'image/jpeg' 등
 * @param {string} [imagePath] - imageBufferForVision과 같은 이미지가 저장된 파일 경로.
 *   있으면 대본 생성 후 각 구간의 bbox가 실제로 의도한 디테일을 보여주는지 crop해서
 *   재확인하는 2차 검증을 수행합니다 (없으면 검증을 건너뜁니다).
 * @param {Array<{id,focus,gridPosition,bbox,teaser}>} [selectedDetails] - 사람이 미리
 *   generateHiddenDetailCandidates()의 결과 중에서 고른 디테일들. 주어지면 Claude는 이
 *   디테일 자체를 새로 고르지 않고, 순서/나레이션/YouTube 메타데이터만 작성합니다
 *   (generateNarrationForSelectedDetails 참고). 생략하면 기존처럼 Claude가 디테일까지
 *   전부 자유롭게 고릅니다(자동 실행 파이프라인이 쓰는 경로).
 */
export async function generateVideoScript({ painting, imageBufferForVision, imagePath, imageMediaType, apiKey, model, selectedDetails }) {
  apiKey = apiKey?.trim();
  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY가 설정되어 있지 않습니다. GitHub Actions Secret 또는 로컬 .env를 확인하세요.');
  }

  const metadataBlock = buildMetadataBlock(painting);

  // 리뷰 화면에서 사람이 이미 후보 디테일 중 몇 개를 골라둔 경우(selectedDetails), 그
  // 디테일들의 focus/gridPosition/bbox는 이미 확정된 것으로 두고, 나레이션 작성과
  // 순서 배치만 별도 함수에 맡깁니다 — 아래 자유 선택 경로(포맷에 맞춰 Claude가 디테일
  // 자체도 직접 고르는 기존 방식)와는 완전히 다른 프롬프트/스키마를 씁니다.
  if (selectedDetails && selectedDetails.length > 0) {
    const script = await generateNarrationForSelectedDetails({
      painting,
      imageBufferForVision,
      imageMediaType,
      apiKey,
      model,
      metadataBlock,
      selectedDetails,
    });

    validateAndClampScript(script);
    for (const seg of script.segments) {
      reconcileBboxWithGridPosition(seg);
    }
    if (imagePath) {
      console.log('[anthropic] 각 구간의 확대 위치(bbox)가 실제로 맞는 디테일을 보여주는지 검증 중...');
      await verifyAndFixBboxes({ script, imagePath, imageMediaType, apiKey, model });
    }
    return script;
  }

  const systemPrompt = `You are a scriptwriter for a YouTube Shorts channel that decodes the HIDDEN MEANINGS inside famous public-domain paintings — symbols, secrets, jokes, political messages, and psychological details that most viewers would walk right past — similar in spirit to popular Instagram art-explainer accounts, but written to be read aloud as narration over a video.

You will be shown an actual photo of the painting, plus its museum metadata. Look closely at the image itself — real details you can actually see (facial expressions, gestures, hidden symbols, background elements, brushwork, light source, composition) — and build the script around what is ACTUALLY visible, not generic art-history filler.

THE MOST IMPORTANT RULE — avoid flat description: Never just describe what a detail looks like ("here we see a skull on the table"). Every single segment must explain WHY it matters: what it symbolizes, what it reveals about the subject/artist/era, what secret or joke or warning it encodes, or why art historians find it significant. If you only have a plain visual observation and no genuine interpretive angle for it, pick a different detail that you can say something revealing about. The viewer should feel like they just learned something they didn't know, not like they got a guided tour of what their own eyes already told them.

Structure the script as 7 to 10 segments, in exactly this order:
1. IDENTIFY (bbox = the whole painting): Open by clearly stating what the painting is, who painted it, and roughly when — e.g. "This is [Title], painted by [Artist] around [year]." Immediately follow with a hook that promises a hidden layer the viewer is about to discover (never just a flat ID with no hook attached).
2. CONTEXT (bbox = the whole painting or very close to it): Explain the bigger picture — what scene or moment is depicted, why the artist painted it, who it was made for, or what historical/cultural moment it belongs to. This is scene-setting, not a detail zoom yet.
3 through N-1. REVEAL (bbox = one specific real detail each): Each segment zooms into ONE real visible detail and decodes its hidden meaning — a symbol, a piece of iconography, an expression that reveals emotion or intent, a technical trick, a detail that was controversial or surprising for its time, something the artist hid as commentary or a personal signature. Vary what kind of detail you pick (don't do five faces in a row) and favor the most genuinely surprising or little-known facts you can responsibly attribute to this specific work.
Last segment. CLOSE (bbox = the whole painting again): Pull back out and tie the hidden meanings together into one closing thought that reframes the whole painting — then, only if it fits naturally, a light non-salesy nudge like "next time you see a painting, look for what it's not saying out loud."
- Only state facts you're reasonably confident about from the given metadata or well-established, uncontroversial art history. If something is debated or uncertain among art historians, say so ("some art historians believe...", "it's long been debated whether...") rather than asserting it as settled fact. Never invent specific anecdotes, quotes, or events not supported by the metadata or common knowledge about the work — an interesting TRUE detail beats an invented dramatic one every time.
- Tone: curious, a little conspiratorial — like a knowledgeable friend leaning in to tell you a secret hiding in plain sight, not a dry textbook or museum placard. Short punchy sentences. Rhetorical questions ("Notice anything strange about his hands?") are a good tool before a reveal, used sparingly.
- Narration total length across all segments: roughly 170-230 words total (this becomes ~70-95 seconds of spoken narration) — do not go far outside this range.
- Each segment's "narration" is ONE to THREE short sentences — must stand alone as a natural spoken chunk (no "as we discussed before" type references).
- For each segment, first write a "gridPosition": mentally divide the full image into a 3x3 grid (top/middle/bottom × left/center/right) and name which cell (or short span of adjacent cells, e.g. "middle-center to middle-right") contains the detail you're describing. Do this BEFORE picking numbers — it forces you to actually locate the detail instead of guessing coordinates.
- Then provide a "bbox": the region of the image to visually zoom into while that narration plays, as fractions of the full image (0.0 to 1.0), with x,y = top-left corner of the crop box and w,h = width/height of the crop box. Constraints: 0 <= x, 0 <= y, x+w <= 1, y+h <= 1, and w >= 0.12 and h >= 0.12 (never crop absurdly tiny — it will look pixelated). The IDENTIFY, CONTEXT, and CLOSE segments should use approximately the full image (x:0, y:0, w:1, h:1, or very close to it). CRITICAL: double-check that your numeric bbox is actually consistent with the gridPosition you just named — e.g. "top-left" means x and y should both be small (roughly 0.0-0.35), not somewhere else in the image. Zooming into the wrong object is the single worst mistake you can make here, worse than an imperfect narration — a viewer immediately notices when the narration says one thing and the screen shows another.
- Also write a short "focus" label (3-6 words, e.g. "her folded hands", "the storm clouds behind him") describing what that segment's crop shows — used internally, not shown to viewers.
- Write a scroll-stopping YouTube Shorts title (under 90 characters) shaped like: a punchy phrase naming the dramatic scene, danger, or stakes actually visible or revealed in the painting, then an em dash and a short twist/hook phrase, then a pipe and the artist's name at the very end — e.g. "She Poisoned Her Own Father — And Got Away With It | Artemisia Gentileschi". Lead with the visible drama or secret, not the painting's title; only include the painting's own title if it is genuinely well-known and adds curiosity. The drama must be real and paid off in the video — never clickbait-dishonest.
- Write a YouTube description in exactly this structure, each part separated by a blank line, in this order:
  1. A 3-4 sentence summary of the painting and the hidden meanings the video reveals (no heading, just the sentences).
  2. One line with the artwork's info: "Artwork: <title> by <artist>, c. <year>."
  3. A sources/credit line using the museum and license given in the "Source:" line above (e.g. "Source: Public domain image via <museum name>, CC0.").
  4. One short engagement question inviting the viewer to imagine themselves in the scene or situation shown, in the spirit of "Would you have...?", ending in a question mark and tailored to the actual secret/danger/choice revealed in this specific video.
  5. A final subscribe line, e.g. "Follow for more hidden stories hiding in plain sight."
- Write 8-15 relevant YouTube tags (lowercase, no # symbol) mixing the artist name, painting name, art movement/period, and general art-content discovery terms (e.g. "art history", "hidden meaning", "famous paintings", "art explained").
- The "youtube" field must be a JSON object with title/description/tags fields, and "segments" must be a JSON array — never a string.

You must respond by calling the "submit_script" tool exactly once.`;

  const body = {
    model: model || DEFAULT_MODEL,
    max_tokens: 8192,
    output_config: { effort: 'low' },
    system: systemPrompt,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: imageMediaType,
              data: imageBufferForVision.toString('base64'),
            },
          },
          {
            type: 'text',
            text: `Here is the painting's museum metadata:\n\n${metadataBlock}\n\nWrite the Shorts script now.`,
          },
        ],
      },
    ],
    tools: [
      {
        name: 'submit_script',
        description: 'Submit the finished short-form video script.',
        strict: true,
        input_schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            youtube: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string' },
                description: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
              },
              required: ['title', 'description', 'tags'],
            },
            segments: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  narration: { type: 'string' },
                  focus: { type: 'string' },
                  gridPosition: { type: 'string' },
                  bbox: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      x: { type: 'number' },
                      y: { type: 'number' },
                      w: { type: 'number' },
                      h: { type: 'number' },
                    },
                    required: ['x', 'y', 'w', 'h'],
                  },
                },
                required: ['narration', 'focus', 'gridPosition', 'bbox'],
              },
            },
          },
          required: ['youtube', 'segments'],
        },
      },
    ],
    tool_choice: { type: 'auto' },
  };

  const data = await callClaude(body, apiKey, { label: 'Claude API' });
  const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'submit_script');
  if (!toolUse) {
    throw new Error('Claude 응답에서 submit_script tool 호출을 찾지 못했습니다. 응답: ' + JSON.stringify(data));
  }

  const script = toolUse.input;
  // 중첩 필드가 문자열로 감싸져 오는 경우를 먼저 바로잡습니다.
  script.segments = parseIfJsonString(script.segments);
  if (Array.isArray(script.segments)) {
    for (const seg of script.segments) {
      if (seg && seg.bbox) seg.bbox = parseIfJsonString(seg.bbox);
    }
  }
  script.youtube = normalizeYoutube(script.youtube, painting);

  validateAndClampScript(script);

  for (const seg of script.segments) {
    reconcileBboxWithGridPosition(seg);
  }

  if (imagePath) {
    console.log('[anthropic] 각 구간의 확대 위치(bbox)가 실제로 맞는 디테일을 보여주는지 검증 중...');
    await verifyAndFixBboxes({ script, imagePath, imageMediaType, apiKey, model });
  }

  return script;
}

export function isNearFullImageBbox(b) {
  return b.w >= 0.9 && b.h >= 0.9;
}

// 3x3 그리드 라벨("top-left", "middle-center to middle-right" 등)을 x/y 비율 범위로
// 해석합니다. 라벨에서 행/열 키워드를 하나도 못 찾으면(자유 형식 텍스트 등) null을
// 반환해서 이 검사를 건너뛰게 합니다.
export function parseGridPosition(text) {
  const t = (text || '').toLowerCase();
  const cols = [];
  if (/\bleft\b/.test(t)) cols.push([0, 1 / 3]);
  if (/\bcenter\b/.test(t)) cols.push([1 / 3, 2 / 3]);
  if (/\bright\b/.test(t)) cols.push([2 / 3, 1]);
  const rows = [];
  if (/\btop\b/.test(t)) rows.push([0, 1 / 3]);
  if (/\bmiddle\b/.test(t)) rows.push([1 / 3, 2 / 3]);
  if (/\bbottom\b/.test(t)) rows.push([2 / 3, 1]);
  if (!cols.length || !rows.length) return null;

  return {
    colRange: [Math.min(...cols.map((c) => c[0])), Math.max(...cols.map((c) => c[1]))],
    rowRange: [Math.min(...rows.map((r) => r[0])), Math.max(...rows.map((r) => r[1]))],
  };
}

// Claude가 gridPosition은 (예) "top-left"라고 적어놓고 실제 bbox 숫자는 화면 반대편을
// 가리키는 경우가 있습니다 — 시스템 프롬프트에서 둘을 맞춰보라고 지시하긴 하지만 항상
// 지켜지지는 않습니다. 여기서는 API 호출 없이 코드로 즉시 확인해서, bbox 중심이 라벨이
// 말하는 그리드 칸 밖에 있으면 같은 크기(w,h)를 유지한 채 중심을 그 칸 가운데로
// 옮깁니다. "완전히 엉뚱한 곳"을 확대하는 가장 심한 사례를 API 검증 이전에 이미
// 걸러내기 위한 무료 안전장치입니다.
export function reconcileBboxWithGridPosition(seg) {
  const b = seg.bbox;
  if (isNearFullImageBbox(b)) return; // IDENTIFY/CONTEXT/CLOSE는 검사 대상 아님

  const grid = parseGridPosition(seg.gridPosition);
  if (!grid) return;

  const TOLERANCE = 0.05;
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const inCol = cx >= grid.colRange[0] - TOLERANCE && cx <= grid.colRange[1] + TOLERANCE;
  const inRow = cy >= grid.rowRange[0] - TOLERANCE && cy <= grid.rowRange[1] + TOLERANCE;
  if (inCol && inRow) return;

  const before = { ...b };
  const targetCx = (grid.colRange[0] + grid.colRange[1]) / 2;
  const targetCy = (grid.rowRange[0] + grid.rowRange[1]) / 2;
  seg.bbox = clampBbox({ x: targetCx - b.w / 2, y: targetCy - b.h / 2, w: b.w, h: b.h });
  console.log(
    `[anthropic]   gridPosition("${seg.gridPosition}")과 bbox 불일치 감지, 좌표 보정: "${seg.focus}" ${JSON.stringify(before)} -> ${JSON.stringify(seg.bbox)}`
  );
}

// Claude가 지시를 완벽히 안 지켰을 경우를 대비한 안전장치 — bbox를 이미지 범위 안으로
// clamp하고, 너무 작은 crop을 최소 크기로 보정합니다. (ffmpeg 단계에서 이상한 값으로
// 죽는 것보다 여기서 미리 방어하는 게 낫습니다.)
function validateAndClampScript(script) {
  if (!Array.isArray(script.segments) || script.segments.length === 0) {
    // 이건 "이 그림 자체가 문제"인 경우입니다 (예: 누드가 포함된 종교화/신화화 등 민감한
    // 소재라 Claude가 조심스러워져서 빈 응답을 준 경우) — generate-video.mjs가 이 코드를
    // 보고 "이 그림만 건너뛰고 다른 그림으로 재시도"할지, 아니면 과금/네트워크 등 그림과
    // 무관한 문제라 재시도 없이 바로 실패시킬지를 구분합니다.
    throw Object.assign(new Error('Claude가 segments를 비워서 반환했습니다.'), { code: 'CONTENT_REFUSAL' });
  }
  for (const seg of script.segments) {
    seg.bbox = clampBbox(seg.bbox);
  }
}

const VERIFY_SYSTEM_PROMPT = `You are doing quality control on a video script that zooms into specific regions of a painting while narration describes a detail. For each check, you'll see the full painting, then a cropped preview of the region currently selected for one segment, along with what that segment's narration/focus claims is shown there.

Be strict: if the crop shows the wrong object, is centered on the wrong part of the painting, or only barely/partially captures the intended detail, that is a failure — viewers will immediately notice when the narration describes one thing and the screen shows another. In that case set "matches" to false and provide a corrected "bbox" (fractions 0.0-1.0 of the full image; x,y = top-left corner, w,h = width/height; keep w and h at least 0.12) that actually captures the described detail, by looking again at the full image. If the crop genuinely does show the right thing, set "matches" to true and return the same bbox unchanged.

You must respond by calling "confirm_or_fix_bbox" exactly once.`;

// 세그먼트별로 "실제 크롭이 focus/narration이 말하는 디테일을 보여주는가"를 2차로
// 검증합니다. 예: 나레이션은 다람쥐를 가리키는데 bbox는 사람 손 부분을 확대하는 식의
// 오류(모델이 위치를 잘못 짚는 흔한 실수)를 잡기 위한 단계입니다. 전체 화면을 쓰는
// IDENTIFY/CONTEXT/CLOSE 세그먼트는 애초에 틀릴 여지가 없으니 건너뜁니다.
// 한 번 "틀렸다"고 판정된 bbox에 대해 모델이 내놓는 첫 보정값도 틀릴 수 있습니다
// (같은 종류의 좌표 추정 실수를 반복하는 경우가 흔함). 보정 후 재검증 없이 그냥
// 받아들이면 "고쳤다고 생각했는데 여전히 엉뚱한 곳"이 나올 수 있어서, 보정된 bbox를
// 다시 크롭해서 한 번 더 확인하는 것까지 총 MAX_VERIFY_ATTEMPTS번 반복합니다.
const MAX_VERIFY_ATTEMPTS = 3;

async function verifyAndFixBboxes({ script, imagePath, imageMediaType, apiKey, model }) {
  const { width: imgWidth, height: imgHeight } = await getImageDimensions(imagePath);
  const fullImageBase64 = fs.readFileSync(imagePath).toString('base64');

  for (const seg of script.segments) {
    if (isNearFullImageBbox(seg.bbox)) continue;

    for (let attempt = 1; attempt <= MAX_VERIFY_ATTEMPTS; attempt++) {
      const b = seg.bbox;
      const cropPath = path.join(os.tmpdir(), `bbox-check-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
      try {
        await cropStill({ imagePath, bbox: b, imgWidth, imgHeight, outPath: cropPath });
        const cropBase64 = fs.readFileSync(cropPath).toString('base64');

        const body = {
          model: model || DEFAULT_MODEL,
          max_tokens: 2048,
          output_config: { effort: 'low' },
          system: VERIFY_SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Full painting, for reference:' },
                { type: 'image', source: { type: 'base64', media_type: imageMediaType, data: fullImageBase64 } },
                {
                  type: 'text',
                  text: `Cropped preview currently selected for this segment. Focus: "${seg.focus}". Narration: "${seg.narration}". Current bbox: x=${b.x.toFixed(3)}, y=${b.y.toFixed(3)}, w=${b.w.toFixed(3)}, h=${b.h.toFixed(3)}.`,
                },
                { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: cropBase64 } },
                { type: 'text', text: 'Does the cropped preview correctly show the described detail? Confirm or fix the bbox.' },
              ],
            },
          ],
          tools: [
            {
              name: 'confirm_or_fix_bbox',
              description: 'Confirm the current crop is correct, or provide a corrected bbox.',
              strict: true,
              input_schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  matches: { type: 'boolean' },
                  bbox: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      x: { type: 'number' },
                      y: { type: 'number' },
                      w: { type: 'number' },
                      h: { type: 'number' },
                    },
                    required: ['x', 'y', 'w', 'h'],
                  },
                },
                required: ['matches', 'bbox'],
              },
            },
          ],
          tool_choice: { type: 'auto' },
        };

        const data = await callClaude(body, apiKey, { label: 'bbox 검증 API' });
        const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'confirm_or_fix_bbox');
        if (!toolUse) {
          throw new Error('검증 응답에서 confirm_or_fix_bbox tool 호출을 찾지 못했습니다.');
        }

        const result = toolUse.input;
        const fixed = clampBbox(parseIfJsonString(result.bbox));

        if (result.matches !== false) {
          seg.bbox = fixed;
          break; // 통과 — 이 세그먼트는 더 이상 재확인할 필요 없음
        }

        console.log(
          `[anthropic]   bbox 보정 (시도 ${attempt}/${MAX_VERIFY_ATTEMPTS}): "${seg.focus}" ${JSON.stringify(b)} -> ${JSON.stringify(fixed)}`
        );
        seg.bbox = fixed;
        // matches:false면 다음 attempt에서 이 새 bbox를 다시 크롭해서 재확인합니다.
        // 마지막 attempt까지 계속 틀리면 그냥 마지막 보정값을 채택하고 넘어갑니다.
      } catch (err) {
        // 검증 자체가 실패해도(네트워크/레이트리밋 등) 원래 bbox를 그대로 쓰고 넘어갑니다 —
        // 전체 파이프라인을 죽일 이유는 아닙니다.
        console.warn(`[anthropic]   bbox 검증 실패, 원래 값 유지 ("${seg.focus}"): ${err.message}`);
        break;
      } finally {
        fs.rmSync(cropPath, { force: true });
      }
    }
  }
}

/**
 * verifyAndFixBboxes()와 거의 같지만, "원본 bbox 비율 그대로" 미리보기를 보여주는 대신
 * 실제 최종 영상 렌더링과 똑같이(가로/세로를 outputWidth:outputHeight로 꽉 채우기 위해
 * 강제로 자르는 단계까지 포함한) 미리보기를 만들어서 확인합니다. "두 편으로 나누기"로
 * 만든 세로용(9:16) 쇼츠 두 편을 합쳐 가로(16:9) 일반 동영상을 만들 때, 세로 기준으로는
 * 멀쩩해 보이던 bbox가 가로로 강제 크롭하면 의도한 디테일이 화면 밖으로 잘려나가는 경우를
 * 잡아서 보정하기 위한 용도입니다. script.json에 저장된 세로용 bbox는 그대로 두고(이
 * 함수는 호출자가 넘긴 segments 배열만 직접 수정합니다), 가로 전용 사본에 대해서만 씁니다.
 */
export async function verifyAndFixBboxesForAspect({ segments, imagePath, imageMediaType, apiKey, model, outputWidth, outputHeight }) {
  const { width: imgWidth, height: imgHeight } = await getImageDimensions(imagePath);
  const fullImageBase64 = fs.readFileSync(imagePath).toString('base64');

  for (const seg of segments) {
    if (isNearFullImageBbox(seg.bbox)) continue;

    for (let attempt = 1; attempt <= MAX_VERIFY_ATTEMPTS; attempt++) {
      const b = seg.bbox;
      const cropPath = path.join(os.tmpdir(), `bbox-check-landscape-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`);
      try {
        await cropStillCover({ imagePath, bbox: b, imgWidth, imgHeight, outputWidth, outputHeight, outPath: cropPath });
        const cropBase64 = fs.readFileSync(cropPath).toString('base64');

        const body = {
          model: model || DEFAULT_MODEL,
          max_tokens: 2048,
          output_config: { effort: 'low' },
          system: VERIFY_SYSTEM_PROMPT,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Full painting, for reference:' },
                { type: 'image', source: { type: 'base64', media_type: imageMediaType, data: fullImageBase64 } },
                {
                  type: 'text',
                  text: `Cropped preview currently selected for this segment (already force-cropped to a ${outputWidth}x${outputHeight} landscape frame, matching how it will actually appear). Focus: "${seg.focus}". Narration: "${seg.narration}". Current bbox: x=${b.x.toFixed(3)}, y=${b.y.toFixed(3)}, w=${b.w.toFixed(3)}, h=${b.h.toFixed(3)}.`,
                },
                { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: cropBase64 } },
                { type: 'text', text: 'Does the cropped preview correctly show the described detail? Confirm or fix the bbox.' },
              ],
            },
          ],
          tools: [
            {
              name: 'confirm_or_fix_bbox',
              description: 'Confirm the current crop is correct, or provide a corrected bbox.',
              strict: true,
              input_schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  matches: { type: 'boolean' },
                  bbox: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      x: { type: 'number' },
                      y: { type: 'number' },
                      w: { type: 'number' },
                      h: { type: 'number' },
                    },
                    required: ['x', 'y', 'w', 'h'],
                  },
                },
                required: ['matches', 'bbox'],
              },
            },
          ],
          tool_choice: { type: 'auto' },
        };

        const data = await callClaude(body, apiKey, { label: '가로 비율 bbox 검증 API' });
        const toolUse = data.content?.find((block) => block.type === 'tool_use' && block.name === 'confirm_or_fix_bbox');
        if (!toolUse) {
          throw new Error('검증 응답에서 confirm_or_fix_bbox tool 호출을 찾지 못했습니다.');
        }

        const result = toolUse.input;
        const fixed = clampBbox(parseIfJsonString(result.bbox));

        if (result.matches !== false) {
          seg.bbox = fixed;
          break;
        }

        console.log(
          `[anthropic]   가로용 bbox 보정 (시도 ${attempt}/${MAX_VERIFY_ATTEMPTS}): "${seg.focus}" ${JSON.stringify(b)} -> ${JSON.stringify(fixed)}`
        );
        seg.bbox = fixed;
      } catch (err) {
        console.warn(`[anthropic]   가로용 bbox 검증 실패, 원래 값 유지 ("${seg.focus}"): ${err.message}`);
        break;
      } finally {
        fs.rmSync(cropPath, { force: true });
      }
    }
  }
}
