# async_hooks: the program's own code runs as async id 1, as in Node (triggerId of what it starts)
sub('src/internal_binding/binding_async_wrap.cc',('''}  // namespace

''','''}  // namespace

void SetRootAsyncIds(napi_env env, double execution, double trigger) {
  double* ids = IdFields(env, GetState(env));
  if (ids == nullptr) return;
  ids[kExecutionAsyncId] = execution;
  ids[kTriggerAsyncId] = trigger;
}

'''))
sub('src/edge_runtime.cc',('#include "edge_runtime.h"\n','#include "edge_runtime.h"\n#include <node_api.h>\nnamespace internal_binding { void SetRootAsyncIds(napi_env env, double execution, double trigger); }\n'),
    ('''  if (selected_main_builtin_id != nullptr && selected_main_builtin_id[0] != '\\0') {
    if (EdgeExecuteBuiltin''','''  internal_binding::SetRootAsyncIds(env, 1, 0);
  if (selected_main_builtin_id != nullptr && selected_main_builtin_id[0] != '\\0') {
    if (EdgeExecuteBuiltin'''),
    ('''  entry_callback_scope.Close();
  if (status == napi_ok) {''','''  entry_callback_scope.Close();
  internal_binding::SetRootAsyncIds(env, 0, 0);
  if (status == napi_ok) {'''))
# A handle's descriptor was never one that nobody looks after: in a worker each handle warned that it was
sub('src/internal_binding/binding_fs.cc',("""  if (wrap->fd >= 0) {
    EdgeWorkerEnvRemoveUnmanagedFd(env, wrap->fd);
  }
  EdgeStreamBaseInit""","""  EdgeStreamBaseInit"""))
