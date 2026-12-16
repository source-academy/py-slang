const SIGNATURE = /^def (\w+)(?:\[[^\]]*\])?\((.*)\) -> (.+): \.\.\.$/;

/** Splits a parameter list at the commas that are not inside brackets. */
function splitParameters(parameters: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of parameters) {
    if ("[(".includes(char)) depth++;
    if ("])".includes(char)) depth--;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else current += char;
  }
  if (current.trim() !== "") parts.push(current.trim());
  return parts;
}

function loosenParameter(parameter: string): string {
  const named = /^(\*{0,2})(\w+)(?::.*?)?( = \.\.\.)?$/.exec(parameter);
  if (!named) return parameter; // `/` and `*`
  return `${named[1]}${named[2]}: _Any${named[3] ?? ""}`;
}

/**
 * The prelude (`prelude.pyi`) for programs that have no annotations: each function keeps its name and
 * the number of its parameters, and every parameter and result is `_Any`. Pyright then still reports
 * a call with the wrong number of arguments and a name that is not defined, but not an argument whose
 * type it inferred from dynamic code (a pair used as a list, a tree made of `llist`s). `Pair`, `LList`
 * and `Stream` stay, for annotations. A function with overloads keeps one signature.
 */
export function loosenPrelude(prelude: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of prelude.split("\n")) {
    if (line === "@_overload") continue;
    const signature = SIGNATURE.exec(line);
    if (!signature) {
      out.push(line);
      continue;
    }
    const [, name, parameters, returns] = signature;
    if (seen.has(name)) continue;
    seen.add(name);
    const loosened = splitParameters(parameters).map(loosenParameter).join(", ");
    out.push(`def ${name}(${loosened}) -> ${returns === "_NoReturn" ? returns : "_Any"}: ...`);
  }
  return out.join("\n");
}
