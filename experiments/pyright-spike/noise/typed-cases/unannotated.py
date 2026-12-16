# The same kind of mistakes, with no annotations: what pyright finds without help.
def count_greater(xs, n):
    if xs is None:
        return 0
    elif head(xs) > n:
        return 1 + count_greater(tail(xs), n)
    return count_greater(tail(xs), n)

a = count_greater(llist(1, 2), "1")  # E?  string for int (parameters are unannotated)
b = length(5)  # E  length of an int, from the library's annotations
c = head(5)  # E  head of an int
d = 1 + "x"  # E  int + str
e = pair(1)  # E  missing argument
f = undefined_thing  # E  not defined
def g(x):
    return x + 1
g("a")  # E?  call-site inference is not done
g(1, 2)  # E  too many arguments
