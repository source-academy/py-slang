import { cloneStepNode, type StepNode } from "../conductor/stepper/ast";

test("stepper copies keep cycles and shared children but separate substitution occurrences", () => {
  const child: StepNode = { type: "Identifier", name: "x" };
  const root: StepNode = { type: "BinaryExpression", operator: "+", left: child, right: child };
  root.self = root;
  const first = cloneStepNode(root);
  const second = cloneStepNode(root);
  expect(first).not.toBe(root);
  expect(first.left).not.toBe(child);
  expect(first.left).toBe(first.right);
  expect(first.self).toBe(first);
  expect(second.left).not.toBe(first.left);
});

test.each([new Map(), new Set(), new Date(), new (class Custom {})()])(
  "unsupported object prototypes fail instead of losing their type: %p",
  value => {
    expect(() => cloneStepNode({ type: "Literal", value, raw: "opaque" })).toThrow(
      /plain objects and arrays/,
    );
  },
);

test("functions remain callable by identity, while an own __proto__ property stays data", () => {
  const callback = () => 3;
  const node: StepNode = JSON.parse(
    '{"type":"Literal","value":null,"raw":"None","__proto__":{"name":"data"}}',
  );
  node.callback = callback;
  const copied = cloneStepNode(node);
  expect(copied.callback).toBe(callback);
  expect(Object.getPrototypeOf(copied)).toBe(Object.prototype);
  expect(Object.hasOwn(copied, "__proto__")).toBe(true);
  expect(copied.__proto__).toEqual({ name: "data" });
});

test("the public copy operation rejects collections at its type boundary", () => {
  // @ts-expect-error A Map is not a stepper node.
  expect(() => cloneStepNode(new Map())).toThrow(/plain objects and arrays/);
});
