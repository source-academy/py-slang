// A str is a sequence of code points, not of UTF-16 units. These walk the string instead of
// spreading it into an array, which runs the whole process out of memory for a very large string.

function widthAt(s: string, i: number): number {
  return (s.codePointAt(i) as number) > 0xffff ? 2 : 1;
}

export function codePointLength(s: string): number {
  let length = 0;
  for (let i = 0; i < s.length; i += widthAt(s, i)) length++;
  return length;
}

/** The character at code point `index`, which must be at least 0 and below the length. */
export function charAtCodePoint(s: string, index: number): string {
  let i = 0;
  for (let n = 0; n < index; n++) i += widthAt(s, i);
  return String.fromCodePoint(s.codePointAt(i) as number);
}
