/**
 * Style preset definitions for short-form video generation.
 *
 * Each preset drives both the Gemini prompt (tone, pacing instructions) and
 * the downstream video renderer (transitions, music, visual treatment).
 */

import type { VideoStylePreset } from '../../../shared/types/index.js';

// ─────────────────────────────────────────────────────────────────────────────
// Extended preset shape (superset of VideoStylePreset with scripting hints)
// ─────────────────────────────────────────────────────────────────────────────

export interface ScriptStylePreset extends VideoStylePreset {
  /** Human-readable label shown in the UI */
  displayName: string;
  /** Short description of the aesthetic and use-case */
  description: string;
  /** Inclusive target duration range in seconds */
  durationRange: { min: number; max: number };
  /** Describes the visual mood (forwarded to prompt templates) */
  visualTone: string;
  /** Music style guidance for the audio engine */
  musicStyle: string;
  /** Narrative pacing: controls sentence length and cut frequency */
  pacing: 'slow' | 'medium' | 'fast' | 'very-fast';
  /** Transition style references */
  transitions: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Preset definitions
// ─────────────────────────────────────────────────────────────────────────────

export const LUXURY_BEAUTY_PRESET: ScriptStylePreset = {
  id: 'luxury-beauty',
  name: 'luxury-beauty',
  displayName: '럭셔리 뷰티',
  description: '고급스러운 분위기의 뷰티 제품 영상. 우아한 색감과 느린 컷으로 프리미엄 이미지를 강조합니다.',
  aspectRatio: '9:16',
  resolution: '1080p',
  colorGrading: 'curves=r=\'0/0 0.25/0.22 0.75/0.78 1/1\':g=\'0/0 0.25/0.24 0.75/0.76 1/1\':b=\'0/0 0.25/0.28 0.75/0.72 1/1\'',
  fps: 30,
  fontFamily: 'Playfair Display',
  primaryColor: '#C9A96E',
  secondaryColor: '#1A1A1A',
  styleDirectives: [
    '고급스럽고 세련된 영상미',
    '부드러운 보케 배경',
    '자연광과 골드 조명 사용',
    '느린 줌인 트랜지션',
    '미니멀한 자막 디자인',
  ],
  durationRange: { min: 30, max: 60 },
  visualTone: '따뜻하고 골든한 색감, 크리미한 하이라이트, 딥 섀도우',
  musicStyle: '앰비언트 재즈, 소프트 피아노, BPM 70-90',
  pacing: 'slow',
  transitions: ['cross-dissolve', 'slow-push', 'fade-to-white'],
};

export const CASUAL_REVIEW_PRESET: ScriptStylePreset = {
  id: 'casual-review',
  name: 'casual-review',
  displayName: '캐주얼 리뷰',
  description: '친근하고 솔직한 제품 리뷰 영상. 일상적인 톤으로 신뢰감을 주고 구매 전환을 유도합니다.',
  aspectRatio: '9:16',
  resolution: '1080p',
  colorGrading: 'eq=brightness=0.02:saturation=1.1:contrast=1.05',
  fps: 30,
  fontFamily: 'Noto Sans KR',
  primaryColor: '#FF6B6B',
  secondaryColor: '#FFFFFF',
  styleDirectives: [
    '자연스럽고 친근한 분위기',
    '핸드헬드 카메라 무브먼트',
    '밝고 생생한 색감',
    '빠른 컷 편집',
    '말풍선 형태 자막',
  ],
  durationRange: { min: 15, max: 45 },
  visualTone: '밝고 생생한 색감, 따뜻한 화이트 밸런스',
  musicStyle: '팝 인스트루멘탈, 업비트, BPM 110-130',
  pacing: 'fast',
  transitions: ['jump-cut', 'swipe-left', 'zoom-out'],
};

export const TUTORIAL_PRESET: ScriptStylePreset = {
  id: 'tutorial',
  name: 'tutorial',
  displayName: '튜토리얼',
  description: '단계별 사용법을 설명하는 교육 영상. 명확한 자막과 시각적 가이드로 이해도를 높입니다.',
  aspectRatio: '9:16',
  resolution: '1080p',
  colorGrading: 'eq=brightness=0.03:saturation=1.05:contrast=1.02',
  fps: 30,
  fontFamily: 'Noto Sans KR',
  primaryColor: '#4ECDC4',
  secondaryColor: '#2C2C2C',
  styleDirectives: [
    '명확하고 깔끔한 영상 구성',
    '번호 표시 자막 (Step 1, 2, 3)',
    '클로즈업 쇼트 활용',
    '화살표 및 하이라이트 그래픽',
    '일정한 조명 환경',
  ],
  durationRange: { min: 30, max: 90 },
  visualTone: '클린 화이트, 뉴트럴 배경, 제품 중심 조명',
  musicStyle: '경쾌한 팝, 집중력 유지, BPM 100-115',
  pacing: 'medium',
  transitions: ['cut', 'slide-up', 'wipe-right'],
};

export const BEFORE_AFTER_PRESET: ScriptStylePreset = {
  id: 'before-after',
  name: 'before-after',
  displayName: '비포 애프터',
  description: '제품 사용 전후를 극적으로 비교하는 변신 영상. 강렬한 대비로 제품 효과를 직관적으로 전달합니다.',
  aspectRatio: '9:16',
  resolution: '1080p',
  colorGrading: 'split-tone: before=desaturate,after=vibrant',
  fps: 30,
  fontFamily: 'Noto Sans KR',
  primaryColor: '#6C63FF',
  secondaryColor: '#FF6584',
  styleDirectives: [
    '스플릿 스크린 효과',
    '극적인 전/후 대비',
    '"BEFORE" / "AFTER" 텍스트 오버레이',
    '변신 순간 슬로우 모션',
    '임팩트 효과음',
  ],
  durationRange: { min: 15, max: 30 },
  visualTone: '비포: 차갑고 탁한 색감, 애프터: 생생하고 따뜻한 색감',
  musicStyle: '드라마틱 빌드업, BPM 90-120, 임팩트 효과음',
  pacing: 'fast',
  transitions: ['flash-cut', 'split-screen-reveal', 'morph'],
};

export const ASMR_UNBOXING_PRESET: ScriptStylePreset = {
  id: 'asmr-unboxing',
  name: 'asmr-unboxing',
  displayName: 'ASMR 언박싱',
  description: '제품 언박싱 과정을 ASMR 감성으로 담은 영상. 촉각적인 사운드와 세밀한 질감 표현으로 구매 욕구를 자극합니다.',
  aspectRatio: '9:16',
  resolution: '1080p',
  colorGrading: 'curves=r=\'0/0 0.25/0.23 0.75/0.77 1/1\':g=\'0/0 0.25/0.24 0.75/0.76 1/1\':b=\'0/0 0.25/0.26 0.75/0.74 1/1\'',
  fps: 60,
  fontFamily: 'Noto Serif KR',
  primaryColor: '#D4A5A5',
  secondaryColor: '#8B7355',
  styleDirectives: [
    '익스트림 클로즈업으로 질감 강조',
    '느리고 의도적인 움직임',
    'ASMR 사운드 설계 (포장지 소리, 클릭감 등)',
    '자막 최소화 (제품명과 가격만)',
    '파스텔 및 뉴트럴 배경',
  ],
  durationRange: { min: 30, max: 60 },
  visualTone: '크리미하고 따뜻한 파스텔, 소프트 디퓨즈 조명, 매크로 질감',
  musicStyle: '소프트 앰비언트, 자연 소리, 제품 ASMR 사운드 믹스',
  pacing: 'slow',
  transitions: ['slow-dissolve', 'soft-zoom', 'fade'],
};

// ─────────────────────────────────────────────────────────────────────────────
// Registry map
// ─────────────────────────────────────────────────────────────────────────────

export const STYLE_PRESET_REGISTRY = new Map<string, ScriptStylePreset>([
  [LUXURY_BEAUTY_PRESET.id, LUXURY_BEAUTY_PRESET],
  [CASUAL_REVIEW_PRESET.id, CASUAL_REVIEW_PRESET],
  [TUTORIAL_PRESET.id, TUTORIAL_PRESET],
  [BEFORE_AFTER_PRESET.id, BEFORE_AFTER_PRESET],
  [ASMR_UNBOXING_PRESET.id, ASMR_UNBOXING_PRESET],
]);

/**
 * Resolves a style preset by id. Falls back to CASUAL_REVIEW_PRESET
 * if the id is unknown, so callers always receive a valid preset.
 */
export function getStylePreset(id: string): ScriptStylePreset {
  return STYLE_PRESET_REGISTRY.get(id) ?? CASUAL_REVIEW_PRESET;
}

export type StylePresetId =
  | 'luxury-beauty'
  | 'casual-review'
  | 'tutorial'
  | 'before-after'
  | 'asmr-unboxing';
