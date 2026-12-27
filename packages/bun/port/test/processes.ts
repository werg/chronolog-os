// Child processes of Bun on Chronolog OS. Each line says what was asked and what came back; the last line counts.
// Runs where /pkg has sh (the OS's shell, which also answers echo, cat, sleep, true and false) and bun.
import { spawn as nodeSpawn, spawnSync, execFileSync } from "node:child_process";
import type { BunApi, SpawnOptions } from "./bun-api.ts";

declare const Bun: BunApi;
const $ = Bun.$;

// Numbers as arguments run those checks alone, for a run that does not end
const only = process.argv.slice(2).map(Number);
let failed = 0, passed = 0, number = 0;
async function check(name: string, want: unknown, run: () => unknown) {
  const index = number++;
  if (only.length && !only.includes(index)) return;
  let got: unknown, timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // a limit of its own, so that one run tells about every test: the kernel's clock runs on while the program waits
    const limit = new Promise(resolve => (timer = setTimeout(resolve, 20_000, { timedOut: true })));
    got = await Promise.race([run(), limit]);
  } catch (error) {
    got = { threw: (error as { code?: string }).code ?? String(error) };
  }
  clearTimeout(timer);
  const ok = JSON.stringify(got) === JSON.stringify(want);
  ok ? passed++ : failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : `: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`}`);
}

const sh = (script: string, more: SpawnOptions = {}) =>
  Bun.spawn(["/pkg/sh", "-c", script], { stdout: "pipe", stderr: "pipe", ...more });
const text = (stream: ReadableStream<Uint8Array>) => new Response(stream).text();

await check("stdout and exit code", ["hi\n", 3], async () => {
  const child = sh("echo hi; exit 3");
  return [await text(child.stdout), await child.exited];
});
await check("stderr", "bad\n", async () => text(sh("echo bad >&2").stderr));
await check("output arrives while the child runs, and it reads what is written after", ["a\n", "got x\n", 0], async () => {
  const child = sh("echo a; read line; echo got $line", { stdin: "pipe" });
  const reader = child.stdout.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  child.stdin.write("x\n");
  await child.stdin.end();
  const second = new TextDecoder().decode((await reader.read()).value);
  return [first, second, await child.exited];
});
await check("kill: the signal, and no exit code", ["SIGTERM", null, true], async () => {
  const child = sh("echo up; read line", { stdin: "pipe" });
  await child.stdout.getReader().read();
  child.kill();
  await child.exited;
  return [child.signalCode, child.exitCode, child.killed];
});
await check("kill -9", "SIGKILL", async () => {
  const child = sh("read line", { stdin: "pipe" });
  child.kill(9);
  await child.exited;
  return child.signalCode;
});
await check("ENOENT", { threw: "ENOENT" }, () => Bun.spawn(["/pkg/nothing-here"]));
await check("cwd", "/tmp/sub\n", async () => {
  await $`mkdir -p /tmp/sub`;
  return text(sh("pwd", { cwd: "/tmp/sub" }).stdout);
});
await check("a cwd that is not there", { threw: "ENOENT" }, () => Bun.spawn(["/pkg/sh", "-c", "true"], { cwd: "/tmp/none" }));
// the shell gives a HOME of its own where it has none; USER it leaves out
await check("env", "v-\n", async () => text(sh("echo $K-$USER", { env: { K: "v" } }).stdout));
await check("onExit", [7, null], () => new Promise(resolve => {
  Bun.spawn(["/pkg/sh", "-c", "exit 7"], { onExit: (_, code, signal) => resolve([code, signal ?? null]) });
}));
await check("many at once", "0,1,2,3,4,5,6,7", async () =>
  (await Promise.all(Array.from({ length: 8 }, (_, i) => text(sh(`echo ${i}`).stdout)))).map(s => s.trim()).join());
await check("a megabyte through cat", 1 << 20, async () => {
  const child = Bun.spawn(["/pkg/cat"], { stdin: new Blob(["x".repeat(1 << 20)]), stdout: "pipe" });
  return (await text(child.stdout)).length;
});
await check("spawnSync", ["s\n", 5, false], () => {
  const result = Bun.spawnSync(["/pkg/sh", "-c", "echo s; exit 5"]);
  return [result.stdout.toString(), result.exitCode, result.success];
});
await check("a name is looked up in PATH", "p\n", async () => text(Bun.spawn(["sh", "-c", "echo p"]).stdout));
await check("Bun.$", "shell 2\n", async () => (await $`sh -c 'echo shell $((1+1))'`.text()));
await check("Bun.$ that fails", 4, async () => (await $`sh -c 'exit 4'`.nothrow().quiet()).exitCode);
await check("node:child_process spawn", ["n\n", 2, null], () => new Promise(resolve => {
  const child = nodeSpawn("/pkg/sh", ["-c", "echo n; exit 2"]);
  let out = "";
  child.stdout.on("data", data => (out += data));
  child.on("close", (code, signal) => resolve([out, code, signal]));
}));
await check("node:child_process ENOENT", "ENOENT", () => new Promise(resolve => {
  nodeSpawn("/pkg/nothing-here").on("error", (error: NodeJS.ErrnoException) => resolve(error.code));
}));
await check("node:child_process spawnSync and execFileSync", ["y\n", "z\n"], () =>
  [String(spawnSync("/pkg/sh", ["-c", "echo y"]).stdout), String(execFileSync("/pkg/sh", ["-c", "echo z"]))]);
await check("a child of this program", "child 2\n", async () =>
  text(Bun.spawn([process.execPath, "-e", "console.log('child', 1 + 1)"], { stdout: "pipe" }).stdout));

// A child with a terminal
await check("terminal: the child's standard streams are one, and it is its own", ["yes\r\n", 0], async () => {
  let out = "";
  const child = Bun.spawn(["/pkg/sh", "-c", "[ -t 0 ] && [ -t 1 ] && : >/dev/tty && echo yes"], {
    terminal: { cols: 80, rows: 24, data: (_, data) => void (out += new TextDecoder().decode(data)) },
  });
  const code = await child.exited;
  for (let i = 0; i < 100 && !out; i++) await Bun.sleep(10);
  return [out, code];
});
await check("terminal: a redirected stream is no terminal to test(1) and [[", "yes\r\n", async () => {
  let out = "";
  const script = "[ -t 1 ] >/dev/null && echo no1; [ -t 0 ] </dev/null && echo no0; echo x | { [ -t 0 ] && echo no-pipe; }; [[ -t 2 ]] 2>/dev/null && echo no2; [[ -t 1 ]] && echo yes";
  const child = Bun.spawn(["/pkg/sh", "-c", script], {
    terminal: { cols: 80, rows: 24, data: (_, data) => void (out += new TextDecoder().decode(data)) },
  });
  await child.exited;
  for (let i = 0; i < 100 && !out; i++) await Bun.sleep(10);
  return out;
});
await check("terminal: input, and ^C to the child", ["SIGINT"], async () => {
  let up: () => void;
  const started = new Promise<void>(resolve => (up = resolve));
  const child = Bun.spawn(["/pkg/sh", "-c", "echo up; read line"], {
    terminal: { cols: 80, rows: 24, data: () => up() },
  });
  await started;
  child.terminal!.write("\x03");
  await child.exited;
  return [child.signalCode];
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
