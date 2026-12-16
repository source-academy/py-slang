# Clean: binary trees as llists, higher-order functions, tuple-free.
def compose(f: Callable[[int], int], g: Callable[[int], int]) -> Callable[[int], int]:
    return lambda x: f(g(x))

def repeated(f: Callable[[int], int], n: int) -> Callable[[int], int]:
    return (lambda x: x) if n == 0 else compose(f, repeated(f, n - 1))

def sqrt_iter(x: float) -> float:
    guess = 1.0
    while abs(guess * guess - x) > 0.001:
        guess = (guess + x / guess) / 2
    return guess

def describe(n: int) -> str:
    if n < 0:
        return "negative"
    elif n == 0:
        return "zero"
    return "positive " + str(n)

print(repeated(lambda x: x + 2, 5)(0), sqrt_iter(2), describe(3), math_sqrt(16))
