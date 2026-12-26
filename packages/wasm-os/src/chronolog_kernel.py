# SPDX-License-Identifier: MIT
"""Chronolog notebook kernel: runs one cell per request, as Jupyter does.

The kernel is an ordinary Chronolog OS process. Each request is one line of
JSON on stdin; each reply is one framed line on stdout:

    request  {"id": "...", "op": "execute", "cell": "...", "source": "..."}
    reply    "\\x1echronolog-kernel/1 " + JSON + "\\n"

A reply carries the execution count, the status and the cell's outputs as
nbformat 4 output dictionaries, in the order the cell produced them: streams,
display data, the execute result and errors with tracebacks. Between requests
the state (variables, imports, the random generator) lives in the process
checkpoint. Time and randomness come from the operation that runs the cell,
so every replica that re-executes it gets the same outputs.

`boot()` and `step()` follow chronolog_ipython: `step()` handles the input that
is available and returns without blocking, so a host may suspend, resume or
fork the process between steps. IPython runs the cells when it is mounted;
otherwise the standard library runs them.
"""
import ast
import base64
import builtins
import json
import linecache
import os
import pprint
import sys
import traceback

PROTOCOL = 'chronolog-kernel/1'
MARK = '\x1e' + PROTOCOL + ' '
# A reply stays well inside the per-step frame and stdout budgets. Larger
# outputs are replaced by a short notice rather than dropped silently.
MAX_REPLY = 256 * 1024
MAX_STREAM = 64 * 1024
MAX_STREAM_PROGRESS = 32 * 1024
STREAM_FLUSH_CHARS = 256
MAX_SOURCE = 64 * 1024
MIME_ORDER = (
    ('_repr_html_', 'text/html'),
    ('_repr_markdown_', 'text/markdown'),
    ('_repr_svg_', 'image/svg+xml'),
    ('_repr_png_', 'image/png'),
    ('_repr_jpeg_', 'image/jpeg'),
    ('_repr_latex_', 'text/latex'),
    ('_repr_json_', 'application/json'),
)
BINARY = ('image/png', 'image/jpeg')


class Outputs:
    """Collects one cell's outputs in nbformat 4 form."""

    def __init__(self):
        self.items = []
        self.size = 0
        self.clipped = False

    def stream(self, name, text):
        if not text:
            return
        last = self.items[-1] if self.items else None
        if last is not None and last['output_type'] == 'stream' and last['name'] == name:
            if len(last['text']) >= MAX_STREAM:
                self.clipped = True
                return
            last['text'] += text[:MAX_STREAM - len(last['text'])]
            if len(last['text']) >= MAX_STREAM:
                self.clipped = True
            return
        self.items.append({'output_type': 'stream', 'name': name, 'text': text[:MAX_STREAM]})

    def display(self, data, metadata=None, transient=None):
        item = {'output_type': 'display_data', 'data': data, 'metadata': metadata or {}}
        display_id = (transient or {}).get('display_id')
        if display_id:
            item['transient'] = {'display_id': str(display_id)}
        self.items.append(item)

    def result(self, count, data, metadata=None):
        self.items.append({'output_type': 'execute_result', 'execution_count': count,
                           'data': data, 'metadata': metadata or {}})

    def error(self, ename, evalue, lines):
        lines = list(lines)
        hint = missing_hint(ename, evalue)
        if hint:
            lines.append(hint)
        self.items.append({'output_type': 'error', 'ename': ename, 'evalue': evalue,
                           'traceback': lines})

    def clear(self):
        self.items = []


class Stream:
    """sys.stdout and sys.stderr while a cell runs."""

    def __init__(self, outputs, name, emit=None):
        self.outputs = outputs
        self.name = name
        self.encoding = 'utf-8'
        self.errors = 'replace'
        self._emit = emit
        self._buf = []
        self._buf_len = 0

    def _drain(self):
        if not self._buf or self._emit is None:
            return
        chunk = ''.join(self._buf)
        self._buf.clear()
        self._buf_len = 0
        self._emit(self.name, chunk)

    def write(self, text):
        if not isinstance(text, str):
            raise TypeError('write() argument must be str, not ' + type(text).__name__)
        self.outputs.stream(self.name, text)
        if self._emit is not None and text:
            self._buf.append(text)
            self._buf_len += len(text)
            if '\n' in text or self._buf_len >= STREAM_FLUSH_CHARS:
                self._drain()
        return len(text)

    def writelines(self, lines):
        for line in lines:
            self.write(line)

    def flush(self):
        self._drain()

    def isatty(self):
        return False

    def writable(self):
        return True

    def fileno(self):
        raise OSError('a notebook cell stream has no file descriptor')


