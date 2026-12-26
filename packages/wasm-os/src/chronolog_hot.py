# SPDX-License-Identifier: MIT
"""
chronolog_hot: finds the functions and hot loops that are worth compiling and has chronolog_jit
compile them. It is loaded with every Python, so it is small and imports only what is built in; the compiler is
loaded only with the first hot function or hot loop.

- `PY_START` reports the first call of every function that isn't a library's. One that only calculates, by the names it
  uses, is compiled with its second call where it loops or calls itself, and after `CALLS` calls otherwise. Other functions
  stay in the interpreter: compiled, they have no frame, so that log lines, warnings and stacks named their caller, and loading
  the compiler for them took longer than they saved. `chronolog_jit.jit` compiles them for whoever asks.
- `JUMP` counts the rounds of each loop. One that calculates is compiled in its round `OSR_THRESHOLD`, and the rest of it runs so.
"""

import gc
import os
import sys

# What the compiler calls, as it is before the program runs: one that puts others in their place, as tests do,
# neither gets the compiler's calls nor gives it answers
OPEN, MKDIR, REPLACE, GETPID = open, os.mkdir, os.replace, os.getpid

TOOL, TOOL_ID, CALLS, OSR_THRESHOLD = 'chronolog_jit', 4, 2000, 64
_mon = sys.monitoring
# The image's own libraries: many functions, kept interpreted so startup stays .pyc-only
_LIBRARY = ('/pkg/', '<frozen ')
_NAMES = frozenset(('range', 'len', 'int', 'float', 'bool', 'abs', 'min', 'max', 'math', 'sin', 'cos', 'exp', 'log', 'sqrt', 'fabs', 'floor',
                    'ceil', 'trunc', 'pow', 'pi', 'e', 'tau', 'inf', 'nan'))
FOR_ITER, EXTENDED_ARG, LOAD_ATTR, LOAD_GLOBAL, LOAD_NAME = 72, 71, 82, 91, 92
JUMP_BACKWARD = 77
JUMP_BACKWARD_NO_INTERRUPT = 78
_MAX_BACKEDGES = 4096


def _is_numeric(code, names):
    """Whether `code` looks eligible for the Tier 1 unboxed numeric/sequence kernel."""
    if code.co_flags & 0x3AC or code.co_freevars or code.co_cellvars or code.co_kwonlyargcount or code.co_exceptiontable:
        return False
    for name in code.co_names:
        if name not in _NAMES and name != code.co_name and type(names.get(name)) not in (int, float, bool):
            return False
    return True


def candidate(code, names):
    """After how many calls `code` is to be compiled, given its global `names`. 0: never."""
    if not _is_numeric(code, names):
        return 0
    opcodes = code.co_code[::2]
    return 2 if JUMP_BACKWARD in opcodes or JUMP_BACKWARD_NO_INTERRUPT in opcodes or code.co_name in code.co_names else CALLS


def _numbers(value):
    """Whether the compiler takes an argument like this: a number, None, or a sequence of numbers."""
    kind = type(value)
    if kind is list:
        return len(value) > 0 and type(value[0]) in (int, float)
    return value is None or kind in (int, float, bool, bytes, bytearray, memoryview) or kind.__name__ == 'array'


def _calculates(code, names, start, end):
    """Whether the loop between these offsets may be one that calculates, given the global `names`: seen at a glance, since
    loading the compiler, which knows, takes longer than most loops."""
    if code.co_exceptiontable or code.co_freevars or code.co_cellvars:
        return False
    ops, high, math = code.co_code, 0, sys.modules.get('math')
    if ops[start] == FOR_ITER and 'range' not in code.co_names:
        return False
    for at in range(start, end, 2):
        op, arg = ops[at], high | ops[at + 1]
        high = arg << 8 if op == EXTENDED_ARG else 0
        if op == LOAD_ATTR:
            if not hasattr(math, code.co_names[arg >> 1]):
                return False
        elif op == LOAD_GLOBAL or op == LOAD_NAME:
            name = code.co_names[arg >> 1 if op == LOAD_GLOBAL else arg]
            value = names.get(name)
            if name not in _NAMES and (callable(value) or type(value) in (str, bytes, dict, set, tuple)):
                return False
    return True


_loaded = {}


