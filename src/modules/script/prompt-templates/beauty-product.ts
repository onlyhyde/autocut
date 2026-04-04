/**
 * Prompt template for beauty product short-form video scripts.
 *
 * Generates a structured system + user prompt pair for Gemini 2.5 Pro.
 * The output is constrained to JSON matching the VideoScript schema.
 *
 * Default language: Korean (ko)
 */

// ─────────────────────────────────────────────────────────────────────────────
// Template input / output types
// ─────────────────────────────────────────────────────────────────────────────

export interface BeautyProductTemplateVars {
  productName: string;
  brandName: string;
  /** e.g. '스킨케어', '메이크업', '헤어케어', '바디케어' */
  category: string;
  /** Trending keywords that should appear naturally in the script */
  trendKeywords: string[];
  /** Target total duration in seconds */
  targetDuration: number;
  /** Style preset id — adjusts tone and pacing instructions */
  style: string;
  /** Script language. Defaults to 'ko' */
  locale?: string;
  /** Optional product tagline or marketing copy */
  tagline?: string;
  /** Optional product features to highlight */
  features?: string[];
}

/** Shape expected in the JSON-mode response from Gemini */
export interface GeminiScriptResponse {
  title: string;
  description: string;
  segments: Array<{
    index: number;
    narration: string;
    caption: string;
    durationSeconds: number;
    visualPrompt: string;
    brollKeywords: string[];
  }>;
  estimatedDurationSeconds: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// JSON schema injected into the prompt for structured output
// ─────────────────────────────────────────────────────────────────────────────

const RESPONSE_JSON_SCHEMA = `
{
  "title": "string (최대 80자, 영상 제목)",
  "description": "string (최대 200자, 플랫폼 업로드용 설명)",
  "segments": [
    {
      "index": "number (0부터 시작하는 순서)",
      "narration": "string (TTS 나레이션 텍스트)",
      "caption": "string (화면 자막 텍스트, 최대 30자)",
      "durationSeconds": "number (해당 세그먼트 재생 시간(초))",
      "visualPrompt": "string (영상 생성 모델에게 전달되는 시각적 지시사항)",
      "brollKeywords": ["string (B롤 검색 키워드)"]
    }
  ],
  "estimatedDurationSeconds": "number (전체 예상 재생 시간(초))"
}`.trim();

// ─────────────────────────────────────────────────────────────────────────────
// Style-aware tone instructions
// ─────────────────────────────────────────────────────────────────────────────

const STYLE_TONE_MAP: Record<string, string> = {
  'luxury-beauty':
    '고급스럽고 세련된 언어 사용. 문장은 짧고 우아하게. 브랜드 권위를 강조. 과장 없이 품격 있게.',
  'casual-review':
    '친근하고 솔직한 말투. 실제 사용자 경험처럼 자연스럽게. 공감대 형성 후 효능 설명. 구어체 허용.',
  'tutorial':
    '명확하고 단계적인 설명. 번호 순서 준수. 전문 용어는 쉽게 풀어서. 행동 유도 문구 포함.',
  'before-after':
    '극적인 대비 강조. "전에는" / "지금은" 구조 활용. 변화와 결과에 집중. 감정적 임팩트 극대화.',
  'asmr-unboxing':
    '나레이션 최소화. 제품의 질감과 패키징을 감각적으로 묘사. 조용하고 침착한 어조. 감각적 언어 사용.',
};

function getToneInstruction(style: string): string {
  return STYLE_TONE_MAP[style] ?? STYLE_TONE_MAP['casual-review']!;
}

// ─────────────────────────────────────────────────────────────────────────────
// Segment count guidance based on duration
// ─────────────────────────────────────────────────────────────────────────────

function getSegmentGuidance(targetDuration: number): string {
  if (targetDuration <= 15) {
    return '세그먼트 2-3개. 각 5-7초. 핵심 메시지 1개에 집중.';
  }
  if (targetDuration <= 30) {
    return '세그먼트 3-4개. 각 7-10초. 훅 → 핵심효능 → CTA 구조.';
  }
  if (targetDuration <= 60) {
    return '세그먼트 4-6개. 각 8-12초. 훅 → 문제제기 → 솔루션 → 효능 → CTA 구조.';
  }
  return '세그먼트 6-9개. 각 8-12초. 훅 → 브랜드 소개 → 문제 → 솔루션 → 사용법 → 효능 → 사회적 증거 → CTA 구조.';
}

// ─────────────────────────────────────────────────────────────────────────────
// Template function
// ─────────────────────────────────────────────────────────────────────────────

export interface PromptPair {
  systemPrompt: string;
  userPrompt: string;
}

/**
 * Builds a Gemini system + user prompt pair for beauty product video scripts.
 */
export function buildBeautyProductPrompt(vars: BeautyProductTemplateVars): PromptPair {
  const locale = vars.locale ?? 'ko';
  const toneInstruction = getToneInstruction(vars.style);
  const segmentGuidance = getSegmentGuidance(vars.targetDuration);
  const trendKeywordsStr = vars.trendKeywords.join(', ');
  const featuresStr = vars.features && vars.features.length > 0
    ? `주요 특징: ${vars.features.join(' / ')}`
    : '';
  const taglineStr = vars.tagline ? `태그라인: "${vars.tagline}"` : '';

  const systemPrompt = [
    `당신은 숏폼 뷰티 콘텐츠 전문 스크립트 작가입니다.`,
    `TikTok, YouTube Shorts, Instagram Reels 플랫폼에 최적화된 ${locale === 'ko' ? '한국어' : locale} 영상 스크립트를 작성합니다.`,
    ``,
    `## 핵심 원칙`,
    `- 첫 3초 안에 시청자의 시선을 사로잡는 강력한 훅 작성`,
    `- 트렌드 키워드를 자연스럽게 녹여내어 알고리즘 노출 극대화`,
    `- 각 세그먼트는 독립적으로 이해되면서도 전체 흐름에 기여`,
    `- CTA(콜투액션)는 항상 마지막 세그먼트에 포함`,
    `- 나레이션은 실제 TTS 음성으로 읽히므로 자연스러운 구어체 사용`,
    `- 시각 프롬프트는 AI 영상 생성 모델이 이해할 수 있는 명확한 영어로 작성`,
    ``,
    `## 출력 형식`,
    `반드시 아래 JSON 스키마를 준수하는 유효한 JSON만 출력하세요. 마크다운 코드 블록 없이 순수 JSON만:`,
    RESPONSE_JSON_SCHEMA,
  ].join('\n');

  const userPrompt = [
    `## 영상 스크립트 작성 요청`,
    ``,
    `### 제품 정보`,
    `- 브랜드: ${vars.brandName}`,
    `- 제품명: ${vars.productName}`,
    `- 카테고리: ${vars.category}`,
    ...(taglineStr ? [`- ${taglineStr}`] : []),
    ...(featuresStr ? [`- ${featuresStr}`] : []),
    ``,
    `### 트렌드 키워드`,
    `다음 키워드를 스크립트에 자연스럽게 녹여주세요: ${trendKeywordsStr}`,
    ``,
    `### 제작 조건`,
    `- 스타일: ${vars.style}`,
    `- 목표 길이: ${vars.targetDuration}초`,
    `- 언어: ${locale === 'ko' ? '한국어' : locale}`,
    `- 세그먼트 구성: ${segmentGuidance}`,
    ``,
    `### 톤 & 매너`,
    toneInstruction,
    ``,
    `### 시각 프롬프트 작성 가이드`,
    `각 세그먼트의 visualPrompt는 영어로 작성하고 다음 요소를 포함하세요:`,
    `- 카메라 앵글 (close-up, medium shot, overhead, etc.)`,
    `- 조명 (soft diffused light, golden hour, studio lighting, etc.)`,
    `- 제품 배치 및 배경`,
    `- 움직임 (slow zoom, pan, static, etc.)`,
    ``,
    `위 조건을 모두 반영한 JSON 스크립트를 작성하세요.`,
  ].join('\n');

  return { systemPrompt, userPrompt };
}