def encode(value):
    # IPython formatters return image bytes; nbformat stores them as base64.
    if isinstance(value, (bytes, bytearray, memoryview)):
        return base64.b64encode(bytes(value)).decode('ascii')
    return str(value)


def jsonable(value):
    return json.loads(json.dumps(value, default=encode))


def plain_text(value):
    if isinstance(value, (dict, list, tuple, set, frozenset)):
        try:
            return pprint.pformat(value, sort_dicts=False)
        except Exception:
            pass
    return repr(value)


def mime_bundle(value):
    """The richest representations an object offers, as Jupyter collects them."""
    data, metadata = {}, {}
    method = getattr(value, '_repr_mimebundle_', None)
    if callable(method) and not isinstance(value, type):
        found = method(include=None, exclude=None)
        if isinstance(found, tuple):
            found, extra = found
            metadata.update(extra or {})
        data.update(found or {})
    for name, mime in MIME_ORDER:
        if mime in data:
            continue
        method = getattr(value, name, None)
        if not callable(method) or isinstance(value, type):
            continue
        found = method()
        if isinstance(found, tuple):
            found, extra = found
            if extra:
                metadata[mime] = extra
        if found is None:
            continue
        if mime in BINARY and isinstance(found, (bytes, bytearray)):
            found = base64.b64encode(bytes(found)).decode('ascii')
        elif mime == 'application/json':
            found = jsonable(found)
        data[mime] = found
    data.setdefault('text/plain', plain_text(value))
    return data, metadata


class Kernel:
    implementation = 'python'

    def __init__(self):
        self.count = 0
        self.namespace = {'__name__': '__main__', '__builtins__': builtins}
        self.namespace['display'] = self.display
        self.namespace['In'] = ['']
        self.namespace['Out'] = {}
        self.outputs = None
        # A cell cannot wait for input: the next stdin line is the next request.
        builtins.input = self.no_input

    @staticmethod
    def no_input(prompt=''):
        raise RuntimeError('input() cannot wait inside a cell here; assign the value in the next cell instead')

    def display(self, *values, raw=False, metadata=None, **_):
        if self.outputs is None:
            raise RuntimeError('display() is only available while a cell runs')
        for value in values:
            if raw:
                self.outputs.display(dict(value), metadata)
            else:
                data, found = mime_bundle(value)
                self.outputs.display(data, metadata or found)

    def error(self, outputs, error, filename):
        lines = traceback.format_exception(type(error), error, error.__traceback__)
        # Keep the user's frames: drop the driver's own lines before the cell.
        start = next((i for i, line in enumerate(lines) if filename in line), None)
        if start is not None and lines and lines[0].startswith('Traceback'):
            lines = [lines[0]] + lines[start:]
        lines = [line.rstrip('\n') for line in lines]
        outputs.error(type(error).__name__, str(error), lines)

    def run(self, source, outputs):
        self.count += 1
        count = self.count
        filename = '<cell [%d]>' % count
        self.namespace['In'].append(source)
        linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
        try:
            tree = ast.parse(source, filename, 'exec')
        except SyntaxError as error:
            outputs.error(type(error).__name__, str(error),
                          [line.rstrip('\n') for line in traceback.format_exception_only(type(error), error)])
            return count, 'error'
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr) and not source.rstrip().endswith(';'):
            last = ast.Expression(tree.body.pop().value)
        try:
            exec(compile(tree, filename, 'exec'), self.namespace)
            if last is not None:
                value = eval(compile(last, filename, 'eval'), self.namespace)
                if value is not None:
                    self.namespace['___'] = self.namespace.get('__')
                    self.namespace['__'] = self.namespace.get('_')
                    self.namespace['_'] = value
                    self.namespace['_%d' % count] = value
                    self.namespace['Out'][count] = value
                    data, metadata = mime_bundle(value)
                    outputs.result(count, data, metadata)
        except BaseException as error:  # SystemExit and KeyboardInterrupt end the cell, not the kernel.
            self.error(outputs, error, filename)
            return count, 'error'
        return count, 'ok'


