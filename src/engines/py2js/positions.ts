// Compiled statements carry their Python line in a marker, and each chunk is named by a
// sourceURL, so that an error finds its line in its JavaScript stack. Running code pays nothing.

const MARKER = /^\s*\/\*@(\d+)\*\//;
const FRAME = /py2js-chunk-(\d+)\.js:(\d+):\d+/;

// For each chunk, the Python line of each line of its JavaScript.
const chunks: (number | undefined)[][] = [];

let headerLines: number | undefined;

// How many lines `new Function` puts in front of the body, which differs between engines.
function countHeaderLines(): number {
  const probe = new Function("return new Error().stack;\n//# sourceURL=py2js-probe.js");
  const line = /py2js-probe\.js:(\d+)/.exec(String(probe()))?.[1];
  return line === undefined ? 0 : Number(line) - 1;
}

export function lineMarker(line: number): string {
  return `/*@${line}*/`;
}

/** The JavaScript of a chunk, named so that the errors it raises can be placed. */
export function trackPositions(js: string): string {
  let current: number | undefined;
  // A string literal can hold U+2028 or U+2029 unescaped, and stack positions count them.
  const lines = js.split(/\r\n?|[\n\u2028\u2029]/).map(text => {
    const marked = MARKER.exec(text)?.[1];
    if (marked !== undefined) current = Number(marked);
    return current;
  });
  const id = chunks.push(lines) - 1;
  return `${js}\n//# sourceURL=py2js-chunk-${id}.js`;
}

/** The Python line of the innermost tracked frame of a JavaScript stack. */
export function pythonLineOf(stack: string | undefined): number | undefined {
  const frame = stack === undefined ? null : FRAME.exec(stack);
  if (frame === null) return undefined;
  headerLines ??= countHeaderLines();
  return chunks[Number(frame[1])]?.[Number(frame[2]) - headerLines - 1];
}
