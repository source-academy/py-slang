/**
 * PRIMITIVE
 * Runs each of the given functions, which take no arguments, in a thread of its own, and returns
 * when all threads have finished. The threads take turns: each turn is a random number of steps of
 * the evaluator, from 1 to 20.
 * @param {function} <CODE>f1,f2,...</CODE> - functions without parameters
 * @returns {string} <CODE>'all threads terminated'</CODE>
 */
function concurrent_execute(f1, f2, ...fn) {}

/**
 * PRIMITIVE
 * Makes the head of the pair <CODE>cell</CODE> <CODE>True</CODE> and returns the head that it had before.
 * No other thread runs between the test and the change.
 * @param {pair} <CODE>cell</CODE> - pair whose head is a boolean
 * @returns {boolean} whether the head of <CODE>cell</CODE> was <CODE>True</CODE> already
 */
function test_and_set(cell) {}

/**
 * PRIMITIVE
 * Calls the function <CODE>f</CODE>, which takes no arguments, and returns its result. No other
 * thread runs in the meantime.
 * @param {function} <CODE>f</CODE> - function without parameters
 * @returns {value} the result of <CODE>f()</CODE>
 */
function without_interrupts(f) {}

/**
 * PRIMITIVE
 * Ends the turn of the current thread. Does nothing inside <CODE>without_interrupts</CODE>.
 * @returns {None} None
 */
function yield_current_thread() {}

/**
 * PRIMITIVE
 * Returns the number from which the turns of this run are drawn. Give it to
 * <CODE>set_schedule_seed</CODE> to repeat the run.
 * @returns {number} the seed, an integer
 */
function schedule_seed() {}

/**
 * PRIMITIVE
 * Draws the turns of the threads from the integer <CODE>n</CODE>. A program that calls this function
 * before it starts threads takes the same turns in every run.
 * @param {number} <CODE>n</CODE> - an integer
 * @returns {None} None
 */
function set_schedule_seed(n) {}
