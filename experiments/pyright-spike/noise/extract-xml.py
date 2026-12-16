"""Extract runnable Python programs (PREPEND + SOLUTION + POSTPEND) from Source Academy assessment XML.

Usage: python3 -I extract-xml.py <dir with .xml files> <output dir>
"""
import sys, os, re, xml.etree.ElementTree as ET
root, out = sys.argv[1], sys.argv[2]
n = 0
for dp, dn, fn in os.walk(root):
    dn[:] = [d for d in dn if d not in ("node_modules", ".git")]
    for f in fn:
        if not f.endswith(".xml"): continue
        p = os.path.join(dp, f)
        try: tree = ET.parse(p)
        except Exception as e: continue
        for ti, task in enumerate(tree.getroot().iter("PROBLEM")):
            sn = task.find("SNIPPET")
            parts = []
            for tag in ("PREPEND", "SOLUTION", "POSTPEND"):
                for holder in (sn, task):
                    if holder is None: continue
                    e = holder.find(tag)
                    if e is not None and e.text:
                        parts.append(e.text); break
            if len(parts) < 1: continue
            code = "\n".join(parts)
            if "function " in code or "const " in code or "=>" in code: continue
            if not re.search(r"^\s*(def |from |import |\w+ = )", code, re.M): continue
            name = f"{os.path.relpath(p, root).replace('/', '__')}__{ti}.py"
            open(os.path.join(out, name), "w").write(code + "\n"); n += 1
print(n, "programs")
