/* Kiln playground UI. The compiler itself lives in kiln.js. */
(() => {
  "use strict";
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  const srcEl = $("#src"), hlEl = $("#hl"), gutterEl = $("#gutter");
  const state = {
    compiled: null, // last successful compile of the current source
    error: null, // KilnError for the current source
    hot: null, // [pos, end] source range to highlight (hover)
    cur: null, // [pos, end] source range under the caret
    tab: "output",
    running: false,
  };

  // ───────────────────────────────────────── worker (runs user code off the UI thread)

  function workerMain(Kiln) {
    let buf = "", last = Date.now(), cap = null;
    const flush = () => { if (buf) postMessage({ type: "out", text: buf }); buf = ""; last = Date.now(); };
    const out = (s) => {
      if (cap) { cap.push(s); return; }
      buf += s;
      if (buf.length > 16384 || Date.now() - last > 50) flush();
    };
    const info = (e) => ({ msg: String((e && e.message) || e), trap: !(e instanceof Kiln.KilnError), span: (e && e.span) || null });
    self.onmessage = ({ data }) => {
      let c;
      try { c = Kiln.compile(data.src); } catch (e) { postMessage(Object.assign({ type: "error" }, info(e))); return; }
      if (data.cmd === "race") {
        const one = (fn) => {
          cap = [];
          let r;
          try { r = fn(); r.trapped = null; } catch (e) { r = { ms: NaN, trapped: info(e).msg }; }
          const text = cap.join("");
          cap = null;
          return Object.assign(r, { text });
        };
        const w = one(() => Kiln.runWasm(c.bytes, out));
        postMessage({ type: "race-progress", ms: w.ms });
        const i = one(() => Kiln.interpret(c.ast, out));
        postMessage({
          type: "race",
          wasm: { ms: w.ms, setupMs: w.setupMs, trapped: w.trapped, len: w.text.length },
          interp: { ms: i.ms, trapped: i.trapped, len: i.text.length },
          match: w.text === i.text && !!w.trapped === !!i.trapped,
        });
        return;
      }
      try {
        const r = data.cmd === "interp" ? Kiln.interpret(c.ast, out) : Kiln.runWasm(c.bytes, out);
        flush();
        postMessage({ type: "done", mode: data.cmd, ms: r.ms, setupMs: r.setupMs, result: r.result });
      } catch (e) {
        flush();
        postMessage(Object.assign({ type: "error" }, info(e)));
      }
    };
  }

  const workerURL = URL.createObjectURL(
    new Blob([`(${workerMain})((${KilnFactory})());`], { type: "text/javascript" })
  );
  let worker = null;
  const spawn = () => { worker = new Worker(workerURL); worker.onmessage = onWorker; };
  spawn();

  const outEl = $("#out"), runinfo = $("#runinfo");
  let outLen = 0;
  const OUT_CAP = 400000;

  function appendOut(text) {
    if (outLen > OUT_CAP) return;
    outLen += text.length;
    outEl.appendChild(document.createTextNode(text));
    if (outLen > OUT_CAP) outEl.insertAdjacentHTML("beforeend", '<span class="trap">\n… output truncated</span>');
    outEl.scrollTop = outEl.scrollHeight;
  }

  function setRunning(on) {
    state.running = on;
    $("#stop").disabled = !on;
    $("#run").disabled = on;
    $("#interp").disabled = on;
    $("#race").disabled = on;
  }

  function start(cmd) {
    if (state.running) return;
    if (state.error) { flashStatus(); return; }
    setRunning(true);
    if (cmd !== "race") {
      showTab("output");
      outEl.textContent = "";
      outLen = 0;
      runinfo.innerHTML = `<span class="dim">running main() ${cmd === "interp" ? "on the interpreter" : "as WebAssembly"}…</span>`;
    } else {
      $("#raceout").innerHTML = '<p class="dim">Running WebAssembly…</p>';
    }
    state.mode = cmd;
    worker.postMessage({ cmd, src: srcEl.value });
  }

  function onWorker({ data: m }) {
    if (m.type === "out") return appendOut(m.text);
    if (m.type === "done") {
      setRunning(false);
      const how = m.mode === "interp" ? "tree-walking interpreter" : "WebAssembly";
      const setup = m.setupMs != null ? ` <span class="dim">(+${m.setupMs.toFixed(2)} ms instantiate)</span>` : "";
      const ret = m.result !== undefined ? ` → returned <b>${esc(m.result)}</b>` : "";
      runinfo.innerHTML = `<span class="ok">✓</span> main() on ${how} in <b>${m.ms.toFixed(2)} ms</b>${setup}${ret}`;
      return;
    }
    if (m.type === "error") {
      setRunning(false);
      if (state.mode === "race") { $("#raceout").innerHTML = `<p class="errbox">${esc(m.msg)}</p>`; return; }
      appendOut("");
      outEl.insertAdjacentHTML("beforeend", `<span class="trap">${outLen ? "\n" : ""}trap: ${esc(m.msg)}</span>`);
      runinfo.innerHTML = `<span class="bad">✖ ${m.trap ? "runtime trap" : "compile error"}</span>`;
      return;
    }
    if (m.type === "race-progress") {
      $("#raceout").innerHTML = `<p class="dim">WebAssembly finished in ${m.ms.toFixed(1)} ms. Now the interpreter…</p>`;
      return;
    }
    if (m.type === "race") { setRunning(false); renderRace(m); }
  }

  $("#run").onclick = () => start("wasm");
  $("#interp").onclick = () => start("interp");
  $("#race").onclick = () => start("race");
  $("#stop").onclick = () => {
    worker.terminate();
    spawn();
    setRunning(false);
    runinfo.innerHTML = '<span class="bad">■ stopped</span>';
    if (state.mode === "race") $("#raceout").innerHTML = '<p class="dim">stopped</p>';
  };

  function renderRace(m) {
    const w = m.wasm.ms, i = m.interp.ms;
    const max = Math.max(w || 0, i || 0, 0.001);
    const bar = (label, ms, cls, note) => `
      <div class="racebar"><div class="lbl"><span>${label}</span><span>${isNaN(ms) ? "trapped" : ms.toFixed(2) + " ms"} ${note || ""}</span></div>
      <div class="track"><div class="fill ${cls}" style="width:0%" data-w="${isNaN(ms) ? 100 : Math.max(0.6, (ms / max) * 100)}"></div></div></div>`;
    const speed = !isNaN(w) && !isNaN(i) && w > 0 ? `${(i / w).toFixed(1)}× faster` : "";
    $("#raceout").innerHTML =
      bar("WebAssembly (compiled by Kiln)", w, "w", m.wasm.setupMs != null ? `<span class="dim">+${m.wasm.setupMs.toFixed(2)} ms instantiate</span>` : "") +
      bar("Tree-walking interpreter", i, "i") +
      `<div class="verdict">${speed ? `<b>${speed}</b> · ` : ""}${m.match
        ? `<span class="ok">✓ outputs identical</span> <span class="dim">(${m.wasm.len} chars${m.wasm.trapped ? ", both trapped" : ""})</span>`
        : `<span class="bad">✖ outputs differ — that's a compiler bug, please report it!</span>`}</div>`;
    requestAnimationFrame(() => document.querySelectorAll("#raceout .fill").forEach((el) => (el.style.width = el.dataset.w + "%")));
  }

  // ───────────────────────────────────────── compile on every keystroke

  let timer = 0;
  function scheduleCompile() { clearTimeout(timer); timer = setTimeout(recompile, 90); }

  function recompile() {
    const src = srcEl.value;
    try {
      const t0 = performance.now();
      const c = Kiln.compile(src);
      c.totalMs = performance.now() - t0;
      c.valid = WebAssembly.validate(c.bytes);
      c.src = src;
      state.compiled = c;
      state.error = null;
    } catch (e) {
      state.compiled = null;
      state.error = e instanceof Kiln.KilnError ? e : Object.assign(new Error("internal compiler error: " + e.message), { phase: "internal", span: null });
      if (!(e instanceof Kiln.KilnError)) console.error(e);
    }
    state.cur = null;
    try { localStorage.setItem("kiln.src", src); } catch (_) {}
    renderHighlight();
    renderGutter();
    renderStatus();
    renderPipeline();
    renderTab();
    updateCursor();
  }

  // ───────────────────────────────────────── editor

  const HL_RE = /(\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$))|('(?:\\.|[^'\\\n])')|(\b\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?\b)|\b(fn|let|if|else|while|return|break|continue|as)\b|\b(int|float|bool)\b|\b(true|false|heap)\b|\b(print|putc|sqrt)\b(?=\s*\()|\b([A-Za-z_]\w*)(?=\s*\()/g;
  const HL_CLS = [null, "c-com", "c-chr", "c-num", "c-kw", "c-ty", "c-lit", "c-bi", "c-fn"];

  function renderHighlight() {
    const src = srcEl.value, n = src.length;
    const cls = new Array(n).fill("");
    HL_RE.lastIndex = 0;
    let m;
    while ((m = HL_RE.exec(src))) {
      let g = 1;
      while (m[g] === undefined) g++;
      for (let i = m.index; i < m.index + m[0].length; i++) cls[i] = HL_CLS[g];
      if (!m[0].length) HL_RE.lastIndex++;
    }
    const mark = (range, c) => {
      if (!range) return;
      const a = Math.max(0, range[0]), b = Math.min(n, Math.max(range[1], range[0] + 1));
      for (let i = a; i < b; i++) cls[i] += " " + c;
    };
    if (state.error && state.error.span) mark([state.error.span.pos, state.error.span.end], "x-err");
    mark(state.cur, "x-cur");
    mark(state.hot, "x-hot");
    let html = "", i = 0;
    while (i < n) {
      let j = i;
      while (j < n && cls[j] === cls[i] && src[j] !== "\n") j++;
      if (j === i) j++; // newline
      const text = esc(src.slice(i, j));
      html += cls[i] ? `<span class="${cls[i].trim()}">${text}</span>` : text;
      i = j;
    }
    hlEl.innerHTML = html + "\n\n";
    syncScroll();
  }

  let gutterCount = -1, gutterErr = -1;
  function renderGutter() {
    const count = srcEl.value.split("\n").length;
    const errLine = state.error && state.error.span ? state.error.span.line : -1;
    if (count === gutterCount && errLine === gutterErr) return;
    gutterCount = count;
    gutterErr = errLine;
    let html = "";
    for (let i = 1; i <= count; i++) html += `<div${i === errLine ? ' class="errline"' : ""}>${i}</div>`;
    gutterEl.innerHTML = html + "<div></div><div></div>";
    syncScroll();
  }

  function syncScroll() {
    hlEl.scrollTop = srcEl.scrollTop;
    hlEl.scrollLeft = srcEl.scrollLeft;
    gutterEl.scrollTop = srcEl.scrollTop;
  }
  srcEl.addEventListener("scroll", syncScroll);
  srcEl.addEventListener("input", () => { renderHighlight(); renderGutter(); scheduleCompile(); });

  function insert(text) {
    if (!document.execCommand("insertText", false, text)) srcEl.setRangeText(text, srcEl.selectionStart, srcEl.selectionEnd, "end");
  }
  srcEl.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); start("wasm"); return; }
    if (e.key === "Tab" && !e.shiftKey) { e.preventDefault(); insert("  "); return; }
    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      const before = srcEl.value.slice(0, srcEl.selectionStart);
      const lineStart = before.lastIndexOf("\n") + 1;
      const indent = before.slice(lineStart).match(/^\s*/)[0];
      insert("\n" + indent + (/\{\s*$/.test(before) ? "  " : ""));
      return;
    }
    if (e.key === "}") {
      const pos = srcEl.selectionStart;
      const before = srcEl.value.slice(0, pos);
      const lineStart = before.lastIndexOf("\n") + 1;
      if (/^ {2,}$/.test(before.slice(lineStart))) {
        e.preventDefault();
        srcEl.setSelectionRange(pos - 2, pos);
        insert("}");
      }
    }
  });

  // ───────────────────────────────────────── caret ↔ generated code

  function innermostAt(pos) {
    const c = state.compiled;
    if (!c) return null;
    let best = null;
    for (const l of c.wat) {
      if (l.ins == null || !l.src) continue;
      const [a, b] = l.src;
      if (a <= pos && pos <= b && (!best || b - a < best[1] - best[0])) best = l.src;
    }
    return best;
  }

  function updateCursor() {
    const pos = srcEl.selectionStart;
    const next = state.compiled ? innermostAt(pos) : null;
    const same = next && state.cur && next[0] === state.cur[0] && next[1] === state.cur[1];
    if (same || (!next && !state.cur)) return;
    state.cur = next;
    renderHighlight();
    markCursorTargets(true);
  }
  ["keyup", "click", "select", "focus"].forEach((ev) => srcEl.addEventListener(ev, updateCursor));

  const sameSpan = (a, b) => a && b && a[0] === b[0] && a[1] === b[1];

  function markCursorTargets(scroll) {
    const c = state.compiled;
    if (!c) return;
    if (state.tab === "wat") {
      let first = null;
      document.querySelectorAll("#panel-wat .wl").forEach((el) => {
        const on = sameSpan(c.wat[+el.dataset.i].src, state.cur) && c.wat[+el.dataset.i].ins != null;
        el.classList.toggle("cur", on);
        if (on && !first) first = el;
      });
      if (first && scroll) first.scrollIntoView({ block: "nearest" });
    }
    if (state.tab === "binary" && byteEls) {
      byteEls.forEach((el) => el.classList.remove("cur"));
      if (!state.cur) return;
      let first = null;
      for (const a of c.ann) {
        if (a.ins == null || !sameSpan(a.src, state.cur)) continue;
        for (let b = a.start; b < a.end; b++) { byteEls[b].classList.add("cur"); if (!first) first = byteEls[b]; }
      }
      if (first && scroll) first.scrollIntoView({ block: "nearest" });
    }
  }

  function setHot(range) {
    if (sameSpan(range, state.hot) || (!range && !state.hot)) return;
    state.hot = range;
    renderHighlight();
    if (range) revealSource(range[0]);
  }

  function revealSource(pos) {
    const line = srcEl.value.slice(0, pos).split("\n").length - 1;
    const lh = parseFloat(getComputedStyle(srcEl).lineHeight) || 20;
    const top = line * lh, view = srcEl.clientHeight;
    if (top < srcEl.scrollTop + lh || top > srcEl.scrollTop + view - 3 * lh) {
      srcEl.scrollTop = Math.max(0, top - view / 3);
      syncScroll();
    }
  }

  // ───────────────────────────────────────── status, pipeline

  const statusEl = $("#status");
  function renderStatus() {
    const e = state.error, c = state.compiled;
    if (e) {
      const where = e.span ? `${e.span.line}:${e.span.col}` : "";
      statusEl.className = "status err";
      statusEl.innerHTML = `<span class="phase">${esc(e.phase || "error")}</span>${where ? `<b>${where}</b>  ` : ""}${esc(e.message)}`;
    } else if (c) {
      statusEl.className = "status ok";
      statusEl.innerHTML = `✓ ${c.ast.fns.length} function${c.ast.fns.length === 1 ? "" : "s"} → ${c.bytes.length} bytes of WebAssembly${c.valid ? " · validated by the engine" : ' · <span style="color:var(--err)">engine rejected module!</span>'}`;
    }
  }
  function flashStatus() {
    statusEl.animate([{ background: "rgba(255,93,108,.35)" }, { background: "var(--bg2)" }], { duration: 600 });
    if (state.error && state.error.span) { srcEl.focus(); srcEl.setSelectionRange(state.error.span.pos, state.error.span.end); revealSource(state.error.span.pos); }
  }
  statusEl.onclick = () => state.error && flashStatus();

  function countNodes(node) {
    if (!node || typeof node !== "object") return 0;
    if (Array.isArray(node)) return node.reduce((s, x) => s + countNodes(x), 0);
    let n = node.k ? 1 : 0;
    for (const key of ["fns", "body", "stmts", "init", "value", "target", "cond", "then", "els", "e", "l", "r", "args", "idx"]) {
      if (node[key] && typeof node[key] === "object") n += countNodes(node[key]);
    }
    return n;
  }

  function renderPipeline() {
    const c = state.compiled, e = state.error;
    const order = ["lex", "parse", "type", "codegen"];
    const failAt = e ? order.indexOf(e.phase) : -1;
    const stage = (label, body, i) => {
      const bad = failAt === i;
      const skipped = failAt >= 0 && i > failAt;
      return `<span class="stage${bad ? " bad" : ""}${!e && i === 3 ? " good" : ""}" style="${skipped ? "opacity:.35" : ""}">${label} ${bad ? "✖" : body}</span>`;
    };
    const arrow = '<span class="arrow">→</span>';
    if (c) {
      const t = c.times;
      $("#pipeline").innerHTML = [
        `<span class="stage">source <b>${c.src.length}</b> chars</span>`,
        stage("lex", `<b>${c.tokens.length}</b> tokens <span>${t.lex.toFixed(2)}ms</span>`, 0),
        stage("parse", `<b>${countNodes(c.ast)}</b> AST nodes <span>${t.parse.toFixed(2)}ms</span>`, 1),
        stage("check", `<b>${c.ast.fns.reduce((s, f) => s + f.locals.length, 0)}</b> typed locals <span>${t.check.toFixed(2)}ms</span>`, 2),
        stage("codegen", `<b>${c.bytes.length}</b> bytes <span>${t.codegen.toFixed(2)}ms</span>`, 3),
      ].join(arrow);
    } else {
      $("#pipeline").innerHTML = [
        `<span class="stage">source <b>${srcEl.value.length}</b> chars</span>`,
        stage("lex", "", 0), stage("parse", "", 1), stage("check", "", 2), stage("codegen", "", 3),
      ].join(arrow);
    }
  }

  // ───────────────────────────────────────── tabs

  function showTab(name) {
    state.tab = name;
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("hidden", p.id !== "panel-" + name));
    renderTab();
  }
  $("#tabs").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) showTab(b.dataset.tab); });

  const rendered = {}; // tab → compiled object it was last rendered for
  function renderTab() {
    const t = state.tab;
    if (t === "output" || t === "race" || t === "about") { if (t === "about") renderAbout(); return; }
    const panel = $("#panel-" + t);
    if (state.error) {
      const e = state.error;
      const msg = `<p class="errbox">${esc(e.phase || "")} error${e.span ? ` at ${e.span.line}:${e.span.col}` : ""}: ${esc(e.message)}</p>`;
      if (t === "binary") { $("#hex").innerHTML = msg; $("#legend").innerHTML = ""; byteEls = null; }
      else panel.innerHTML = msg;
      rendered[t] = null;
      return;
    }
    if (rendered[t] === state.compiled) { markCursorTargets(false); return; }
    rendered[t] = state.compiled;
    ({ wat: renderWat, binary: renderBinary, ast: renderAst, tokens: renderTokens })[t]();
    markCursorTargets(false);
  }

  // WAT
  const WAT_RE = /(\(|\))|("[^"]*")|(\$[\w.]+)|\b(module|type|func|param|result|import|export|memory|local)\b|\b(block|loop|if|else|end|br_if|br|return|call|unreachable)\b|\b([if](?:32|64)\.[\w.]+|local\.\w+|drop)\b|(-?\b\d[\w.+-]*)/g;
  function colorWat(text) {
    return esc(text).replace(WAT_RE, (m, paren, str, id, kw, ctl, op, num) =>
      paren ? `<span class="dim">${m}</span>` : str ? `<span class="w-str">${m}</span>` : id ? `<span class="w-id">${m}</span>`
        : kw ? `<span class="w-kw">${m}</span>` : ctl ? `<span class="w-ctl">${m}</span>` : op ? `<span class="w-op">${m}</span>` : `<span class="w-num">${m}</span>`);
  }
  function renderWat() {
    const c = state.compiled;
    $("#panel-wat").innerHTML =
      `<p>Text form of the exact module Kiln emitted (Kiln writes the binary directly; this listing is generated alongside it). Hover a line to see its source; move the caret in the editor to see its code.</p>` +
      c.wat.map((l, i) => `<div class="wl${l.ins != null ? " ins" : ""}" data-i="${i}">${colorWat(l.text)}</div>`).join("");
  }
  $("#panel-wat").addEventListener("mouseover", (e) => {
    const el = e.target.closest(".wl");
    if (!el || !state.compiled) return;
    const l = state.compiled.wat[+el.dataset.i];
    setHot(l && l.src);
  });
  $("#panel-wat").addEventListener("mouseleave", () => setHot(null));

  // Binary
  let byteEls = null, selEls = [];
  const SECTIONS = ["hdr", "type", "import", "function", "memory", "export", "code"];
  const SEC_NAME = { hdr: "header" };
  function renderBinary() {
    const c = state.compiled, n = c.bytes.length;
    const sec = new Array(n).fill("hdr");
    for (const a of c.ann) if (a.cls) for (let b = a.start; b < a.end; b++) sec[b] = a.cls;
    const sizes = {};
    sec.forEach((s) => (sizes[s] = (sizes[s] || 0) + 1));
    $("#legend").innerHTML =
      `<div class="bar">${SECTIONS.filter((s) => sizes[s]).map((s) => `<span class="b-${s}" style="width:${(sizes[s] / n) * 100}%" title="${SEC_NAME[s] || s}: ${sizes[s]} bytes"></span>`).join("")}</div>` +
      `<div class="keys">${SECTIONS.filter((s) => sizes[s]).map((s) => `<span><i class="b-${s}"></i>${SEC_NAME[s] || s} ${sizes[s]}B</span>`).join("")}<span>· total ${n} bytes</span></div>`;
    let html = "";
    for (let r = 0; r < n; r += 16) {
      html += `<div class="row"><span class="off">${r.toString(16).padStart(4, "0")}</span>`;
      for (let b = r; b < Math.min(n, r + 16); b++) {
        html += `<i class="s-${sec[b]}" data-b="${b}">${c.bytes[b].toString(16).padStart(2, "0")}</i>`;
        if (b % 16 === 7) html += " ";
      }
      html += "</div>";
    }
    $("#hex").innerHTML = html;
    byteEls = Array.from(document.querySelectorAll("#hex i"));
    selEls = [];
  }
  function inspectByte(b) {
    const c = state.compiled;
    if (!c) return;
    const chain = c.ann.filter((a) => a.start <= b && b < a.end);
    const inner = chain[chain.length - 1];
    selEls.forEach((el) => el.classList.remove("sel"));
    selEls = [];
    if (inner) for (let i = inner.start; i < inner.end; i++) { byteEls[i].classList.add("sel"); selEls.push(byteEls[i]); }
    const v = c.bytes[b];
    let srcRange = null;
    for (let i = chain.length - 1; i >= 0; i--) if (chain[i].src) { srcRange = chain[i].src; break; }
    const snippet = srcRange ? c.src.slice(srcRange[0], srcRange[1]) : null;
    $("#inspector").innerHTML =
      `<div><span class="big">0x${v.toString(16).padStart(2, "0")}</span> <span class="dim">= ${v} = 0b${v.toString(2).padStart(8, "0")} · offset 0x${b.toString(16)}</span></div>` +
      `<ol>${chain.map((a) => `<li>${esc(a.label)} <span class="rng">[${a.start}..${a.end})</span></li>`).join("")}</ol>` +
      (inner && inner.end - inner.start > 1 ? `<div class="dim" style="margin-top:6px">bytes: ${Kiln.hex(Array.from(c.bytes.slice(inner.start, inner.end)))}</div>` : "") +
      (snippet != null ? `<div class="srcsnip">${esc(snippet.length > 160 ? snippet.slice(0, 160) + "…" : snippet)}</div>` : "");
    setHot(srcRange);
  }
  $("#hex").addEventListener("mouseover", (e) => { const el = e.target.closest("i[data-b]"); if (el) inspectByte(+el.dataset.b); });
  $("#hex").addEventListener("mouseleave", () => setHot(null));

  // AST
  function astChildren(n) {
    switch (n.k) {
      case "Program": return n.fns;
      case "Fn": return n.body.stmts;
      case "Block": return n.stmts;
      case "Let": return [n.init];
      case "Assign": return [n.target, n.value];
      case "If": return [n.cond, n.then, ...(n.els ? [n.els] : [])];
      case "While": return [n.cond, n.body];
      case "Return": return n.e ? [n.e] : [];
      case "ExprStmt": return [n.e];
      case "Un": case "Cast": return [n.e];
      case "Bin": return [n.l, n.r];
      case "Call": return n.args;
      case "Index": return [n.idx];
      default: return [];
    }
  }
  function astLabel(n) {
    const t = n.ty ? ` <span class="t">: ${n.ty}</span>` : "";
    switch (n.k) {
      case "Program": return `<span class="k">Program</span>`;
      case "Fn": return `<span class="k">Fn</span> ${esc(n.name)}(${n.params.map((p) => `${esc(p.name)}: ${p.ty}`).join(", ")}) <span class="t">→ ${n.ret}</span> <span class="m">func #${n.index}, ${n.locals.length} locals</span>`;
      case "Let": return `<span class="k">Let</span> ${esc(n.name)} <span class="m">local #${n.idx}</span>`;
      case "Num": return `<span class="k">Num</span> ${n.isFloat ? Kiln.fmtFloat(n.v) : n.v}${t}`;
      case "Bool": return `<span class="k">Bool</span> ${n.v}${t}`;
      case "Var": return `<span class="k">Var</span> ${esc(n.name)}${t} <span class="m">local #${n.idx}</span>`;
      case "Bin": return `<span class="k">Bin</span> ${esc(n.op)}${t}`;
      case "Un": return `<span class="k">Un</span> ${esc(n.op)}${t}`;
      case "Cast": return `<span class="k">Cast</span> ${n.from} → ${n.to}`;
      case "Call": return `<span class="k">Call</span> ${esc(n.name)}${t}`;
      case "Index": return `<span class="k">heap[]</span>${t}`;
      default: return `<span class="k">${n.k}</span>`;
    }
  }
  function renderAst() {
    const lines = [];
    const walk = (n, prefix, last, root) => {
      const sp = n.sp ? `data-a="${n.sp.pos}" data-b="${n.sp.end}"` : "";
      lines.push(`<div class="an" ${sp}><span class="tree">${root ? "" : prefix + (last ? "└─ " : "├─ ")}</span>${astLabel(n)}</div>`);
      const kids = astChildren(n);
      kids.forEach((k, i) => walk(k, root ? "" : prefix + (last ? "   " : "│  "), i === kids.length - 1, false));
    };
    walk(state.compiled.ast, "", true, true);
    $("#panel-ast").innerHTML = `<p>The typed AST after checking: every expression carries its type, every variable its resolved local slot.</p>` + lines.join("");
  }
  $("#panel-ast").addEventListener("mouseover", (e) => {
    const el = e.target.closest(".an");
    setHot(el && el.dataset.a ? [+el.dataset.a, +el.dataset.b] : null);
  });
  $("#panel-ast").addEventListener("mouseleave", () => setHot(null));

  // Tokens
  function renderTokens() {
    const toks = state.compiled.tokens;
    const byLine = new Map();
    toks.forEach((t) => { if (!byLine.has(t.line)) byLine.set(t.line, []); byLine.get(t.line).push(t); });
    let html = `<p>${toks.length} tokens. The lexer tracks line, column and byte offset for every token — that's what makes precise error spans possible.</p>`;
    for (const [ln, ts] of byLine) {
      html += `<div class="tline"><span class="ln">${ln}</span>` + ts.map((t) => {
        const kind = t.t === "ident" ? "id" : t.t === "int" ? "int" : t.t === "float" ? "f64" : t.t === "eof" ? "eof" : /^[a-z]/.test(t.t) ? "kw" : "";
        const val = t.t === "eof" ? "EOF" : t.t === "int" || t.t === "float" || t.t === "ident" ? t.v : t.t;
        return `<span class="tok" data-a="${t.pos}" data-b="${t.end}" title="${t.line}:${t.col}">${kind ? `<small>${kind}</small>` : ""}${esc(val)}</span>`;
      }).join("") + "</div>";
    }
    $("#panel-tokens").innerHTML = html;
  }
  $("#panel-tokens").addEventListener("mouseover", (e) => {
    const el = e.target.closest(".tok");
    setHot(el ? [+el.dataset.a, +el.dataset.b] : null);
  });
  $("#panel-tokens").addEventListener("mouseleave", () => setHot(null));

  // Language reference
  let aboutDone = false;
  function renderAbout() {
    if (aboutDone) return;
    aboutDone = true;
    $("#panel-about").innerHTML = `
<h3>Kiln in one screen</h3>
<pre>fn gcd(a: int, b: int) -> int {      // typed params, explicit return type
  while b != 0 {                     // no parens, braces required
    let t = b;                       // types are inferred for let
    b = a % b;
    a = t;
  }
  return a;
}
fn main() { print(gcd(1071, 462)); }</pre>
<h3>Types</h3>
<table><tr><th>type</th><th>wasm</th><th>notes</th></tr>
<tr><td><code>int</code></td><td>i32</td><td>wraps on overflow; <code>/</code> and <code>%</code> trap on zero</td></tr>
<tr><td><code>float</code></td><td>f64</td><td>IEEE-754 double</td></tr>
<tr><td><code>bool</code></td><td>i32</td><td>conditions must be bool — no truthiness</td></tr></table>
<p>No implicit conversions: write <code>x as float</code>, <code>f as int</code> (truncates, traps if out of range) or <code>b as int</code>.</p>
<h3>Statements &amp; operators</h3>
<p><code>let</code>, assignment, <code>+= -= *= /= %=</code>, <code>if / else if / else</code>, <code>while</code>, <code>break</code>, <code>continue</code>, <code>return</code>. Operators by precedence: <code>as</code> · <code>* / %</code> · <code>+ -</code> · <code>&lt; &lt;= &gt; &gt;=</code> · <code>== !=</code> · <code>&amp;&amp;</code> · <code>||</code> (short-circuit). Character literals like <code>'#'</code> are ints.</p>
<h3>Builtins</h3>
<p><code>print(x)</code> for int, float or bool (overload resolved at compile time) · <code>putc(c)</code> writes one character · <code>sqrt(x)</code> lowers to the <code>f64.sqrt</code> instruction · <code>heap[i]</code> reads/writes linear memory as 16384 ints.</p>
<h3>What the compiler checks</h3>
<p>Undefined names, arity and argument types, operator typing, assignment compatibility, <code>break</code>/<code>continue</code> outside loops, and a control-flow analysis that rejects non-void functions which can fall off the end.</p>
<h3>How code is generated</h3>
<p><code>while c { body }</code> becomes <code>block / loop / br_if (i32.eqz c) / body / br 0</code>; <code>break</code> and <code>continue</code> compute relative branch depths from a label stack; <code>&amp;&amp;</code>/<code>||</code> become typed <code>if (result i32)</code> blocks. Integers are signed-LEB128 encoded, sizes unsigned-LEB128, floats as 8 little-endian bytes.</p>`;
  }

  // ───────────────────────────────────────── examples, share, download

  const exSel = $("#examples");
  exSel.innerHTML = KILN_EXAMPLES.map((ex, i) => `<option value="${i}">${esc(ex.name)}</option>`).join("");
  exSel.onchange = () => { setSource(KILN_EXAMPLES[+exSel.value].src); };

  function setSource(src) {
    srcEl.value = src;
    srcEl.scrollTop = 0;
    srcEl.setSelectionRange(0, 0);
    recompile();
  }

  function toast(msg) {
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2200);
  }

  const b64e = (s) => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const b64d = (s) => decodeURIComponent(escape(atob(s.replace(/-/g, "+").replace(/_/g, "/"))));
  $("#share").onclick = async () => {
    const url = location.href.split("#")[0] + "#src=" + b64e(srcEl.value);
    history.replaceState(null, "", url);
    try { await navigator.clipboard.writeText(url); toast("Link copied to clipboard"); } catch (_) { toast("Link is in the address bar"); }
  };
  $("#download").onclick = () => {
    if (!state.compiled) return flashStatus();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([state.compiled.bytes], { type: "application/wasm" }));
    a.download = "program.wasm";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  // ───────────────────────────────────────── boot

  let initial = KILN_EXAMPLES[0].src;
  const m = location.hash.match(/src=([\w-]+)/);
  if (m) { try { initial = b64d(m[1]); } catch (_) {} }
  else { try { const saved = localStorage.getItem("kiln.src"); if (saved) initial = saved; } catch (_) {} }
  setSource(initial);
  const exIdx = KILN_EXAMPLES.findIndex((e) => e.src === initial);
  exSel.value = exIdx >= 0 ? exIdx : "";
  window.kilnState = state; // handy for poking around in devtools
})();
