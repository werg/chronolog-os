// A Node-API addon that checks what it is told about handles. One build serves Node and Bun; in the OS:
//   cc -shared -O2 -I/pkg/node/lib/include/node addon.c -o addon.node
#define NAPI_VERSION 8
#include <node_api.h>
#include <stdio.h>
#include <string.h>

#define CHECK(call) do { napi_status status_ = (call); if (status_ != napi_ok) return failed(env, __LINE__, status_); } while (0)
#define EXPECT(value) do { if (!(value)) return failed(env, __LINE__, napi_ok); } while (0)

static napi_value failed(napi_env env, int line, napi_status status) {
  char text[96];
  bool pending = false;
  napi_is_exception_pending(env, &pending);
  if (!pending) {
    snprintf(text, sizeof text, "addon.c:%d failed with status %d", line, (int)status);
    napi_throw_error(env, NULL, text);
  }
  return NULL;
}

static size_t arguments(napi_env env, napi_callback_info info, size_t max, napi_value* argv) {
  size_t argc = max;
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  return argc;
}

static napi_value add(napi_env env, napi_callback_info info) {
  napi_value argv[2], result;
  double a, b;
  arguments(env, info, 2, argv);
  CHECK(napi_get_value_double(env, argv[0], &a));
  CHECK(napi_get_value_double(env, argv[1], &b));
  CHECK(napi_create_double(env, a + b, &result));
  return result;
}

static napi_value greet(napi_env env, napi_callback_info info) {
  napi_value argv[1], result;
  char name[64], text[96];
  size_t length;
  arguments(env, info, 1, argv);
  CHECK(napi_get_value_string_utf8(env, argv[0], name, sizeof name, &length));
  snprintf(text, sizeof text, "hello, %s", name);
  CHECK(napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &result));
  return result;
}

// apply(fn, a, b): fn(a, b)
static napi_value apply(napi_env env, napi_callback_info info) {
  napi_value argv[3], global, result;
  arguments(env, info, 3, argv);
  CHECK(napi_get_global(env, &global));
  CHECK(napi_call_function(env, global, argv[0], 2, argv + 1, &result));
  return result;
}

// construct(Class, a, b): new Class(a, b)
static napi_value construct(napi_env env, napi_callback_info info) {
  napi_value argv[3], result;
  arguments(env, info, 3, argv);
  CHECK(napi_new_instance(env, argv[0], 2, argv + 1, &result));
  return result;
}

static napi_value fail(napi_env env, napi_callback_info info) {
  (void)info;
  napi_throw_type_error(env, "E_ADDON", "thrown by the addon");
  return NULL;
}

// caught(fn): what fn threw
static napi_value caught(napi_env env, napi_callback_info info) {
  napi_value argv[1], global, result, error;
  arguments(env, info, 1, argv);
  CHECK(napi_get_global(env, &global));
  EXPECT(napi_call_function(env, global, argv[0], 0, NULL, &result) == napi_pending_exception);
  CHECK(napi_get_and_clear_last_exception(env, &error));
  return error;
}

// A JavaScript null is a value like any other; the null handle is no value at all.
static napi_value handles(napi_env env, napi_callback_info info) {
  napi_value argv[1], null, undefined, result, none = NULL;
  napi_valuetype type;
  napi_ref weak;
  CHECK(napi_get_null(env, &null));
  EXPECT(null != NULL);
  CHECK(napi_typeof(env, null, &type));
  EXPECT(type == napi_null);
  CHECK(napi_get_undefined(env, &undefined));
  EXPECT(undefined != NULL && undefined != null);
  CHECK(napi_typeof(env, undefined, &type));
  EXPECT(type == napi_undefined);
  EXPECT(napi_typeof(env, none, &type) == napi_invalid_arg);
  // An argument that was not passed is undefined, not the null handle
  EXPECT(arguments(env, info, 1, argv) == 0);
  EXPECT(argv[0] != NULL);
  CHECK(napi_typeof(env, argv[0], &type));
  EXPECT(type == napi_undefined);
  EXPECT(napi_create_reference(env, none, 1, &weak) == napi_invalid_arg);
  CHECK(napi_get_boolean(env, true, &result));
  return result;
}

// escape(collect): an object made in an inner scope, returned through it after `collect` ran
static napi_value escape(napi_env env, napi_callback_info info) {
  napi_value argv[1], global, escaped, again, made, text, ignored;
  napi_escapable_handle_scope scope;
  arguments(env, info, 1, argv);
  CHECK(napi_open_escapable_handle_scope(env, &scope));
  CHECK(napi_create_object(env, &made));
  CHECK(napi_create_string_utf8(env, "survived", NAPI_AUTO_LENGTH, &text));
  CHECK(napi_set_named_property(env, made, "state", text));
  CHECK(napi_escape_handle(env, scope, made, &escaped));
  EXPECT(escaped != made);
  EXPECT(napi_escape_handle(env, scope, made, &again) == napi_escape_called_twice);
  CHECK(napi_close_escapable_handle_scope(env, scope));
  // Reuse what the inner scope had, then collect
  for (int i = 0; i < 100; i++) CHECK(napi_create_object(env, &made));
  CHECK(napi_get_global(env, &global));
  CHECK(napi_call_function(env, global, argv[0], 0, NULL, &ignored));
  return escaped;
}

