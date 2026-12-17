import { describe, it, expect } from 'vitest';
import { parseJsonObject } from '../../client/src/lib/jsonText.js';
import { parseConfigText } from '../../client/src/lib/editGraph.js';
import { checkJsonData } from '../../shared/jsonData.js';

describe('parseJsonObject (run input)', () => {
  it('a JSON object is accepted', () => {
    expect(parseJsonObject('{ "city": "Delhi" }', 'input')).toEqual({ ok: true, value: { city: 'Delhi' } });
    expect(parseJsonObject('{}', 'input')).toEqual({ ok: true, value: {} });
  });

  it('invalid JSON gives one error', () => {
    const result = parseJsonObject('{ "city": ', 'input');
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^invalid JSON: /);
  });

  it.each(['null', '[]', '5', '"Delhi"', 'false'])('%s is not an object', (text) => {
    expect(parseJsonObject(text, 'input')).toEqual({ ok: false, errors: ['input must be a JSON object'] });
  });

  it('gives the same lines as the server\'s input check (label "input")', () => {
    const text = '{ "n": 1e400, "$where": 1, "a.b": 2 }';
    const result = parseJsonObject(text, 'input');
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(checkJsonData(JSON.parse(text), { label: 'input' }));
    expect(result.errors).toEqual([
      'input.n: Infinity is not allowed',
      'input: key "$where" must not start with "$"',
      'input: key "a.b" must not contain "."',
    ]);
  });

  it('parseConfigText is the same rule with the label "config"', () => {
    for (const text of ['{"ms":5}', 'null', '{', '{"ms":1e400}']) {
      expect(parseConfigText(text)).toEqual(parseJsonObject(text, 'config'));
    }
  });
});
