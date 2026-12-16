"""Print the names of the files that contain a type annotation (parameter, result or variable).

Usage (Python 3.12+): python3 -I annotated.py <dir>   (files that do not parse count as unannotated)
"""
import ast, os, sys

for name in sorted(os.listdir(sys.argv[1])):
    try:
        tree = ast.parse(open(os.path.join(sys.argv[1], name)).read())
    except SyntaxError:
        continue
    for n in ast.walk(tree):
        if isinstance(n, ast.AnnAssign) or (
            isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))
            and (n.returns or any(a.annotation for a in n.args.posonlyargs + n.args.args + n.args.kwonlyargs))
        ):
            print(name)
            break
