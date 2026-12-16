# SPDX-License-Identifier: MIT
"""Zero-setup pytest-compatible test runner for Chronolog OS (delegates to real pytest if installed)."""
import contextlib, importlib.util, inspect, io, os, pathlib, re, shutil, sys, tempfile, traceback, types


class _Skip(Exception):
    pass


class _RaisesCtx:
    def __init__(self, expected, match=None):
        self.expected = expected
        self.match = match
        self.value = None

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, _tb):
        if exc_type is None:
            raise AssertionError(f'DID NOT RAISE {self.expected}')
        if not issubclass(exc_type, self.expected):
            return False
        self.value = exc
        if self.match is not None and not re.search(self.match, str(exc)):
            raise AssertionError(f'Regex {self.match!r} did not match {str(exc)!r}')
        return True


class _Mark:
    @staticmethod
    def parametrize(argnames, argvalues):
        names = [a.strip() for a in argnames.split(',')] if isinstance(argnames, str) else list(argnames)
        def deco(fn):
            fn._cl_params = getattr(fn, '_cl_params', []) + [(names, list(argvalues))]
            return fn
        return deco

    @staticmethod
    def skip(reason=''):
        def deco(fn):
            fn._cl_skip = reason or 'skipped'
            return fn
        return deco

    @staticmethod
    def skipif(cond, reason=''):
        return _Mark.skip(reason) if cond else (lambda fn: fn)

    def __getattr__(self, _name):
        return lambda *a, **kw: (a[0] if len(a) == 1 and callable(a[0]) and not kw else (lambda fn: fn))


class _MonkeyPatch:
    def __init__(self):
        self._undo = []

    def setattr(self, obj, name, val):
        had = hasattr(obj, name)
        old = getattr(obj, name, None)
        setattr(obj, name, val)
        self._undo.append(lambda: setattr(obj, name, old) if had else delattr(obj, name))

    def setenv(self, key, val):
        old = os.environ.get(key)
        os.environ[key] = str(val)
        self._undo.append(lambda: os.environ.pop(key, None) if old is None else os.environ.__setitem__(key, old))

    def delenv(self, key, raising=True):
        if key not in os.environ:
            if raising:
                raise KeyError(key)
            return
        old = os.environ.pop(key)
        self._undo.append(lambda: os.environ.__setitem__(key, old))

    def undo(self):
        for fn in reversed(self._undo):
            fn()


def _install_pytest_shim(force=False):
    if not force:
        if 'pytest' in sys.modules:
            return
        try:
            import pytest as _real  # noqa: F401
            return
        except ImportError:
            pass
    mod = types.ModuleType('pytest')
    mod.raises = lambda exc, match=None: _RaisesCtx(exc, match)
    mod.skip = lambda msg='': (_ for _ in ()).throw(_Skip(msg))
    mod.fail = lambda msg='': (_ for _ in ()).throw(AssertionError(msg))
    mod.approx = lambda expected, rel=1e-6, abs=1e-12: type('Approx', (), {'__eq__': lambda _s, v: builtins_abs(v - expected) <= max(rel * builtins_abs(expected), abs)})()
    mod.mark = _Mark()
    def fixture(fn=None, **_kw):
        def deco(f):
            f._cl_fixture = True
            return f
        return deco(fn) if fn is not None else deco
    mod.fixture = fixture
    sys.modules['pytest'] = mod


builtins_abs = abs


def _discover(paths, cwd):
    files = []
    targets = paths or [cwd]
    for raw in targets:
        p = raw if os.path.isabs(raw) else os.path.join(cwd, raw)
        if os.path.isfile(p):
            files.append(p)
        elif os.path.isdir(p):
            for root, dirs, names in os.walk(p):
                dirs[:] = sorted(d for d in dirs if d not in ('.git', '__pycache__', 'node_modules', '.venv'))
                for n in sorted(names):
                    if (n.startswith('test_') or n.endswith('_test.py')) and n.endswith('.py'):
                        files.append(os.path.join(root, n))
    return files


def _expand_cases(fn):
    params = getattr(fn, '_cl_params', None)
    if not params:
        return [('', {})]
    cases = [('', {})]
    for names, values in params:
        nxt = []
        for label, base in cases:
            for v in values:
                row = dict(base)
                if len(names) == 1:
                    row[names[0]] = v
                    tag = repr(v)
                else:
                    for k, item in zip(names, v):
                        row[k] = item
                    tag = '-'.join(repr(x) for x in v)
                nxt.append((f'{label}-{tag}' if label else tag, row))
        cases = nxt
    return cases


