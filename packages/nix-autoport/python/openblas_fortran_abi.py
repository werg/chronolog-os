"""Give OpenBLAS's Fortran-callable routines one type each, as gfortran gives them.

A wasm module calls a function only with the type it was defined with: a call through another
declaration traps (wasm-ld links it to a `signature_mismatch` stub), and a side module that imports a
function with another type than the library exports does not load. C callers on other platforms
never notice, so OpenBLAS mixes conventions. This makes the source agree with the Fortran ABI that
numpy, scipy and every other caller use:

- A subroutine returns nothing. OpenBLAS's own LAPACK routines (interface/lapack: getrf, potrf, ...)
  and xerbla return `int`, as do the f2c conventions some of its C translation of LAPACK
  (every f2c file of lapack-netlib, C_LAPACK=1: SRC, INSTALL and the TESTING/MATGEN matrix
  generators the library also links) keeps (`/* Subroutine */ int`, `extern int name_(...)`). They
  become `void`, with their prototypes in common_interface.h.
- xerbla takes the length of its name (gfortran's hidden CHARACTER length): five translations call it
  without one.
- xerbla_array takes none (the name comes as an array and its length), as scipy calls it.
- chla_transtype, a CHARACTER*1 function, returns its character, as scipy declares it, instead of
  writing it through a result pointer.

Run from the top of the source tree, before building. Prints what it changed.
"""
import glob
import os
import re

# OpenBLAS's LAPACK routines in interface/lapack, and the precisions common_interface.h names.
INTERFACE_ROUTINES = ('getrf', 'getrs', 'gesv', 'getf2', 'laswp', 'lauu2', 'lauum', 'potf2', 'potrf',
                      'potri', 'potrs', 'trti2', 'trtri', 'trtrs', 'laed3')
PRECISIONS = 'sdqcxz'


F2C_MARKER = 'typedef blasint integer;'


def read(path):
    with open(path, encoding='utf-8', errors='surrogateescape') as f:
        return f.read()


def edit(path, change):
    old = read(path)
    new = change(old)
    if new != old:
        with open(path, 'w', encoding='utf-8', errors='surrogateescape') as f:
            f.write(new)
        return 1
    return 0


def interface_routine(text):
    if not re.search(r'^int NAME\(', text, re.M):
        return text
    # Each file holds that one function: its returns are all of a subroutine.
    text = re.sub(r'^int NAME\(', 'void NAME(', text, flags=re.M)
    return re.sub(r'\breturn 0;', 'return;', text)


def common_interface(text):
    stems = '|'.join(INTERFACE_ROUTINES + ('xerbla',))
    return re.sub(r'^int(\s+BLASFUNC\((?:[%s](?:%s)|xerbla)\))' % (PRECISIONS, stems), r'void\1', text, flags=re.M)


def xerbla_definition(text):
    text = re.sub(r'^int(\s+(?:__xerbla|BLASFUNC\(xerbla\))\()', r'void\1', text, flags=re.M)
    return re.sub(r'\breturn 0;', 'return;', text)


SUBROUTINE_DEFINITION = re.compile(r'^/\* Subroutine \*/ int (\w+_)\(', re.M)


def translation(text):
    # A definition that returned int: its body's `return 0;` become plain returns. The preamble the
    # translations share (inline helpers) comes before it and keeps its returns.
    found = SUBROUTINE_DEFINITION.search(text)
    if found is not None:
        head, body = text[:found.start()], text[found.start():]
        text = head + re.sub(r'\breturn 0;', 'return;', body)
    text = re.sub(r'/\* Subroutine \*/ int ', '/* Subroutine */ void ', text)
    # f2c declares a subroutine `int` and an INTEGER function `integer`: `extern int name_(` is a
    # subroutine.
    text = re.sub(r'\bextern int (\w+_)\s*\(', r'extern void \1(', text)
    # xerbla with its name's length, as it is defined.
    text = re.sub(r'\bxerbla_\(\s*char \*,\s*integer\s*\*\)', 'xerbla_(char *, integer *, ftnlen)', text)
    text = re.sub(r'\bxerbla_\("(\w+)", (&\w+)\);', lambda m: 'xerbla_("%s", %s, (ftnlen)%d);' % (m.group(1), m.group(2), len(m.group(1))), text)
    return text


def xerbla_array(text):
    return text.replace('srname_len__, integer *info, integer srname_array_len)', 'srname_len__, integer *info)')


def chla_transtype(text):
    # The definition: f2c's (char *ret_val, ftnlen ret_val_len, integer *trans), writing ret_val[0].
    text = re.sub(r'/\* Character \*/ VOID chla_transtype_\(char \*ret_val, integer ret_val_len,\s*integer \*trans\)',
                  'char chla_transtype_(integer *trans)', text)
    text = re.sub(r'\*\(unsigned char \*\)ret_val = (\'[A-Z]\');', r'return \1;', text)
    # Every branch returns now.
    return re.sub(r'\n    return ;\n(\s*/\* +End of CHLA_TRANSTYPE \*/\s*\n\s*\} /\* chla_transtype__ \*/)', r'\n\1', text)


def chla_transtype_caller(text):
    text = re.sub(r'extern /\* Character \*/ VOID chla_transtype_\(char \*, integer \*\);', 'extern char chla_transtype_(integer *);', text)
    return re.sub(r'\bchla_transtype_\((\w+), (\w+)\);', r'\1[0] = chla_transtype_(\2);', text)


def main():
    counts = {}
    counts['interface/lapack'] = sum(edit(p, interface_routine) for p in sorted(glob.glob('interface/lapack/*.c')))
    counts['common_interface.h'] = edit('common_interface.h', common_interface)
    counts['xerbla'] = edit('driver/others/xerbla.c', xerbla_definition)
    # Every f2c translation, wherever it sits: each starts with f2c's typedefs.
    sources = sorted(p for p in glob.glob('lapack-netlib/**/*.c', recursive=True) if F2C_MARKER in read(p))
    counts['translations'] = sum(edit(p, translation) for p in sources)
    counts['xerbla_array'] = edit('lapack-netlib/SRC/xerbla_array.c', xerbla_array)
    counts['chla_transtype'] = edit('lapack-netlib/SRC/chla_transtype.c', chla_transtype)
    counts['chla_transtype callers'] = sum(edit(p, chla_transtype_caller) for p in sources if os.path.basename(p) != 'chla_transtype.c')
    for key, n in counts.items():
        print('openblas_fortran_abi: %s: %d changed' % (key, n))


if __name__ == '__main__':
    main()
