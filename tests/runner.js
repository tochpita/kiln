// Shared test runner: works in the browser (tests/index.html) and in Node (`node tests/node.js`).
function runKilnTests(Kiln, tests, examples) {
  const results = [];
  const capture = () => { const parts = []; return { out: (s) => parts.push(s), text: () => parts.join("") }; };
  const attempt = (fn) => { try { fn(); return null; } catch (e) { return e; } };

  for (const t of tests) {
    const r = { name: t.name, ok: false, detail: "" };
    results.push(r);
    let c;
    const cerr = attempt(() => { c = Kiln.compile(t.src); });
    if (t.error) {
      if (!cerr) r.detail = "expected a compile error, but it compiled";
      else if (!(cerr instanceof Kiln.KilnError)) r.detail = "internal error: " + cerr.message;
      else if (!t.error.test(cerr.message)) r.detail = `wrong error: ${cerr.message}`;
      else if (!cerr.span) r.detail = "error has no source span";
      else r.ok = true;
      continue;
    }
    if (cerr) { r.detail = "compile error: " + cerr.message; continue; }
    if (!WebAssembly.validate(c.bytes)) { r.detail = "engine rejected the module"; continue; }

    const w = capture(), i = capture();
    const wErr = attempt(() => Kiln.runWasm(c.bytes, w.out));
    const iErr = attempt(() => Kiln.interpret(c.ast, i.out));
    if (w.text() !== t.out) r.detail = `wasm output ${JSON.stringify(w.text())} ≠ expected ${JSON.stringify(t.out)}`;
    else if (i.text() !== t.out) r.detail = `interpreter output ${JSON.stringify(i.text())} ≠ expected ${JSON.stringify(t.out)}`;
    else if (!!t.trap !== !!wErr) r.detail = t.trap ? "wasm should have trapped" : "wasm trapped: " + wErr.message;
    else if (!!t.trap !== !!iErr) r.detail = t.trap ? "interpreter should have trapped" : "interpreter trapped: " + iErr.message;
    else r.ok = true;
  }

  // Every bundled example must compile, validate, and agree across both engines.
  for (const ex of examples || []) {
    const r = { name: "example: " + ex.name, ok: false, detail: "" };
    results.push(r);
    let c;
    const cerr = attempt(() => { c = Kiln.compile(ex.src); });
    if (/Type errors/.test(ex.name)) { r.ok = !!cerr; r.detail = cerr ? "" : "should not compile"; continue; }
    if (cerr) { r.detail = cerr.message; continue; }
    if (!WebAssembly.validate(c.bytes)) { r.detail = "engine rejected the module"; continue; }
    const w = capture(), i = capture();
    const wErr = attempt(() => Kiln.runWasm(c.bytes, w.out));
    const iErr = attempt(() => Kiln.interpret(c.ast, i.out));
    if (wErr || iErr) r.detail = "trapped: " + (wErr || iErr).message;
    else if (w.text() !== i.text()) r.detail = "wasm and interpreter disagree";
    else { r.ok = true; r.detail = JSON.stringify(w.text().slice(0, 60)); }
  }
  return results;
}

if (typeof module !== "undefined" && module.exports) module.exports = runKilnTests;