def main(argv=None, cwd=None, builtin_only=False):
    args = list(sys.argv[1:] if argv is None else argv)
    if not builtin_only:
        try:
            import pytest as real_pytest
            if hasattr(real_pytest, 'console_main'):
                prev = os.getcwd()
                try:
                    if cwd:
                        os.chdir(cwd)
                    sys.argv = ['pytest', *args]
                    return int(real_pytest.main(args))
                finally:
                    os.chdir(prev)
        except ImportError:
            pass
    _install_pytest_shim(force=builtin_only)
    cwd = cwd or os.getcwd()
    expr, verbose, quiet, exitfirst, paths = None, False, False, False, []
    i = 0
    while i < len(args):
        a = args[i]
        if a == '-k' and i + 1 < len(args):
            expr = args[i + 1]; i += 2; continue
        if a in ('-v', '--verbose'): verbose = True
        elif a in ('-q', '--quiet'): quiet = True
        elif a in ('-x', '--exitfirst'): exitfirst = True
        elif not a.startswith('-'): paths.append(a)
        i += 1
    files = _discover(paths, cwd)
    if not files:
        print('collected 0 items')
        return 5
    if cwd not in sys.path:
        sys.path.insert(0, cwd)
    passed = failed = skipped = 0
    for fp in files:
        spec = importlib.util.spec_from_file_location('_cl_t_' + os.path.basename(fp)[:-3], fp)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        fixtures = {k: v for k, v in vars(mod).items() if callable(v) and getattr(v, '_cl_fixture', False)}
        items = []
        for k, v in vars(mod).items():
            if k.startswith('test_') and callable(v):
                items.append((k, v))
            elif k.startswith('Test') and isinstance(v, type):
                inst = v()
                for mk in dir(inst):
                    if mk.startswith('test_') and callable(getattr(inst, mk)):
                        items.append((f'{k}::{mk}', getattr(inst, mk)))
        for name, fn in items:
            for suffix, bound in _expand_cases(fn):
                full_name = f'{os.path.relpath(fp, cwd)}::{name}' + (f'[{suffix}]' if suffix else '')
                if expr and expr not in full_name:
                    continue
                if getattr(fn, '_cl_skip', None):
                    skipped += 1
                    if verbose: print(f'{full_name} SKIPPED ({fn._cl_skip})')
                    continue
                mp, cleanups, kwargs = _MonkeyPatch(), [], dict(bound)
                out_buf, err_buf = io.StringIO(), io.StringIO()
                sig = inspect.signature(fn)
                for p in sig.parameters:
                    if p in kwargs: continue
                    if p == 'tmp_path':
                        td = tempfile.mkdtemp(prefix='pytest-')
                        cleanups.append(lambda d=td: shutil.rmtree(d, ignore_errors=True))
                        kwargs[p] = pathlib.Path(td)
                    elif p == 'monkeypatch':
                        kwargs[p] = mp
                    elif p == 'capsys':
                        kwargs[p] = type('Capsys', (), {'readouterr': lambda _s: types.SimpleNamespace(out=out_buf.getvalue(), err=err_buf.getvalue())})()
                    elif p in fixtures:
                        res = fixtures[p]()
                        if inspect.isgenerator(res):
                            kwargs[p] = next(res)
                            cleanups.append(lambda g=res: next(g, None))
                        else:
                            kwargs[p] = res
                try:
                    with contextlib.redirect_stdout(out_buf), contextlib.redirect_stderr(err_buf):
                        fn(**kwargs)
                    passed += 1
                    if verbose: print(f'{full_name} PASSED')
                    elif not quiet: sys.stdout.write('.')
                except _Skip as s:
                    skipped += 1
                    if verbose: print(f'{full_name} SKIPPED ({s})')
                except BaseException:
                    failed += 1
                    if verbose: print(f'{full_name} FAILED')
                    elif not quiet: sys.stdout.write('F')
                    print(f'\n___ {full_name} ___\n' + traceback.format_exc())
                    if exitfirst:
                        break
                finally:
                    mp.undo()
                    for c in reversed(cleanups):
                        c()
            if failed and exitfirst:
                break
        if failed and exitfirst:
            break
    if not verbose and not quiet:
        print()
    print(f'{passed} passed, {failed} failed, {skipped} skipped')
    return 1 if failed else 0


if __name__ == '__main__':
    raise SystemExit(main())
