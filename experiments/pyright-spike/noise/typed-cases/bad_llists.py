# Planted errors in llist code: "# E" marks the line that must be reported.
def count_greater(xs: LList[int], n: int) -> int:
    if xs is None:
        return 0
    elif head(xs) > n:
        return 1 + count_greater(tail(xs), n)
    else:
        return count_greater(xs, n)

def sum_llist(xs: LList[int]) -> int:
    return head(xs) + sum_llist(tail(xs))  # E  head of a possibly empty list

def my_map(f: Callable[[int], int], xs: LList[int]) -> LList[int]:
    if xs is None:
        return 0  # E  returns an int, not a list
    return pair(f(head(xs)), my_map(f, tail(xs)))

def to_strings(xs: LList[int]) -> LList[str]:
    return map(lambda x: x + 1, xs)  # E  maps to int, not str

def last(xs: LList[int]) -> int:
    if xs is None:
        return None  # E  None is not an int
    elif tail(xs) is None:
        return head(xs)
    else:
        return last(tail(xs))

def build() -> LList[int]:
    return llist(1, 2, "three")  # E  mixed element types

n = length(5)  # E  length of an int
m = count_greater(llist(1, 2), "1")  # E  string for int
k = count_greater(llist(1, 2))  # E  missing argument
s = head(llist(1, 2)) + "x"  # E  int + str
ys = append(llist(1), llist("a"))  # E  int list with str list
r = reduce(lambda x, acc: acc + x, "", llist(1, 2))  # E  accumulator type clash
z = pair(1, 2)[0]  # E  a pair is not subscriptable
