# A typed version of a metacircular evaluator: the parse tree is walked with is_pair, head and tail.
def list_ref(xs: object, n: int) -> object:
    if is_pair(xs):
        return head(xs) if n == 0 else list_ref(tail(xs), n - 1)
    return error("list_ref: index out of range")

def map_llist(f: Callable[[object], object], xs: object) -> object:
    if is_pair(xs):
        return pair(f(head(xs)), map_llist(f, tail(xs)))
    return None

def is_tagged(component: object, tag: str) -> bool:
    return is_pair(component) and head(component) == tag

def field(component: object, n: int) -> object:
    if is_pair(component):
        return list_ref(tail(component), n)
    return error("field: not a component")

def lookup(name: str, env: object) -> object:
    if is_pair(env):
        frame = head(env)
        if is_pair(frame):
            names: object = head(frame)
            values: object = tail(frame)
            while is_pair(names) and is_pair(values):
                if head(names) == name:
                    return head(values)
                names = tail(names)
                values = tail(values)
        return lookup(name, tail(env))
    return error("unbound name: " + name)

def evaluate(component: object, env: object) -> object:
    if is_tagged(component, "literal"):
        return field(component, 0)
    elif is_tagged(component, "name"):
        field0 = field(component, 0)
        return lookup(field0, env) if is_string(field0) else error("bad name")
    elif is_tagged(component, "application"):
        return apply(evaluate(field(component, 0), env), values_of(field(component, 1), env))
    elif is_tagged(component, "sequence"):
        return evaluate_sequence(field(component, 0), env)
    else:
        return error("unknown component")

def values_of(expressions: object, env: object) -> object:
    return map_llist(lambda e: evaluate(e, env), expressions)

def evaluate_sequence(statements: object, env: object) -> object:
    result: object = None
    while is_pair(statements):
        result = evaluate(head(statements), env)
        statements = tail(statements)
    return result

def apply(fun: object, arguments: object) -> object:
    if is_function(fun) and (is_pair(arguments) or is_none(arguments)):
        return apply_in_underlying_python(fun, arguments)
    return error("not a function")

def parse_and_evaluate(program: str) -> object:
    return evaluate(parse(program), pair(pair(llist("abs"), llist(abs)), None))

print(parse_and_evaluate("1"))

typed_arguments: LList[int] = llist(2, 3)
print(apply_in_underlying_python(max, typed_arguments))
