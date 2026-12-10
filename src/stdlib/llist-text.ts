/** How an engine's values look to `print_llist`: its pair cells, its `None`, and its other values. */
export interface LlistOps<T> {
  /**
   * The `[head, tail]` array of a pair, or `undefined` for any other value. The array is the
   * pair's identity: the same pair always gives the same array.
   */
  parts(value: T): readonly [T, T] | undefined;
  isNone(value: T): boolean;
  /** Python's `repr` of a value that is neither a pair nor `None`. */
  leaf(value: T): string;
}

/**
 * Whether the tail chain of `value` ends in `None`, as the tail chain of a proper linked list does.
 * A chain that comes back to a pair it has passed never ends, so it is not proper.
 */
export function isProperChain<T>(value: T, ops: LlistOps<T>): boolean {
  let slow = value;
  let fast = value;
  for (;;) {
    for (let step = 0; step < 2; step++) {
      const pair = ops.parts(fast);
      if (!pair) return ops.isNone(fast);
      fast = pair[1];
    }
    slow = ops.parts(slow)![1];
    const atFast = ops.parts(fast);
    if (atFast && atFast === ops.parts(slow)) return false;
  }
}

/**
 * The text `print_llist` writes for `value`: a proper list as `llist(a, b, c)`, any other pair as
 * `[head, tail]` (nested the same way), anything else as its repr. As CPython prints a list that
 * contains itself, a pair that is reached again from inside its own text is written `[...]`; a
 * pair that is only shared, not cyclic, is written in full each time.
 */
export function llistText<T>(value: T, ops: LlistOps<T>): string {
  const onPath = new Set<object>();

  function text(node: T): string {
    if (isProperChain(node, ops)) {
      const chain: (readonly [T, T])[] = [];
      for (let cell = ops.parts(node); cell; cell = ops.parts(cell[1])) chain.push(cell);
      // A cell is inside the text of the cells before it and of itself, not of the ones after it:
      // an element that is a later cell of this same chain is shared, not cyclic.
      const elements = chain.map(cell => {
        onPath.add(cell);
        return elementText(cell[0]);
      });
      chain.forEach(cell => onPath.delete(cell));
      return `llist(${elements.join(", ")})`;
    }
    return bracketText(node);
  }

  function elementText(node: T): string {
    const pair = ops.parts(node);
    return pair && onPath.has(pair) ? "[...]" : text(node);
  }

  // `[a, [b, [c, d]]]`, written with a loop so that a long chain does not nest calls.
  function bracketText(node: T): string {
    const entered: (readonly [T, T])[] = [];
    const heads: string[] = [];
    let end: string;
    for (let current = node; ; ) {
      const pair = ops.parts(current);
      if (!pair) {
        end = ops.leaf(current);
        break;
      }
      if (onPath.has(pair)) {
        end = "[...]";
        break;
      }
      onPath.add(pair);
      entered.push(pair);
      heads.push(elementText(pair[0]));
      current = pair[1];
    }
    entered.forEach(pair => onPath.delete(pair));
    return heads.map(head => `[${head}, `).join("") + end + "]".repeat(heads.length);
  }

  return elementText(value);
}
