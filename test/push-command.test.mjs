import { describe, expect, test } from 'vitest';
import { recognisePush } from '../runner/push-command.mjs';
import { GATED_PUSHES, HEAD, NOT_PUSHES, REFUSED_PUSHES, UNSURE_PUSHES } from './support/push-cases.mjs';

describe('commands that send no commits pass through', () => {
  test.each(NOT_PUSHES)('%j', (command) => {
    expect(recognisePush(command)).toEqual({ kind: 'none' });
  });
});

describe('pushes the gate cannot check are refused', () => {
  test.each(REFUSED_PUSHES)('%j', (command, reason) => {
    expect(recognisePush(command)).toEqual({ kind: 'refuse', reason });
  });
});

describe('a command that cannot be read reliably but mentions git and push is gated anyway', () => {
  test.each(UNSURE_PUSHES)('%j', (command, reason) => {
    expect(recognisePush(command)).toEqual({ kind: 'unsure', reason });
  });
});

describe('pushes are gated in the repo they run in, with what they push', () => {
  test.each(GATED_PUSHES)('%j -> %j %j', (command, dir, sources) => {
    expect(recognisePush(command)).toEqual({ kind: 'gate', pushes: [{ dir, sources }] });
  });

  test('two pushes in a line are each gated', () => {
    expect(recognisePush('git -C a push && git -C b push origin main')).toEqual({
      kind: 'gate',
      pushes: [
        { dir: 'a', sources: HEAD },
        { dir: 'b', sources: ['main'] },
      ],
    });
  });
});