_FAST_PRIMITIVES = (int, float, str, bool, bytes, complex)


def _is_fast_plain_python(source):
    """True when `source` has no IPython magics, shell escapes, help queries, or autocall prefixes."""
    if not source or not source.strip():
        return True
    for raw_line in source.splitlines():
        s = raw_line.strip()
        if not s or s.startswith('#'):
            continue
        if s[0] in ('%', '!', '?', ';', ',', '/') or s.endswith('?'):
            return False
    return True


class IPythonKernel:
    implementation = 'ipython'

    def __init__(self):
        os.environ.setdefault('IPYTHONDIR', '/tmp/ipython')
        from traitlets.config import Config
        from IPython.core.displayhook import DisplayHook
        from IPython.core.displaypub import DisplayPublisher
        from chronolog_ipython import _no_input, _shell_class
        kernel = self

        class Publisher(DisplayPublisher):
            def publish(self, data, metadata=None, source=None, *, transient=None, update=False, **_):
                kernel.outputs.display(jsonable(data), jsonable(metadata or {}), transient)

            def clear_output(self, wait=False):
                kernel.outputs.clear()

        class Hook(DisplayHook):
            def start_displayhook(self):
                pass

            def write_output_prompt(self):
                pass

            def write_format_data(self, format_dict, md_dict=None):
                kernel.outputs.result(self.prompt_count, jsonable(format_dict), jsonable(md_dict or {}))

            def finish_displayhook(self):
                pass

        class Shell(_shell_class()):
            def _showtraceback(self, etype, evalue, stb):
                kernel.outputs.error(getattr(etype, '__name__', str(etype)), str(evalue), stb)

            def enable_gui(self, gui=None):
                pass

        config = Config()
        config.HistoryManager.enabled = False
        config.InteractiveShell.autocall = 0
        colors = 'nocolor' if os.environ.get('NO_COLOR') else 'linux'
        self.shell = Shell.instance(config=config, colors=colors, displayhook_class=Hook, display_pub_class=Publisher)
        builtins.input = _no_input
        self.outputs = None

    @property
    def count(self):
        return self.shell.execution_count - 1

    def _run_fast(self, source, outputs):
        """Fast plain-Python eval bypassing IPython input transformers for routine cells.
        Returns `(count, status)` on handled cells or `None` to fall back to `shell.run_cell`."""
        if not _is_fast_plain_python(source):
            return None
        callbacks = getattr(getattr(self.shell, 'events', None), 'callbacks', None)
        if callbacks and (callbacks.get('pre_run_cell') or callbacks.get('pre_execute')):
            return None
        count = self.shell.execution_count
        filename = '<ipython-input-%d>' % count
        try:
            tree = ast.parse(source, filename, 'exec')
        except SyntaxError:
            # Inline magics (`x = !ls`, `x = %pwd`), top-level `await`, or syntax errors
            # all fall back to IPython for identical transform & error rendering.
            return None
        self.shell.execution_count = count + 1
        ns = self.shell.user_ns
        in_list = ns.get('In')
        if isinstance(in_list, list):
            in_list.append(source)
        ns['_iii'] = ns.get('_ii', '')
        ns['_ii'] = ns.get('_i', '')
        ns['_i'] = source
        ns['_i%d' % count] = source
        linecache.cache[filename] = (len(source), None, source.splitlines(True), filename)
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr) and not source.rstrip().endswith(';'):
            last = ast.Expression(tree.body.pop().value)
        try:
            if tree.body:
                exec(compile(tree, filename, 'exec'), ns)
            if last is not None:
                value = eval(compile(last, filename, 'eval'), ns)
                if value is not None:
                    ns['___'] = ns.get('__')
                    ns['__'] = ns.get('_')
                    ns['_'] = value
                    ns['_%d' % count] = value
                    out_dict = ns.get('Out')
                    if isinstance(out_dict, dict):
                        out_dict[count] = value
                    if type(value) in _FAST_PRIMITIVES:
                        outputs.result(count, {'text/plain': repr(value)}, {})
                    else:
                        hook = self.shell.displayhook
                        hook.prompt_count = count
                        hook(value)
            post_cbs = callbacks.get('post_run_cell') if callbacks else None
            if post_cbs:
                for cb in list(post_cbs):
                    try:
                        cb(None)
                    except TypeError:
                        cb()
            elif 'matplotlib.pyplot' in sys.modules:
                flush_figures(outputs)
        except BaseException:
            self.shell.showtraceback()
            return count, 'error'
        return count, 'ok'

    def run(self, source, outputs):
        fast = self._run_fast(source, outputs)
        if fast is not None:
            return fast
        result = self.shell.run_cell(source, store_history=True, silent=False)
        count = result.execution_count
        return count, 'ok' if result.success else 'error'


