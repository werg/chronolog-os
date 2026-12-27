"""IPython on Chronolog OS: a terminal session and a notebook-style cell runner.

The session keeps one IPython InteractiveShell in this process. `step()` reads
whatever input is available, runs every complete cell and returns. It never
blocks: an empty non-blocking read ends the step, so a host can suspend the
process between steps and resume or fork it later. Time and randomness come
from the WASI clock and random source, which the OS derives from the operation.

Up to the first prompt nothing here looks at the date, draws a random number or makes a
file: such a start is the same for everybody, so whoever has run it shares it.
"""
import os
import sys

_session = None


def _shell_class():
    from IPython.core.history import HistoryManager
    from IPython.core.interactiveshell import InteractiveShell
    from IPython.core.profiledir import ProfileDir
    from traitlets import observe

    class Profile(ProfileDir):
        """IPython's directory, which is made with the first file that is written there."""

        @observe('location')
        def _location_changed(self, change):
            for name in ('security', 'log', 'startup', 'pid', 'static'):
                setattr(self, name + '_dir', os.path.join(change['new'], getattr(self, name + '_dir_name')))

        def _mkdir(self, path, mode=None):
            return False

    class ChronologShell(InteractiveShell):
        """The core shell, plus the exit request a terminal shell answers, %pip in this process
        (IPython's own starts `python -m pip`), and `!cmd` through subprocess (IPython's own
        uses pexpect, which needs a pty and fork)."""

        @observe('ipython_dir')
        def _ipython_dir_changed(self, change):
            pass

        def init_ipython_dir(self, ipython_dir):
            self.ipython_dir = ipython_dir or os.environ.get('IPYTHONDIR') or os.path.expanduser('~/.ipython')

        def init_profile_dir(self, profile_dir):
            self.profile_dir = profile_dir or Profile(location=os.path.join(self.ipython_dir, 'profile_default'))

        def init_history(self):
            self.history_manager = HistoryManager(shell=self, parent=self, enabled=False)
            self.configurables.append(self.history_manager)

        def open_history(self):
            """Lines are kept in IPython's directory from the first one on (`%history -g`), if this Python has sqlite3."""
            manager = self.history_manager
            if manager.enabled:
                return
            try:
                import sqlite3
            except ImportError:
                return
            manager.enabled = True
            try:
                os.makedirs(self.profile_dir.location, exist_ok=True)
                manager.init_db()
                manager.new_session()
            except (OSError, sqlite3.Error):
                manager._switch_to_memory_history()

        def init_magics(self):
            super().init_magics()
            from chronolog_pip import magic
            self.register_magic_function(magic, 'line', 'pip')

        def system(self, cmd):
            """`!cmd`: run it with the shell, show its output, and set _exit_code."""
            import subprocess
            command = self.var_expand(cmd, depth=1)
            if sys.stdout is sys.__stdout__ and sys.stdout.isatty():
                # The terminal session: the command writes to the terminal itself.
                sys.stdout.flush()
                status = subprocess.run(command, shell=True).returncode
            else:
                # A cell whose output is captured (the notebook kernel): pass it through.
                ran = subprocess.run(command, shell=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
                sys.stdout.write(ran.stdout.decode('utf-8', 'replace'))
                sys.stdout.flush()
                status = ran.returncode
            self.user_ns['_exit_code'] = status

        def ask_exit(self):
            self.exit_now = True

    return ChronologShell


def _no_input(prompt=''):
    from IPython.core.error import StdinNotImplementedError
    raise StdinNotImplementedError('input() cannot wait inside a cell here; assign the value in the next cell instead')


class Session:
    def __init__(self, colors=None, cell_input=True):
        if colors is None:
            colors = 'nocolor' if os.environ.get('NO_COLOR') else 'linux'
        self.shell = _shell_class().instance(colors=colors)
        # A cell's input() takes the next line, typed ahead or not, as in any
        # terminal IPython; on a terminal the process waits inside the cell. A cell
        # runner without a terminal cannot wait midway, so it says so, as kernels do.
        import builtins
        builtins.input = self.input if cell_input else _no_input
        self.lines = []
        self.pending = b''
        self.exit_code = None

    def input(self, prompt=''):
        sys.stdout.write(str(prompt))
        sys.stdout.flush()
        while b'\n' not in self.pending:
            try:
                data = os.read(0, 65536)
            except BlockingIOError:
                continue
            if not data:
                raise EOFError
            self.pending += data
        raw, self.pending = self.pending.split(b'\n', 1)
        return raw.decode('utf-8', 'replace').rstrip('\r')

    def prompt(self):
        if self.lines:
            width = len(str(self.shell.execution_count)) + 4
            text = ' ' * width + '...: '
        else:
            text = 'In [%d]: ' % self.shell.execution_count
        sys.stdout.write(text)
        sys.stdout.flush()

    def banner(self):
        import IPython
        sys.stdout.write('Python %s\nIPython %s on Chronolog OS. Type "exit" to leave.\n\n'
                         % (sys.version.split()[0], IPython.__version__))

    def feed(self, data):
        """Run each complete cell in `data`. Return False once the session should end."""
        self.pending += data
        while b'\n' in self.pending:
            raw, self.pending = self.pending.split(b'\n', 1)
            self.lines.append(raw.decode('utf-8', 'replace').rstrip('\r'))
            source = '\n'.join(self.lines) + '\n'
            status, _ = self.shell.input_transformer_manager.check_complete(source)
            if status == 'incomplete' and self.lines[-1].strip():
                self.prompt()
                continue
            self.lines = []
            if source.strip():
                self.shell.open_history()
                self.shell.run_cell(source, store_history=True)
                self.shell.history_manager.writeout_cache()
            if self.shell.exit_now:
                self.exit_code = 0
                return False
            sys.stdout.write('\n')
            self.prompt()
        return True

    def close(self, end_of_input):
        """At end of input, run a final unterminated line like a terminal would."""
        if end_of_input and self.pending and not self.shell.exit_now:
            self.feed(b'\n')
        sys.stdout.flush()
        sys.stderr.flush()


def execute(code, store_history=True):
    """Run one cell and return its outputs as MIME bundles, as a notebook kernel would."""
    from IPython.utils.capture import capture_output

    global _session
    if _session is None:
        _session = Session(colors='nocolor', cell_input=False)
    shell = _session.shell
    count = shell.execution_count
    # The result comes back as a MIME bundle, so the terminal's Out[n] line is not printed.
    hook = shell.displayhook
    hook.write_output_prompt = hook.write_format_data = lambda *args: None
    try:
        with capture_output(display=True) as captured:
            result = shell.run_cell(code, store_history=store_history)
    finally:
        del hook.write_output_prompt, hook.write_format_data
    outputs = [{'type': 'display_data', 'data': out.data, 'metadata': out.metadata} for out in captured.outputs]
    if result.result is not None:
        data, metadata = shell.display_formatter.format(result.result)
        outputs.append({'type': 'execute_result', 'data': data, 'metadata': metadata})
    error = result.error_in_exec or result.error_before_exec
    return {
        'status': 'ok' if result.success else 'error',
        'execution_count': count,
        'stdout': captured.stdout,
        'stderr': captured.stderr,
        'outputs': outputs,
        **({'error': {'ename': type(error).__name__, 'evalue': str(error)}} if error is not None else {}),
    }


def boot():
    """Start the terminal session: print the banner and the first prompt."""
    global _session
    _session = Session()
    _session.banner()
    _session.prompt()


def step():
    """Consume available input without blocking. Return False when the session ended."""
    while True:
        try:
            data = os.read(0, 65536)
        except BlockingIOError:
            sys.stdout.flush()
            return True
        if not data:
            _session.close(end_of_input=True)
            return False
        if not _session.feed(data):
            _session.close(end_of_input=False)
            return False


def main():
    boot()
    while step():
        pass
    return _session.exit_code or 0


if __name__ == '__main__':
    raise SystemExit(main())
