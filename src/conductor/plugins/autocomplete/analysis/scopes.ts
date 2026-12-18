import type { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/python";

type ScopeKind = "module" | "function" | "class" | "comprehension";

type Interval = { from: number; to: number };

interface Scope {
  kind: ScopeKind;
  node: SyntaxNode;
  parent: Scope | null;
  extent: Interval;
  islands: Interval[];
  bindings: Map<string, Occurrence[]>;
  globals: Set<string>;
  nonlocals: Set<string>;
}

interface Occurrence {
  node: SyntaxNode;
  name: string;
  scope: Scope;
  /** For a binding: from where on a read in a class body sees it (an assignment takes effect after its right-hand side). */
  effective?: number;
  /** A `del`: it removes what a class body had bound, for the reads that follow. */
  deletes?: boolean;
}

const COMPREHENSIONS = new Set([
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
  "ComprehensionExpression",
]);

const children = (node: SyntaxNode): SyntaxNode[] => {
  const result: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) result.push(child);
  return result;
};

const subtract = (spans: Interval[], holes: Interval[]): Interval[] =>
  holes.reduce<Interval[]>(
    (rest, hole) =>
      rest.flatMap(span =>
        hole.to <= span.from || hole.from >= span.to
          ? [span]
          : [
              { from: span.from, to: hole.from },
              { from: hole.to, to: span.to },
            ].filter(part => part.to > part.from),
      ),
    spans,
  );

/**
 * The names of a program and what they refer to, by Python's rules: the scope of a name is the
 * function (or module) in which it is assigned anywhere, `global` and `nonlocal` redirect it, a class
 * body is not seen by its methods, and a comprehension has a scope of its own. It is made from the
 * tree of the tolerant parser, so it works on code that does not parse.
 */
export class ScopeAnalysis {
  private readonly names: Occurrence[] = [];
  private readonly scopes: Scope[] = [];
  private readonly resolved = new Map<Occurrence, Scope | undefined>();
  private readonly module: Scope;

  constructor(private readonly code: string) {
    const root = parser.parse(code).topNode;
    this.module = this.newScope("module", root, null);
    this.visitChildren(root, this.module);
    for (const scope of this.scopes) {
      if (scope === this.module) continue;
      for (const [name, sites] of scope.bindings) {
        if (scope.globals.has(name)) this.addBindings(this.module, name, sites);
      }
    }
  }

  /** The name that is at `offset`, or that ends there (the cursor sits after what has just been typed). */
  nameAt(offset: number): { node: SyntaxNode; name: string } | undefined {
    const on = this.names.find(({ node }) => node.from <= offset && offset < node.to);
    const found = on ?? this.names.find(({ node }) => node.to === offset);
    return found && { node: found.node, name: found.name };
  }

  /** Where the name that is at `node` is declared: its first binding in the scope that it belongs to. */
  declaration(node: SyntaxNode): SyntaxNode | undefined {
    const target = this.targetOf(node);
    return target && this.firstBinding(target.scope, target.name).node;
  }

  /** Every occurrence of the name that is at `node`, including its declaration, in the order of the code. */
  occurrences(node: SyntaxNode): SyntaxNode[] {
    const target = this.targetOf(node);
    if (!target) return [];
    return this.names
      .filter(
        occurrence => occurrence.name === target.name && this.resolve(occurrence) === target.scope,
      )
      .map(occurrence => occurrence.node)
      .sort((a, b) => a.from - b.from);
  }

