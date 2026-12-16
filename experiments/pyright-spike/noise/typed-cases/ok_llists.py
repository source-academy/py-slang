# Clean: list processing as in missions on linked lists.
def count_greater(xs: LList[int], n: int) -> int:
    if xs is None:
        return 0
    elif head(xs) > n:
        return 1 + count_greater(tail(xs), n)
    else:
        return count_greater(tail(xs), n)

def my_map(f: Callable[[int], int], xs: LList[int]) -> LList[int]:
    return None if is_none(xs) else pair(f(head(xs)), my_map(f, tail(xs)))

def flatten(xss: LList[LList[int]]) -> LList[int]:
    if xss is None:
        return None
    return append(head(xss), flatten(tail(xss)))

def is_prefix_of(xs: LList[str], ys: LList[str]) -> bool:
    if xs is None:
        return True
    elif ys is None:
        return False
    else:
        return head(xs) == head(ys) and is_prefix_of(tail(xs), tail(ys))

def sum_of_squares(xs: LList[int]) -> int:
    return reduce(lambda x, acc: x * x + acc, 0, xs)

print(count_greater(llist(1, 5, 9), 4))
print(length(flatten(llist(llist(1, 2), llist(3)))))
print(sum_of_squares(my_map(lambda x: x + 1, enum_llist(1, 5))))
print(is_prefix_of(llist("a"), llist("a", "b")))