def _compiler():
    """The compiler, or None while it cannot be loaded: that puts modules into `sys.modules`, over which the
    program may be going just now, and Python ends such a loop with an error. It is loaded once, also where the
    program puts `sys.modules` back to what it was before."""
    if not _loaded or any(name not in sys.modules for name in _loaded):
        if any(type(user).__name__.startswith('dict_') and type(user).__name__.endswith('iterator') for user in gc.get_referrers(sys.modules)):
            return None
        if not _loaded:
            import chronolog_jit
            import chronolog_kernels
            _loaded.update({name: sys.modules[name] for name in ('chronolog_jit', 'chronolog_kernels', *chronolog_jit.MODULE_NAMES)})
        for name, module in _loaded.items():
            sys.modules.setdefault(name, module)
    return _loaded['chronolog_jit']


def _own(error):
    """Whether the compiler failed by itself, which leaves the code to the interpreter. What a signal handler of the
    program raised while something was compiled is the program's."""
    at = error.__traceback__
    while at is not None:
        if not at.tb_frame.f_code.co_filename.startswith(_LIBRARY):
            return False
        at = at.tb_next
    return True


def enable(threshold=None):
    """Compile hot functions and loops from now on; each function after `threshold` calls, if given."""
    disable()
    tool = next((i for i in (TOOL_ID, 3, 5, 1, 2, 0) if _mon.get_tool(i) is None), None)
    if tool is None:
        return False
    waiting, backedges, busy, done = {}, {}, False, _mon.DISABLE

    def on_start(code, _offset):
        nonlocal busy
        if busy:
            return None
        found = waiting.get(id(code))
        if found is None:
            if code.co_filename.startswith(_LIBRARY) or code.co_name.startswith('<'):
                return done
            after = candidate(code, sys._getframe(1).f_globals)
            if after == 0:
                return done
            found = waiting[id(code)] = [code, threshold or after]
        found[1] -= 1
        if found[1] > 0:
            return None
        given = sys._getframe(1).f_locals
        if not all(_numbers(given.get(name)) for name in code.co_varnames[:code.co_argcount]):
            del waiting[id(code)]
            return done
        busy = True
        try:
            compiler = _compiler()
            if compiler is None:
                found[1] = CALLS
                return None
            del waiting[id(code)]
            compiler.tier_up(code, sys._getframe(1))
        except Exception as error:
            if not _own(error):
                raise
            waiting.pop(id(code), None)
        finally:
            busy = False
        return done

    def on_jump(code, instruction_offset, destination_offset):
        nonlocal busy
        if destination_offset >= instruction_offset:
            return done
        if busy:
            return None
        if (code.co_flags & 0x3A0) or code.co_filename.startswith(_LIBRARY):
            return done
        if code.co_name.startswith('<') and code.co_name != '<module>':
            return done
        key = (id(code), destination_offset)
        entry = backedges.get(key)
        if entry is None:
            if len(backedges) >= _MAX_BACKEDGES:
                return done
            entry = backedges[key] = [code, 0]
        entry[1] += 1
        if entry[1] < OSR_THRESHOLD:
            return None
        if not _calculates(code, sys._getframe(1).f_globals, destination_offset, instruction_offset):
            backedges.pop(key, None)
            return done
        busy = True
        ok = False
        try:
            compiler = _compiler()
            if compiler is None:
                entry[1] = -CALLS
                return None
            ok = compiler.osr_loop(code, sys._getframe(1), destination_offset)
        except Exception as error:
            if not _own(error):
                raise
        finally:
            busy = False
        if ok:
            entry[1] = 0
            return None
        backedges.pop(key, None)
        return done

    _mon.use_tool_id(tool, TOOL)
    _mon.register_callback(tool, _mon.events.PY_START, on_start)
    _mon.register_callback(tool, _mon.events.JUMP, on_jump)
    _mon.set_events(tool, _mon.events.PY_START | _mon.events.JUMP)
    return True


def disable():
    """Compile nothing more. What is compiled stays so."""
    for tool in range(6):
        if _mon.get_tool(tool) == TOOL:
            _mon.set_events(tool, 0)
            _mon.register_callback(tool, _mon.events.PY_START, None)
            _mon.register_callback(tool, _mon.events.JUMP, None)
            _mon.free_tool_id(tool)


def is_enabled():
    return any(_mon.get_tool(tool) == TOOL for tool in range(6))
