import { describe, expect, test } from 'vitest';
import { TomlDateTime, parseToml } from '../runner/toml.mjs';

describe('parseToml', () => {
  test('reads tables, arrays of tables, strings, dates and nested arrays', () => {
    const { data, commentsOf } = parseToml(
      ['[[IgnoredVulns]]', '# package: picomatch', 'id = "GHSA-1"', 'effectiveUntil = 2027-01-31', 'tags = [["a"], 1]'].join('\n'),
    );
    const [entry] = /** @type {any[]} */ (data.IgnoredVulns);
    expect(entry.id).toBe('GHSA-1');
    expect(entry.effectiveUntil).toBeInstanceOf(TomlDateTime);
    expect(entry.tags).toEqual([['a'], 1]);
    expect(commentsOf.get(entry)).toEqual(['package: picomatch']);
  });

  test('a table header over an array of arrays is not a table', () => {
    // Before the values were typed this descended into the inner array and set keys on it.
    expect(() => parseToml('a = [[1]]\n[a]\nx = 1')).toThrow('line 2: a is not a table');
  });
});
