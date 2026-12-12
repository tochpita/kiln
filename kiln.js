/*
 * Kiln — a tiny statically-typed language that compiles straight to WebAssembly bytes.
 *
 *   source ──lex──▶ tokens ──parse──▶ AST ──check──▶ typed AST ──codegen──▶ .wasm bytes
 *                                                        │
 *                                                        └──interpret──▶ reference semantics
 *
 * Zero dependencies. No binaryen, no wabt, no LLVM: every byte of the module is written here,
 * and every byte carries an annotation saying what it is and which source span produced it.
 * Runs in browsers, Web Workers and Node.
 */
function KilnFactory() {
  "use strict";

  const VERSION = "0.1.0";
  const HEAP_INTS = 16384; // one 64 KiB wasm page viewed as i32[]

  // ───────────────────────────────────────────────────────── errors

  class KilnError extends Error {
    constructor(msg, span, phase) {
      super(msg);
      this.span = span || null;
      this.phase = phase;
    }
  }
  class KilnTrap extends Error {}

  const spanOf = (t) => ({ line: t.line, col: t.col, pos: t.pos, end: t.end });
  const join = (a, b) => ({ line: a.line, col: a.col, pos: a.pos, end: b.end });

  // ───────────────────────────────────────────────────────── lexer

  const KEYWORDS = new Set([
    "fn", "let", "if", "else", "while", "return", "break", "continue",
    "true", "false", "int", "float", "bool", "as", "heap",
  ]);
  const PUNCT2 = new Set(["->", "==", "!=", "<=", ">=", "&&", "||", "+=", "-=", "*=", "/=", "%="]);
  const PUNCT1 = new Set("(){}[],;:+-*/%=<>!".split(""));
  const ESCAPES = { n: 10, t: 9, r: 13, "0": 0, "\\": 92, "'": 39 };

  function lex(src) {
    const toks = [];
    const n = src.length;
    let i = 0, line = 1, col = 1;
    const adv = () => {
      if (src[i] === "\n") { line++; col = 1; } else col++;
      i++;
    };
    const isDigit = (c) => c >= "0" && c <= "9";
    const isIdStart = (c) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
    const isId = (c) => isIdStart(c) || isDigit(c);

    while (i < n) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") { adv(); continue; }
      if (c === "/" && src[i + 1] === "/") { while (i < n && src[i] !== "\n") adv(); continue; }
      if (c === "/" && src[i + 1] === "*") {
        const s = { line, col, pos: i, end: i + 2 };
        adv(); adv();
        while (i < n && !(src[i] === "*" && src[i + 1] === "/")) adv();
        if (i >= n) throw new KilnError("unterminated block comment", s, "lex");
        adv(); adv();
        continue;
      }

      const start = i, sl = line, sc = col;
      const push = (t, v) => toks.push({ t, v, line: sl, col: sc, pos: start, end: i });

      if (isDigit(c)) {
        while (i < n && (isDigit(src[i]) || src[i] === "_")) adv();
        let isFloat = false;
        if (src[i] === "." && isDigit(src[i + 1] || "")) {
          isFloat = true;
          adv();
          while (i < n && (isDigit(src[i]) || src[i] === "_")) adv();
        }
        if ((src[i] === "e" || src[i] === "E") && /[0-9+\-]/.test(src[i + 1] || "")) {
          isFloat = true;
          adv();
          if (src[i] === "+" || src[i] === "-") adv();
          while (i < n && isDigit(src[i])) adv();
        }
        const text = src.slice(start, i).replace(/_/g, "");
        if (isFloat) push("float", parseFloat(text));
        else {
          const v = Number(text);
          if (v > 2147483648)
            throw new KilnError(`integer literal ${text} does not fit in 32 bits`, { line: sl, col: sc, pos: start, end: i }, "lex");
          push("int", v);
        }
        continue;
      }

      if (isIdStart(c)) {
        while (i < n && isId(src[i])) adv();
        const word = src.slice(start, i);
        if (KEYWORDS.has(word)) push(word, word);
        else push("ident", word);
        continue;
      }

      if (c === "'") {
        adv();
        let code;
        if (src[i] === "\\") {
          adv();
          code = ESCAPES[src[i]];
          if (code === undefined)
            throw new KilnError(`unknown escape '\\${src[i] || ""}'`, { line: sl, col: sc, pos: start, end: i + 1 }, "lex");
          adv();
        } else if (i < n && src[i] !== "'" && src[i] !== "\n") {
          code = src.charCodeAt(i);
          adv();
        }
        if (code === undefined || src[i] !== "'")
          throw new KilnError("malformed character literal", { line: sl, col: sc, pos: start, end: Math.min(i + 1, n) }, "lex");
        adv();
        push("int", code);
        continue;
      }

      const two = src.slice(i, i + 2);
      if (PUNCT2.has(two)) { adv(); adv(); push(two, two); continue; }
      if (PUNCT1.has(c)) { adv(); push(c, c); continue; }

      throw new KilnError(`unexpected character '${c}'`, { line: sl, col: sc, pos: start, end: start + 1 }, "lex");
    }
    toks.push({ t: "eof", v: null, line, col, pos: n, end: n });
    return toks;
  }

  // ───────────────────────────────────────────────────────── parser (recursive descent + Pratt)

  const BINARY_PREC = {
    "||": 1, "&&": 2,
    "==": 3, "!=": 3,
    "<": 4, "<=": 4, ">": 4, ">=": 4,
    "+": 5, "-": 5,
    "*": 6, "/": 6, "%": 6,
  };
  const COMPOUND = { "+=": "+", "-=": "-", "*=": "*", "/=": "/", "%=": "%" };

  function parse(toks) {
    let p = 0;
    const at = (t) => toks[p].t === t;
    const next = () => toks[p++];
    const prev = () => toks[p - 1];
    const describe = (tok) =>
      tok.t === "eof" ? "end of file"
        : tok.t === "ident" ? `identifier '${tok.v}'`
        : tok.t === "int" || tok.t === "float" ? `number ${tok.v}`
        : `'${tok.t}'`;
    const fail = (msg, tok) => { throw new KilnError(msg, spanOf(tok || toks[p]), "parse"); };
    const expect = (t, what) => {
      if (!at(t)) fail(`expected ${what || `'${t}'`} but found ${describe(toks[p])}`);
      return next();
    };

    function parseType() {
      const tok = next();
      if (tok.t === "int" || tok.t === "float" || tok.t === "bool") return tok.t;
      fail(`expected a type (int, float or bool) but found ${describe(tok)}`, tok);
    }

    function parseProgram() {
      const fns = [];
      while (!at("eof")) {
        if (!at("fn")) fail(`expected 'fn' at top level but found ${describe(toks[p])}`);
        fns.push(parseFn());
      }
      return { k: "Program", fns };
    }

    function parseFn() {
      const kw = next();
      const name = expect("ident", "a function name");
      expect("(");
      const params = [];
      while (!at(")")) {
        const pn = expect("ident", "a parameter name");
        expect(":");
        params.push({ name: pn.v, ty: parseType(), sp: spanOf(pn) });
        if (!at(")")) expect(",", "',' or ')'");
      }
      expect(")");
      let ret = "void";
      if (at("->")) { next(); ret = parseType(); }
      const body = parseBlock();
      return { k: "Fn", name: name.v, params, ret, body, sp: join(spanOf(kw), spanOf(name)) };
    }

    function parseBlock() {
      const open = expect("{", "'{'");
      const stmts = [];
      while (!at("}")) {
        if (at("eof")) fail("unclosed '{'", open);
        stmts.push(parseStmt());
      }
      const close = next();
      return { k: "Block", stmts, sp: join(spanOf(open), spanOf(close)) };
    }

    function parseIf() {
      const kw = next();
      const cond = parseExpr();
      const then = parseBlock();
      let els = null;
      if (at("else")) {
        next();
        if (at("if")) {
          const inner = parseIf();
          els = { k: "Block", stmts: [inner], sp: inner.sp };
        } else els = parseBlock();
      }
      return { k: "If", cond, then, els, sp: join(spanOf(kw), cond.sp) };
    }

    function parseStmt() {
      const tok = toks[p];
      switch (tok.t) {
        case "let": {
          next();
          const name = expect("ident", "a variable name");
          let ty = null;
          if (at(":")) { next(); ty = parseType(); }
          expect("=", "'='");
          const init = parseExpr();
          expect(";", "';'");
          return { k: "Let", name: name.v, ty, init, sp: join(spanOf(tok), prev()) };
        }
        case "if": return parseIf();
        case "while": {
          next();
          const cond = parseExpr();
          const body = parseBlock();
          return { k: "While", cond, body, sp: join(spanOf(tok), cond.sp) };
        }
        case "return": {
          next();
          const e = at(";") ? null : parseExpr();
          expect(";", "';'");
          return { k: "Return", e, sp: join(spanOf(tok), prev()) };
        }
        case "break":
        case "continue":
          next();
          expect(";", "';'");
          return { k: tok.t === "break" ? "Break" : "Continue", sp: join(spanOf(tok), prev()) };
        case "{":
          return parseBlock();
        default: {
          const e = parseExpr();
          if (at("=") || COMPOUND[toks[p].t]) {
            const op = next();
            if (e.k !== "Var" && e.k !== "Index") throw new KilnError("invalid assignment target", e.sp, "parse");
            let value = parseExpr();
            if (COMPOUND[op.t]) value = { k: "Bin", op: COMPOUND[op.t], l: e, r: value, sp: join(e.sp, value.sp) };
            expect(";", "';'");
            return { k: "Assign", target: e, value, sp: join(e.sp, prev()) };
          }
          expect(";", "';'");
          return { k: "ExprStmt", e, sp: join(e.sp, prev()) };
        }
      }
    }

    function parseExpr(minPrec = 1) {
      let left = parseUnary();
      for (;;) {
        const tok = toks[p];
        if (tok.t === "as") {
          next();
          const tyTok = toks[p];
          const to = parseType();
          left = { k: "Cast", e: left, to, sp: join(left.sp, spanOf(tyTok)) };
          continue;
        }
        const prec = BINARY_PREC[tok.t];
        if (!prec || prec < minPrec) return left;
        next();
        const right = parseExpr(prec + 1);
        left = { k: "Bin", op: tok.t, l: left, r: right, sp: join(left.sp, right.sp), opSp: spanOf(tok) };
      }
    }

    function parseUnary() {
      if (at("-") || at("!")) {
        const op = next();
        const e = parseUnary();
        return { k: "Un", op: op.t, e, sp: join(spanOf(op), e.sp) };
      }
      return parsePrimary();
    }

    function parsePrimary() {
      const tok = next();
      switch (tok.t) {
        case "int": return { k: "Num", v: tok.v, isFloat: false, sp: spanOf(tok) };
        case "float": return { k: "Num", v: tok.v, isFloat: true, sp: spanOf(tok) };
        case "true":
        case "false": return { k: "Bool", v: tok.t === "true", sp: spanOf(tok) };
        case "ident": {
          if (at("(")) {
            next();
            const args = [];
            while (!at(")")) {
              args.push(parseExpr());
              if (!at(")")) expect(",", "',' or ')'");
            }
            const close = next();
            return { k: "Call", name: tok.v, args, sp: join(spanOf(tok), spanOf(close)) };
          }
          return { k: "Var", name: tok.v, sp: spanOf(tok) };
        }
        case "heap": {
          expect("[", "'[' after heap");
          const idx = parseExpr();
          const close = expect("]", "']'");
          return { k: "Index", idx, sp: join(spanOf(tok), spanOf(close)) };
        }
        case "(": {
          const e = parseExpr();
          expect(")", "')'");
          return e;
        }
      }
      fail(`expected an expression but found ${describe(tok)}`, tok);
    }

    return parseProgram();
  }

  // ───────────────────────────────────────────────────────── type checker

  // Imported host functions occupy function indices 0..3; user functions follow.
  const IMPORTS = [
    { name: "print_i32", params: ["int"] },
    { name: "print_f64", params: ["float"] },
    { name: "print_bool", params: ["bool"] },
    { name: "putc", params: ["int"] },
  ];
  const PRINT_FOR = { int: 0, float: 1, bool: 2 };
  const BUILTIN_NAMES = new Set(["print", "putc", "sqrt"]);

  function check(prog) {
    const err = (msg, sp) => { throw new KilnError(msg, sp, "type"); };
    const fns = new Map();
    prog.fns.forEach((f, i) => {
      if (BUILTIN_NAMES.has(f.name)) err(`'${f.name}' is a builtin and cannot be redefined`, f.sp);
      if (fns.has(f.name)) err(`function '${f.name}' is defined twice`, f.sp);
      f.index = IMPORTS.length + i;
      fns.set(f.name, f);
    });
    const main = fns.get("main");
    if (!main) err("program has no 'main' function", { line: 1, col: 1, pos: 0, end: 0 });
    if (main.params.length) err("'main' must take no parameters", main.sp);

    for (const f of prog.fns) {
      const locals = [];
      const scopes = [new Map()];
      let loopDepth = 0;

      const declare = (name, ty) => {
        const idx = locals.length;
        locals.push({ name, ty });
        scopes[scopes.length - 1].set(name, { ty, idx });
        return idx;
      };
      const lookup = (name, sp) => {
        for (let i = scopes.length - 1; i >= 0; i--) {
          const v = scopes[i].get(name);
          if (v) return v;
        }
        err(fns.has(name) ? `'${name}' is a function; call it with ${name}(...)` : `undefined variable '${name}'`, sp);
      };

      f.params.forEach((pa) => { pa.idx = declare(pa.name, pa.ty); });

      const value = (e) => {
        const t = expr(e);
        if (t === "void") err("this expression has no value (it returns void)", e.sp);
        return t;
      };

      function expr(e) {
        switch (e.k) {
          case "Num": return (e.ty = e.isFloat ? "float" : "int");
          case "Bool": return (e.ty = "bool");
          case "Var": {
            const v = lookup(e.name, e.sp);
            e.idx = v.idx;
            return (e.ty = v.ty);
          }
          case "Index": {
            const t = value(e.idx);
            if (t !== "int") err(`heap index must be int, found ${t}`, e.idx.sp);
            return (e.ty = "int");
          }
          case "Un": {
            const t = value(e.e);
            if (e.op === "-") {
              if (t !== "int" && t !== "float") err(`unary '-' needs int or float, found ${t}`, e.sp);
              return (e.ty = t);
            }
            if (t !== "bool") err(`'!' needs bool, found ${t}`, e.sp);
            return (e.ty = "bool");
          }
          case "Bin": {
            const a = value(e.l), b = value(e.r), op = e.op;
            const mismatch = () =>
              err(`operator '${op}' cannot be applied to ${a} and ${b}` +
                ((a === "int" && b === "float") || (a === "float" && b === "int") ? " (hint: convert with 'as float' or 'as int')" : ""), e.opSp);
            if (op === "&&" || op === "||") {
              if (a !== "bool" || b !== "bool") mismatch();
              return (e.ty = "bool");
            }
            if (a !== b) mismatch();
            if (op === "==" || op === "!=") return (e.ty = "bool");
            if (a === "bool") mismatch();
            if (op === "%" && a !== "int") err("'%' is only defined for int", e.opSp);
            if (op === "<" || op === "<=" || op === ">" || op === ">=") return (e.ty = "bool");
            return (e.ty = a);
          }
          case "Cast": {
            const from = value(e.e), to = e.to;
            const ok = from === to || (from === "int" && to === "float") || (from === "float" && to === "int") || (from === "bool" && to === "int");
            if (!ok) err(`cannot cast ${from} to ${to}`, e.sp);
            e.from = from;
            return (e.ty = to);
          }
          case "Call": {
            const argTys = e.args.map(value);
            if (e.name === "print") {
              if (argTys.length !== 1) err("print takes exactly one argument", e.sp);
              e.callee = PRINT_FOR[argTys[0]];
              return (e.ty = "void");
            }
            if (e.name === "putc") {
              if (argTys.length !== 1 || argTys[0] !== "int") err("putc takes one int (a character code)", e.sp);
              e.callee = 3;
              return (e.ty = "void");
            }
            if (e.name === "sqrt") {
              if (argTys.length !== 1 || argTys[0] !== "float") err("sqrt takes one float", e.sp);
              e.intrinsic = "f64.sqrt";
              return (e.ty = "float");
            }
            const g = fns.get(e.name);
            if (!g) err(`undefined function '${e.name}'`, e.sp);
            if (g.params.length !== argTys.length)
              err(`'${g.name}' expects ${g.params.length} argument${g.params.length === 1 ? "" : "s"} but got ${argTys.length}`, e.sp);
            g.params.forEach((pa, i) => {
              if (pa.ty !== argTys[i]) err(`argument '${pa.name}' of '${g.name}' must be ${pa.ty}, found ${argTys[i]}`, e.args[i].sp);
            });
            e.callee = g.index;
            return (e.ty = g.ret);
          }
        }
        throw new Error("unknown expression " + e.k);
      }

      function block(b) {
        scopes.push(new Map());
        b.stmts.forEach(stmt);
        scopes.pop();
      }

      function stmt(s) {
        switch (s.k) {
          case "Let": {
            const t = value(s.init);
            if (s.ty && s.ty !== t) err(`cannot initialise '${s.name}: ${s.ty}' with a ${t}`, s.init.sp);
            s.idx = declare(s.name, t);
            return;
          }
          case "Assign": {
            const t = value(s.value);
            if (s.target.k === "Var") {
              const v = lookup(s.target.name, s.target.sp);
              if (v.ty !== t) err(`cannot assign a ${t} to '${s.target.name}' (${v.ty})`, s.value.sp);
              s.target.idx = v.idx;
              s.target.ty = v.ty;
            } else {
              const it = value(s.target.idx);
              if (it !== "int") err(`heap index must be int, found ${it}`, s.target.idx.sp);
              if (t !== "int") err(`heap stores int, found ${t}`, s.value.sp);
            }
            return;
          }
          case "If": {
            const t = value(s.cond);
            if (t !== "bool") err(`if condition must be bool, found ${t}`, s.cond.sp);
            block(s.then);
            if (s.els) block(s.els);
            return;
          }
          case "While": {
            const t = value(s.cond);
            if (t !== "bool") err(`while condition must be bool, found ${t}`, s.cond.sp);
            loopDepth++;
            block(s.body);
            loopDepth--;
            return;
          }
          case "Break":
          case "Continue":
            if (!loopDepth) err(`'${s.k.toLowerCase()}' outside of a loop`, s.sp);
            return;
          case "Return": {
            if (f.ret === "void") {
              if (s.e) err(`'${f.name}' returns nothing, but a value is returned here`, s.e.sp);
            } else {
              if (!s.e) err(`'${f.name}' must return a ${f.ret}`, s.sp);
              const t = value(s.e);
              if (t !== f.ret) err(`'${f.name}' returns ${f.ret}, found ${t}`, s.e.sp);
            }
            return;
          }
          case "Block": return block(s);
          case "ExprStmt": expr(s.e); return;
        }
        throw new Error("unknown statement " + s.k);
      }

      block(f.body);
      if (f.ret !== "void" && !alwaysReturns(f.body))
        err(`'${f.name}' can reach its end without returning a ${f.ret}`, f.sp);
      f.locals = locals;
    }
    return prog;
  }

  // Conservative "all paths return" analysis.
  function alwaysReturns(s) {
    switch (s.k) {
      case "Return": return true;
      case "Block": return s.stmts.some(alwaysReturns);
      case "If": return !!s.els && alwaysReturns(s.then) && alwaysReturns(s.els);
      case "While": return s.cond.k === "Bool" && s.cond.v && !containsBreak(s.body);
      default: return false;
    }
  }
  function containsBreak(s) {
    switch (s.k) {
      case "Break": return true;
      case "Block": return s.stmts.some(containsBreak);
      case "If": return containsBreak(s.then) || (!!s.els && containsBreak(s.els));
      default: return false; // nested loops own their breaks
    }
  }

  // ───────────────────────────────────────────────────────── wasm binary encoding

  const uleb = (n) => {
    const out = [];
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n !== 0) b |= 0x80;
      out.push(b);
    } while (n !== 0);
    return out;
  };
  const sleb = (n) => {
    n |= 0;
    const out = [];
    for (;;) {
      const b = n & 0x7f;
      n >>= 7;
      if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) { out.push(b); return out; }
      out.push(b | 0x80);
    }
  };
  const f64bytes = (v) => {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setFloat64(0, v, true);
    return Array.from(new Uint8Array(dv.buffer));
  };
  const utf8 = (s) => Array.from(new TextEncoder().encode(s));
  const hex = (bs) => bs.map((b) => b.toString(16).padStart(2, "0")).join(" ");

  const VALTYPE = { int: 0x7f, bool: 0x7f, float: 0x7c };
  const WATTYPE = { int: "i32", bool: "i32", float: "f64" };

  // A byte buffer that remembers what every range of bytes means.
  class Writer {
    constructor() { this.b = []; this.ann = []; }
    get len() { return this.b.length; }
    bytes(a) { for (const x of a) this.b.push(x); }
    mark(label, extra, fn) {
      const a = Object.assign({ start: this.len, end: 0, label }, extra);
      this.ann.push(a);
      fn();
      a.end = this.len;
      return a;
    }
    leaf(label, bytes, extra) { return this.mark(label, extra, () => this.bytes(bytes)); }
    str(s, what) {
      const e = utf8(s);
      this.leaf(`${what} length = ${e.length}`, uleb(e.length));
      this.leaf(`${what} "${s}" (UTF-8)`, e);
    }
    append(w) {
      const off = this.len;
      this.bytes(w.b);
      for (const a of w.ann) this.ann.push(Object.assign({}, a, { start: a.start + off, end: a.end + off }));
    }
  }

  const BIN_OPS = {
    int: { "+": ["i32.add", 0x6a], "-": ["i32.sub", 0x6b], "*": ["i32.mul", 0x6c], "/": ["i32.div_s", 0x6d], "%": ["i32.rem_s", 0x6f],
      "==": ["i32.eq", 0x46], "!=": ["i32.ne", 0x47], "<": ["i32.lt_s", 0x48], ">": ["i32.gt_s", 0x4a], "<=": ["i32.le_s", 0x4c], ">=": ["i32.ge_s", 0x4e] },
    bool: { "==": ["i32.eq", 0x46], "!=": ["i32.ne", 0x47] },
    float: { "+": ["f64.add", 0xa0], "-": ["f64.sub", 0xa1], "*": ["f64.mul", 0xa2], "/": ["f64.div", 0xa3],
      "==": ["f64.eq", 0x61], "!=": ["f64.ne", 0x62], "<": ["f64.lt", 0x63], ">": ["f64.gt", 0x64], "<=": ["f64.le", 0x65], ">=": ["f64.ge", 0x66] },
  };

  function codegen(prog) {
    // ---- function types, deduplicated
    const types = [], typeKey = new Map();
    const typeOf = (params, ret) => {
      const sig = { params: params.map((t) => WATTYPE[t]), results: ret === "void" ? [] : [WATTYPE[ret]] };
      const key = sig.params.join(",") + "->" + sig.results.join(",");
      if (!typeKey.has(key)) { typeKey.set(key, types.length); types.push(Object.assign(sig, { raw: { params, ret } })); }
      return typeKey.get(key);
    };
    const importTypes = IMPORTS.map((im) => typeOf(im.params, "void"));
    const fnTypes = prog.fns.map((f) => typeOf(f.params.map((p) => p.ty), f.ret));
    const funcName = (idx) => (idx < IMPORTS.length ? IMPORTS[idx].name : prog.fns[idx - IMPORTS.length].name);

    // ---- function bodies → instruction lists (each instruction remembers its source span)
    const bodies = prog.fns.map((f) => genFunction(f, funcName));

    // ---- module
    const w = new Writer();
    w.mark("module header", { cls: "hdr" }, () => {
      w.leaf('magic number "\\0asm"', [0x00, 0x61, 0x73, 0x6d]);
      w.leaf("binary format version 1", [0x01, 0x00, 0x00, 0x00]);
    });

    const section = (id, name, build) => {
      const c = new Writer();
      build(c);
      w.mark(`${name} section`, { cls: name }, () => {
        w.leaf(`section id ${id} = ${name}`, [id]);
        w.leaf(`section size = ${c.len} bytes (unsigned LEB128)`, uleb(c.len));
        w.append(c);
      });
    };
    const valtypes = (c, list, what) => {
      c.leaf(`${list.length} ${what}`, uleb(list.length));
      list.forEach((t) => c.leaf(`${what.replace(/s$/, "")}: ${t}`, [t === "i32" ? 0x7f : 0x7c]));
    };

    section(1, "type", (c) => {
      c.leaf(`${types.length} function types`, uleb(types.length));
      types.forEach((t, i) => {
        c.mark(`type ${i}: (func${t.params.length ? " (param " + t.params.join(" ") + ")" : ""}${t.results.length ? " (result " + t.results.join(" ") + ")" : ""})`, {}, () => {
          c.leaf("0x60 = func type", [0x60]);
          valtypes(c, t.params, "params");
          valtypes(c, t.results, "results");
        });
      });
    });

    section(2, "import", (c) => {
      c.leaf(`${IMPORTS.length} imports`, uleb(IMPORTS.length));
      IMPORTS.forEach((im, i) => {
        c.mark(`import func ${i}: env.${im.name}`, {}, () => {
          c.str("env", "module name");
          c.str(im.name, "field name");
          c.leaf("import kind 0x00 = function", [0x00]);
          c.leaf(`type index ${importTypes[i]}`, uleb(importTypes[i]));
        });
      });
    });

    section(3, "function", (c) => {
      c.leaf(`${prog.fns.length} function declarations`, uleb(prog.fns.length));
      prog.fns.forEach((f, i) => c.leaf(`func ${f.index} '${f.name}' has type ${fnTypes[i]}`, uleb(fnTypes[i]), { src: [f.sp.pos, f.sp.end] }));
    });

    section(5, "memory", (c) => {
      c.leaf("1 memory", [1]);
      c.leaf("limits flag 0x00 = min only", [0]);
      c.leaf("min = 1 page (64 KiB) → heap[0..16383]", [1]);
    });

    section(7, "export", (c) => {
      c.leaf(`${prog.fns.length + 1} exports`, uleb(prog.fns.length + 1));
      prog.fns.forEach((f) => {
        c.mark(`export "${f.name}" → func ${f.index}`, { src: [f.sp.pos, f.sp.end] }, () => {
          c.str(f.name, "export name");
          c.leaf("export kind 0x00 = function", [0]);
          c.leaf(`function index ${f.index}`, uleb(f.index));
        });
      });
      c.mark('export "memory" → memory 0', {}, () => {
        c.str("memory", "export name");
        c.leaf("export kind 0x02 = memory", [2]);
        c.leaf("memory index 0", [0]);
      });
    });

    let insCounter = 0;
    section(10, "code", (c) => {
      c.leaf(`${prog.fns.length} function bodies`, uleb(prog.fns.length));
      prog.fns.forEach((f, i) => {
        const body = new Writer();
        const extra = f.locals.slice(f.params.length);
        body.leaf(`${extra.length} local declaration groups`, uleb(extra.length));
        extra.forEach((l) => body.leaf(`local '${l.name}': 1 × ${WATTYPE[l.ty]}`, [1, VALTYPE[l.ty]]));
        for (const ins of bodies[i]) {
          ins.id = insCounter++;
          body.mark(ins.imm !== "" ? `${ins.name} ${ins.imm}` : ins.name, { src: ins.src, ins: ins.id }, () => {
            body.leaf(`opcode 0x${ins.bytes[0].toString(16).padStart(2, "0")} = ${ins.name}`, [ins.bytes[0]]);
            if (ins.bytes.length > 1) body.leaf(immediateLabel(ins), ins.bytes.slice(1));
          });
        }
        body.leaf("end of function body", [0x0b], { src: [f.sp.pos, f.sp.end] });
        c.mark(`body of '${f.name}'`, { src: [f.sp.pos, f.sp.end] }, () => {
          c.leaf(`body size = ${body.len} bytes`, uleb(body.len));
          c.append(body);
        });
      });
    });

    // ---- WAT text with a source span per line
    const wat = [];
    const line = (text, src, extra) => wat.push(Object.assign({ text, src: src || null }, extra));
    line("(module");
    types.forEach((t, i) =>
      line(`  (type $t${i} (func${t.params.length ? " (param " + t.params.join(" ") + ")" : ""}${t.results.length ? " (result " + t.results.join(" ") + ")" : ""}))`));
    IMPORTS.forEach((im) =>
      line(`  (import "env" "${im.name}" (func $${im.name} (param ${im.params.map((t) => WATTYPE[t]).join(" ")})))`));
    line('  (memory (export "memory") 1)');
    prog.fns.forEach((f, i) => {
      const names = localNames(f);
      const params = f.params.map((p) => ` (param ${names[p.idx]} ${WATTYPE[p.ty]})`).join("");
      const res = f.ret === "void" ? "" : ` (result ${WATTYPE[f.ret]})`;
      line(`  (func $${f.name} (export "${f.name}")${params}${res}`, [f.sp.pos, f.sp.end]);
      f.locals.slice(f.params.length).forEach((l, j) => line(`    (local ${names[f.params.length + j]} ${WATTYPE[l.ty]})`));
      let depth = 2;
      for (const ins of bodies[i]) {
        if (ins.name === "end" || ins.name === "else") depth--;
        line("  ".repeat(depth) + (ins.imm !== "" ? `${ins.name} ${ins.imm}` : ins.name), ins.src, { ins: ins.id });
        if (ins.name === "block" || ins.name === "loop" || ins.name === "if" || ins.name === "else") depth++;
      }
      line("  )", [f.sp.pos, f.sp.end]);
    });
    line(")");

    return { bytes: new Uint8Array(w.b), ann: w.ann, wat, types };
  }

  function immediateLabel(ins) {
    switch (ins.name) {
      case "i32.const": return `immediate: signed LEB128 → ${ins.imm}`;
      case "f64.const": return `immediate: IEEE-754 double, little-endian → ${ins.imm}`;
      case "local.get":
      case "local.set": return `immediate: local index (unsigned LEB128) → ${ins.imm}`;
      case "call": return `immediate: function index (unsigned LEB128) → ${ins.imm}`;
      case "br":
      case "br_if": return `immediate: relative label depth → ${ins.imm} (0 = innermost)`;
      case "block":
      case "loop":
      case "if": return ins.bytes[1] === 0x40 ? "block type 0x40 = empty (no result)" : "block type 0x7f = result i32";
      case "i32.load":
      case "i32.store": return "memarg: align = 2 (2² = 4 bytes), offset = 0";
      default: return "immediate";
    }
  }

  function localNames(f) {
    const seen = new Map();
    f.locals.forEach((l) => seen.set(l.name, (seen.get(l.name) || 0) + 1));
    return f.locals.map((l, i) => (seen.get(l.name) > 1 ? `$${l.name}.${i}` : `$${l.name}`));
  }

  function genFunction(f, funcName) {
    const out = [];
    const ctl = []; // structured-control label stack: "if" | "break" | "cont" | "and"
    const names = localNames(f);
    let src = [f.sp.pos, f.sp.end];
    const emit = (name, bytes, imm = "") => out.push({ name, bytes, imm, src });
    const at = (node, fn) => { const saved = src; src = [node.sp.pos, node.sp.end]; fn(); src = saved; };
    const depthOf = (kind) => {
      for (let i = ctl.length - 1; i >= 0; i--) if (ctl[i] === kind) return ctl.length - 1 - i;
      throw new Error("no enclosing " + kind);
    };

    function expr(e) {
      at(e, () => {
        switch (e.k) {
          case "Num":
            if (e.isFloat) emit("f64.const", [0x44, ...f64bytes(e.v)], String(e.v));
            else emit("i32.const", [0x41, ...sleb(e.v | 0)], String(e.v | 0));
            return;
          case "Bool": emit("i32.const", [0x41, e.v ? 1 : 0], e.v ? "1" : "0"); return;
          case "Var": emit("local.get", [0x20, ...uleb(e.idx)], names[e.idx]); return;
          case "Index":
            expr(e.idx);
            emit("i32.const", [0x41, 2], "2");
            emit("i32.shl", [0x74]);
            emit("i32.load", [0x28, 2, 0], "align=4");
            return;
          case "Un":
            if (e.op === "!") { expr(e.e); emit("i32.eqz", [0x45]); }
            else if (e.ty === "float") { expr(e.e); emit("f64.neg", [0x9a]); }
            else { emit("i32.const", [0x41, 0], "0"); expr(e.e); emit("i32.sub", [0x6b]); }
            return;
          case "Bin": {
            if (e.op === "&&" || e.op === "||") {
              expr(e.l);
              emit("if", [0x04, 0x7f], "(result i32)");
              ctl.push("if");
              if (e.op === "&&") { expr(e.r); emit("else", [0x05]); emit("i32.const", [0x41, 0], "0"); }
              else { emit("i32.const", [0x41, 1], "1"); emit("else", [0x05]); expr(e.r); }
              emit("end", [0x0b]);
              ctl.pop();
              return;
            }
            expr(e.l);
            expr(e.r);
            const [name, op] = BIN_OPS[e.l.ty][e.op];
            emit(name, [op]);
            return;
          }
          case "Cast":
            expr(e.e);
            if (e.from === "int" && e.to === "float") emit("f64.convert_i32_s", [0xb7]);
            else if (e.from === "float" && e.to === "int") emit("i32.trunc_f64_s", [0xaa]);
            return;
          case "Call":
            e.args.forEach(expr);
            if (e.intrinsic) emit(e.intrinsic, [0x9f]);
            else emit("call", [0x10, ...uleb(e.callee)], "$" + funcName(e.callee));
            return;
        }
      });
    }

    function stmt(s) {
      at(s, () => {
        switch (s.k) {
          case "Let":
            expr(s.init);
            emit("local.set", [0x21, ...uleb(s.idx)], names[s.idx]);
            return;
          case "Assign":
            if (s.target.k === "Var") {
              expr(s.value);
              emit("local.set", [0x21, ...uleb(s.target.idx)], names[s.target.idx]);
            } else {
              expr(s.target.idx);
              emit("i32.const", [0x41, 2], "2");
              emit("i32.shl", [0x74]);
              expr(s.value);
              emit("i32.store", [0x36, 2, 0], "align=4");
            }
            return;
          case "ExprStmt":
            expr(s.e);
            if (s.e.ty !== "void") emit("drop", [0x1a]);
            return;
          case "If":
            expr(s.cond);
            emit("if", [0x04, 0x40]);
            ctl.push("if");
            s.then.stmts.forEach(stmt);
            if (s.els) { emit("else", [0x05]); s.els.stmts.forEach(stmt); }
            emit("end", [0x0b]);
            ctl.pop();
            return;
          case "While":
            emit("block", [0x02, 0x40]);
            ctl.push("break");
            emit("loop", [0x03, 0x40]);
            ctl.push("cont");
            expr(s.cond);
            emit("i32.eqz", [0x45]);
            emit("br_if", [0x0d, ...uleb(depthOf("break"))], String(depthOf("break")));
            s.body.stmts.forEach(stmt);
            emit("br", [0x0c, ...uleb(depthOf("cont"))], String(depthOf("cont")));
            emit("end", [0x0b]);
            ctl.pop();
            emit("end", [0x0b]);
            ctl.pop();
            return;
          case "Break": { const d = depthOf("break"); emit("br", [0x0c, ...uleb(d)], String(d)); return; }
          case "Continue": { const d = depthOf("cont"); emit("br", [0x0c, ...uleb(d)], String(d)); return; }
          case "Return":
            if (s.e) expr(s.e);
            emit("return", [0x0f]);
            return;
          case "Block": s.stmts.forEach(stmt); return;
        }
      });
    }

    f.body.stmts.forEach(stmt);
    // The checker proved every path returns; this makes the validator agree.
    if (f.ret !== "void") emit("unreachable", [0x00]);
    return out;
  }

  // ───────────────────────────────────────────────────────── driver

  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  function compile(src) {
    const t = {};
    let t0 = now();
    const tokens = lex(src);
    t.lex = now() - t0; t0 = now();
    const ast = parse(tokens);
    t.parse = now() - t0; t0 = now();
    check(ast);
    t.check = now() - t0; t0 = now();
    const mod = codegen(ast);
    t.codegen = now() - t0;
    return { tokens, ast, bytes: mod.bytes, ann: mod.ann, wat: mod.wat, types: mod.types, times: t };
  }

  function fmtFloat(x) {
    if (Number.isInteger(x) && Math.abs(x) < 1e21) return x.toFixed(1);
    return String(x);
  }

  function hostImports(out) {
    return {
      env: {
        print_i32: (x) => out(x + "\n"),
        print_f64: (x) => out(fmtFloat(x) + "\n"),
        print_bool: (x) => out((x ? "true" : "false") + "\n"),
        putc: (c) => out(String.fromCharCode(c)),
      },
    };
  }

  function runWasm(bytes, out) {
    let t0 = now();
    const module = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(module, hostImports(out));
    const setupMs = now() - t0;
    t0 = now();
    const result = instance.exports.main();
    return { ms: now() - t0, setupMs, result };
  }

  // ───────────────────────────────────────────────────────── reference interpreter
  // A plain tree-walking interpreter with exactly the same semantics as the generated
  // wasm (i32 wrap-around, trapping division, trapping float→int, bounds-checked heap).
  // Used for differential testing and for the "wasm vs interpreter" race.

  function interpret(prog, out) {
    const heap = new Int32Array(HEAP_INTS);
    const fns = prog.fns;
    const BRK = { brk: 1 }, CNT = { cnt: 1 };
    const trap = (m) => { throw new KilnTrap(m); };
    const base = IMPORTS.length;

    function call(f, args) {
      const L = new Array(f.locals.length).fill(0);
      for (let i = 0; i < args.length; i++) L[i] = args[i];
      const r = block(f.body.stmts, L);
      if (r && r.ret) return r.v;
      if (f.ret !== "void") trap("unreachable");
      return undefined;
    }

    function ev(e, L) {
      switch (e.k) {
        case "Num": return e.isFloat ? e.v : e.v | 0;
        case "Bool": return e.v ? 1 : 0;
        case "Var": return L[e.idx];
        case "Index": {
          const i = ev(e.idx, L);
          if (i < 0 || i >= HEAP_INTS) trap("out of bounds memory access");
          return heap[i];
        }
        case "Un": {
          const v = ev(e.e, L);
          if (e.op === "!") return v ? 0 : 1;
          return e.ty === "float" ? -v : (-v) | 0;
        }
        case "Bin": {
          if (e.op === "&&") return ev(e.l, L) ? ev(e.r, L) : 0;
          if (e.op === "||") return ev(e.l, L) ? 1 : ev(e.r, L);
          const a = ev(e.l, L), b = ev(e.r, L);
          switch (e.op) {
            case "==": return a === b ? 1 : 0;
            case "!=": return a !== b ? 1 : 0;
            case "<": return a < b ? 1 : 0;
            case "<=": return a <= b ? 1 : 0;
            case ">": return a > b ? 1 : 0;
            case ">=": return a >= b ? 1 : 0;
          }
          if (e.ty === "float") {
            switch (e.op) {
              case "+": return a + b;
              case "-": return a - b;
              case "*": return a * b;
              case "/": return a / b;
            }
          }
          switch (e.op) {
            case "+": return (a + b) | 0;
            case "-": return (a - b) | 0;
            case "*": return Math.imul(a, b);
            case "/":
              if (b === 0) trap("integer divide by zero");
              if (a === -2147483648 && b === -1) trap("integer overflow");
              return Math.trunc(a / b) | 0;
            case "%":
              if (b === 0) trap("integer divide by zero");
              return (a % b) | 0;
          }
          throw new Error("bad op " + e.op);
        }
        case "Cast": {
          const v = ev(e.e, L);
          if (e.from === "float" && e.to === "int") {
            if (!(v > -2147483649 && v < 2147483648)) trap("float unrepresentable in integer range");
            return Math.trunc(v) | 0;
          }
          return v;
        }
        case "Call": {
          const args = e.args.map((a) => ev(a, L));
          if (e.intrinsic) return Math.sqrt(args[0]);
          switch (e.callee) {
            case 0: out(args[0] + "\n"); return;
            case 1: out(fmtFloat(args[0]) + "\n"); return;
            case 2: out((args[0] ? "true" : "false") + "\n"); return;
            case 3: out(String.fromCharCode(args[0])); return;
          }
          return call(fns[e.callee - base], args);
        }
      }
      throw new Error("unknown expression " + e.k);
    }

    function exec(s, L) {
      switch (s.k) {
        case "Let": L[s.idx] = ev(s.init, L); return;
        case "Assign":
          if (s.target.k === "Var") L[s.target.idx] = ev(s.value, L);
          else {
            const i = ev(s.target.idx, L);
            const v = ev(s.value, L);
            if (i < 0 || i >= HEAP_INTS) trap("out of bounds memory access");
            heap[i] = v;
          }
          return;
        case "ExprStmt": ev(s.e, L); return;
        case "If":
          if (ev(s.cond, L)) return block(s.then.stmts, L);
          if (s.els) return block(s.els.stmts, L);
          return;
        case "While":
          while (ev(s.cond, L)) {
            const r = block(s.body.stmts, L);
            if (r === BRK) break;
            if (r === CNT) continue;
            if (r) return r;
          }
          return;
        case "Break": return BRK;
        case "Continue": return CNT;
        case "Return": return { ret: true, v: s.e ? ev(s.e, L) : undefined };
        case "Block": return block(s.stmts, L);
      }
      throw new Error("unknown statement " + s.k);
    }

    function block(stmts, L) {
      for (let i = 0; i < stmts.length; i++) {
        const r = exec(stmts[i], L);
        if (r) return r;
      }
    }

    const t0 = now();
    const main = fns.find((f) => f.name === "main");
    const result = call(main, []);
    return { ms: now() - t0, result };
  }

  return {
    VERSION, HEAP_INTS, KilnError, KilnTrap,
    lex, parse, check, codegen, compile, interpret, runWasm, fmtFloat, hex,
  };
}

if (typeof module !== "undefined" && module.exports) module.exports = KilnFactory();
else if (typeof self !== "undefined") self.Kiln = KilnFactory();
