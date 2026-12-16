# Clean: streams as in the streams mission.
def add_streams(s1: Stream[int], s2: Stream[int]) -> Stream[int]:
    if s1 is None or s2 is None:
        return None
    return pair(head(s1) + head(s2), lambda: add_streams(stream_tail(s1), stream_tail(s2)))

def scale(s: Stream[int], k: int) -> Stream[int]:
    return stream_map(lambda x: x * k, s)

def stream_take(s: Stream[int], n: int) -> LList[int]:
    if n == 0 or s is None:
        return None
    return pair(head(s), stream_take(stream_tail(s), n - 1))

ones: Stream[int] = pair(1, lambda: ones)
nats = integers_from(0)
evens = stream_filter(lambda x: x % 2 == 0, nats)
print(stream_ref(add_streams(nats, ones), 10))
print(llist_to_string(stream_take(scale(evens, 3), 5)))
