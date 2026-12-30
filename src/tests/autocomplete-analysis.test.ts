import type { AnalysisRange } from "@sourceacademy/common-autocomplete";
import AutoCompletePlugin from "../conductor/plugins/autocomplete";

const range = (line: number, from: number, to: number): AnalysisRange => ({
  start: { line, character: from },
  end: { line, character: to },
});

const fakeChannel = () => ({
  name: "fake",
  send: () => undefined,
  subscribe: () => undefined,
  unsubscribe: () => undefined,
  close: () => undefined,
});

function makePlugin() {
  jest.useFakeTimers();
  const sent: unknown[] = [];
  let deliver: ((message: unknown) => void) | undefined;
  const analysisChannel = {
    ...fakeChannel(),
    send: (message: unknown) => sent.push(message),
    subscribe: (handler: (message: unknown) => void) => {
      deliver = handler;
    },
  };
  const channels: any[] = [fakeChannel(), fakeChannel(), analysisChannel];
  const plugin = new AutoCompletePlugin({} as any, channels, 4);
  return { plugin, sent, deliver: (message: unknown) => deliver?.(message) };
}

afterEach(() => jest.useRealTimers());

/** `code` with the cursor marked by `|`: the code without the mark, and the position of the mark. */
function at(marked: string) {
  const cursor = marked.indexOf("|");
  const code = marked.slice(0, cursor) + marked.slice(cursor + 1);
  const lines = marked.slice(0, cursor).split("\n");
  return { code, position: { line: lines.length - 1, character: lines[lines.length - 1].length } };
}

const occurrences = (marked: string) => {
  const { code, position } = at(marked);
  return makePlugin().plugin.occurrences(code, position);
};
const definition = (marked: string) => {
  const { code, position } = at(marked);
  return makePlugin().plugin.definition(code, position);
};
const scope = (marked: string) => {
  const { code, position } = at(marked);
  return makePlugin().plugin.scope(code, position);
};

describe("the plugin", () => {
  test("announces that it provides all four analyses", () => {
    expect(makePlugin().sent).toEqual([
      {
        type: "capabilities",
        capabilities: { occurrences: true, definition: true, scope: true, hover: true },
      },
    ]);
  });

  test("answers a request over the channel, in the 0-based positions of the protocol", () => {
    const { sent, deliver } = makePlugin();
    sent.length = 0;
    deliver({
      type: "request",
      requestId: 5,
      kind: "definition",
      code: "x = 1\nprint(x)\n",
      position: { line: 1, character: 6 },
    });
    expect(sent).toEqual([
      { type: "response", requestId: 5, kind: "definition", range: range(0, 0, 1) },
    ]);
  });
});

