import { bundleLocalImportsWithSourceMap } from "../modules/localImports";
import { MappedSource } from "../modules/mappedSource";

async function bundle(source: string, files: Record<string, string>) {
  return bundleLocalImportsWithSourceMap(
    source,
    "/main.py",
    path => Promise.resolve(files[path]),
    2,
  );
}

test("nested imports and inserted wrappers retain the original file and column", async () => {
  const inner = "def twice(x):\n    return x + missing_name\n";
  const result = await bundle("from .outer import twice\nprint(twice(3))\n", {
    "/outer.py": "from .inner import twice\n",
    "/inner.py": inner,
  });
  const offset = result.text.indexOf("missing_name");
  expect(result.positionAt(offset)).toMatchObject({
    fileName: "/inner.py",
    source: inner,
    line: 2,
    column: 15,
    offset: 29,
  });
  const start = result.text.indexOf("print(twice(3))");
  expect(result.positionAt(start)).toMatchObject({ fileName: "/main.py", line: 2, column: 0 });
});

test("multiline string content and UTF-16 columns survive indentation", async () => {
  const helper = 'value = """🚀 first\nsecond\n  third"""\n';
  const result = await bundle("from .helper import value\nprint(value)\n", {
    "/helper.py": helper,
  });
  for (const text of ["🚀 first", "second", "third"]) {
    const generated = result.text.indexOf(text);
    expect(result.positionAt(generated)).toMatchObject({
      fileName: "/helper.py",
      offset: helper.indexOf(text),
    });
  }
  expect(result.positionAt(result.text.indexOf("first"))).toMatchObject({ line: 1, column: 14 });
});

test("generated import assignments point to the requested name, while support functions stay generated", async () => {
  const source = "from .helper import value as result\nprint(result)\n";
  const result = await bundle(source, { "/helper.py": "value = 3\n" });
  const assignment = result.text.indexOf("result = __access_named_export__");
  expect(result.positionAt(assignment)).toMatchObject({
    fileName: "/main.py",
    line: 1,
    column: 20,
  });
  expect(result.positionAt(assignment + 3, "end")).toMatchObject({ column: 25 });
  expect(result.positionAt(result.text.indexOf("def __access_named_export__"))).toBeUndefined();
  expect(result.positionAt(result.text.indexOf("def __module_"))).toBeUndefined();
});

test("hoisted external imports retain their defining file", async () => {
  const helper = "from sound import sine_sound\ndef tone():\n    return sine_sound(440, 0.5)\n";
  const result = await bundle("from .helper import tone\n", { "/helper.py": helper });
  expect(result.positionAt(result.text.indexOf("sine_sound"))).toMatchObject({
    fileName: "/helper.py",
    line: 1,
    column: 18,
  });
});

test("single-file text and positions remain unchanged without a trailing newline", async () => {
  const source = "print(123)";
  const result = await bundle(source, {});
  expect(result.text).toBe(source);
  expect(result.locate(1, 6)).toMatchObject({
    fileName: "/main.py",
    line: 1,
    column: 6,
    offset: 6,
  });
  expect(result.locate(1, source.length, "end")).toMatchObject({ offset: source.length });
  expect(result.locate(2, 0)).toBeUndefined();
  expect(result.locate(1, source.length + 1)).toBeUndefined();
});

test("composition and slices preserve range endpoints without assigning locations to generated gaps", () => {
  const file = MappedSource.file("/x.py", "alpha\nbeta\n");
  const source = MappedSource.join([
    MappedSource.generated("header\n"),
    file.slice(6, 10),
    MappedSource.generated("\nfooter"),
  ]);
  expect(source.locate(2, 0)).toMatchObject({ fileName: "/x.py", line: 2, column: 0 });
  expect(source.locate(2, 4, "end")).toMatchObject({ line: 2, column: 4 });
  expect(source.locate(1, 0)).toBeUndefined();
  expect(source.locate(3, 0)).toBeUndefined();
  expect(() => file.anchor("bad", 10, 99)).toThrow(RangeError);
});
