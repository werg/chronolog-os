# --- `vm`: `timeout` and `breakOnSigint` did nothing on QuickJS, so that a script without end never gave back control
I='napi/quickjs/src/internal/'
same(I+'napi_script_limit.h','''#pragma once
// How long a script may run: until a time (`timeout`), until SIGINT (`breakOnSigint`). The engine's interrupt hook asks.
// A limit that is reached ends the script as a termination does, past `catch` and `finally`, and what called it gets the
// error. An outer limit ends all scripts within it.
#include "../../../include/js_native_api.h"
#include <csignal>
#include <cstdint>

struct napi_script_limit__ {
  napi_script_limit__(napi_env env, int64_t timeout, bool break_on_sigint);
  ~napi_script_limit__();
  napi_script_limit__(const napi_script_limit__ &) = delete;
  // Asked in the script's loops
  void check();
  // Whether the script is to end, for this limit or one around it
  bool reached() const { return why_ != 0 || (outer_ != nullptr && outer_->reached()); }
  // What the script's caller gets: the error of this limit, else `status`
  napi_status finish(napi_status status);

private:
  void leave();
  napi_env env_;
  napi_script_limit__ *outer_ = nullptr;
  int64_t timeout_, deadline_ = 0;
  bool sigint_, inside_ = false;
  int why_ = 0;
  int before_ = 0;
  struct sigaction handler_ {};
};
''')
same(I+'napi_script_limit.cc','''#include "napi_script_limit.h"
#include "napi_env.h"
#include "napi_module_wrap.h"
#include <ctime>
#include <string>

namespace {
constexpr int kTime = 1, kSignal = 2;
volatile std::sig_atomic_t sigints = 0;
void count_sigint(int) { sigints = sigints + 1; }
int64_t now() {
  struct timespec at;
  clock_gettime(CLOCK_MONOTONIC, &at);
  return static_cast<int64_t>(at.tv_sec) * 1000000000 + at.tv_nsec;
}
}  // namespace

napi_script_limit__::napi_script_limit__(napi_env env, int64_t timeout, bool break_on_sigint)
    : env_{env}, timeout_{timeout}, sigint_{break_on_sigint} {
  if (timeout_ < 0 && !sigint_) return;
  if (timeout_ >= 0) deadline_ = now() + timeout_ * 1000000;
  if (sigint_) {
    struct sigaction mine {};
    mine.sa_handler = count_sigint;
    sigemptyset(&mine.sa_mask);
    before_ = sigints;
    sigaction(SIGINT, &mine, &handler_);
  }
  inside_ = true;
  outer_ = env_->script_limit;
  env_->script_limit = this;
}

napi_script_limit__::~napi_script_limit__() { leave(); }

void napi_script_limit__::leave() {
  if (!inside_) return;
  inside_ = false;
  env_->script_limit = outer_;
  if (sigint_) sigaction(SIGINT, &handler_, nullptr);
}

void napi_script_limit__::check() {
  if (outer_ != nullptr) outer_->check();
  if (why_ != 0) return;
  if (sigint_ && sigints != before_) why_ = kSignal;
  else if (timeout_ >= 0 && now() >= deadline_) why_ = kTime;
}

napi_status napi_script_limit__::finish(napi_status status) {
  const int why = why_;
  leave();
  // One that ended by itself has its result, unless an interrupt just missed it
  if (why == 0 || env_->termination_requested()) return status;
  JSContext *ctx = env_->context();
  if (JS_HasException(ctx)) JS_FreeValue(ctx, JS_GetException(ctx));
  env_->clear_last_exception();
  if (why == kSignal)
    return env_->module_wrap().throw_error("ERR_SCRIPT_EXECUTION_INTERRUPTED", "Script execution was interrupted by `SIGINT`");
  return env_->module_wrap().throw_error("ERR_SCRIPT_EXECUTION_TIMEOUT", ("Script execution timed out after " + std::to_string(timeout_) + "ms").c_str());
}
''')
sub(I+'napi_env.h',('#include "napi_module_wrap.h"\n','#include "napi_module_wrap.h"\n#include "napi_script_limit.h"\n'),
  ('  bool termination_requested() const;\n','  bool termination_requested() const;\n  // The innermost limit of the scripts that run (napi_script_limit.h)\n  napi_script_limit__ *script_limit = nullptr;\n'))
sub(I+'napi_env.cc',('''  __chronolog_signals_poll();
  for (napi_env env : interrupts->envs)
  {
''','''  __chronolog_signals_poll();
  for (napi_env env : interrupts->envs)
  {
    if (env->script_limit != nullptr)
      env->script_limit->check();
'''),('  return termination_requested_.load(std::memory_order_acquire);\n','  return termination_requested_.load(std::memory_order_acquire) || (script_limit != nullptr && script_limit->reached());\n'))
sub(I+'napi_module_wrap.h',('  napi_status throw_error(const char *code, const char *message);\n','public:\n  napi_status throw_error(const char *code, const char *message);\n\nprivate:\n'))
sub(I+'napi_module_wrap.cc',('''  (void)timeout;
  (void)break_on_sigint;
  record *entry = find(module);''','''  record *entry = find(module);'''),('''  JSValue promise = JS_UNDEFINED;
  napi_status status = evaluate_unless_terminated(entry, &promise);
  if (status != napi_ok)
    return status;
  return wrap_owned(promise, result_out);
''','''  JSValue promise = JS_UNDEFINED;
  napi_script_limit__ limit(env_, timeout, break_on_sigint);
  napi_status status = limit.finish(evaluate_unless_terminated(entry, &promise));
  if (status != napi_ok)
    return status;
  return wrap_owned(promise, result_out);
'''))
sub(I+'napi_contextify.cc',('''        (void)timeout;
        (void)display_errors;
        (void)break_on_sigint;
''','''        (void)display_errors;
'''),('''        JSValue result = JS_UNDEFINED;
        if (record != nullptr)
        {
            napi_status sync_status = ''','''        napi_script_limit__ limit(env_, timeout, break_on_sigint);
        JSValue result = JS_UNDEFINED;
        if (record != nullptr)
        {
            napi_status sync_status = '''),('return napi_quickjs_set_last_error(env_, napi_pending_exception, "Exception while running contextify script");','return limit.finish(napi_quickjs_set_last_error(env_, napi_pending_exception, "Exception while running contextify script"));'),
('return napi_util__::return_pending_if_caught(env_, "Exception while running contextify script");','return limit.finish(napi_util__::return_pending_if_caught(env_, "Exception while running contextify script"));'))
sub('napi/quickjs/CMakeLists.txt',('  src/internal/napi_module_wrap.cc\n','  src/internal/napi_module_wrap.cc\n  src/internal/napi_script_limit.cc\n'))