describe("occurrences", () => {
  test("of a global are its declaration and every use, also in functions, in the order of the code", () => {
    const code = "n = 1\ndef f(a):\n    return a + n\nprint(n)\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(2, 15, 16), range(3, 6, 7)]);
    expect(occurrences(code.replace("a + n", "a + |n"))).toEqual([
      range(0, 0, 1),
      range(2, 15, 16),
      range(3, 6, 7),
    ]);
  });

  test("of a parameter are in its function only", () => {
    const code = "a = 0\ndef f(a):\n    return a\nprint(a)\n";
    expect(occurrences("a = 0\ndef f(|a):\n    return a\nprint(a)\n")).toEqual([
      range(1, 6, 7),
      range(2, 11, 12),
    ]);
    expect(occurrences(code.replace("print(a)", "print(|a)"))).toEqual([
      range(0, 0, 1),
      range(3, 6, 7),
    ]);
  });

  test("a name that is assigned anywhere in a function is local in all of it", () => {
    const code = "x = 1\ndef f():\n    print(x)\n    x = 2\n";
    expect(occurrences(code.replace("print(x", "print(|x"))).toEqual([
      range(2, 10, 11),
      range(3, 4, 5),
    ]);
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1)]);
  });

  test("global makes the name the module's, also if the module does not assign it", () => {
    const code = "c = 0\ndef inc():\n    global c\n    c = c + 1\n";
    expect(occurrences("|" + code)).toEqual([
      range(0, 0, 1),
      range(2, 11, 12),
      range(3, 4, 5),
      range(3, 8, 9),
    ]);
    const onlyInFunction = "def f():\n    global g\n    g = 1\ndef h():\n    return |g\n";
    expect(occurrences(onlyInFunction)).toEqual([
      range(1, 11, 12),
      range(2, 4, 5),
      range(4, 11, 12),
    ]);
  });

  test("a parameter of the same name as a global is not the global, even if the function declares global later", () => {
    const code = "v = 1\ndef f(v):\n    return v\ndef g():\n    global v\n    return v\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(4, 11, 12), range(5, 11, 12)]);
  });

  test("nonlocal makes the name that of the enclosing function", () => {
    const code =
      "def outer():\n    count = 0\n    def bump():\n        nonlocal count\n        count = count + 1\n    return count\n";
    expect(occurrences(code.replace("    count = 0", "    |count = 0"))).toEqual([
      range(1, 4, 9),
      range(3, 17, 22),
      range(4, 8, 13),
      range(4, 16, 21),
      range(5, 11, 16),
    ]);
  });

  test("the default value of a parameter is in the enclosing scope, and so is its annotation", () => {
    const code = "n = 1\ndef f(a: int = n):\n    n = 2\n    return a\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(1, 15, 16)]);
  });

  test("the variable of a for loop, of a with, of an except, and an imported name are bindings", () => {
    const code =
      "import math as m\nfrom lib import f as g, h\nfor i, j in g(m):\n    print(i, j)\nwith open(h) as w:\n    print(w)\ntry:\n    pass\nexcept Exception as e:\n    print(e)\n";
    expect(occurrences(code.replace("math as m", "math as |m"))).toEqual([
      range(0, 15, 16),
      range(2, 14, 15),
    ]);
    expect(occurrences(code.replace("as g", "as |g"))).toEqual([
      range(1, 21, 22),
      range(2, 12, 13),
    ]);
    expect(occurrences(code.replace("for i", "for |i"))).toEqual([
      range(2, 4, 5),
      range(3, 10, 11),
    ]);
    expect(occurrences(code.replace("as w", "as |w"))).toEqual([
      range(4, 16, 17),
      range(5, 10, 11),
    ]);
    expect(occurrences(code.replace("as e", "as |e"))).toEqual([
      range(8, 20, 21),
      range(9, 10, 11),
    ]);
  });

  test("a comprehension has a scope of its own, and its first iterable is outside it", () => {
    const code = "i = 0\nxs = [1]\nys = [i * 2 for i in xs]\nprint(i)\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(3, 6, 7)]);
    expect(occurrences(code.replace("i * 2", "|i * 2"))).toEqual([
      range(2, 6, 7),
      range(2, 16, 17),
    ]);
    expect(
      occurrences("n = 1\nys = [x for n in range(n)]\n".replace("range(n", "range(|n")),
    ).toEqual([range(0, 0, 1), range(1, 23, 24)]);
  });

  test("a lambda's parameter is local to it", () => {
    const code = "x = 1\nf = lambda x: x + 1\nprint(x)\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(2, 6, 7)]);
    expect(occurrences(code.replace("lambda x", "lambda |x"))).toEqual([
      range(1, 11, 12),
      range(1, 14, 15),
    ]);
  });

  test("a class body is not seen by its methods", () => {
    const code = "m = 1\nclass C:\n    m = 2\n    def f(self):\n        return m\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(4, 15, 16)]);
  });

  test("a name that a function deletes is local in all of it", () => {
    const code = "x = 1\ndef f():\n    del x\n    return x\nprint(x)\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(4, 6, 7)]);
    expect(occurrences(code.replace("del x", "del |x"))).toEqual([
      range(2, 8, 9),
      range(3, 11, 12),
    ]);
  });

  test("an enclosing function that declares the name global stops the lookup at the module", () => {
    const code =
      "x = 1\ndef outer():\n    x = 2\n    def middle():\n        global x\n        def inner():\n            return x\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(4, 15, 16), range(6, 19, 20)]);
    expect(occurrences(code.replace("x = 2", "|x = 2"))).toEqual([range(2, 4, 5)]);
  });

  test("a read in a class body before the class assigns the name is of the outer name", () => {
    const code = "x = 1\nclass C:\n    print(x)\n    x = 2\n    print(x)\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(2, 10, 11)]);
    expect(occurrences(code.replace("x = 2", "|x = 2"))).toEqual([
      range(3, 4, 5),
      range(4, 10, 11),
    ]);
  });

  test("the right-hand side of an assignment in a class body is read before the assignment binds", () => {
    const code = "x = 1\nclass C:\n    x = x + 1\n    y = x\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(2, 8, 9)]);
    expect(occurrences(code.replace("    x = x", "    |x = x"))).toEqual([
      range(2, 4, 5),
      range(3, 8, 9),
    ]);
  });

  test("an unbound read in a class body goes to the module, not to a function around the class", () => {
    const code = "x = 1\ndef f():\n    x = 2\n    class C:\n        x = x + 1\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(4, 12, 13)]);
  });

  test("a def or a class in a class body binds its name after its defaults and its bases", () => {
    expect(
      occurrences("x = 1\nclass C:\n    def x(a=x):\n        pass\n".replace("x = 1", "|x = 1")),
    ).toEqual([range(0, 0, 1), range(2, 12, 13)]);
    expect(
      occurrences("X = 1\nclass C:\n    class X(X):\n        pass\n".replace("X = 1", "|X = 1")),
    ).toEqual([range(0, 0, 1), range(2, 12, 13)]);
  });

  test("the iterable of a for loop in a class body is read before the loop variable is bound", () => {
    const code = "x = [1, 2]\nclass C:\n    for x in x:\n        print(x)\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(2, 13, 14)]);
    expect(occurrences(code.replace("for x", "for |x"))).toEqual([
      range(2, 8, 9),
      range(3, 14, 15),
    ]);
  });

  test("an annotation without a value does not bind the name for a read in a class body", () => {
    const code = "x = 1\nclass C:\n    x: int\n    y = x\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(3, 8, 9)]);
  });

  test("a walrus in a class body binds after its value", () => {
    const code = "x = 1\nclass C:\n    y = (x := x + 1)\n    z = x\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(2, 14, 15)]);
  });

  test("a class body that deletes the name reads the outer name again", () => {
    const code = "x = 1\nclass C:\n    x = 2\n    del x\n    y = x\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(4, 8, 9)]);
  });

  test("a value after an annotation without a value binds for the reads that follow it", () => {
    const code = "x = 1\nclass C:\n    x: int\n    x = 2\n    y = x\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1)]);
    expect(occurrences(code.replace("y = x", "y = |x"))).toEqual([
      range(2, 4, 5),
      range(3, 4, 5),
      range(4, 8, 9),
    ]);
  });

  test("an augmented assignment and the walrus bind the name", () => {
    expect(occurrences("def f():\n    t += 1\n    return |t\n")).toEqual([
      range(1, 4, 5),
      range(2, 11, 12),
    ]);
    expect(occurrences("if (n := 5) > 2:\n    print(|n)\n")).toEqual([
      range(0, 4, 5),
      range(1, 10, 11),
    ]);
  });

  test("the names of keyword arguments and of attributes are not names of the program", () => {
    const code = "k = 1\nprint(1, sep=k)\nobj = k\nobj.k = 2\n";
    expect(occurrences("|" + code)).toEqual([range(0, 0, 1), range(1, 13, 14), range(2, 6, 7)]);
    expect(occurrences("print(1, |sep=2)")).toEqual([]);
  });

  test("none for a name that the code does not declare, or where there is no name", () => {
    expect(occurrences("print|(1)\n")).toEqual([]);
    expect(occurrences("x = |1\n")).toEqual([]);
    expect(occurrences("|")).toEqual([]);
  });
});

