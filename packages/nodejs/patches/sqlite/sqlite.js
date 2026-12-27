'use strict';
// node:sqlite, as Node's src/node_sqlite.cc gives it, over internalBinding('sqlite').
const {
  ArrayFrom, ArrayIsArray, FunctionPrototype, MathMax, NumberIsInteger, ObjectDefineProperty, ObjectFreeze,
  ObjectKeys, ReflectConstruct, SafeMap, StringPrototypeSlice, Symbol, SymbolDispose, SymbolFor, SymbolIterator,
  Error, TypeError, Promise,
} = primordials;
const binding = internalBinding('sqlite');
const { isArrayBufferView, isUint8Array } = require('internal/util/types');
const { isURL } = require('internal/url');
const { setImmediate } = require('timers');

const kDb = Symbol('db');
const kOpen = FunctionPrototype;

function fail(Type, code, message) {
  const error = new Type(message);
  error.code = code;
  return error;
}
const invalid = (name, kind) => fail(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" argument must be ${kind}.`);
const state = (message) => fail(Error, 'ERR_INVALID_STATE', message);
const illegal = () => fail(TypeError, 'ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');

const isObject = (v) => v !== null && typeof v === 'object';
function object(value, name) {
  if (!isObject(value)) throw invalid(name, 'an object');
  return value;
}
function string(value, name) {
  if (typeof value !== 'string') throw invalid(name, 'a string');
  return value;
}
function func(value, name) {
  if (typeof value !== 'function') throw invalid(name, 'a function');
  return value;
}
function boolean(value, name, otherwise) {
  if (value === undefined) return otherwise;
  if (typeof value !== 'boolean') throw invalid(name, 'a boolean');
  return value;
}
function integer(value, name, otherwise) {
  if (value === undefined) return otherwise;
  if (!NumberIsInteger(value)) throw invalid(name, 'an integer');
  return value;
}

const constants = ObjectFreeze({
  __proto__: null,
  SQLITE_CHANGESET_OMIT: 0, SQLITE_CHANGESET_REPLACE: 1, SQLITE_CHANGESET_ABORT: 2,
  SQLITE_CHANGESET_DATA: 1, SQLITE_CHANGESET_NOTFOUND: 2, SQLITE_CHANGESET_CONFLICT: 3,
  SQLITE_CHANGESET_CONSTRAINT: 4, SQLITE_CHANGESET_FOREIGN_KEY: 5,
  SQLITE_OK: 0, SQLITE_DENY: 1, SQLITE_IGNORE: 2,
  SQLITE_CREATE_INDEX: 1, SQLITE_CREATE_TABLE: 2, SQLITE_CREATE_TEMP_INDEX: 3, SQLITE_CREATE_TEMP_TABLE: 4,
  SQLITE_CREATE_TEMP_TRIGGER: 5, SQLITE_CREATE_TEMP_VIEW: 6, SQLITE_CREATE_TRIGGER: 7, SQLITE_CREATE_VIEW: 8,
  SQLITE_DELETE: 9, SQLITE_DROP_INDEX: 10, SQLITE_DROP_TABLE: 11, SQLITE_DROP_TEMP_INDEX: 12, SQLITE_DROP_TEMP_TABLE: 13,
  SQLITE_DROP_TEMP_TRIGGER: 14, SQLITE_DROP_TEMP_VIEW: 15, SQLITE_DROP_TRIGGER: 16, SQLITE_DROP_VIEW: 17,
  SQLITE_INSERT: 18, SQLITE_PRAGMA: 19, SQLITE_READ: 20, SQLITE_SELECT: 21, SQLITE_TRANSACTION: 22, SQLITE_UPDATE: 23,
  SQLITE_ATTACH: 24, SQLITE_DETACH: 25, SQLITE_ALTER_TABLE: 26, SQLITE_REINDEX: 27, SQLITE_ANALYZE: 28,
  SQLITE_CREATE_VTABLE: 29, SQLITE_DROP_VTABLE: 30, SQLITE_FUNCTION: 31, SQLITE_SAVEPOINT: 32, SQLITE_COPY: 0,
  SQLITE_RECURSIVE: 33,
});

const kReadOnly = 1, kReadWrite = 2, kCreate = 4, kUri = 0x40;
const kForeignKeys = 1002, kDefensive = 1010, kDqsDml = 1013, kDqsDdl = 1014;

// The path of a database as SQLite takes it, and the flag that goes with it
function location(path, name = 'path') {
  const wrong = () => fail(TypeError, 'ERR_INVALID_ARG_TYPE',
                           `The "${name}" argument must be a string, Uint8Array, or URL without null bytes.`);
  if (typeof path === 'string') {
    if (path.includes('\0')) throw wrong();
    return [path, 0];
  }
  if (isUint8Array(path)) {
    if (path.includes(0)) throw wrong();
    return [require('buffer').Buffer.from(path).toString(), 0];
  }
  if (isURL(path)) {
    if (path.protocol !== 'file:') throw fail(TypeError, 'ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file:');
    return [path.href, kUri];
  }
  throw wrong();
}

class Database {
  #handle = null;
  #path;
  #flags;
  #options;

  constructor(path, options = undefined) {
    const [at, uri] = location(path);
    if (options !== undefined) object(options, 'options');
    const o = options ?? { __proto__: null };
    const open = boolean(o.open, 'options.open', true);
    const readOnly = boolean(o.readOnly, 'options.readOnly', false);
    this.#options = {
      __proto__: null,
      foreignKeys: boolean(o.enableForeignKeyConstraints, 'options.enableForeignKeyConstraints', true),
      dqs: boolean(o.enableDoubleQuotedStringLiterals, 'options.enableDoubleQuotedStringLiterals', false),
      extensions: boolean(o.allowExtension, 'options.allowExtension', false),
      timeout: integer(o.timeout, 'options.timeout', 0),
      readBigInts: boolean(o.readBigInts, 'options.readBigInts', false),
      returnArrays: boolean(o.returnArrays, 'options.returnArrays', false),
      bare: boolean(o.allowBareNamedParameters, 'options.allowBareNamedParameters', true),
      unknown: boolean(o.allowUnknownNamedParameters, 'options.allowUnknownNamedParameters', false),
      defensive: boolean(o.defensive, 'options.defensive', false),
    };
    this.#path = at;
    this.#flags = uri | (readOnly ? kReadOnly : kReadWrite | kCreate);
    if (open) this.open();
  }

  #opened() {
    if (this.#handle === null) throw state('database is not open');
    return this.#handle;
  }

  open() {
    if (this.#handle !== null) throw state('database is already open');
    const o = this.#options;
    if (o.extensions && require('internal/process/permission').isEnabled())
      throw fail(Error, 'ERR_LOAD_SQLITE_EXTENSION', 'Cannot load SQLite extensions when the permission model is enabled.');
    const handle = binding.open(this.#path, this.#flags, o.timeout);
    binding.dbConfig(handle, kForeignKeys, o.foreignKeys ? 1 : 0);
    binding.dbConfig(handle, kDqsDml, o.dqs ? 1 : 0);
    binding.dbConfig(handle, kDqsDdl, o.dqs ? 1 : 0);
    binding.dbConfig(handle, kDefensive, o.defensive ? 1 : 0);
    this.#handle = handle;
  }

  close() {
    const handle = this.#opened();
    this.#handle = null;
    binding.close(handle);
  }

  [SymbolDispose]() {
    if (this.#handle !== null) this.close();
  }

  get [SymbolFor('sqlite-type')]() { return 'node:sqlite'; }
  get isOpen() { return this.#handle !== null; }
  get isTransaction() { return binding.inTransaction(this.#opened()); }

  exec(sql) {
    const handle = this.#opened();
    binding.exec(handle, string(sql, 'sql'));
  }

  prepare(sql, options = undefined) {
    const handle = this.#opened();
    string(sql, 'sql');
    const o = this.#options;
    const settings = { __proto__: null, bigints: o.readBigInts, arrays: o.returnArrays, bare: o.bare, unknown: o.unknown };
    if (options !== undefined) {
      object(options, 'options');
      settings.bigints = boolean(options.readBigInts, 'options.readBigInts', settings.bigints);
      settings.arrays = boolean(options.returnArrays, 'options.returnArrays', settings.arrays);
      settings.bare = boolean(options.allowBareNamedParameters, 'options.allowBareNamedParameters', settings.bare);
      settings.unknown = boolean(options.allowUnknownNamedParameters, 'options.allowUnknownNamedParameters', settings.unknown);
    }
    return new Statement(kOpen, binding.prepare(handle, sql), settings);
  }

  location(dbName = 'main') {
    const handle = this.#opened();
    return binding.filename(handle, string(dbName, 'dbName'));
  }

  function(name, options = {}, fn = undefined) {
    const handle = this.#opened();
    string(name, 'name');
    if (typeof options === 'function') {
      fn = options;
      options = {};
    }
    object(options, 'options');
    const bigints = boolean(options.useBigIntArguments, 'options.useBigIntArguments', false);
    const varargs = boolean(options.varargs, 'options.varargs', false);
    const deterministic = boolean(options.deterministic, 'options.deterministic', false);
    const directOnly = boolean(options.directOnly, 'options.directOnly', false);
    func(fn, 'function');
    binding.createFunction(handle, name, varargs ? -1 : fn.length,
                           (deterministic ? 0x800 : 0) | (directOnly ? 0x80000 : 0), bigints, fn);
  }

  aggregate(name, options) {
    const handle = this.#opened();
    string(name, 'name');
    object(options, 'options');
    const { start, step, result, inverse } = options;
    if (start === undefined) throw invalid('options.start', 'a function or a primitive value');
    func(step, 'options.step');
    const bigints = boolean(options.useBigIntArguments, 'options.useBigIntArguments', false);
    const varargs = boolean(options.varargs, 'options.varargs', false);
    const directOnly = boolean(options.directOnly, 'options.directOnly', false);
    if (result !== undefined) func(result, 'options.result');
    if (inverse !== undefined) func(inverse, 'options.inverse');
    const argc = varargs ? -1 : MathMax(0, step.length - 1, inverse === undefined ? 0 : inverse.length - 1);
    binding.createAggregate(handle, name, argc, directOnly ? 0x80000 : 0, bigints, start, step, result, inverse);
  }

  setAuthorizer(callback) {
    const handle = this.#opened();
    if (callback !== null) func(callback, 'callback');
    binding.setAuthorizer(handle, callback);
  }

  enableDefensive(active) {
    const handle = this.#opened();
    if (typeof active !== 'boolean') throw invalid('active', 'a boolean');
    binding.dbConfig(handle, kDefensive, active ? 1 : 0);
  }

  enableLoadExtension(allow) {
    this.#opened();
    if (typeof allow !== 'boolean') throw invalid('allow', 'a boolean');
    if (allow && !this.#options.extensions) throw state('Cannot enable extension loading because it was disabled at database creation.');
  }

  loadExtension(path) {
    this.#opened();
    if (!this.#options.extensions) throw state('extension loading is not allowed');
    string(path, 'path');
    throw fail(Error, 'ERR_LOAD_SQLITE_EXTENSION', 'SQLite extensions cannot be loaded on this system');
  }

  createSession(options = undefined) {
    let table, db = 'main';
    if (options !== undefined) {
      object(options, 'options');
      if (options.table !== undefined) table = string(options.table, 'options.table');
      if (options.db !== undefined) db = string(options.db, 'options.db');
    }
    const handle = this.#opened();
    return new Session(kOpen, this, binding.createSession(handle, db, table));
  }

  applyChangeset(changeset, options = undefined) {
    const handle = this.#opened();
    if (!isUint8Array(changeset)) throw invalid('changeset', 'a Uint8Array');
    let filter, onConflict;
    if (options !== undefined) {
      object(options, 'options');
      if (options.onConflict !== undefined) onConflict = func(options.onConflict, 'options.onConflict');
      if (options.filter !== undefined) filter = func(options.filter, 'options.filter');
    }
    return binding.applyChangeset(handle, changeset, filter, onConflict);
  }

  createTagStore(maxSize = 1000) {
    this.#opened();
    return new SQLTagStore(kOpen, this, maxSize);
  }

  static [kDb](database) { return database.#opened(); }
}

function DatabaseSync(...args) {
  if (new.target === undefined) throw fail(TypeError, 'ERR_CONSTRUCT_CALL_REQUIRED', 'Cannot call constructor without `new`');
  return ReflectConstruct(Database, args, new.target);
}
DatabaseSync.prototype = Database.prototype;
ObjectDefineProperty(Database.prototype, 'constructor', { __proto__: null, value: DatabaseSync, writable: true, configurable: true });

class Statement {
  #handle;
  #settings;
  #names;
  #generation = 0;

  constructor(key, handle, settings) {
    if (key !== kOpen) throw illegal();
    this.#handle = handle;
    this.#settings = settings;
    this.#names = binding.paramNames(handle);
  }

  #alive() {
    if (!binding.alive(this.#handle)) throw state('statement has been finalized');
    return this.#handle;
  }

  #bindValue(index, value) {
    if (value !== null && typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'string' &&
        !isArrayBufferView(value)) {
      throw fail(TypeError, 'ERR_INVALID_ARG_TYPE', `Provided value cannot be bound to SQLite parameter ${index}.`);
    }
    if (!binding.bind(this.#handle, index, value)) throw fail(TypeError, 'ERR_INVALID_ARG_VALUE', 'BigInt value is too large to bind.');
  }

  // The statement, from its start and with these parameters
  #start(args) {
    const handle = this.#alive();
    this.#generation++;
    binding.reset(handle, true);
    const names = this.#names;
    let first = 0;
    const head = args[0];
    if (isObject(head) && !isArrayBufferView(head) && !ArrayIsArray(head)) {
      first = 1;
      const bare = new SafeMap();
      if (this.#settings.bare) {
        for (let i = 0; i < names.length; i++) {
          if (names[i] === null || names[i][0] === '?') continue;
          const short = StringPrototypeSlice(names[i], 1);
          const other = bare.get(short);
          if (other !== undefined) {
            throw state(`Cannot create bare named parameter '${short}' because of conflicting names '${names[other]}' and '${names[i]}'.`);
          }
          bare.set(short, i);
        }
      }
      const keys = ObjectKeys(head);
      for (let k = 0; k < keys.length; k++) {
        const key = keys[k];
        let at = names.indexOf(key);
        if (at < 0) at = bare.get(key) ?? -1;
        if (at < 0) {
          if (this.#settings.unknown) continue;
          throw state(`Unknown named parameter '${key}'`);
        }
        this.#bindValue(at + 1, head[key]);
      }
    }
    let at = 0;
    for (let i = first; i < args.length; i++) {
      while (at < names.length && names[at] !== null && names[at][0] !== '?') at++;
      this.#bindValue(++at, args[i]);
    }
    return handle;
  }

  #row(handle, columns) {
    const values = binding.row(handle, this.#settings.bigints);
    if (this.#settings.arrays) return values;
    const row = { __proto__: null };
    for (let i = 0; i < values.length; i++) row[columns[i]] = values[i];
    return row;
  }

  all(...args) {
    const handle = this.#start(args);
    const rows = [];
    let columns;
    try {
      while (binding.step(handle)) rows.push(this.#row(handle, columns ??= binding.columnNames(handle)));
    } finally {
      binding.reset(handle, false);
    }
    return rows;
  }

  get(...args) {
    const handle = this.#start(args);
    try {
      return binding.step(handle) ? this.#row(handle, binding.columnNames(handle)) : undefined;
    } finally {
      binding.reset(handle, false);
    }
  }

  run(...args) {
    const handle = this.#start(args);
    try {
      while (binding.step(handle)) { /* rows of a run are not asked for */ }
    } finally {
      binding.reset(handle, false);
    }
    return binding.changes(handle, this.#settings.bigints);
  }

  iterate(...args) {
    const handle = this.#start(args);
    const generation = this.#generation;
    const columns = binding.columnNames(handle);
    let done = false;
    const end = () => ({ __proto__: null, done: true, value: null });
    const iterator = {
      __proto__: globalThis.Iterator.prototype,
      next: () => {
        if (done) return end();
        this.#alive();
        if (generation !== this.#generation) throw state('iterator was invalidated');
        let more;
        try {
          more = binding.step(handle);
          if (more) return { __proto__: null, done: false, value: this.#row(handle, columns) };
        } catch (error) {
          done = true;
          binding.reset(handle, false);
          throw error;
        }
        done = true;
        binding.reset(handle, false);
        return end();
      },
      return: () => {
        if (!done && binding.alive(handle) && generation === this.#generation) binding.reset(handle, false);
        done = true;
        return end();
      },
      [SymbolIterator]() { return this; },
    };
    return iterator;
  }

  columns() { return ArrayFrom(binding.columns(this.#alive()), (c) => ({ __proto__: null, ...c })); }
  get sourceSQL() { return binding.sql(this.#alive()); }
  get expandedSQL() { return binding.expandedSql(this.#alive()); }

  setAllowBareNamedParameters(enabled) {
    this.#alive();
    if (typeof enabled !== 'boolean') throw invalid('allowBareNamedParameters', 'a boolean');
    this.#settings.bare = enabled;
  }

  setAllowUnknownNamedParameters(enabled) {
    this.#alive();
    if (typeof enabled !== 'boolean') throw invalid('enabled', 'a boolean');
    this.#settings.unknown = enabled;
  }

  setReadBigInts(enabled) {
    this.#alive();
    if (typeof enabled !== 'boolean') throw invalid('readBigInts', 'a boolean');
    this.#settings.bigints = enabled;
  }

  setReturnArrays(enabled) {
    this.#alive();
    if (typeof enabled !== 'boolean') throw invalid('returnArrays', 'a boolean');
    this.#settings.arrays = enabled;
  }
}

function StatementSync() { throw illegal(); }
StatementSync.prototype = Statement.prototype;
ObjectDefineProperty(Statement.prototype, 'constructor', { __proto__: null, value: StatementSync, writable: true, configurable: true });

class Session {
  #database;
  #handle;

  constructor(key, database, handle) {
    if (key !== kOpen) throw illegal();
    this.#database = database;
    this.#handle = handle;
  }

  #check() {
    if (!this.#database.isOpen) throw state('database is not open');
    return this.#handle;
  }

  changeset() { return binding.changeset(this.#check(), false); }
  patchset() { return binding.changeset(this.#check(), true); }
  close() { binding.sessionClose(this.#check()); }
  [SymbolDispose]() {
    try {
      this.close();
    } catch {
      // closed before
    }
  }
}

// Statements prepared once per text, the least recently used going first
class SQLTagStore {
  #database;
  #capacity;
  #statements = new SafeMap();

  constructor(key, database, capacity) {
    if (key !== kOpen) throw illegal();
    this.#database = database;
    this.#capacity = capacity;
  }

  #prepared(strings, values) {
    Database[kDb](this.#database);
    if (!ArrayIsArray(strings)) throw invalid('First argument', 'an array of strings (template literal)');
    let sql = '';
    for (let i = 0; i < strings.length; i++) {
      sql += string(strings[i], 'template literal part');
      if (i < values.length) sql += '?';
    }
    let statement = this.#statements.get(sql);
    if (statement !== undefined) this.#statements.delete(sql);
    else statement = this.#database.prepare(sql);
    this.#statements.set(sql, statement);
    if (this.#statements.size > this.#capacity) this.#statements.delete(this.#statements.keys().next().value);
    return statement;
  }

  all(strings, ...values) { return this.#prepared(strings, values).all(...values); }
  get(strings, ...values) { return this.#prepared(strings, values).get(...values); }
  run(strings, ...values) { return this.#prepared(strings, values).run(...values); }
  iterate(strings, ...values) { return this.#prepared(strings, values).iterate(...values); }
  clear() { this.#statements.clear(); }
  get size() { return this.#statements.size; }
  get capacity() { return this.#capacity; }
  get db() { return this.#database; }
}

function backup(sourceDb, path, options = undefined) {
  if (!isObject(sourceDb)) throw invalid('sourceDb', 'an object');
  const handle = Database[kDb](sourceDb);
  const [at] = location(path);
  let source = 'main', target = 'main', rate = 100, progress;
  if (options !== undefined) {
    object(options, 'options');
    if (options.rate !== undefined) rate = integer(options.rate, 'options.rate');
    if (options.source !== undefined) source = string(options.source, 'options.source');
    if (options.target !== undefined) target = string(options.target, 'options.target');
    if (options.progress !== undefined) progress = func(options.progress, 'options.progress');
  }
  return new Promise((resolve, reject) => {
    let job;
    const step = () => {
      try {
        const { done, totalPages, remainingPages } = binding.backupStep(job, rate);
        if (done) return resolve(totalPages);
        progress?.({ totalPages, remainingPages });
        setImmediate(step);
      } catch (error) {
        reject(error);
      }
    };
    try {
      job = binding.backupOpen(handle, at, source, target);
    } catch (error) {
      return reject(error);
    }
    setImmediate(step);
  });
}

module.exports = { __proto__: null, DatabaseSync, StatementSync, Session, backup, constants };
delete module.exports.Session;
