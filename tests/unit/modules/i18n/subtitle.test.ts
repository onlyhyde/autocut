import { describe, it, expect } from 'vitest';
import {
  generateASS,
  generateSRT,
  generateVTT,
} from '../../../../src/modules/i18n/subtitle.generator';
import type { VideoScript } from '../../../../src/shared/types/index';

// ─────────────────────────────────────────────────────────────────────────────
// Test fixtures
// ─────────────────────────────────────────────────────────────────────────────

const now = new Date('2024-01-01T00:00:00Z');

function makeScript(overrides: Partial<VideoScript> = {}): VideoScript {
  return {
    id: 'test-script-1',
    title: 'Test Video',
    description: 'A test video script',
    locale: 'ko',
    estimatedDurationSeconds: 10,
    createdAt: now,
    updatedAt: now,
    segments: [
      {
        index: 0,
        narration: 'First segment narration',
        caption: '첫번째 자막',
        durationSeconds: 5,
        visualPrompt: 'close-up product shot',
      },
      {
        index: 1,
        narration: 'Second segment narration',
        caption: '두번째 자막',
        durationSeconds: 5,
        visualPrompt: 'wide angle shot',
      },
    ],
    ...overrides,
  };
}

const twoSegmentScript = makeScript();

const singleSegmentScript = makeScript({
  estimatedDurationSeconds: 5,
  segments: [
    {
      index: 0,
      narration: 'Only segment',
      caption: 'Only caption',
      durationSeconds: 5,
      visualPrompt: 'medium shot',
    },
  ],
});

const emptyScript = makeScript({
  estimatedDurationSeconds: 0,
  segments: [],
});

// ─────────────────────────────────────────────────────────────────────────────
// ASS generator
// ─────────────────────────────────────────────────────────────────────────────