describe("definition", () => {
  test("is where the name is declared, and the declaration itself on it", () => {
    const code = "x = 1\ndef f(y):\n    return x + y\n";
    expect(definition(code.replace("x + y", "|x + y"))).toEqual(range(0, 0, 1));
    expect(definition("|" + code)).toEqual(range(0, 0, 1));
    expect(definition(code.replace("x + y", "x + |y"))).toEqual(range(1, 6, 7));
  });

  test("of a name that is assigned more than once is the first assignment", () => {
    expect(definition("x = 1\nx = 2\nprint(|x)\n")).toEqual(range(0, 0, 1));
    expect(definition("x = 1\n|x = 2\n")).toEqual(range(0, 0, 1));
  });

  test("of a function is its name, and of an imported name the name it is imported under", () => {
    expect(definition("def f():\n    pass\nf|()\n")).toEqual(range(0, 4, 5));
    expect(definition("from lib import foo as bar\n|bar(1)\n")).toEqual(range(0, 23, 26));
  });

  test("is none for a name of the library, between names, and in the empty program", () => {
    expect(definition("print|(1)\n")).toBeNull();
    expect(definition("x = 1\n  |  \n")).toBeNull();
    expect(definition("|")).toBeNull();
  });

  test("a position right after a name is on it", () => {
    expect(definition("abc = 1\nprint(abc|)\n")).toEqual(range(0, 0, 3));
    expect(definition("abc = 1\nprint(abc )|\n")).toBeNull();
  });
});