  /**
   * The text in which the name that `node` declares is that name, in the order of the code: the scope
   * with the holes where an inner scope has a name of its own. Nothing if `node` is not a declaration.
   */
  scopeDeclaredAt(node: SyntaxNode): Interval[] | undefined {
    const target = this.targetOf(node);
    if (!target || this.firstBinding(target.scope, target.name).node !== node) return undefined;
    const { name } = target;
    const spans = this.scopes
      .flatMap(scope => {
        const own = this.ownText(scope);
        if (scope.kind === "class" && this.bindsLocally(scope, name)) {
          const sites = scope.bindings.get(name) ?? [];
          const bindsAt = Math.min(
            ...sites.filter(site => !site.deletes).map(site => site.effective ?? site.node.to),
          );
          const unbound = subtract(
            [{ from: -Infinity, to: bindsAt }],
            sites.map(site => ({ from: site.node.from, to: site.node.to })),
          );
          const bound = subtract(own, unbound);
          return [
            ...(this.unboundClassLookup(name) === target.scope ? subtract(own, bound) : []),
            ...(target.scope === scope ? bound : []),
          ];
        }
        return this.lookup({ scope, name }) === target.scope ? own : [];
      })
      .sort((a, b) => a.from - b.from);
    const merged: Interval[] = [];
    for (const span of spans) {
      const last = merged[merged.length - 1];
      if (last && span.from <= last.to) last.to = Math.max(last.to, span.to);
      else merged.push({ ...span });
    }
    return merged
      .map(({ from, to }) => {
        while (to > from && /\s/.test(this.code[to - 1])) to--;
        return { from, to };
      })
      .filter(({ from, to }) => to > from || target.scope.kind === "module");
  }

  private regionOf(scope: Scope): Interval[] {
    return subtract([scope.extent], scope.islands);
  }

  private ownText(scope: Scope): Interval[] {
    const inner = this.scopes
      .filter(other => other.parent === scope)
      .flatMap(other => this.regionOf(other));
    return subtract(this.regionOf(scope), inner);
  }

  private targetOf(node: SyntaxNode): { scope: Scope; name: string } | undefined {
    const occurrence = this.names.find(o => o.node.from === node.from && o.node.to === node.to);
    const scope = occurrence && this.resolve(occurrence);
    return occurrence && scope && { scope, name: occurrence.name };
  }

  private firstBinding(scope: Scope, name: string): Occurrence {
    const sites = scope.bindings.get(name) ?? [];
    return sites.reduce((first, site) => (site.node.from < first.node.from ? site : first));
  }

  private bindsLocally(scope: Scope, name: string): boolean {
    return scope.bindings.has(name) && !scope.globals.has(name) && !scope.nonlocals.has(name);
  }

  private resolve(occurrence: Occurrence): Scope | undefined {
    if (!this.resolved.has(occurrence)) this.resolved.set(occurrence, this.lookup(occurrence));
    return this.resolved.get(occurrence);
  }

  private lookup({
    scope,
    name,
    node,
  }: Pick<Occurrence, "scope" | "name"> & { node?: SyntaxNode }): Scope | undefined {
    if (scope.globals.has(name)) return this.module.bindings.has(name) ? this.module : undefined;
    if (scope.nonlocals.has(name)) {
      for (let s = scope.parent; s; s = s.parent) {
        if (s.kind !== "class" && s.kind !== "module" && this.bindsLocally(s, name)) return s;
      }
      return undefined;
    }
    if (this.bindsLocally(scope, name)) {
      const sites = scope.bindings.get(name) ?? [];
      const latest = node
        ? sites
            .filter(site => (site.effective ?? site.node.to) <= node.from)
            .reduce<
              Occurrence | undefined
            >((best, site) => (!best || (site.effective ?? site.node.to) >= (best.effective ?? best.node.to) ? site : best), undefined)
        : undefined;
      const readsBeforeBinding =
        scope.kind === "class" &&
        node &&
        !sites.some(site => site.node === node) &&
        (!latest || latest.deletes);
      if (!readsBeforeBinding) return scope;
      return this.unboundClassLookup(name);
    }
    return this.lookupOutward(scope, name);
  }

  private unboundClassLookup(name: string): Scope | undefined {
    return this.module.bindings.has(name) ? this.module : undefined;
  }

  private lookupOutward(scope: Scope, name: string): Scope | undefined {
    for (let s = scope.parent; s; s = s.parent) {
      if (s.kind === "class") continue;
      if (s.globals.has(name)) return this.module.bindings.has(name) ? this.module : undefined;
      if (this.bindsLocally(s, name)) return s;
    }
    return undefined;
  }

  private newScope(kind: ScopeKind, node: SyntaxNode, parent: Scope | null): Scope {
    const scope = {
      kind,
      node,
      parent,
      extent: this.extentOf(kind, node),
      islands: [],
      bindings: new Map(),
      globals: new Set<string>(),
      nonlocals: new Set<string>(),
    };
    this.scopes.push(scope);
    return scope;
  }

