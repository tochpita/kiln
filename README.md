# ◆ Kiln

**A tiny statically typed language whose compiler writes raw WebAssembly bytes, in your browser, with no dependencies. Hover any byte of the output to see which character of your source produced it.**

### ▶ [Try it live](https://tochpita.github.io/kiln/) · [Run the test suite](https://tochpita.github.io/kiln/tests/)

![Hovering bytes of the compiled WebAssembly module highlights the source that produced them](docs/demo.gif)

```
fn fib(n: int) -> int {
  if n < 2 { return n; }
  return fib(n - 1) + fib(n - 2);
}

fn main() {
  let i = 0;
  while i <= 20 { print(fib(i)); i += 1; }
}
```

That program becomes a 197-byte `.wasm` module that the browser validates and runs. Kiln doesn't use LLVM, Binaryen, wabt or any `wat2wasm` step: it builds the type, import, function, memory, export and code sections itself, LEB128-encodes every integer, and keeps a record of what each byte means.

## What you can do in the playground

| Tab | What it shows |
|---|---|
| **Output** | Runs `main()` as WebAssembly inside a Web Worker. Infinite loops can't freeze the page, and you can stop them. |
| **WAT** | The text form of the exact module emitted. Move the caret in the editor and the instructions generated for that expression light up. Hover an instruction and its source lights up. |
| **Binary** | A hex dump coloured by section. Hover any byte to get its full meaning (e.g. `code section › body of 'fib' › i32.const 2 › immediate: signed LEB128 → 2`) and the source span that produced it. |
| **AST** | The typed AST. Every expression carries its type and every variable its resolved local slot. |
| **Tokens** | The lexer output, with line, column and byte offset for each token. |
| **Race ⚡** | Runs the program on the compiled wasm **and** on a tree-walking reference interpreter, compares their outputs byte for byte (a differential test), and reports the speedup (e.g. ~80× on the Collatz example). |

The editor recompiles on every keystroke. Errors from any phase are shown with exact spans, and the pipeline bar shows which phase failed.

## The language

- **Types:** `int` (i32, wraps on overflow), `float` (f64), `bool` (i32, but conditions *must* be bool; there's no truthiness).
- **No implicit conversions:** `x as float`, `f as int` (truncates, traps if out of range), `b as int`.
- **Statements:** `let` (with optional type annotation), assignment, `+= -= *= /= %=`, `if / else if / else`, `while`, `break`, `continue`, `return`.
- **Operators:** `as` · `* / %` · `+ -` · `< <= > >=` · `== !=` · `&&` · `||` (short-circuit), plus unary `-` and `!`.
- **Builtins:** `print(x)` (overloaded on int/float/bool and resolved at compile time), `putc(c)`, `sqrt(x)` (lowers to `f64.sqrt`), and `heap[i]`, which reads and writes linear memory as 16384 ints.
- **Static checks:** undefined names, arity, argument and operator types, assignment compatibility, `break`/`continue` outside loops, and a control-flow analysis that rejects non-void functions that can fall off the end.

## How it works

```
source ─lex→ tokens ─parse→ AST ─check→ typed AST ─codegen→ .wasm bytes (+ per-byte annotations, + WAT)
                                             └────interpret→ reference semantics (differential testing)
```

- **Lexer:** hand-written. It tracks line, column and offset for precise errors, and handles numeric separators, exponents and character literals.
- **Parser:** recursive descent for statements and Pratt parsing for expressions. `as` binds tighter than the binary operators, as in Rust.
- **Checker:** resolves every variable to a wasm local slot (shadowing allocates a new slot), resolves `print` overloads, and runs an all-paths-return analysis.
- **Codegen:** emits instructions straight to bytes:
  - `while c { … }` → `block / loop / br_if (i32.eqz c) / … / br 0 / end / end`
  - `break` / `continue` compute relative branch depths from a label stack, so they work under nested `if`s.
  - `&&` / `||` become typed `if (result i32)` blocks.
  - Integers are signed LEB128, sizes and indices unsigned LEB128, floats 8 little-endian IEEE-754 bytes.
  - Function types are deduplicated.
  - Every instruction remembers the AST node that emitted it, which drives the source ↔ byte linking.
- **Reference interpreter:** a plain AST walker with the *same* semantics as the generated code: i32 wrap-around via `Math.imul`/`|0`, trapping `div_s`/`rem_s` including `INT_MIN / -1`, trapping float→int conversion, and a bounds-checked heap. Comparing it against the wasm output is the main correctness check.

## Tests

`tests/` holds 57 cases. Each runs **three ways**: compiled to wasm, on the interpreter, and against the expected output, trap or compile error (including that every error carries a source span). The cases cover arithmetic edge cases, short-circuit evaluation, nested `break`, shadowing, recursion, traps and every compile error. Every bundled example also has to compile, validate and agree across both engines.

- In the browser: open [`tests/index.html`](https://tochpita.github.io/kiln/tests/)
- In Node: `node tests/node.js`

## Run locally

It's static files only. Open `index.html`, or serve the folder:

```sh
python -m http.server
```

## Layout

| File | |
|---|---|
| `kiln.js` | the whole compiler: lexer, parser, checker, wasm encoder, interpreter (~1000 lines) |
| `app.js` | playground UI |
| `examples.js` | Fibonacci, Mandelbrot, sieve, N-Queens, quicksort, Newton's method, Collatz, type errors |
| `tests/` | test cases and a runner shared by the browser and Node |

## Ideas for contributions

Arrays as first-class values, `for` loops, strings in a data segment, a register-allocation-free SSA pass, a constant folder you can toggle to compare output sizes, or exporting a source map.

## License

MIT
