// SPDX-License-Identifier: MIT
//! Plain data, no imports: the shell programs `likelyReadOnlyShellCommand` takes for read-only (a
//! command made of these alone, with no output redirection, runs as a simulation first and is
//! logged only if it wrote). Clients that cannot import the classifier read this list (Tendriller
//! passes `likelyReadOnlyShellCommand` itself where it can). The class decides only where a run
//! starts, never what it may write.

export default Object.freeze({
  /** Programs that only read whatever their arguments. */
  programs: Object.freeze([
    'cd', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'stat', 'file', 'du', 'df', 'tree', 'pwd', 'whoami', 'id',
    'uname', 'date', 'echo', 'printf', 'true', 'false', 'test', '[', 'diff', 'cmp', 'comm', 'cut', 'tr', 'jq',
    'sha256sum', 'sha1sum', 'md5sum', 'base64', 'realpath', 'readlink', 'basename', 'dirname', 'printenv', 'which',
    'type', 'nproc', 'getconf', 'hostname', 'logname', 'arch', 'locale', 'cksum', 'sha224sum', 'sha384sum', 'sha512sum', 'factor', 'numfmt',
    'tsort', 'join', 'strings', 'cal', 'nl', 'od', 'hexdump', 'xxd', 'zcat', 'zstdcat', 'column', 'fold', 'expand', 'rev', 'seq', 'less', 'more',
  ]),
  /** Programs that only read with one of these subcommands. */
  subcommands: Object.freeze({
    git: Object.freeze(['status', 'log', 'diff', 'show', 'blame', 'ls-files', 'rev-parse', 'describe', 'shortlog', 'grep']),
    pkg: Object.freeze(['list', 'ls', 'search', 'info']),
  }),
  /** `find` reads unless given one of these. */
  findWrites: Object.freeze(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls']),
  /** Topics a run may stage writes to when its OS's policy names none (`osWriteCapability`). */
  standardWrites: '^(?:db|sql|source|wm|mail|sudo)(?:/[A-Za-z0-9_.-]+)?$',
})
