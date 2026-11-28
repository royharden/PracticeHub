import { describe, expect, it } from 'vitest';

import {
  escapeActivationConsoleDisplayListV1,
  escapeActivationConsoleDisplayTextV1,
} from './activation-console-display-escape.js';

const sample = '<img src=x onerror=alert(1)> & "synthetic" <script>throw 1</script>';
const escapedSample =
  '&lt;img src=x onerror=alert(1)&gt; &amp; &quot;synthetic&quot; &lt;script&gt;throw 1&lt;/script&gt;';

describe('activation console display escape', () => {
  it('replaces in view order and escapes an existing amp entity again', () => {
    expect(escapeActivationConsoleDisplayTextV1('& < > " \'')).toEqual({
      status: 'escaped',
      text: '&amp; &lt; &gt; &quot; &#39;',
    });
    expect(escapeActivationConsoleDisplayTextV1('&amp;')).toEqual({
      status: 'escaped',
      text: '&amp;amp;',
    });
    expect(escapeActivationConsoleDisplayTextV1('&lt;')).toEqual({
      status: 'escaped',
      text: '&amp;lt;',
    });
  });

  it('escapes the 67-character sample without a raw less-than or greater-than', () => {
    expect(sample).toHaveLength(67);
    const result = escapeActivationConsoleDisplayTextV1(sample);
    expect(result).toEqual({ status: 'escaped', text: escapedSample });
    if (result.status !== 'escaped') throw new Error('expected escaped text');
    expect(result.text).not.toContain('<');
    expect(result.text).not.toContain('>');
    expect(Object.keys(result)).toEqual(['status', 'text']);
  });

  it('escapes each string in a list and does not mutate the input', () => {
    const values = ['a<b', 'c&d', "e'd"];
    const before = structuredClone(values);
    const result = escapeActivationConsoleDisplayListV1(values, 'unused');
    expect(values).toEqual(before);
    expect(result).toEqual({
      status: 'items',
      items: ['a&lt;b', 'c&amp;d', 'e&#39;d'],
    });
    if (result.status === 'items') expect(result.items).not.toBe(values);
  });

  it('returns the escaped empty label and no document markup', () => {
    const result = escapeActivationConsoleDisplayListV1([], 'none <label> & "quote"');
    expect(result).toEqual({
      status: 'empty',
      text: 'none &lt;label&gt; &amp; &quot;quote&quot;',
    });
    if (result.status !== 'empty') throw new Error('expected empty label');
    expect(result.text).not.toContain('<');
    expect(result.text).not.toContain('>');
  });

  it.each([
    { value: { toString: () => '<script>throw 1</script>' } },
    { value: 1 },
    { value: null },
    { value: undefined },
    { value: ['<script>'] },
  ])('refuses non-string text without coercing it: $value', ({ value }) => {
    const result = escapeActivationConsoleDisplayTextV1(value);
    expect(result).toEqual({ status: 'refused', code: 'invalid-text' });
    expect(Object.keys(result)).toEqual(['status', 'code']);
    expect(JSON.stringify(result)).not.toContain('script');
    expect(JSON.stringify(result)).not.toContain('object');
  });

  it('refuses a non-string list entry or label and does not copy object text', () => {
    const hostile = { toString: () => '<img src=x onerror=alert(1)>' };
    const mixed = escapeActivationConsoleDisplayListV1(['ok', hostile], 'empty');
    const badLabel = escapeActivationConsoleDisplayListV1([], hostile);
    const notArray = escapeActivationConsoleDisplayListV1(hostile, 'empty');
    for (const result of [mixed, badLabel, notArray]) {
      expect(result).toEqual({ status: 'refused', code: 'invalid-text' });
      expect(JSON.stringify(result)).not.toContain('img');
      expect(JSON.stringify(result)).not.toContain('<');
    }
  });
});
