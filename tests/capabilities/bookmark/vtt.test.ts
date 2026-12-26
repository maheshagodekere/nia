import { describe, expect, it } from 'vitest';
import { deduplicateVttCaptions } from '../../../src/capabilities/bookmark/extractors/youtube.js';

describe('VTT caption timestamp stripping and rolling deduplication', () => {
  it('strips WEBVTT headers, NOTE blocks, cue timestamps, inline word timestamps, tags, and decodes entities', () => {
    const vtt = `WEBVTT
Kind: captions
Language: en

NOTE
This is a multi-line comment
that should not appear in the transcript.

1
00:00:00.000 --> 00:00:02.500 align:start position:0%
<c>Welcome</c><00:00:00.400><c> to</c><00:00:00.800><c> Nia &amp; friends.</c>

2
00:02.500 --> 00:05.000
<v Speaker>Let&#39;s talk about &lt;SQLite&gt; &quot;WAL&quot;&nbsp;mode.</v>
`;

    expect(deduplicateVttCaptions(vtt)).toBe(
      `Welcome to Nia & friends. Let's talk about <SQLite> "WAL" mode.`,
    );
  });

  it('deduplicates YouTube rolling two-line auto-captions and progressive prefix growth', () => {
    const rollingVtt = `WEBVTT
Kind: captions
Language: en

00:00:01.000 --> 00:00:02.000
Attention is all you need
and today we will explore

00:00:02.000 --> 00:00:03.000
and today we will explore
how self-attention works

00:00:03.000 --> 00:00:04.000
how self-attention works
how self-attention works inside transformers

00:00:04.000 --> 00:00:05.000
how self-attention works inside transformers
step by step.
`;

    expect(deduplicateVttCaptions(rollingVtt)).toBe(
      'Attention is all you need and today we will explore how self-attention works inside transformers step by step.',
    );
  });

  it('handles empty or metadata-only VTT files gracefully', () => {
    expect(deduplicateVttCaptions('')).toBe('');
    expect(deduplicateVttCaptions('WEBVTT\nKind: captions\nLanguage: en\n')).toBe('');
  });
});
