// A tiny CPython extension for tests/python-extension-jobs.test.mjs, built as a side module by the
// pyext toolchain (build.sh). ask(prompt) calls input() from C, so the process waits for the
// terminal with this module's frame on the stack; add(a, b) adds two ints.
#define PY_SSIZE_T_CLEAN
#include <Python.h>

static int calls;

static PyObject *ask(PyObject *self, PyObject *args) {
  const char *prompt;
  if (!PyArg_ParseTuple(args, "s", &prompt)) return NULL;
  PyObject *builtins = PyImport_ImportModule("builtins");
  if (!builtins) return NULL;
  PyObject *line = PyObject_CallMethod(builtins, "input", "s", prompt);
  Py_DECREF(builtins);
  if (!line) return NULL;
  calls++;
  PyObject *out = PyUnicode_FromFormat("%U from C #%d", line, calls);
  Py_DECREF(line);
  return out;
}

static PyObject *add(PyObject *self, PyObject *args) {
  long a, b;
  if (!PyArg_ParseTuple(args, "ll", &a, &b)) return NULL;
  return PyLong_FromLong(a + b);
}

static PyMethodDef methods[] = {
  {"ask", ask, METH_VARARGS, "input(prompt), called from C."},
  {"add", add, METH_VARARGS, "a + b."},
  {NULL, NULL, 0, NULL},
};

static struct PyModuleDef module = {PyModuleDef_HEAD_INIT, "hello", NULL, -1, methods};

PyMODINIT_FUNC PyInit_hello(void) { return PyModule_Create(&module); }