  private extentOf(kind: ScopeKind, node: SyntaxNode): Interval {
    if (kind === "module") return { from: 0, to: this.code.length };
    const start =
      kind === "class" ? node.getChild("Body") : (node.getChild("ParamList") ?? undefined);
    if (kind === "class")
      return start ? { from: start.from, to: start.to } : { from: node.to, to: node.to };
    return { from: start?.from ?? node.from, to: node.to };
  }

  private addIsland(scope: Scope, node: SyntaxNode): void {
    if (node.name !== this.text(node)) scope.islands.push({ from: node.from, to: node.to });
  }

  private addBindings(scope: Scope, name: string, sites: Occurrence[]): void {
    scope.bindings.set(name, [...(scope.bindings.get(name) ?? []), ...sites]);
  }

  private text(node: SyntaxNode): string {
    return this.code.slice(node.from, node.to);
  }

  private use(node: SyntaxNode, scope: Scope): void {
    this.names.push({ node, name: this.text(node), scope });
  }

  private bind(node: SyntaxNode, scope: Scope, effective = node.to, deletes = false): void {
    const occurrence = { node, name: this.text(node), scope, effective, deletes };
    this.names.push(occurrence);
    this.addBindings(scope, occurrence.name, [occurrence]);
  }

  private visitChildren(node: SyntaxNode, scope: Scope): void {
    for (const child of children(node)) this.visit(child, scope);
  }

  private visit(node: SyntaxNode, scope: Scope): void {
    const type = node.name;
    if (type === "VariableName") this.use(node, scope);
    else if (type === "FunctionDefinition") this.visitFunction(node, scope);
    else if (type === "LambdaExpression") this.visitLambda(node, scope);
    else if (type === "ClassDefinition") this.visitClass(node, scope);
    else if (COMPREHENSIONS.has(type)) this.visitComprehension(node, scope);
    else if (type === "AssignStatement") this.visitAssign(node, scope);
    else if (type === "UpdateStatement") this.visitUpdate(node, scope);
    else if (type === "ForStatement") this.visitFor(node, scope);
    else if (type === "WithStatement" || type === "TryStatement") this.visitAs(node, scope);
    else if (type === "ImportStatement") this.visitImport(node, scope);
    else if (type === "ScopeStatement") this.visitScopeStatement(node, scope);
    else if (type === "NamedExpression") this.visitNamed(node, scope);
    else if (type === "DeleteStatement") this.visitDelete(node, scope);
    else if (type === "ArgList") this.visitArguments(node, scope);
    else this.visitChildren(node, scope);
  }

  private visitTarget(node: SyntaxNode, scope: Scope, effective?: number, deletes = false): void {
    if (node.name === "VariableName") this.bind(node, scope, effective, deletes);
    else if (
      ["TupleExpression", "ParenthesizedExpression", "ArrayExpression"].includes(node.name)
    ) {
      for (const child of children(node)) this.visitTarget(child, scope, effective, deletes);
    } else this.visit(node, scope);
  }

  private visitParams(list: SyntaxNode, inner: Scope, outer: Scope): void {
    let afterDefaultSign = false;
    for (const param of children(list)) {
      if (param.name === "AssignOp") afterDefaultSign = true;
      else if (param.name === ",") afterDefaultSign = false;
      else if (param.name === "VariableName" && !afterDefaultSign) this.bind(param, inner);
      else {
        this.addIsland(inner, param);
        this.visit(param, outer);
      }
    }
  }

  private visitFunction(node: SyntaxNode, scope: Scope): void {
    const parts = children(node);
    const name = parts.find(part => part.name === "VariableName");
    if (name) this.bind(name, scope, node.to);
    const inner = this.newScope("function", node, scope);
    for (const part of parts) {
      if (part === name) continue;
      if (part.name === "ParamList") this.visitParams(part, inner, scope);
      else if (part.name === "Body") this.visit(part, inner);
      else {
        this.addIsland(inner, part);
        this.visit(part, scope);
      }
    }
  }

  private visitLambda(node: SyntaxNode, scope: Scope): void {
    const inner = this.newScope("function", node, scope);
    for (const part of children(node)) {
      if (part.name === "ParamList") this.visitParams(part, inner, scope);
      else this.visit(part, inner);
    }
  }

