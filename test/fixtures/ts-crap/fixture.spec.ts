import { test } from 'vitest';
import { Badge, Cart, first, noop, outer } from './src/fixture';

// Drives part of the fixture so Istanbul records partial coverage. The expected scores in
// test/ts-crap.test.mjs are worked out by hand from what this calls.
test('drive the fixture', () => {
  Badge({ count: 0 });
  const cart = new Cart();
  cart.add(10);
  cart.add(5);
  outer([5, 20]);
  noop();
  first([1]);
});
