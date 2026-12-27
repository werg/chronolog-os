import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
// Objects that Bun's Rust hands to JavaScript, and `WebAssembly`. Each of the first three once trapped: a wrapper's
// pointer is 4 bytes and was copied as 8. The last line counts.
/** What this file uses of Bun's own global; the types of `bun` would take the place of Node's in the whole checkout. */
declare const Bun: { file(path: string): Blob; FileSystemRouter: new (options: { dir: string, style: 'nextjs', fileExtensions?: string[] }) => { match(path: string): { name: string } | null } }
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
// What C++ hands to Rust, Rust frees: one allocator for both
const pages = "/tmp/wrappers-pages";
rmSync(pages, { recursive: true, force: true });
mkdirSync(pages, { recursive: true });
writeFileSync(`${pages}/a.tsx`, "");
for (let i = 0; i < 100; i++) {
  const router = new Bun.FileSystemRouter({ dir: pages, style: "nextjs", fileExtensions: [".tsx", ".ts", ".jsx"] });
  if (i === 99) check("a router with a list of extensions", router.match("/a")?.name, "/a");
}
// Rust calls the C library by the names that its headers give: wasi-libc's `chmod` fails, and its `stat` says no mode
chmodSync(`${pages}/a.tsx`, 0o700);
check("a file's mode", statSync(`${pages}/a.tsx`).mode & 0o777, 0o700);
copyFileSync(`${pages}/a.tsx`, `${pages}/b.tsx`);
check("and its copy's", statSync(`${pages}/b.tsx`).mode & 0o777, 0o700);
// `cp` once had no code for this system and failed with an unnamed error
cpSync(`${pages}/a.tsx`, `${pages}/c.tsx`);
check("cp of a file", statSync(`${pages}/c.tsx`).mode & 0o777, 0o700);
mkdirSync(`${pages}/from`, { recursive: true });
writeFileSync(`${pages}/from/x`, "x");
symlinkSync("x", `${pages}/from/link`);
cpSync(`${pages}/from`, `${pages}/to`, { recursive: true, force: true });
check("cp of a folder with a link", readFileSync(`${pages}/to/link`, "utf8"), "x");
// `sendfile` has no code for this system either: a file sent over plain HTTP once stayed unsent, its socket writable for ever
writeFileSync(`${pages}/body`, "0123456789".repeat(7000));
const server = createServer((request, response) => {
  let size = 0;
  request.on("data", (chunk: Buffer) => { size += chunk.length; });
  request.on("end", () => response.end(String(size)));
});
await once(server.listen(0, "127.0.0.1"), "listening");
const sent = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "PUT", body: Bun.file(`${pages}/body`), signal: AbortSignal.timeout(20_000) })
  .then(res => res.text(), (error: Error) => error.name);
check("a file as a request's body", sent, "70000");
server.close();
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
