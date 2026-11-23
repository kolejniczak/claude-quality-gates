import { describe, expect, test } from 'vitest';
import { recogniseCommit } from '../runner/commit-command.mjs';
import { GATED, NOT_COMMITS, REFUSED, UNSURE } from './support/commit-cases.mjs';

describe('commands that are not commits pass through', () => {
  test.each(NOT_COMMITS)('%j', (command) => {
    expect(recogniseCommit(command)).toEqual({ kind: 'none' });
  });
});

describe('commits are gated in the repo they run in', () => {
  test.each(GATED)('%j -> %j', (command, dirs) => {
    expect(recogniseCommit(command)).toEqual({ kind: 'gate', dirs });
  });
});

describe('commits that would not commit the index as it is now are refused', () => {
  test.each(REFUSED)('%j', (command, reason) => {
    expect(recogniseCommit(command)).toEqual({ kind: 'refuse', reason });
  });
});

describe('a command that cannot be parsed reliably but mentions git and commit is gated anyway', () => {
  test.each(UNSURE)('%j', (command, reason) => {
    expect(recogniseCommit(command)).toEqual({ kind: 'unsure', reason });
  });
});
