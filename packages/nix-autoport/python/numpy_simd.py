# SPDX-License-Identifier: MIT
"""Puts numpy_simd_math.c and numpy_simd_sort.cpp into numpy's source, run in its directory: python3 -I numpy_simd.py <musl's source archive>

numpy has vector loops for exp, log, sin, cos and tanh, and vector sorts, for processors Wasm is not. Where it falls back to one number at a time, it
calls ours. An edit whose place in numpy has moved stops the build.
"""
import pathlib
import re
import sys
import tarfile

HERE = pathlib.Path(sys.argv[2])
CORE = pathlib.Path("numpy/_core")
UMATH, SORT = CORE / "src/umath", CORE / "src/npysort"


def edit(path, old, new, count=1):
    text = path.read_text()
    if text.count(old) != count:
        raise SystemExit(f"numpy moved: {path} has {text.count(old)} of {old!r}, not {count}")
    path.write_text(text.replace(old, new))


tables = UMATH / "musl"
tables.mkdir()
with tarfile.open(sys.argv[1]) as archive:
    for member in archive:
        if match := re.fullmatch(r"[^/]+/src/math/((?:exp|log|exp2f|logf)_data\.[ch])", member.name):
            (tables / match[1]).write_bytes(archive.extractfile(member).read())
if len(list(tables.iterdir())) != 8:
    raise SystemExit("musl's tables of exp and log moved")

for name, folder in (("numpy_simd_math.c", UMATH), ("numpy_simd_sort.cpp", SORT)):
    (folder / name).write_bytes((HERE / name).read_bytes())
edit(CORE / "meson.build", "  'src/umath/ufunc_object.c',\n", "  'src/umath/ufunc_object.c',\n  'src/umath/numpy_simd_math.c',\n")
edit(CORE / "meson.build", "  'src/npysort/quicksort_generic.cpp',\n", "  'src/npysort/quicksort_generic.cpp',\n  'src/npysort/numpy_simd_sort.cpp',\n")

functions = ["exp", "log", "sin", "cos", "tanh"]
(UMATH / "numpy_simd_math.h").write_text(
    "#include <stdint.h>\n#ifdef __cplusplus\nextern \"C\" {\n#endif\n"
    + "".join(f'__attribute__((visibility("hidden"))) void chronolog_{f}_{t}(const char *in, intptr_t is, char *out, intptr_t os, intptr_t n);\n' for f in functions for t in ("f32", "f64"))
    + "#ifdef __cplusplus\n}\n#endif\n")
CALL = "(args[0], steps[0], args[1], steps[1], dimensions[0]);\n"
HEADER = '#include "loops.h"\n'

path = UMATH / "loops_exponent_log.dispatch.c.src"
edit(path, HEADER, HEADER + '#include "numpy_simd_math.h"\n')
edit(path, "    UNARY_LOOP {\n        const npy_float in1 = *(npy_float *)ip1;\n        *(npy_float *)op1 = @scalarf@(in1);\n    }\n", f"    chronolog_@func@_f32{CALL}")
edit(path, "    UNARY_LOOP {\n        const npy_double in1 = *(npy_double *)ip1;\n        *(npy_double *)op1 = @scalar@(in1);\n    }\n", f"    chronolog_@func@_f64{CALL}")

path = UMATH / "loops_trigonometric.dispatch.cpp"
edit(path, HEADER, HEADER + '#include "numpy_simd_math.h"\n')
text = path.read_text()
text, n = re.subn(r"        UNARY_LOOP +\\\n        \{ +\\\n            const npy_double in1 = \*\(npy_double \*\)ip1; +\\\n            \*\(npy_double \*\)op1 = npy_##func\(in1\); +\\\n        \} +\\\n", lambda _: f"        chronolog_##func##_f64{CALL[:-1]} \\\n", text)
text, k = re.subn(r"    UNARY_LOOP\n    \{\n        const npy_float in1 = \*\(npy_float \*\)ip1;\n        \*\(npy_float \*\)op1 = npy_(sin|cos)f\(in1\);\n    \}\n", lambda m: f"    chronolog_{m[1]}_f32{CALL}", text)
if (n, k) != (1, 2):
    raise SystemExit(f"numpy's sin and cos moved: {n}, {k}")
path.write_text(text)

path = UMATH / "loops_hyperbolic.dispatch.cpp.src"
edit(path, '#include "loops.h"\n', '#include "loops.h"\n#include "numpy_simd_math.h"\n')
edit(path, "    UNARY_LOOP {\n        const @type@ in1 = *(@type@ *)ip1;\n        *(@type@ *)op1 = npy_@func@@ssfx@(in1);\n    }\n", f"    chronolog_@func@_@sfx@{CALL}")

path = SORT / "quicksort.hpp"
edit(path, '#include "highway_qsort.hpp"\n', '#include "highway_qsort.hpp"\n\ntemplate <typename T> bool chronolog_sort(T *start, intptr_t n, bool reverse);\ntemplate <typename T> bool chronolog_argsort(const T *numbers, intptr_t *index, intptr_t n);\n')
edit(path, "        using TF = typename np::meta::FixedWidth<T>::Type;\n        void (*dispfunc)(TF*, intptr_t, bool) = nullptr;\n",
     "        using TF = typename np::meta::FixedWidth<T>::Type;\n        if constexpr (sizeof(T) != 1 && !std::is_same_v<Tag, npy::half_tag>) {\n            if (chronolog_sort(reinterpret_cast<TF*>(start), num, reverse)) return true;\n        }\n        void (*dispfunc)(TF*, intptr_t, bool) = nullptr;\n")
edit(path, "        using TF = typename np::meta::FixedWidth<T>::Type;\n        void (*dispfunc)(TF*, npy_intp*, npy_intp, bool) = nullptr;\n",
     "        using TF = typename np::meta::FixedWidth<T>::Type;\n        if constexpr (sizeof(T) >= 4) {\n            if (chronolog_argsort(reinterpret_cast<const TF*>(start), arg, num)) return true;\n        }\n        void (*dispfunc)(TF*, npy_intp*, npy_intp, bool) = nullptr;\n")
