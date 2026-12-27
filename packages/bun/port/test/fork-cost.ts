// What a child with a terminal costs: it is made by fork, a copy of this program's memory. The clock in the program is the
// kernel's, not the machine's: time the whole run from outside, for several counts, with and without `terminal`.
import type { BunApi } from "./bun-api.ts";

declare const Bun: BunApi;
const [count = "5", how = "terminal"] = process.argv.slice(2);
for (let i = 0; i < Number(count); i++) {
  const child = Bun.spawn(["/pkg/sh", "-c", "true"], how === "terminal" ? { terminal: { cols: 80, rows: 24 } } : {});
  if ((await child.exited) !== 0) throw new Error(`child ended with ${child.exitCode} ${child.signalCode}`);
  child.terminal?.close();
}
console.log(`${count} children with ${how}; memory ${(process.memoryUsage.rss() / 1048576).toFixed(0)} MiB`);
