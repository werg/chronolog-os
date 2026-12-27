// Objects that Bun's Rust hands to JavaScript, and `WebAssembly`. Each of the first three once trapped: a wrapper's
// pointer is 4 bytes and was copied as 8. The last line counts.
let failed = 0, passed = 0;
const check = (name: string, got: unknown, want: unknown) => {
  if (got === want) { passed++; console.log(`ok ${name}`); }
  else { failed++; console.log(`not ok ${name}: ${String(got)}, not ${String(want)}`); }
};
check("the entries of headers", JSON.stringify([...new Headers([["a", "1"]]).entries()]), '[["a","1"]]');
const controller = new AbortController(), signal = controller.signal;
check("a signal is one object", controller.signal, signal);
controller.abort();
check("and hears the abort", signal.aborted, true);

// (module (memory (export "memory") 1 2 shared) (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 7, 1, 96, 2, 127, 127, 1, 127, 3, 2, 1, 0, 5, 4, 1, 3, 1, 2,
  7, 16, 2, 6, 109, 101, 109, 111, 114, 121, 2, 0, 3, 97, 100, 100, 0, 0, 10, 9, 1, 7, 0, 32, 0, 32, 1, 106, 11]);
const module = new WebAssembly.Module(bytes);
const { add, memory } = new WebAssembly.Instance(module).exports as { add: (a: number, b: number) => number; memory: WebAssembly.Memory };
check("a call", add(2, 40), 42);
check("a shared memory's buffer", memory.buffer instanceof SharedArrayBuffer, true);
new Uint8Array(memory.buffer)[0] = 7;
memory.grow(1);
check("after it grew", new Uint8Array(memory.buffer)[0], 7);
check("and its length", memory.buffer.byteLength, 131072);
let refused = "";
try { new MessageChannel().port1.postMessage(module); } catch (error) { refused = (error as Error).name; }
check("a module cannot be posted yet", refused, "DataCloneError");
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
