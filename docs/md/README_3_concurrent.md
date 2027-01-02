Python §3 Concurrent is <a href="../python_3/">Python §3</a> with threads. It is designed for
<a href="https://sourceacademy.org/sicpy/3.4">section 3.4 Concurrency: Time Is of the Essence</a>
of the textbook
<a href="https://sourceacademy.org/sicpy">Structure and Interpretation
of Computer Programs, Python Adaptation</a> (SICPy).

## What names are predeclared in Python §3 Concurrent?

On the right, you see all predeclared names of Python §3 Concurrent, in alphabetical
order. Click on a name to see how it is defined and used. They are the names of
<a href="../python_3/">Python §3</a> and this group:
  <ul>
    <li>
      <a href="../CONCURRENCY/index.html">CONCURRENCY</a>: Running and controlling threads
    </li>
  </ul>

## What can you do in Python §3 Concurrent?

### Run functions in threads

The function `concurrent_execute` runs each of its arguments in a thread of its own:

<PRE><CODE>x = 10

def t1():
    global x
    x = x * x

def t2():
    global x
    x = x + 1

concurrent_execute(t1, t2)
print(x)
</CODE></PRE>

The threads take turns, and the length of each turn is random. Run the program several times: it
prints 101, 121, 11, 110 or 100.

### Protect shared variables

The textbook uses `test_and_set` to define mutexes, and mutexes to define serializers. Copy these
definitions from
<a href="https://sourceacademy.org/sicpy/3.4.2">section 3.4.2 Mechanisms for Controlling Concurrency</a>
into your program to use them.

### Repeat a run

To see a surprising result again, find out the seed of the run with `print(schedule_seed())`, and
call `set_schedule_seed` with that number at the beginning of your program.

### Find a deadlock

Threads that wait for each other never finish. The program stops after 10 million steps, which takes
several seconds, with an error that says that a deadlock is possible.

## You want the definitive specs?

For our development team, we are maintaining a definitive description
of the language, called the
<a href="../python_3_concurrent.pdf">Specification of Python §3 Concurrent</a>. Feel free to
take a peek!
