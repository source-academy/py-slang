def add_streams(s1: Stream[int], s2: Stream[int]) -> Stream[int]:
    return pair(head(s1) + head(s2), lambda: add_streams(stream_tail(s1), stream_tail(s2)))  # E  s1, s2 may be empty

def scale(s: Stream[int], k: int) -> Stream[int]:
    return stream_map(lambda x: x * k, s)

def stream_take(s: Stream[int], n: int) -> LList[int]:
    if n == 0 or s is None:
        return None
    return pair(head(s), stream_take(tail(s), n - 1))  # E  tail(s) is a function, not a stream

def first_n(s: Stream[int], n: int) -> LList[int]:
    return stream_take(s)  # E  missing argument

nats = integers_from("0")  # E  start must be an int
evens = stream_filter(lambda x: x % 2, nats)  # E  predicate returns int, not bool
v = stream_ref(llist(1, 2, 3), 1)  # E  an llist is not a stream
w: Stream[int] = pair(1, 2)  # E  tail must be a function
