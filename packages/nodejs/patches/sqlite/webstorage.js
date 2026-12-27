'use strict';
// Node's Storage (src/node_webstorage.cc): the keys of a table, which are also the object's own properties
const {
  ArrayPrototypeMap, ObjectDefineProperty, Proxy, ReflectDefineProperty,
  ReflectDeleteProperty, ReflectGet, ReflectGetOwnPropertyDescriptor, ReflectHas, ReflectOwnKeys, ReflectSet,
  Symbol, SymbolToStringTag, TypeError,
} = primordials;
const binding = internalBinding('sqlite');

const kConstructorKey = Symbol('webstorage');
const kQuota = 10 * 1024 * 1024;  // bytes of UTF-16, as Node's
const states = new primordials.SafeWeakMap();

function open(location) {
  const db = binding.open(location, 2 | 4, 3000);
  binding.exec(db, 'CREATE TABLE IF NOT EXISTS nodejs_webstorage (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
  return db;
}

function query(state, sql, ...values) {
  state.db ??= open(state.location);
  const statement = binding.prepare(state.db, sql);
  try {
    for (let i = 0; i < values.length; i++) binding.bind(statement, i + 1, values[i]);
    const rows = [];
    while (binding.step(statement)) rows.push(binding.row(statement, false));
    return rows;
  } finally {
    binding.finalize(statement);
  }
}

function stateOf(storage) {
  const state = states.get(storage);
  if (state === undefined) throw new TypeError('Illegal invocation');
  return state;
}

const read = (state, key) => query(state, 'SELECT value FROM nodejs_webstorage WHERE key = ?', key)[0]?.[0];
const keys = (state) => ArrayPrototypeMap(query(state, 'SELECT key FROM nodejs_webstorage ORDER BY rowid'), (row) => row[0]);
function write(state, key, value) {
  const [used] = query(state, 'SELECT coalesce(sum(length(key) + length(value)), 0) * 2 FROM nodejs_webstorage WHERE key != ?', key)[0];
  if (used + (key.length + value.length) * 2 > kQuota) {
    const { DOMException } = internalBinding('messaging');
    throw new DOMException('Setting the value exceeded the quota', 'QuotaExceededError');
  }
  query(state, 'INSERT INTO nodejs_webstorage (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
}
const remove = (state, key) => query(state, 'DELETE FROM nodejs_webstorage WHERE key = ?', key);

class Storage {
  constructor(key, location) {
    if (key !== kConstructorKey) {
      const error = new TypeError('Illegal constructor');
      error.code = 'ERR_ILLEGAL_CONSTRUCTOR';
      throw error;
    }
    const state = { location, db: null };
    const own = (name) => typeof name === 'string' && !(name in Storage.prototype);
    const proxy = new Proxy(this, {
      __proto__: null,
      get: (target, name, receiver) => {
        if (own(name)) {
          const value = read(state, name);
          if (value !== undefined) return value;
        }
        return ReflectGet(target, name, receiver);
      },
      set: (target, name, value, receiver) => {
        if (typeof name !== 'string') return ReflectSet(target, name, value, receiver);
        write(state, name, `${value}`);
        return true;
      },
      has: (target, name) => ReflectHas(target, name) || (typeof name === 'string' && read(state, name) !== undefined),
      deleteProperty: (target, name) => {
        if (typeof name !== 'string') return ReflectDeleteProperty(target, name);
        remove(state, name);
        return true;
      },
      defineProperty: (target, name, descriptor) => {
        if (typeof name !== 'string') return ReflectDefineProperty(target, name, descriptor);
        if (!('value' in descriptor)) return false;
        write(state, name, `${descriptor.value}`);
        return true;
      },
      getOwnPropertyDescriptor: (target, name) => {
        if (own(name)) {
          const value = read(state, name);
          if (value !== undefined) return { __proto__: null, value, writable: true, enumerable: true, configurable: true };
        }
        return ReflectGetOwnPropertyDescriptor(target, name);
      },
      ownKeys: (target) => [...keys(state).filter((name) => !(name in Storage.prototype)), ...ReflectOwnKeys(target)],
    });
    states.set(proxy, state);
    states.set(this, state);
    return proxy;
  }

  get length() { return keys(stateOf(this)).length; }
  key(index) {
    if (arguments.length < 1) throw missing('key', 1);
    return keys(stateOf(this))[index >>> 0] ?? null;
  }
  getItem(key) {
    if (arguments.length < 1) throw missing('getItem', 1);
    return read(stateOf(this), `${key}`) ?? null;
  }
  setItem(key, value) {
    if (arguments.length < 2) throw missing('setItem', 2);
    write(stateOf(this), `${key}`, `${value}`);
  }
  removeItem(key) {
    if (arguments.length < 1) throw missing('removeItem', 1);
    remove(stateOf(this), `${key}`);
  }
  clear() { query(stateOf(this), 'DELETE FROM nodejs_webstorage'); }
}

function missing(method, count) {
  const error = new TypeError(`Failed to execute '${method}' on 'Storage': ${count} argument${count > 1 ? 's' : ''} required, but only fewer present.`);
  return error;
}

for (const name of ['length', 'key', 'getItem', 'setItem', 'removeItem', 'clear']) {
  ObjectDefineProperty(Storage.prototype, name, { __proto__: null, enumerable: true });
}
ObjectDefineProperty(Storage.prototype, SymbolToStringTag, { __proto__: null, configurable: true, value: 'Storage' });

module.exports = { Storage, kConstructorKey };
