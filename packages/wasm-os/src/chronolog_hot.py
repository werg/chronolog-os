# SPDX-License-Identifier: MIT
"""
chronolog_hot: finds the functions that are worth compiling and has chronolog_jit compile them. It is loaded with every Python, so it is
small and imports nothing; the compiler is loaded with the first hot function.

`sys.monitoring` reports the first call of every function. All but those that only calculate (by the names they use) are never reported
again. One that loops or calls itself is compiled with its second call, another one after `CALLS` calls: compiling takes some tens of
milliseconds.
"""

import sys

TOOL, TOOL_ID, CALLS = 'chronolog_jit', 4, 2000
_mon = sys.monitoring
# The image's own libraries: many functions, and hardly one that only calculates
_LIBRARY = ('/pkg/', '<frozen ')
_NAMES = frozenset(('range', 'len', 'int', 'float', 'bool', 'abs', 'min', 'max', 'math', 'sin', 'cos', 'exp', 'log', 'sqrt', 'fabs', 'floor',
                    'ceil', 'trunc', 'pow', 'pi', 'e', 'tau', 'inf', 'nan'))
JUMP_BACKWARD = 77


def candidate(code, names):
    """After how many calls `code` is to be compiled, given its global `names`. 0: never."""
    # * parameters, generators, closures and try
    if code.co_flags & 0x2AC or code.co_freevars or code.co_cellvars or code.co_kwonlyargcount or code.co_exceptiontable:
        return 0
    for name in code.co_names:
        if name not in _NAMES and name != code.co_name and type(names.get(name)) not in (int, float, bool):
            return 0
    return 2 if code.co_name in code.co_names or JUMP_BACKWARD in code.co_code[::2] else CALLS


def enable(threshold=None):
    """Compile hot functions from now on; each after `threshold` calls, if given. False where no monitoring tool is free."""
    disable()
    tool = next((i for i in (TOOL_ID, 3, 5, 1, 2, 0) if _mon.get_tool(i) is None), None)
    if tool is None:
        return False
    waiting, busy, done = {}, False, _mon.DISABLE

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
        del waiting[id(code)]
        busy = True
        try:
            import chronolog_jit
            chronolog_jit.tier_up(code, sys._getframe(1))
        finally:
            busy = False
        return done

    _mon.use_tool_id(tool, TOOL)
    _mon.register_callback(tool, _mon.events.PY_START, on_start)
    _mon.set_events(tool, _mon.events.PY_START)
    return True


def disable():
    """Compile nothing more. What is compiled stays so."""
    for tool in range(6):
        if _mon.get_tool(tool) == TOOL:
            _mon.set_events(tool, 0)
            _mon.register_callback(tool, _mon.events.PY_START, None)
            _mon.free_tool_id(tool)


def is_enabled():
    return any(_mon.get_tool(tool) == TOOL for tool in range(6))
