/**
 * Subtitle Generator
 *
 * Generates subtitles in three formats from a VideoScript:
 *   - ASS (Advanced SubStation Alpha) — styled, for ffmpeg burn-in
 *   - SRT (SubRip Text) — for platform closed captions
 *   - WebVTT — for web-based playback and platform CC
 *
 * Timestamps are derived from each segment's `durationSeconds`.
 * Cumulative start time is computed sequentially across segments.
 */

import type { VideoScript, ScriptSegment } from '../../shared/types/index.js';

// ─────────────────────────────────────────────────────────────────────────────
// Subtitle style interface
// ─────────────────────────────────────────────────────────────────────────────

export interface SubtitleStyle {
  /** Font family name (e.g. "Arial", "Noto Sans KR") */
  fontFamily: string;
  /** Font size in points */
  fontSize: number;
  /** Primary text colour in ASS &HAABBGGRR hex (Alpha, Blue, Green, Red) */
  primaryColour: string;
  /** Outline colour (ASS &HAABBGGRR) */
  outlineColour: string;
  /** Back/shadow colour (ASS &HAABBGGRR) — semi-transparent box */
  backColour: string;
  /** Outline thickness in pixels */
  outlineSize: number;
  /** Shadow depth in pixels */
  shadowSize: number;
  /** Bold (1 = bold, 0 = normal) */
  bold: number;
  /** Alignment (ASS numpad notation: 2 = bottom center) */
  alignment: number;
  /** Horizontal margin in pixels */
  marginH: number;
  /** Vertical margin from edge in pixels */
  marginV: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Default beauty-oriented style
// Clean white text, semi-transparent dark background box, bottom center
// ─────────────────────────────────────────────────────────────────────────────

export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = {
  fontFamily: 'Noto Sans',
  fontSize: 48,
  primaryColour: '&H00FFFFFF',  // White, fully opaque
  outlineColour: '&H00000000',  // Black outline
  backColour: '&H80000000',     // 50% transparent black background box
  outlineSize: 2,
  shadowSize: 1,
  bold: 1,
  alignment: 2,                  // Bottom center (ASS numpad)
  marginH: 40,
  marginV: 60,
};

// ─────────────────────────────────────────────────────────────────────────────
// Timestamp formatters
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Formats seconds into ASS timestamp: H:MM:SS.cs (centiseconds)
 */
function toAssTimestamp(totalSeconds: number): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = Math.floor(totalSeconds % 60);
  const cs = Math.round((totalSeconds % 1) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/**
 * Formats seconds into SRT/VTT timestamp: HH:MM:SS,ms
 * @param comma - use comma separator (SRT) vs dot (VTT)
 */
function toSrtTimestamp(totalSeconds: number, comma = true): string {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = Math.floor(totalSeconds % 60);
  const ms = Math.round((totalSeconds % 1) * 1000);
  const sep = comma ? ',' : '.';
  return (
    `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}${sep}${String(ms).padStart(3, '0')}`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Segment timing
// ─────────────────────────────────────────────────────────────────────────────

interface TimedSegment {
  index: number;
  text: string;
  startSeconds: number;
  endSeconds: number;
}

/**
 * Converts a VideoScript's segments into timed entries.
 * Each segment's caption is used as the display text.
 * A 50ms gap is inserted between adjacent captions to prevent flicker.
 */
function buildTimedSegments(script: VideoScript): TimedSegment[] {
  const GAP_S = 0.05;
  let cursor = 0;
  const timed: TimedSegment[] = [];

  for (const seg of script.segments) {
    const start = cursor;
    const end = cursor + seg.durationSeconds - GAP_S;
    timed.push({
      index: seg.index + 1, // subtitle indices are 1-based
      text: seg.caption,
      startSeconds: start,
      endSeconds: Math.max(end, start + 0.1),
    });
    cursor += seg.durationSeconds;
  }

  return timed;
}

// ─────────────────────────────────────────────────────────────────────────────
// ASS generator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generates a complete ASS subtitle document.
 * The script section uses a single styled "Default" style.
 * Each segment becomes one dialogue line.
 */
export function generateASS(
  script: VideoScript,
  style: SubtitleStyle = DEFAULT_SUBTITLE_STYLE,
): string {
  const segments = buildTimedSegments(script);
  const totalSeconds = script.estimatedDurationSeconds;

  // Detect video resolution from script (default 1080×1920 for Shorts)
  const playResX = 1080;
  const playResY = 1920;

  const header = [
    '[Script Info]',
    `; Generated by AutoCut subtitle generator`,
    `Title: ${script.title}`,
    `ScriptType: v4.00+`,
    `Collisions: Normal`,
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    `Timer: 100.0000`,
    `WrapStyle: 0`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${style.fontFamily},${style.fontSize},${style.primaryColour},&H000000FF,${style.outlineColour},${style.backColour},${style.bold},0,0,0,100,100,0,0,3,${style.outlineSize},${style.shadowSize},${style.alignment},${style.marginH},${style.marginH},${style.marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');

  const dialogueLines = segments.map((seg) => {
    const start = toAssTimestamp(seg.startSeconds);
    const end = toAssTimestamp(seg.endSeconds);
    // Escape curly-brace override codes that might appear in text
    const text = seg.text.replace(/\{/g, '\\{').replace(/\}/g, '\\}');
    return `Dialogue: 0,${start},${end},Default,,0,0,0,,${text}`;
  });

  return `${header}\n${dialogueLines.join('\n')}\n`;
}

// ─────────────────────────────────────────────────────────────────────────────
// SRT generator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generates a SubRip (SRT) subtitle string.
 * Compatible with all major video platforms for closed captions.
 */
export function generateSRT(script: VideoScript): string {
  const segments = buildTimedSegments(script);

  const blocks = segments.map((seg) => {
    const start = toSrtTimestamp(seg.startSeconds, true);
    const end = toSrtTimestamp(seg.endSeconds, true);
    return `${seg.index}\n${start} --> ${end}\n${seg.text}`;
  });

  return blocks.join('\n\n') + '\n';
}

// ─────────────────────────────────────────────────────────────────────────────
// WebVTT generator
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generates a WebVTT subtitle string.
 * Includes cue identifiers and position metadata for
 * browser-based players and YouTube CC import.
 */
export function generateVTT(script: VideoScript): string {
  const segments = buildTimedSegments(script);

  const cues = segments.map((seg) => {
    const start = toSrtTimestamp(seg.startSeconds, false);
    const end = toSrtTimestamp(seg.endSeconds, false);
    // Position: center bottom, suitable for portrait/landscape
    return `${seg.index}\n${start} --> ${end} align:center position:50% line:90%\n${seg.text}`;
  });

  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}