// many(collect): handles stay where they are and keep their values as a scope grows
static napi_value many(napi_env env, napi_callback_info info) {
  enum { COUNT = 2000 };
  static napi_value held[COUNT];
  napi_value argv[1], global, ignored, result;
  char text[32], read[32];
  size_t length;
  arguments(env, info, 1, argv);
  for (int i = 0; i < COUNT; i++) {
    snprintf(text, sizeof text, "string %d", i);
    CHECK(napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &held[i]));
  }
  CHECK(napi_get_global(env, &global));
  CHECK(napi_call_function(env, global, argv[0], 0, NULL, &ignored));
  for (int i = 0; i < COUNT; i++) {
    snprintf(text, sizeof text, "string %d", i);
    CHECK(napi_get_value_string_utf8(env, held[i], read, sizeof read, &length));
    EXPECT(strcmp(text, read) == 0);
  }
  CHECK(napi_create_int32(env, COUNT, &result));
  return result;
}

static napi_ref kept;
static napi_ref weak[100];

static napi_value keep(napi_env env, napi_callback_info info) {
  napi_value argv[1];
  arguments(env, info, 1, argv);
  CHECK(napi_create_reference(env, argv[0], 1, &kept));
  return NULL;
}

static napi_value keptValue(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result;
  CHECK(napi_get_reference_value(env, kept, &result));
  CHECK(napi_delete_reference(env, kept));
  return result;
}

static napi_value makeWeak(napi_env env, napi_callback_info info) {
  (void)info;
  for (int i = 0; i < 100; i++) {
    napi_handle_scope scope;
    napi_value object;
    CHECK(napi_open_handle_scope(env, &scope));
    CHECK(napi_create_object(env, &object));
    CHECK(napi_create_reference(env, object, 0, &weak[i]));
    CHECK(napi_close_handle_scope(env, scope));
  }
  return NULL;
}

// How many of the weak references answer with the null handle
static napi_value gone(napi_env env, napi_callback_info info) {
  (void)info;
  int count = 0;
  napi_value result;
  for (int i = 0; i < 100; i++) {
    napi_value value;
    CHECK(napi_get_reference_value(env, weak[i], &value));
    if (value == NULL) count++;
    CHECK(napi_delete_reference(env, weak[i]));
  }
  CHECK(napi_create_int32(env, count, &result));
  return result;
}

// A class of the addon's: new Counter(n).next()
static void forget(napi_env env, void* data, void* hint) { (void)env; (void)data; (void)hint; }
static int counts[16], made;

static napi_value counter(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1], self;
  CHECK(napi_get_cb_info(env, info, &argc, argv, &self, NULL));
  int* count = &counts[made++ % 16];
  CHECK(napi_get_value_int32(env, argv[0], count));
  CHECK(napi_wrap(env, self, count, forget, NULL, NULL));
  return self;
}

static napi_value next(napi_env env, napi_callback_info info) {
  napi_value self, result;
  void* count;
  CHECK(napi_get_cb_info(env, info, NULL, NULL, &self, NULL));
  CHECK(napi_unwrap(env, self, &count));
  CHECK(napi_create_int32(env, ++*(int*)count, &result));
  return result;
}

// later(callback, n): callback(n * n), from work that ran on another thread
struct work { napi_async_work work; napi_ref callback; int number; };
static struct work job;

static void square(napi_env env, void* data) { (void)env; struct work* w = data; w->number *= w->number; }

static void done(napi_env env, napi_status status, void* data) {
  struct work* w = data;
  napi_value callback, global, number, ignored;
  (void)status;
  napi_get_reference_value(env, w->callback, &callback);
  napi_get_global(env, &global);
  napi_create_int32(env, w->number, &number);
  napi_call_function(env, global, callback, 1, &number, &ignored);
  napi_delete_reference(env, w->callback);
  napi_delete_async_work(env, w->work);
}

static napi_value later(napi_env env, napi_callback_info info) {
  napi_value argv[2], name;
  arguments(env, info, 2, argv);
  CHECK(napi_get_value_int32(env, argv[1], &job.number));
  CHECK(napi_create_reference(env, argv[0], 1, &job.callback));
  CHECK(napi_create_string_utf8(env, "square", NAPI_AUTO_LENGTH, &name));
  CHECK(napi_create_async_work(env, NULL, name, square, done, &job, &job.work));
  CHECK(napi_queue_async_work(env, job.work));
  return NULL;
}

static napi_value init(napi_env env, napi_value exports) {
  static const struct { const char* name; napi_callback call; } functions[] = {
    { "add", add }, { "greet", greet }, { "apply", apply }, { "construct", construct }, { "fail", fail }, { "caught", caught },
    { "handles", handles }, { "escape", escape }, { "many", many }, { "keep", keep }, { "kept", keptValue },
    { "makeWeak", makeWeak }, { "gone", gone }, { "later", later },
  };
  napi_value value, constructor;
  for (size_t i = 0; i < sizeof functions / sizeof *functions; i++) {
    CHECK(napi_create_function(env, functions[i].name, NAPI_AUTO_LENGTH, functions[i].call, NULL, &value));
    CHECK(napi_set_named_property(env, exports, functions[i].name, value));
  }
  napi_property_descriptor method = { "next", NULL, next, NULL, NULL, NULL, napi_default_method, NULL };
  CHECK(napi_define_class(env, "Counter", NAPI_AUTO_LENGTH, counter, NULL, 1, &method, &constructor));
  CHECK(napi_set_named_property(env, exports, "Counter", constructor));
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)
