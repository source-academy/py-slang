/** An original source position. Lines start at one; columns and offsets count UTF-16 units from zero. */
export interface OriginalPosition {
  readonly fileName: string;
  readonly source: string;
  readonly line: number;
  readonly column: number;
  readonly offset: number;
}

interface SourceFile {
  name: string;
  text: string;
  lines: number[];
}

interface Segment {
  start: number;
  end: number;
  file: SourceFile;
  originalStart: number;
  originalEnd: number;
  anchor: boolean;
}

function lineStarts(text: string): number[] {
  const lines = [0];
  for (let index = 0; index < text.length; index++) {
    if (text[index] === "\n") lines.push(index + 1);
  }
  return lines;
}

function upperBound(values: readonly number[], value: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Python text with original-file spans. Generated support text has no original location. */
export class MappedSource {
  private readonly starts: number[];
  private readonly lines: number[];

  private constructor(
    readonly text: string,
    private readonly segments: readonly Segment[],
  ) {
    this.starts = segments.map(segment => segment.start);
    this.lines = lineStarts(text);
  }

  /** Copies an original file without changing its text or coordinates. */
  static file(name: string, text: string): MappedSource {
    const file: SourceFile = { name, text, lines: lineStarts(text) };
    return new MappedSource(
      text,
      text.length === 0
        ? []
        : [
            {
              start: 0,
              end: text.length,
              file,
              originalStart: 0,
              originalEnd: text.length,
              anchor: false,
            },
          ],
    );
  }

  /** Creates support text that has no learner source position. */
  static generated(text: string): MappedSource {
    return new MappedSource(text, []);
  }

  /** Joins fragments and retains their original positions; the separator has no original position. */
  static join(parts: readonly MappedSource[], separator = ""): MappedSource {
    const segments: Segment[] = [];
    let offset = 0;
    for (const [index, part] of parts.entries()) {
      if (index > 0) offset += separator.length;
      for (const segment of part.segments) {
        segments.push({ ...segment, start: segment.start + offset, end: segment.end + offset });
      }
      offset += part.text.length;
    }
    return new MappedSource(parts.map(part => part.text).join(separator), segments);
  }

  /** Takes a character range [start, end), preserving its mappings. */
  slice(start: number, end: number): MappedSource {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end > this.text.length
    ) {
      throw new RangeError("Mapped source slice is outside its text");
    }
    const segments: Segment[] = [];
    for (
      let index = Math.max(0, upperBound(this.starts, start) - 1);
      index < this.segments.length;
      index++
    ) {
      const segment = this.segments[index];
      if (segment.start >= end) break;
      const from = Math.max(start, segment.start);
      const to = Math.min(end, segment.end);
      if (from >= to) continue;
      segments.push({
        ...segment,
        start: from - start,
        end: to - start,
        originalStart: segment.anchor
          ? segment.originalStart
          : segment.originalStart + from - segment.start,
        originalEnd: segment.anchor
          ? segment.originalEnd
          : segment.originalStart + to - segment.start,
      });
    }
    return new MappedSource(this.text.slice(start, end), segments);
  }

  /** Maps replacement text to the original range [start, end); both endpoints must belong to one file. */
  anchor(text: string, start: number, end: number): MappedSource {
    const first = this.point(start, false);
    const last = this.point(end, true);
    if (!first || !last || first.file !== last.file || last.offset < first.offset) {
      throw new RangeError("A replacement must have an original source range in one file");
    }
    return new MappedSource(
      text,
      text.length === 0
        ? []
        : [
            {
              start: 0,
              end: text.length,
              file: first.file,
              originalStart: first.offset,
              originalEnd: last.offset,
              anchor: true,
            },
          ],
    );
  }

  /** Adds indentation before nonempty lines except protected string-content lines; line indices start at zero. */
  indent(indent: string, protectedLines: ReadonlySet<number>): MappedSource {
    const lines = this.text.split("\n");
    const parts: MappedSource[] = [];
    let offset = 0;
    for (const [index, line] of lines.entries()) {
      if (line.length > 0 && !protectedLines.has(index)) parts.push(MappedSource.generated(indent));
      const end = offset + line.length + (index < lines.length - 1 ? 1 : 0);
      parts.push(this.slice(offset, end));
      offset = end;
    }
    return MappedSource.join(parts);
  }

  /** Finds an original position, or undefined for generated text. End bias maps an exclusive range endpoint to its preceding span. */
  positionAt(offset: number, bias: "start" | "end" = "start"): OriginalPosition | undefined {
    const point = this.point(offset, bias === "end");
    if (!point) return undefined;
    const line = upperBound(point.file.lines, point.offset);
    return {
      fileName: point.file.name,
      source: point.file.text,
      line,
      column: point.offset - point.file.lines[line - 1],
      offset: point.offset,
    };
  }

  /** Finds an original position from a generated one-based line and zero-based column. */
  locate(
    line: number,
    column: number,
    bias: "start" | "end" = "start",
  ): OriginalPosition | undefined {
    if (
      !Number.isInteger(line) ||
      !Number.isInteger(column) ||
      line < 1 ||
      line > this.lines.length ||
      column < 0
    ) {
      return undefined;
    }
    const offset = this.lines[line - 1] + column;
    const end = line < this.lines.length ? this.lines[line] - 1 : this.text.length;
    return offset <= end ? this.positionAt(offset, bias) : undefined;
  }

  private point(offset: number, end: boolean): { file: SourceFile; offset: number } | undefined {
    if (!Number.isInteger(offset) || offset < 0 || offset > this.text.length) return undefined;
    let index = upperBound(this.starts, offset) - 1;
    if (end && this.segments[index]?.start === offset && this.segments[index - 1]?.end === offset)
      index--;
    const segment = this.segments[index];
    if (
      !segment ||
      offset < segment.start ||
      offset > segment.end ||
      (!end && offset === segment.end)
    )
      return undefined;
    return {
      file: segment.file,
      offset: segment.anchor
        ? end
          ? segment.originalEnd
          : segment.originalStart
        : segment.originalStart + offset - segment.start,
    };
  }
}
