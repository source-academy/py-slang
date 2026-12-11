/**
 * The outcome of comparing one pair of values: decided, or a pair of containers whose elements
 * (equal in number) still have to be compared pairwise.
 */
export type EqualityStep<T> =
  | boolean
  | { leftKey: unknown; rightKey: unknown; left: readonly T[]; right: readonly T[] };

/**
 * Structural equality that neither recurses on the host stack nor loops on a cycle.
 *
 * `step` decides what it can about a pair of values; `top` is true only for the operands of the
 * comparison itself. A pair of containers already under comparison is assumed equal (as in
 * Racket's `equal?`), so two cyclic structures of the same shape are equal, and every pair of
 * containers is expanded at most once.
 */
export function structurallyEqual<T>(
  left: T,
  right: T,
  step: (left: T, right: T, top: boolean) => EqualityStep<T>,
): boolean {
  const assumed = new Map<unknown, Set<unknown>>();
  const pending: [T, T][] = [];
  let next: [T, T] | undefined = [left, right];
  let top = true;
  while (next) {
    const outcome = step(next[0], next[1], top);
    top = false;
    if (outcome === false) return false;
    if (outcome !== true) {
      let seen = assumed.get(outcome.leftKey);
      if (!seen) {
        seen = new Set();
        assumed.set(outcome.leftKey, seen);
      }
      if (!seen.has(outcome.rightKey)) {
        seen.add(outcome.rightKey);
        for (let i = outcome.left.length - 1; i >= 0; i--) {
          pending.push([outcome.left[i], outcome.right[i]]);
        }
      }
    }
    next = pending.pop();
  }
  return true;
}