def make_kernel():
    if os.environ.get('CHRONOLOG_KERNEL_IPYTHON', '1') != '0':
        try:
            return IPythonKernel()
        except Exception as error:
            sys.__stderr__.write('IPython did not start (%s: %s), so this kernel has no magics\n' % (type(error).__name__, error))
    return Kernel()


def frame(reply):
    def dump(value):
        return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False, default=encode)
    try:
        text = dump(reply)
        notice = 'The outputs of this cell exceed %d KiB and were not kept.\n' % (MAX_REPLY // 1024)
    except (TypeError, ValueError) as error:
        text, notice = None, 'The outputs of this cell are not valid JSON: %s\n' % error
    if text is None or len(text) > MAX_REPLY:
        reply = dict(reply, outputs=[{'output_type': 'stream', 'name': 'stderr', 'text': notice}], clipped=True)
        text = dump(reply)
    return MARK + text + '\n'


def progress(request_id, cell, event):
    """A progress frame while a cell runs (pip's requests): written at once, so a host sees it
    in the step where the cell waits for its owner's HTTP receipt."""
    sys.__stdout__.write(frame(dict(event, type='progress', id=request_id, cell=cell)))
    sys.__stdout__.flush()


def flush_figures(outputs):
    """The plain kernel's inline plots: each open pyplot figure as a PNG, then closed, as
    matplotlib-inline does for IPython after every cell."""
    pyplot = sys.modules.get('matplotlib.pyplot')
    if pyplot is None:
        return
    import io
    for number in pyplot.get_fignums():
        figure = pyplot.figure(number)
        image = io.BytesIO()
        figure.savefig(image, format='png', bbox_inches='tight')
        outputs.display({'image/png': base64.b64encode(image.getvalue()).decode('ascii'),
                         'text/plain': '<Figure %s>' % number}, {})
    pyplot.close('all')


# What to say when a cell imports a library this OS does not have yet.
MISSING_HINTS = {
    'matplotlib': 'matplotlib',
    'numpy': 'numpy',
    'pandas': 'pandas',
    'PIL': 'pillow',
}


def missing_hint(ename, evalue):
    """A line under a ModuleNotFoundError for a library a notebook usually expects."""
    if ename != 'ModuleNotFoundError':
        return None
    name = str(evalue).partition("'")[2].partition("'")[0].split('.')[0]
    project = MISSING_HINTS.get(name)
    if project is None:
        return None
    return ('%s is not installed in this OS. Run %%pip install %s: it installs from the image\'s '
            'wasm32-wasi wheels when the image has them, and otherwise says why it cannot.' % (name, project))


def refusal(request_id, message):
    return {'type': 'refused', 'id': request_id, 'message': message}


def handle(kernel, line):
    """One request line in, one reply dictionary out."""
    try:
        request = json.loads(line)
    except ValueError:
        return refusal(None, 'The request is not JSON.')
    if not isinstance(request, dict):
        return refusal(None, 'The request is not an object.')
    request_id = request.get('id')
    if not isinstance(request_id, str) or not 0 < len(request_id) <= 128:
        return refusal(None, 'The request has no id.')
    if request.get('op') != 'execute':
        return refusal(request_id, 'Unknown kernel operation.')
    source, cell = request.get('source'), request.get('cell')
    if not isinstance(source, str) or len(source) > MAX_SOURCE:
        return refusal(request_id, 'A cell source is text of at most %d KiB.' % (MAX_SOURCE // 1024))
    if not isinstance(cell, str) or not 0 < len(cell) <= 64:
        return refusal(request_id, 'The request names no cell.')
    # Deterministic post-fork PRNG hygiene: a kernel forked from a shared booted template receives
    # an explicit signed seed on its first cell so sibling forks never draw identical random values.
    reseed = request.get('reseed')
    if isinstance(reseed, str) and 0 < len(reseed) <= 128:
        import random
        random.seed(reseed)
    outputs = Outputs()
    emit_stream = None
    if request.get('stream') is True:
        streamed = [0]

        def emit_stream(name, text):
            if not text or streamed[0] >= MAX_STREAM_PROGRESS:
                return
            chunk = text[:MAX_STREAM_PROGRESS - streamed[0]]
            if not chunk:
                return
            streamed[0] += len(chunk)
            progress(request_id, cell, {'event': 'stream', 'name': name, 'text': chunk})

    saved = sys.stdout, sys.stderr
    sys.stdout = Stream(outputs, 'stdout', emit_stream)
    sys.stderr = Stream(outputs, 'stderr', emit_stream)
    kernel.outputs = outputs
    # pip's requests are reported while the cell runs, the first %pip of a session included
    # (chronolog_pip itself imports nothing until pip runs).
    try:
        import chronolog_pip as pip
    except ImportError:
        pip = None
    if pip is not None:
        pip.reporter = lambda event: progress(request_id, cell, event)
    try:
        count, status = kernel.run(source, outputs)
        if kernel.implementation == 'python':
            flush_figures(outputs)
    finally:
        if pip is not None:
            pip.reporter = None
        kernel.outputs = None
        sys.stdout, sys.stderr = saved
    reply = {'type': 'execute_reply', 'id': request_id, 'cell': cell, 'status': status,
             'execution_count': count, 'outputs': outputs.items}
    if outputs.clipped:
        reply['clipped'] = True
    errors = [item for item in outputs.items if item['output_type'] == 'error']
    if status == 'error' and errors:
        reply.update(ename=errors[-1]['ename'], evalue=errors[-1]['evalue'])
    return reply


_kernel = None
_pending = b''


def boot():
    """Start the kernel and announce it with a ready frame."""
    global _kernel
    # What pip installed is in the user site (PYTHONUSERBASE), which site already put on the path.
    _kernel = make_kernel()
    # Plots render inline: pyplot draws with Agg and each cell's figures become PNG outputs, through
    # matplotlib-inline under IPython and flush_figures otherwise.
    os.environ.setdefault('MPLBACKEND', 'module://matplotlib_inline.backend_inline'
                          if _kernel.implementation == 'ipython' else 'agg')
    sys.__stdout__.write(frame({'type': 'ready', 'implementation': _kernel.implementation,
                                'python': sys.version.split()[0], 'execution_count': _kernel.count}))
    sys.__stdout__.flush()


def step():
    """Answer every complete request in the available input. Return False at end of input."""
    global _pending
    while True:
        try:
            data = os.read(0, 65536)
        except BlockingIOError:
            sys.__stdout__.flush()
            return True
        if not data:
            return False
        _pending += data
        while b'\n' in _pending:
            raw, _pending = _pending.split(b'\n', 1)
            line = raw.decode('utf-8', 'replace')
            if not line.strip():
                continue
            try:
                reply = handle(_kernel, line)
            except Exception as error:  # A driver fault refuses the request and keeps the kernel.
                reply = refusal(None, 'The kernel could not run this request: %s' % error)
            sys.__stdout__.write(frame(reply))
            sys.__stdout__.flush()


def main():
    boot()
    while step():
        pass


if __name__ == '__main__':
    main()
