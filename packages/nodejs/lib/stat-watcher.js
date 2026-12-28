'use strict';
// What fs.watchFile waits with, in place of libuv's timer that asks for the file again and again. A program here hears of a change
// to its files, so no clock wakes it to look: each time would be a step that somebody makes and signs, for as long as it waits.
// The same in Bun: packages/bun/port/bun.patch, src/js/internal/fs/watchfile.ts.
const { stat } = internalBinding('fs');
const { UV_ENOENT } = internalBinding('uv');
const { newAsyncId } = require('internal/async_hooks');
const { setTimeout, clearTimeout } = require('timers');
const { now: clock } = require('internal/perf/utils');
const path = require('path');

const FIELDS = 18;
// By their places: mode, uid, gid, dev, inode, size and the times but that of the last reading, as libuv compares
const COMPARED = [0, 1, 3, 4, 7, 8, 12, 13, 14, 15, 16, 17];

class StatWatcher {
  #bigint;
  #asyncId = newAsyncId();
  #path = '';
  #every = 0;
  #folders = new Map();
  #timer;
  #last = -Infinity;
  #kept = true;
  #closed = false;
  // Of the last look; null before the first, undefined for no file
  #before = null;

  constructor(bigint) {
    this.#bigint = bigint;
  }

  start(filename, interval) {
    this.#path = path.resolve(filename);
    this.#every = interval;
    this.#soon();
    return 0;
  }

  // Where a change to the file shows: the folder of its name and that of what the name points to, or the nearest that is there.
  // Whether all of them are watched.
  #watch() {
    const { existsSync, realpathSync, statSync, watch } = require('fs');
    const wanted = new Map();
    const paths = new Set([this.#path]);
    try {
      paths.add(realpathSync(this.#path));
    } catch {
      // Not there
    }
    for (const at of paths) {
      let folder = path.dirname(at);
      let name = path.basename(at);
      while (!existsSync(folder) && folder !== '/') {
        name = path.basename(folder);
        folder = path.dirname(folder);
      }
      if (!wanted.has(folder)) wanted.set(folder, new Set([path.basename(folder)]));
      wanted.get(folder).add(name);
    }
    if (statSync(this.#path, { throwIfNoEntry: false })?.isDirectory()) wanted.set(this.#path, null);
    this.#leave();
    try {
      for (const { 0: folder, 1: names } of wanted) {
        const watcher = watch(folder, { persistent: this.#kept }, (event, name) => {
          if (!name || names === null || names.has(`${name}`)) this.#soon();
        });
        watcher.on('error', () => this.#soon());
        this.#folders.set(folder, watcher);
      }
      return true;
    } catch {
      this.#leave();
      return false;
    }
  }

  #leave() {
    for (const watcher of this.#folders.values()) watcher.close();
    this.#folders.clear();
  }

  // At most once in the time that its caller gave
  #soon() {
    if (this.#timer !== undefined || this.#closed) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#last = clock();
      // Nobody tells of changes there: then by the clock
      if (!this.#watch()) this.#soon();
      this.#look();
    }, Math.max(0, this.#last + this.#every - clock()));
    if (!this.#kept) this.#timer.unref();
  }

  #look() {
    const now = stat(this.#path, this.#bigint, undefined, false);
    const before = this.#before;
    this.#before = now;
    if (before === null ? now !== undefined : now === before) return;
    if (now !== undefined && before && COMPARED.every((n) => now[n] === before[n])) return;
    const both = new (this.#bigint ? BigInt64Array : Float64Array)(2 * FIELDS);
    if (now !== undefined) both.set(now);
    if (before) both.set(before, FIELDS);
    this.onchange(now === undefined ? UV_ENOENT : 0, both);
  }

  ref() {
    this.#keep(true);
  }

  unref() {
    this.#keep(false);
  }

  #keep(kept) {
    this.#kept = kept;
    for (const watcher of this.#folders.values()) kept ? watcher.ref() : watcher.unref();
    if (this.#timer !== undefined) kept ? this.#timer.ref() : this.#timer.unref();
  }

  close() {
    this.#closed = true;
    this.#leave();
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  getAsyncId() {
    return this.#asyncId;
  }
}

module.exports = { StatWatcher };