describe('generateASS', () => {
  describe('section structure', () => {
    it('contains [Script Info] section', () => {
      const result = generateASS(twoSegmentScript);
      expect(result).toContain('[Script Info]');
    });

    it('contains [V4+ Styles] section', () => {
      const result = generateASS(twoSegmentScript);
      expect(result).toContain('[V4+ Styles]');
    });

    it('contains [Events] section', () => {
      const result = generateASS(twoSegmentScript);
      expect(result).toContain('[Events]');
    });

    it('sets PlayResX to 1080', () => {
      const result = generateASS(twoSegmentScript);
      expect(result).toContain('PlayResX: 1080');
    });

    it('sets PlayResY to 1920', () => {
      const result = generateASS(twoSegmentScript);
      expect(result).toContain('PlayResY: 1920');
    });
  });

  describe('dialogue lines', () => {
    it('produces a Dialogue line for each segment', () => {
      const result = generateASS(twoSegmentScript);
      const dialogueLines = result
        .split('\n')
        .filter((line) => line.startsWith('Dialogue:'));
      expect(dialogueLines).toHaveLength(2);
    });

    it('includes segment caption text in Dialogue lines', () => {
      const result = generateASS(twoSegmentScript);
      expect(result).toContain('첫번째 자막');
      expect(result).toContain('두번째 자막');
    });

    it('formats timestamps as H:MM:SS.cc (centiseconds, no zero-padding on hour)', () => {
      const result = generateASS(twoSegmentScript);
      // ASS format: H:MM:SS.cs  — hour is NOT zero-padded
      const dialogueLines = result
        .split('\n')
        .filter((line) => line.startsWith('Dialogue:'));

      // Each Dialogue line: "Dialogue: 0,<start>,<end>,Default,,..."
      dialogueLines.forEach((line) => {
        const parts = line.split(',');
        const startTs = parts[1]; // e.g. "0:00:00.00"
        const endTs = parts[2];   // e.g. "0:00:04.95"
        expect(startTs).toMatch(/^\d:\d{2}:\d{2}\.\d{2}$/);
        expect(endTs).toMatch(/^\d:\d{2}:\d{2}\.\d{2}$/);
      });
    });

    it('first Dialogue line starts at 0:00:00.00', () => {
      const result = generateASS(twoSegmentScript);
      expect(result).toContain('Dialogue: 0,0:00:00.00,');
    });

    it('second Dialogue line starts after the first segment duration', () => {
      const result = generateASS(twoSegmentScript);
      // segment 0 is 5 s long; segment 1 cursor starts at 5.0 s
      expect(result).toContain('Dialogue: 0,0:00:05.00,');
    });
  });

  describe('edge cases', () => {
    it('handles empty segments array without throwing', () => {
      expect(() => generateASS(emptyScript)).not.toThrow();
    });

    it('produces no Dialogue lines for empty segments', () => {
      const result = generateASS(emptyScript);
      const dialogueLines = result
        .split('\n')
        .filter((line) => line.startsWith('Dialogue:'));
      expect(dialogueLines).toHaveLength(0);
    });

    it('handles single segment', () => {
      const result = generateASS(singleSegmentScript);
      const dialogueLines = result
        .split('\n')
        .filter((line) => line.startsWith('Dialogue:'));
      expect(dialogueLines).toHaveLength(1);
      expect(result).toContain('Only caption');
    });

    it('escapes curly braces in caption text', () => {
      const scriptWithBraces = makeScript({
        segments: [
          {
            index: 0,
            narration: 'Test',
            caption: '{bold}hello{/bold}',
            durationSeconds: 5,
            visualPrompt: 'close-up',
          },
        ],
      });
      const result = generateASS(scriptWithBraces);
      expect(result).toContain('\\{bold\\}hello\\{/bold\\}');
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SRT generator
// ─────────────────────────────────────────────────────────────────────────────

describe('generateSRT', () => {
  describe('block structure', () => {
    it('block numbers are sequential starting from 1', () => {
      const result = generateSRT(twoSegmentScript);
      const lines = result.split('\n');
      // SRT block pattern: line that is just a number
      const numberLines = lines.filter((line) => /^\d+$/.test(line.trim()));
      expect(numberLines).toEqual(['1', '2']);
    });

    it('separates blocks with blank lines', () => {
      const result = generateSRT(twoSegmentScript);
      // Two blocks should be separated by an empty line
      expect(result).toContain('\n\n');
    });

    it('contains the caption text for each segment', () => {
      const result = generateSRT(twoSegmentScript);
      expect(result).toContain('첫번째 자막');
      expect(result).toContain('두번째 자막');
    });
  });

  describe('timestamp format', () => {
    it('uses comma as the millisecond separator (SRT standard)', () => {
      const result = generateSRT(twoSegmentScript);
      // SRT: HH:MM:SS,mmm --> HH:MM:SS,mmm
      expect(result).toMatch(/\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}/);
    });

    it('zero-pads hours to two digits', () => {
      const result = generateSRT(twoSegmentScript);
      expect(result).toMatch(/^00:\d{2}:\d{2},\d{3}/m);
    });

    it('first block starts at 00:00:00,000', () => {
      const result = generateSRT(twoSegmentScript);
      expect(result).toContain('00:00:00,000 -->');
    });

    it('second block starts at 00:00:05,000', () => {
      const result = generateSRT(twoSegmentScript);
      // segment 1 cursor starts at 5.0 s
      expect(result).toContain('00:00:05,000 -->');
    });
  });

  describe('edge cases', () => {
    it('handles empty segments without throwing', () => {
      expect(() => generateSRT(emptyScript)).not.toThrow();
    });

    it('returns just a trailing newline for empty segments', () => {
      const result = generateSRT(emptyScript);
      expect(result).toBe('\n');
    });

    it('handles single segment and produces block number 1', () => {
      const result = generateSRT(singleSegmentScript);
      expect(result.trimStart()).toMatch(/^1\n/);
      expect(result).toContain('Only caption');
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// WebVTT generator
// ─────────────────────────────────────────────────────────────────────────────

describe('generateVTT', () => {
  describe('header', () => {
    it('starts with the WEBVTT header', () => {
      const result = generateVTT(twoSegmentScript);
      expect(result).toMatch(/^WEBVTT/);
    });
  });

  describe('cue structure', () => {
    it('contains a cue ID for each segment', () => {
      const result = generateVTT(twoSegmentScript);
      const lines = result.split('\n');
      const cueIds = lines.filter((line) => /^\d+$/.test(line.trim()));
      expect(cueIds).toEqual(['1', '2']);
    });

    it('contains caption text for each segment', () => {
      const result = generateVTT(twoSegmentScript);
      expect(result).toContain('첫번째 자막');
      expect(result).toContain('두번째 자막');
    });
  });

  describe('timestamp format', () => {
    it('uses dot as the millisecond separator (VTT standard)', () => {
      const result = generateVTT(twoSegmentScript);
      // VTT: HH:MM:SS.mmm --> HH:MM:SS.mmm
      expect(result).toMatch(/\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}/);
    });

    it('does not use comma as the millisecond separator', () => {
      const result = generateVTT(twoSegmentScript);
      // Ensure no SRT-style comma timestamps appear in cue lines
      const cueLines = result
        .split('\n')
        .filter((line) => line.includes('-->'));
      cueLines.forEach((line) => {
        expect(line).not.toMatch(/\d{2}:\d{2}:\d{2},\d{3}/);
      });
    });

    it('first cue starts at 00:00:00.000', () => {
      const result = generateVTT(twoSegmentScript);
      expect(result).toContain('00:00:00.000 -->');
    });

    it('second cue starts at 00:00:05.000', () => {
      const result = generateVTT(twoSegmentScript);
      expect(result).toContain('00:00:05.000 -->');
    });
  });

  describe('edge cases', () => {
    it('handles empty segments without throwing', () => {
      expect(() => generateVTT(emptyScript)).not.toThrow();
    });

    it('still has WEBVTT header with empty segments', () => {
      const result = generateVTT(emptyScript);
      expect(result).toMatch(/^WEBVTT/);
    });

    it('handles single segment', () => {
      const result = generateVTT(singleSegmentScript);
      const cueIds = result
        .split('\n')
        .filter((line) => /^\d+$/.test(line.trim()));
      expect(cueIds).toEqual(['1']);
      expect(result).toContain('Only caption');
    });
  });
});