  private visitClass(node: SyntaxNode, scope: Scope): void {
    const parts = children(node);
    const name = parts.find(part => part.name === "VariableName");
    if (name) this.bind(name, scope, node.to);
    const inner = this.newScope("class", node, scope);
    for (const part of parts) {
      if (part !== name) this.visit(part, part.name === "Body" ? inner : scope);
    }
  }

  private visitComprehension(node: SyntaxNode, scope: Scope): void {
    const inner = this.newScope("comprehension", node, scope);
    let mode: "element" | "target" | "iterable" | "condition" = "element";
    let iterables = 0;
    for (const part of children(node)) {
      if (part.name === "for") mode = "target";
      else if (part.name === "in" && mode === "target") {
        mode = "iterable";
        iterables++;
      } else if (part.name === "if") mode = "condition";
      else if (mode === "target") this.visitTarget(part, inner);
      else if (mode === "iterable" && iterables === 1) {
        this.addIsland(inner, part);
        this.visit(part, scope);
      } else this.visit(part, inner);
    }
  }

  private visitAssign(node: SyntaxNode, scope: Scope): void {
    const parts = children(node);
    const lastSign = parts.map(part => part.name).lastIndexOf("AssignOp");
    parts.forEach((part, i) => {
      if (part.name !== "TypeDef" && (lastSign === -1 || i < lastSign))
        this.visitTarget(part, scope, lastSign === -1 ? Infinity : node.to);
      else this.visit(part, scope);
    });
  }

  private visitUpdate(node: SyntaxNode, scope: Scope): void {
    children(node).forEach((part, i) => {
      if (i === 0 && part.name === "VariableName") this.bind(part, scope, node.to);
      else this.visit(part, scope);
    });
  }

  private visitFor(node: SyntaxNode, scope: Scope): void {
    const parts = children(node);
    const body = parts.find(part => part.name === "Body");
    let inTarget = false;
    for (const part of parts) {
      if (part.name === "for") inTarget = true;
      else if (part.name === "in") inTarget = false;
      else if (inTarget) this.visitTarget(part, scope, body?.from);
      else this.visit(part, scope);
    }
  }

  private visitAs(node: SyntaxNode, scope: Scope): void {
    let afterAs = false;
    for (const part of children(node)) {
      if (part.name === "as") afterAs = true;
      else if (afterAs && part.name !== "," && part.name !== "Body") {
        this.visitTarget(part, scope);
        afterAs = false;
      } else this.visit(part, scope);
    }
  }

  private visitImport(node: SyntaxNode, scope: Scope): void {
    const parts = children(node);
    const names = parts.slice(parts.findIndex(part => part.name === "import") + 1);
    if (names.length === parts.length) return;
    const fromImport = parts[0]?.name === "from";
    let first: SyntaxNode | undefined;
    let alias: SyntaxNode | undefined;
    let afterAs = false;
    const flush = () => {
      const bound = alias ?? first;
      if (bound) this.bind(bound, scope);
      first = alias = undefined;
      afterAs = false;
    };
    for (const part of names) {
      if (part.name === ",") flush();
      else if (part.name === "as") afterAs = true;
      else if (part.name === "VariableName") {
        if (afterAs) alias = part;
        else if (!first) first = part;
        else if (fromImport) {
          flush();
          first = part;
        }
      }
    }
    flush();
  }

  private visitScopeStatement(node: SyntaxNode, scope: Scope): void {
    const parts = children(node);
    const declared = parts[0]?.name === "global" ? scope.globals : scope.nonlocals;
    for (const part of parts) {
      if (part.name !== "VariableName") continue;
      declared.add(this.text(part));
      this.use(part, scope);
    }
  }

  private visitDelete(node: SyntaxNode, scope: Scope): void {
    for (const part of children(node)) this.visitTarget(part, scope, node.to, true);
  }

  private visitNamed(node: SyntaxNode, scope: Scope): void {
    let target = scope;
    while (target.kind === "comprehension" && target.parent) target = target.parent;
    children(node).forEach((part, i) => {
      if (i === 0 && part.name === "VariableName") this.bind(part, target, node.to);
      else this.visit(part, scope);
    });
  }

  private visitArguments(node: SyntaxNode, scope: Scope): void {
    const parts = children(node);
    parts.forEach((part, i) => {
      const isKeyword = part.name === "VariableName" && parts[i + 1]?.name === "AssignOp";
      if (!isKeyword) this.visit(part, scope);
    });
  }
}
