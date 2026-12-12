// Example programs shown in the playground dropdown.
const KILN_EXAMPLES = [
  {
    name: "Fibonacci (recursion)",
    src: `// Kiln compiles this to raw WebAssembly bytes, right here in your browser.
// Hover any byte in the Binary tab to see which character produced it.

fn fib(n: int) -> int {
  if n < 2 { return n; }
  return fib(n - 1) + fib(n - 2);
}

fn main() {
  let i = 0;
  while i <= 20 {
    print(fib(i));
    i += 1;
  }
}
`,
  },
  {
    name: "Mandelbrot (floats + putc)",
    src: `// ASCII Mandelbrot set: f64 arithmetic, nested loops, early return.

fn escape(cr: float, ci: float) -> int {
  let zr = 0.0;
  let zi = 0.0;
  let i = 0;
  while i < 300 {
    let zr2 = zr * zr;
    let zi2 = zi * zi;
    if zr2 + zi2 > 4.0 { return i; }
    zi = 2.0 * zr * zi + ci;
    zr = zr2 - zi2 + cr;
    i += 1;
  }
  return i;
}

fn main() {
  let y = 0;
  while y < 30 {
    let x = 0;
    while x < 78 {
      let n = escape(x as float / 28.0 - 2.15, y as float / 12.5 - 1.2);
      if n >= 300 { putc('#'); }
      else if n > 30 { putc('%'); }
      else if n > 12 { putc('+'); }
      else if n > 6 { putc('.'); }
      else { putc(' '); }
      x += 1;
    }
    putc('\\n');
    y += 1;
  }
}
`,
  },
  {
    name: "Sieve of Eratosthenes (heap)",
    src: `// heap[] is the module's linear memory viewed as an int array (16384 slots).

fn main() {
  let n = 16000;
  let i = 2;
  while i * i <= n {
    if heap[i] == 0 {
      let j = i * i;
      while j <= n {
        heap[j] = 1;
        j += i;
      }
    }
    i += 1;
  }

  let count = 0;
  i = 2;
  while i <= n {
    if heap[i] == 0 { count += 1; }
    i += 1;
  }
  print(count); // 1862 primes below 16000
}
`,
  },
  {
    name: "N-Queens (backtracking)",
    src: `// Counts solutions to the N-Queens puzzle with a bitmask-free backtracker.
// heap[r] = column of the queen in row r.

fn safe(row: int, col: int) -> bool {
  let r = 0;
  while r < row {
    let c = heap[r];
    if c == col { return false; }
    if c - col == r - row || c - col == row - r { return false; }
    r += 1;
  }
  return true;
}

fn solve(row: int, n: int) -> int {
  if row == n { return 1; }
  let count = 0;
  let col = 0;
  while col < n {
    if safe(row, col) {
      heap[row] = col;
      count += solve(row + 1, n);
    }
    col += 1;
  }
  return count;
}

fn main() {
  let n = 4;
  while n <= 9 {
    print(solve(0, n)); // 2 10 4 40 92 352
    n += 1;
  }
}
`,
  },
  {
    name: "Quicksort (heap + LCG)",
    src: `// Fill the heap with pseudo-random numbers, quicksort in place, verify.

fn swap(i: int, j: int) {
  let t = heap[i];
  heap[i] = heap[j];
  heap[j] = t;
}

fn partition(lo: int, hi: int) -> int {
  let pivot = heap[(lo + hi) / 2];
  let i = lo - 1;
  let j = hi + 1;
  while true {
    i += 1;
    while heap[i] < pivot { i += 1; }
    j -= 1;
    while heap[j] > pivot { j -= 1; }
    if i >= j { return j; }
    swap(i, j);
  }
}

fn quicksort(lo: int, hi: int) {
  if lo < hi {
    let p = partition(lo, hi);
    quicksort(lo, p);
    quicksort(p + 1, hi);
  }
}

fn main() {
  let n = 10000;
  let seed = 12345;
  let i = 0;
  while i < n {
    seed = seed * 1103515245 + 12345;   // wraps mod 2^32, like C
    heap[i] = (seed / 65536) % 32768;
    if heap[i] < 0 { heap[i] = -heap[i]; }
    i += 1;
  }
  quicksort(0, n - 1);

  let ok = true;
  i = 1;
  while i < n {
    if heap[i - 1] > heap[i] { ok = false; break; }
    i += 1;
  }
  print(ok);
  print(heap[0]);
  print(heap[n - 1]);
}
`,
  },
  {
    name: "Newton's method (floats)",
    src: `// Square roots by Newton iteration, checked against the f64.sqrt instruction.

fn newton(x: float) -> float {
  let g = x / 2.0;
  let i = 0;
  while i < 30 {
    g = (g + x / g) / 2.0;
    i += 1;
  }
  return g;
}

fn main() {
  let k = 1;
  while k <= 10 {
    let x = k as float;
    print(newton(x));
    print(newton(x) - sqrt(x) < 1e-12 && sqrt(x) - newton(x) < 1e-12);
    k += 1;
  }
}
`,
  },
  {
    name: "Collatz (benchmark)",
    src: `// Longest Collatz chain below 100000 — a good workload for the wasm-vs-interpreter race.
// (Below 100000 every trajectory stays under 2^31, so i32 never overflows.)

fn steps(start: int) -> int {
  let n = start;
  let s = 0;
  while n != 1 {
    if n % 2 == 0 { n = n / 2; } else { n = 3 * n + 1; }
    s += 1;
  }
  return s;
}

fn main() {
  let best = 0;
  let arg = 0;
  let i = 1;
  while i < 100000 {
    let s = steps(i);
    if s > best { best = s; arg = i; }
    i += 1;
  }
  print(arg);
  print(best);
}
`,
  },
  {
    name: "Type errors (try fixing!)",
    src: `// Kiln is statically typed. The checker reports the first error with its exact span.
// Fix this one, and the next error will show up.

fn average(a: int, b: int) -> float {
  return (a + b) / 2.0;
}

fn main() {
  let x: int = average(3, 4);
  if x { print(x); }
}
`,
  },
];

if (typeof module !== "undefined" && module.exports) module.exports = KILN_EXAMPLES;
