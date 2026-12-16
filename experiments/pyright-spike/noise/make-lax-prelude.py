"""Write a lax copy of prelude.pyi: every function parameter and result becomes Any.

For programs without annotations: names, arity and the shapes of Pair/LList/Stream stay, but
`head(xs)` no longer rejects an argument whose type pyright inferred from dynamic code.
Usage (Python 3.12+): python3 -I make-lax-prelude.py prelude.pyi prelude.lax.pyi
"""
import ast, sys

src = open(sys.argv[1]).read()
tree = ast.parse(src)
ANY = ast.Name(id="_Any", ctx=ast.Load())
seen = set()
body = []
for node in tree.body:
    if isinstance(node, ast.FunctionDef) and not node.name.startswith("_"):
        if node.name in seen:
            continue
        seen.add(node.name)
        node.decorator_list = []
        node.type_params = []
        a = node.args
        for arg in a.posonlyargs + a.args + a.kwonlyargs + [x for x in (a.vararg, a.kwarg) if x]:
            arg.annotation = ANY
        a.defaults = [ast.Constant(value=Ellipsis) for _ in a.defaults]
        a.kw_defaults = [None if d is None else ast.Constant(value=Ellipsis) for d in a.kw_defaults]
        if not (isinstance(node.returns, ast.Name) and node.returns.id == "_NoReturn"):
            node.returns = ANY
    body.append(node)
tree.body = body
open(sys.argv[2], "w").write(ast.unparse(ast.fix_missing_locations(tree)) + "\n")
