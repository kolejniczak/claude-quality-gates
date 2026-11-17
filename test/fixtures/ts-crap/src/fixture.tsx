/** @jsx h */
export const h = (tag: string, props: unknown, ...children: unknown[]) => ({ tag, props, children });

export function Badge({ count, label }: { count: number; label?: string }) {
  if (count === 0) return null;
  const text = label ?? 'items';
  return <span>{count > 99 ? '99+' : count} {count > 1 && text}</span>;
}

export class Cart {
  private items: number[] = [];

  add(price: number): void {
    if (price < 0) throw new Error('negative');
    this.items.push(price);
  }

  get total(): number {
    let sum = 0;
    for (const p of this.items) sum += p;
    return sum;
  }

  discount = (rate: number): number => (rate > 0.5 ? 0 : this.total * (1 - rate));
}

export function outer(xs: number[]): number {
  const keep = (x: number) => x > 0 && x < 10; let n = 0; for (const x of xs) { if (keep(x)) n++; }
  return n;
}

export function unused(a: number, b = 2): number { return a ?? b; }

export const noop = () => {};

export const first = (xs?: number[]) => xs?.[0];
