// Loads test/addon.c's build, which lies beside this file as addon.node, and checks what it does. Bun runs it as it is, and Node
// runs what TypeScript makes of it: the same build of the addon for both.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { BunApi } from './bun-api.ts';

declare const Bun: BunApi & { gc(sync: boolean): void };
declare const gc: (() => void) | undefined;

type Script = (a: unknown, b: unknown) => unknown;
interface Addon {
  add(a: unknown, b: number): number;
  greet(name: string): string;
  apply(script: Script, a: unknown, b: unknown): unknown;
  construct(of: new (a: number, b: number) => object, a: number, b: number): object;
  fail(): never;
  caught(script: () => never): unknown;
  handles(): boolean;
  escape(collect: () => void): object;
  many(collect: () => void): number;
  keep(value: object): void;
  kept(): object;
  makeWeak(): void;
  gone(): number;
  later(done: (value: number) => void, n: number): void;
  Counter: new (from: number) => { next(): number };
}

const here = import.meta.dirname;
const load = createRequire(path.join(here, 'addon.ts'));
const addon = load(path.join(here, 'addon.node')) as Addon;
// Each runtime has its own name for a full collection
const collect = () => {
  if (typeof Bun !== 'undefined') Bun.gc(true);
  else if (typeof gc === 'function') gc();
  else for (let i = 0; i < 200; i++) new Array(10000).fill({ i });
};
const checks: Record<string, () => unknown> = {
  values: () => { assert.equal(addon.add(2, 40.5), 42.5); assert.equal(addon.greet('addon'), 'hello, addon'); },
  calls: () => {
    assert.equal(addon.apply((a, b) => `${a}-${b}`, 'x', 'y'), 'x-y');
    class Pair { sum: number; constructor(a: number, b: number) { this.sum = a + b; } }
    assert.deepEqual({ ...addon.construct(Pair, 1, 2) }, { sum: 3 });
    const counter = new addon.Counter(7);
    assert.deepEqual([counter.next(), counter.next()], [8, 9]);
  },
  exceptions: () => {
    assert.throws(() => addon.fail(), { name: 'TypeError', message: 'thrown by the addon', code: 'E_ADDON' });
    const error = new RangeError('thrown by script');
    assert.equal(addon.caught(() => { throw error; }), error);
    assert.throws(() => addon.apply(() => { throw error; }, 1, 2), error);
    assert.throws(() => addon.add('one', 2), /failed with status/);
  },
  handles: () => assert.equal(addon.handles(), true),
  escape: () => assert.deepEqual({ ...addon.escape(collect) }, { state: 'survived' }),
  many: () => assert.equal(addon.many(collect), 2000),
  reference: () => {
    addon.keep({ held: 'across a collection' });
    collect(); collect();
    assert.deepEqual({ ...addon.kept() }, { held: 'across a collection' });
  },
  weak: () => {
    addon.makeWeak();
    collect(); collect();
    // A conservative collector may hold on to a few
    const gone = addon.gone();
    assert.ok(gone > 50, `${gone} of 100 collected`);
  },
  load: () => {
    assert.throws(() => load(path.join(here, 'missing.node')), /missing\.node/);
    const junk = path.join(os.tmpdir(), 'junk.node');
    fs.writeFileSync(junk, 'not a library');
    assert.throws(() => process.dlopen({ exports: {} }, junk), { code: 'ERR_DLOPEN_FAILED' });
    // The same build loads again
    const again = { exports: {} as Addon };
    process.dlopen(again, path.join(here, 'addon.node'));
    assert.equal(again.exports.add(1, 1), 2);
  },
  later: () => new Promise<number>((resolve) => addon.later(resolve, 12)).then((value) => assert.equal(value, 144)),
};

async function run() {
  let failed = 0;
  for (const [name, check] of Object.entries(checks)) {
    try { await check(); console.log(`ok ${name}`); }
    catch (error) { failed++; console.log(`not ok ${name}: ${error instanceof Error ? error.message : error}`); }
  }
  console.log(`${Object.keys(checks).length - failed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
void run();
