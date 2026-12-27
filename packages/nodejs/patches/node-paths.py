# Paths are taken apart by the engine's own string functions, not one character after the other: that takes an interpreter 100 times as long
# as V8's compiler, and it was half of what a program with many modules did until it began. The answers are the same (test/paths.cjs)
sub('lib/path.js',('''function normalizeString(path, allowAboveRoot, separator, isPathSeparator) {
''','''function normalizeString(path, allowAboveRoot, separator, isPathSeparator) {
  if (separator === '/') {
    // Nothing in it to resolve
    if (StringPrototypeIndexOf(path, '/.') === -1 && StringPrototypeIndexOf(path, '//') === -1 && path[0] !== '.') {
      const from = path[0] === '/' ? 1 : 0;
      const end = path.length > 1 && path[path.length - 1] === '/' ? path.length - 1 : path.length;
      return from === 0 && end === path.length ? path : StringPrototypeSlice(path, from, end);
    }
    const parts = StringPrototypeSplit(path, '/');
    const kept = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === '' || part === '.') continue;
      if (part !== '..') ArrayPrototypePush(kept, part);
      else if (kept.length > 0 && kept[kept.length - 1] !== '..') kept.length--;
      else if (allowAboveRoot) ArrayPrototypePush(kept, '..');
    }
    return ArrayPrototypeJoin(kept, '/');
  }
'''))
s=open('lib/path.js').read()
i=s.index('const posix = {'); posix=s[i:]
def one(a,b):
    global posix
    assert posix.count(a)==1,a; posix=posix.replace(a,b)
one('''    const hasRoot = StringPrototypeCharCodeAt(path, 0) === CHAR_FORWARD_SLASH;
    let end = -1;
    let matchedSlash = true;
    for (let i = path.length - 1; i >= 1; --i) {
''','''    const hasRoot = StringPrototypeCharCodeAt(path, 0) === CHAR_FORWARD_SLASH;
    let end = -1;
    let matchedSlash = true;
    if (path[path.length - 1] !== '/') {
      const slash = StringPrototypeLastIndexOf(path, '/');
      if (slash > 0) end = slash;
    } else for (let i = path.length - 1; i >= 1; --i) {
''')
one('''      return StringPrototypeSlice(path, start, end);
    }
    for (let i = path.length - 1; i >= 0; --i) {
''','''      return StringPrototypeSlice(path, start, end);
    }
    if (path.length > 0 && path[path.length - 1] !== '/')
      return StringPrototypeSlice(path, StringPrototypeLastIndexOf(path, '/') + 1);
    for (let i = path.length - 1; i >= 0; --i) {
''')
a=posix.index('    const fromStart = 1;\n'); b=posix.index('    return `${out}${StringPrototypeSlice(to, toStart + lastCommonSep)}`;\n',a)
posix=posix[:a]+'''    const left = from === '/' ? [] : StringPrototypeSplit(from, '/');
    const right = to === '/' ? [] : StringPrototypeSplit(to, '/');
    let same = 0;
    while (same < left.length && same < right.length && left[same] === right[same]) same++;
    // Before the first '/' of each but the root is an empty part
    if (same === 0) {
      if (left.length === 0) return StringPrototypeSlice(to, 1);
      return StringPrototypeSlice(StringPrototypeRepeat('/..', left.length - 1), 1);
    }
    const up = StringPrototypeSlice(StringPrototypeRepeat('/..', left.length - same), 1);
    const down = ArrayPrototypeJoin(ArrayPrototypeSlice(right, same), '/');
    return up === '' ? down : down === '' ? up : `${up}/${down}`;
'''+posix[b:].split('\n',1)[1]
open('lib/path.js','w').write(s[:i]+posix)
L='lib/internal/modules/cjs/loader.js'
s=open(L).read()
a=s.index('''    for (let i = from.length - 1, p = 0, last = from.length; i >= 0; --i) {
      const code = StringPrototypeCharCodeAt(from, i);
      if (code === CHAR_FORWARD_SLASH) {'''); b=s.index('    // Append /node_modules to handle root paths.\n',a)
s=s[:a]+'''    for (let last = from.length; last > 0;) {
      const slash = StringPrototypeLastIndexOf(from, '/', last - 1);
      if (StringPrototypeSlice(from, slash + 1, last) !== 'node_modules')
        ArrayPrototypePush(paths, StringPrototypeSlice(from, 0, last) + '/node_modules');
      last = slash;
    }

'''+s[b:]
if 'StringPrototypeLastIndexOf,' not in s: s=s.replace('  StringPrototypeIndexOf,\n','  StringPrototypeIndexOf,\n  StringPrototypeLastIndexOf,\n',1)
open(L,'w').write(s)
# The C library follows links in one call. What it refuses, the walk below refuses in Node's words
sub('lib/fs.js',('''  const seenLinks = new SafeMap();
  const knownHard = new SafeSet();
  const original = p;

  // Current character position in p
  let pos;
  // The partial path so far, including a trailing slash if any
  let current;
  // The partial path without a trailing slash (except when pointing at a root)
  let base;
  // The partial path scanned in the previous round, with slash
  let previous;

  // Skip over roots
  current = base = splitRoot(p);
  pos = current.length;

  // On windows, check that the root exists. On unix there is no need.
  if (isWindows) {
    const out = binding.lstat(''','''  try {
    const real = binding.realpath(p);
    cache?.set(p, real);
    return encodeRealpathResult(real, options);
  } catch {
    // Continue regardless of error.
  }

  const seenLinks = new SafeMap();
  const knownHard = new SafeSet();
  const original = p;

  // Current character position in p
  let pos;
  // The partial path so far, including a trailing slash if any
  let current;
  // The partial path without a trailing slash (except when pointing at a root)
  let base;
  // The partial path scanned in the previous round, with slash
  let previous;

  // Skip over roots
  current = base = splitRoot(p);
  pos = current.length;

  // On windows, check that the root exists. On unix there is no need.
  if (isWindows) {
    const out = binding.lstat('''))
