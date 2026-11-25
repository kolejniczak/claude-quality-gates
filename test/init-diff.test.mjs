import { describe, expect, test } from 'vitest';
import { unifiedDiff } from '../runner/init/diff.mjs';

describe('unifiedDiff', () => {
  test.each([
    {
      name: 'a new file is all additions against /dev/null',
      before: null,
      after: 'a\nb\n',
      diff: ['--- /dev/null', '+++ b/f.txt', '@@ -0,0 +1,2 @@', '+a', '+b'],
    },
    {
      name: 'an empty new file has no hunk',
      before: null,
      after: '',
      diff: ['--- /dev/null', '+++ b/f.txt'],
    },
    {
      name: 'an appended line keeps three lines of context',
      before: '1\n2\n3\n4\n5\n',
      after: '1\n2\n3\n4\n5\n6\n',
      diff: ['--- a/f.txt', '+++ b/f.txt', '@@ -3,3 +3,4 @@', ' 3', ' 4', ' 5', '+6'],
    },
    {
      name: 'a replaced line in the middle',
      before: '1\n2\n3\n4\n5\n6\n7\n8\n9\n',
      after: '1\n2\n3\n4\nfive\n6\n7\n8\n9\n',
      diff: ['--- a/f.txt', '+++ b/f.txt', '@@ -2,7 +2,7 @@', ' 2', ' 3', ' 4', '-5', '+five', ' 6', ' 7', ' 8'],
    },
    {
      name: 'changes far apart make two hunks',
      before: '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n',
      after: 'one\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\ntwelve\n',
      diff: [
        '--- a/f.txt',
        '+++ b/f.txt',
        '@@ -1,4 +1,4 @@',
        '-1',
        '+one',
        ' 2',
        ' 3',
        ' 4',
        '@@ -9,4 +9,4 @@',
        ' 9',
        ' 10',
        ' 11',
        '-12',
        '+twelve',
      ],
    },
    {
      name: 'a last line without a newline is marked',
      before: 'a\nb',
      after: 'a\nb\nc\n',
      diff: ['--- a/f.txt', '+++ b/f.txt', '@@ -1,2 +1,3 @@', ' a', '-b', '\\ No newline at end of file', '+b', '+c'],
    },
    {
      name: 'CRLF and LF lines compare by their text',
      before: 'a\r\nb\r\n',
      after: 'a\r\nb\r\nc\r\n',
      diff: ['--- a/f.txt', '+++ b/f.txt', '@@ -1,2 +1,3 @@', ' a', ' b', '+c'],
    },
    {
      name: 'the same text gives no diff',
      before: 'a\n',
      after: 'a\n',
      diff: [],
    },
  ])('$name', ({ before, after, diff }) => {
    expect(unifiedDiff('f.txt', before, after)).toEqual(diff);
  });
});
