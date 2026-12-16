def make_counter() -> Callable[[], int]:
    count = 0
    def next_value() -> str:
        nonlocal count
        count = count + 1
        return count  # E  returns int, declared str
    return next_value  # E  Callable[[], str] is not Callable[[], int]

def make_matrix(rows: int, cols: int) -> list[list[int]]:
    m = [[0] * cols for _ in range(rows)]
    m[0][0] = "x"  # E  str into list[int]
    return m

def sum_array(a: list[int]) -> int:
    total = 0
    for i in range(len(a)):
        total = total + a[i]
    return total

sum_array(5)  # E  not a list
sum_array([1, 2, "3"])  # E  list contains str
sum_array([1.5, 2.5])  # E  floats are not ints
q = [1, 2, 3]
q.push(4)  # E  Python lists have append, not push
x: int = "five"  # E  str assigned to int
y: int = 3
y = y + "1"  # E  int + str
def f(a: int, b: int) -> int:
    return a + b
f(1, 2, 3)  # E  too many arguments
f(a=1, c=2)  # E  no parameter c
undefined_name + 1  # E  not defined