describe("scope", () => {
  test("of a module's name is the whole program", () => {
    expect(scope("|x = 1\ndef f():\n    pass\n")).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 2, character: 8 } },
    ]);
  });

  test("of a parameter, and of a name assigned in a function, is the function", () => {
    const code = "def f(a):\n    b = a\n    return b\nprint(1)\n";
    const whole = [{ start: { line: 0, character: 5 }, end: { line: 2, character: 12 } }];
    expect(scope(code.replace("f(a", "f(|a"))).toEqual(whole);
    expect(scope(code.replace("b = a", "|b = a"))).toEqual(whole);
  });

  test("of a function's own name is where it is defined, not itself", () => {
    expect(scope("def |f():\n    pass\n")).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 1, character: 8 } },
    ]);
  });

  test("is none for a use, and for a later assignment of the same name", () => {
    expect(scope("x = 1\nprint(|x)\n")).toEqual([]);
    expect(scope("x = 1\n|x = 2\n")).toEqual([]);
    expect(scope("print|(1)\n")).toEqual([]);
  });

  test("of a loop variable of a comprehension is the comprehension, without its first iterable", () => {
    expect(scope("ys = [i for |i in range(3)]\n")).toEqual([
      range(0, 5, 16),
      { start: { line: 0, character: 25 }, end: { line: 0, character: 26 } },
    ]);
  });

  test("of a global has holes where a function has a name of its own", () => {
    const code = "g = 1\ndef f(g):\n    return g\nprint(g)\n";
    expect(scope("|" + code)).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 1, character: 5 } },
      { start: { line: 3, character: 0 }, end: { line: 3, character: 8 } },
    ]);
  });

  test("of a global has holes for a lambda, a comprehension and a local, but not for the default of a parameter", () => {
    const code =
      "g = 1\nh = lambda g: g\nys = [g for g in [g]]\ndef f(a=g):\n    g = 2\n    return g\nprint(g)\n";
    expect(scope("|" + code)).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 1, character: 10 } },
      { start: { line: 1, character: 15 }, end: { line: 2, character: 4 } },
      { start: { line: 2, character: 17 }, end: { line: 2, character: 20 } },
      { start: { line: 2, character: 21 }, end: { line: 3, character: 5 } },
      { start: { line: 3, character: 8 }, end: { line: 3, character: 9 } },
      { start: { line: 6, character: 0 }, end: { line: 6, character: 8 } },
    ]);
  });

  test("of a global includes the text of a class body before the class assigns the name", () => {
    const code = "x = 1\nclass C:\n    print(x)\n    x = 2\n    print(x)\n";
    expect(scope("|" + code)).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 2, character: 12 } },
      { start: { line: 3, character: 5 }, end: { line: 3, character: 9 } },
    ]);
  });

  test("of a name in a class body: the assignment target is the class's, its right-hand side is outside", () => {
    const code = "x = 1\nclass C:\n    x = x + 1\n";
    expect(scope("|" + code)).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 1, character: 8 } },
      { start: { line: 2, character: 5 }, end: { line: 2, character: 13 } },
    ]);
    expect(scope(code.replace("    x = x", "    |x = x"))).toEqual([
      { start: { line: 2, character: 4 }, end: { line: 2, character: 5 } },
    ]);
  });

  test("of a name in a class body with an annotation before its value", () => {
    const code = "x = 1\nclass C:\n    x: int\n    x = 2\n    y = x\n";
    expect(scope("|" + code)).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 1, character: 8 } },
      { start: { line: 2, character: 5 }, end: { line: 2, character: 10 } },
      { start: { line: 3, character: 5 }, end: { line: 3, character: 9 } },
    ]);
  });

  test("of a global does not stop at a class body that has the name, for the methods see the global", () => {
    const code = "g = 1\nclass C:\n    g = 2\n    def f(self):\n        return g\n";
    expect(scope("|" + code)).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 1, character: 8 } },
      { start: { line: 2, character: 5 }, end: { line: 2, character: 9 } },
      { start: { line: 3, character: 9 }, end: { line: 4, character: 16 } },
    ]);
  });

  test("of a global that a function declares global is not cut at that function", () => {
    const code = "g = 1\ndef f():\n    global g\n    g = 2\n";
    expect(scope("|" + code)).toEqual([
      { start: { line: 0, character: 0 }, end: { line: 3, character: 9 } },
    ]);
  });
});

describe("code that does not parse", () => {
  test("is analysed as far as it goes", () => {
    expect(occurrences("def f(x):\n    return x +\n    y = |x\n")).toEqual([
      range(0, 6, 7),
      range(1, 11, 12),
      range(2, 8, 9),
    ]);
    expect(occurrences("def f(x:\n    return |x\n")).toEqual([]);
    expect(definition("x = \nprint(|x)\n")).toEqual(range(0, 0, 1));
  });

  test("a position outside the code is no name", () => {
    const { plugin } = makePlugin();
    expect(plugin.definition("x = 1\n", { line: 9, character: 0 })).toBeNull();
    expect(plugin.occurrences("x = 1\n", { line: 0, character: -1 })).toEqual([]);
  });
});
