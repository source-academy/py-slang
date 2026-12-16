# Clean: memoization and mutable tables as in the later missions.
def make_counter() -> Callable[[], int]:
    count = 0
    def next_value() -> int:
        nonlocal count
        count = count + 1
        return count
    return next_value

def memo_fib(n: int) -> int:
    memo = [None] * (n + 1)
    def fib(k: int) -> int:
        if k <= 1:
            return k
        if memo[k] is not None:
            return memo[k]
        result = fib(k - 1) + fib(k - 2)
        memo[k] = result
        return result
    return fib(n)

def make_matrix(rows: int, cols: int) -> list[list[int]]:
    m = [None] * rows
    for r in range(rows):
        m[r] = [0] * cols
    return m

def bubble_sort(a: list[int]) -> None:
    n = len(a)
    for i in range(n):
        for j in range(n - 1 - i):
            if a[j] > a[j + 1]:
                tmp = a[j]
                a[j] = a[j + 1]
                a[j + 1] = tmp

c = make_counter()
c()
arr = [5, 2, 9]
bubble_sort(arr)
print(c(), memo_fib(20), make_matrix(2, 3), arr)
p = pair(1, 2)
set_head(p, 10)
