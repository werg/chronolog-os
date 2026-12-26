# SPDX-License-Identifier: MIT
"""
chronolog_hot: finds the functions and hot loops that are worth compiling and has chronolog_jit
compile them. It is loaded with every Python, so it is small and imports only what is built in; the compiler is
loaded only with the first hot function or hot loop.

- `PY_START` reports the first call of every non-library function. Both numeric/array functions
  (Tier 1: `chronolog_kernels`) and general dynamic functions using dicts, strings, objects,
  attributes, lists, tuples, closures, and method/function calls (Tier 2: `chronolog_jit`) are
  compiled once hot (after 2 calls if looping/recursive, or `CALLS` calls for straight-line).
- `JUMP` tracks deterministic backward jumps per `(id(code), dst)`. When a single-call function or
  top-level `<module>` loop reaches `OSR_THRESHOLD` iterations, `chronolog_jit.osr_loop` compiles
  and runs the remaining iterations natively in Wasm (On-Stack Replacement).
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
_FRAME_USERS = frozenset(('locals', 'globals', 'vars', 'dir', 'eval', 'exec', 'super', 'breakpoint', '__import__', '_getframe', 'currentframe', 'stack'))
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
    # Generators, coroutines and async generators stay in the interpreter
    if code.co_flags & 0x3A0:
        return 0
    for name in code.co_names:
        if name in _FRAME_USERS:
            return 0
    opcodes = code.co_code[::2]
    loops = JUMP_BACKWARD in opcodes or JUMP_BACKWARD_NO_INTERRUPT in opcodes
    if _is_numeric(code, names):
        return 2 if loops or code.co_name in code.co_names else CALLS
    # General dynamic functions (dicts, strings, objects, attributes, lists, tuples, calls,
    # closures, *args/**kwargs, try/except): tier up after 2 calls if looping/recursive, else CALLS.
    return 2 if loops or code.co_name in code.co_names else CALLS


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
