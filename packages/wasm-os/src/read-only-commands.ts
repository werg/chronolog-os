// SPDX-License-Identifier: MIT
//! Plain data, no imports: the shell programs `likelyReadOnlyShellCommand` takes for read-only (a
//! command made of these alone, with no output redirection, runs as a simulation first and is
//! logged only if it wrote). Clients that cannot import the classifier read this list (Tendriller
//! passes `likelyReadOnlyShellCommand` itself where it can). The class decides only where a run
//! starts, never what it may write.

export default Object.freeze({
  /** Programs that only read whatever their arguments. */
  programs: Object.freeze([
    'cd', 'ls', 'll', 'la', 'cat', 'tac', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'stat', 'file', 'du', 'df', 'tree', 'pwd', 'whoami', 'id',
    'groups', 'who', 'w', 'tty', 'ps', 'pgrep', 'uname', 'date', 'echo', 'printf', 'true', 'false', 'test', '[', '[[', 'expr', 'bc',
    'diff', 'cmp', 'comm', 'cut', 'tr', 'paste', 'fmt', 'pr', 'jq', 'help',
    'sha256sum', 'sha1sum', 'md5sum', 'base64', 'realpath', 'readlink', 'basename', 'dirname', 'printenv', 'which',
    'type', 'nproc', 'getconf', 'hostname', 'logname', 'arch', 'locale', 'cksum', 'sha224sum', 'sha384sum', 'sha512sum', 'factor', 'numfmt',
    'tsort', 'join', 'strings', 'cal', 'nl', 'od', 'hexdump', 'xxd', 'zcat', 'zstdcat', 'column', 'fold', 'expand', 'unexpand', 'rev', 'seq', 'less', 'more',
  ]),
  /** Programs that only read with one of these subcommands. */
  subcommands: Object.freeze({
    git: Object.freeze([
      'status', 'log', 'diff', 'show', 'blame', 'ls-files', 'ls-tree', 'cat-file', 'rev-parse', 'rev-list',
      'describe', 'shortlog', 'grep', 'merge-base', 'check-ignore', 'diff-tree', 'diff-files', 'diff-index',
      'name-rev', 'for-each-ref', 'show-ref', 'help',
    ]),
    pkg: Object.freeze(['list', 'ls', 'search', 'info']),
    chronolog: Object.freeze(['query', 'source', 'env', 'proc', 'utc', 'help']),
  }),
  /** `find` reads unless given one of these. */
  findWrites: Object.freeze(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']),
  /** `fd` reads unless given one of these. */
  fdWrites: Object.freeze(['-x', '-X', '--exec', '--exec-batch']),
  /** Programs that only read when invoked solely with `--version` / `--help` (and tool-specific version flags). */
  versionTools: Object.freeze([
    'python', 'python3', 'py', 'node', 'npm', 'npx', 'js', 'cc', 'clang', 'clang++', 'c++', 'gcc', 'g++',
    'sqlite3', 'make', 'sed', 'awk', 'gawk', 'tar', 'gzip', 'gunzip', 'zstd', 'unzstd', 'xz',
    'lua', 'patch', 'wasm-tools', 'tree-sitter', 'wcc', 'rustc', 'cargo', 'oxc', 'nano', 'bc', 'git', 'rg', 'fd', 'jq', 'pkg', 'chronolog',
  ]),
  /** Topics a run may stage writes to when its OS's policy names none (`osWriteCapability`). */
  standardWrites: '^(?:db|sql|source|wm|mail|sudo|requests)(?:/[A-Za-z0-9_.-]+)?$',
})
