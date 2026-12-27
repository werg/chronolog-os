# --- perf_hooks: histograms (Edge's answered 0 to everything and could not be constructed) and the marks of nodeTiming
NODE=os.path.join('..','node')
for name in ('binding_histogram.h','binding_histogram.cc'): same('src/internal_binding/'+name,open(os.path.join(HERE,'src',name)).read())
for name in ('src/hdr_histogram.c','src/hdr_atomic.h','src/hdr_malloc.h','src/hdr_tests.h','include/hdr/hdr_histogram.h','include/hdr/hdr_histogram_version.h'):
    same('deps/histogram/'+name,open(os.path.join(NODE,'deps/histogram',name)).read())
sub('src/bindings/CMakeLists.txt',('  "${EDGE_ROOT}/src/internal_binding/binding_performance.cc"\n','  "${EDGE_ROOT}/src/internal_binding/binding_performance.cc"\n  "${EDGE_ROOT}/src/internal_binding/binding_histogram.cc"\n'))
s=open('CMakeLists.txt').read()
s+='''
# node:perf_hooks' histograms
add_library(chronolog_histogram STATIC "${PROJECT_ROOT}/deps/histogram/src/hdr_histogram.c")
target_include_directories(chronolog_histogram PUBLIC "${PROJECT_ROOT}/deps/histogram/include" PRIVATE "${PROJECT_ROOT}/deps/histogram/src")
target_link_libraries(edge_bindings PRIVATE chronolog_histogram)
target_link_libraries(edge_runtime PUBLIC chronolog_histogram)
'''
open('CMakeLists.txt','w').write(s)
P='src/internal_binding/binding_performance.cc'; s=open(P).read()
a=s.index('napi_value ReturnBigIntZero(napi_env env)'); b=s.index('bool DefineMethod(napi_env env',a); s=s[:a]+s[b:]
a=s.index('napi_value CreateHistogramHandle(napi_env env)'); b=s.index('napi_value HistogramConstructorCallback('); b=s.index('\n}\n',b)+3; s=s[:a]+s[b:]
a=s.index('  napi_value histogram_ctor = nullptr;'); b=s.index('  DeleteRefIfPresent(env, &state.binding_ref);',a); s=s[:a]+'  DefineHistograms(env, out);\n\n'+s[b:]
s=s.replace('  DefineMethod(env, out, "createELDHistogram", CreateELDHistogramCallback);\n','').replace('#include "internal_binding/binding_performance.h"\n','#include "internal_binding/binding_performance.h"\n#include "internal_binding/binding_histogram.h"\n',1)
# The marks of performance.nodeTiming: all threads count from the start of the process
s=s.replace('void DeleteRefIfPresent(napi_env env, napi_ref* ref);','const uint64_t process_start_ns = uv_hrtime();\ndouble NowMicrosSinceEpoch();\nconst double process_start_us = NowMicrosSinceEpoch();\nuint64_t node_start_ns = process_start_ns, engine_start_ns = process_start_ns;\n\nvoid DeleteRefIfPresent(napi_env env, napi_ref* ref);',1)
s=s.replace('  state.time_origin_ns = uv_hrtime();\n  state.time_origin_timestamp_us = NowMicrosSinceEpoch();\n','  state.time_origin_ns = process_start_ns;\n  state.time_origin_timestamp_us = process_start_us;\n')
s=s.replace('kEnvironment, now_ns);','kEnvironment, static_cast<double>(std::max(uv_hrtime(), engine_start_ns + 1)));').replace('kNodeStart, now_ns);','kNodeStart, static_cast<double>(node_start_ns));').replace('kV8Start, now_ns);','kV8Start, static_cast<double>(engine_start_ns));').replace('  SetMilestoneValue(env, milestones, kLoopStart, now_ns);\n','')
a=s.index('  napi_value zero = nullptr;\n',s.index('napi_value UvMetricsInfoCallback(')); b=s.index('  return out;\n}',a+200)
s=s[:a]+'''  uv_loop_t* loop = nullptr;
  uv_metrics_t metrics{};
  if (napi_get_uv_event_loop(env, &loop) == napi_ok && loop != nullptr) (void)uv_metrics_info(loop, &metrics);
  napi_set_element(env, out, 0, ReturnNumber(env, static_cast<double>(metrics.loop_count)));
  napi_set_element(env, out, 1, ReturnNumber(env, static_cast<double>(metrics.events)));
  napi_set_element(env, out, 2, ReturnNumber(env, static_cast<double>(metrics.events_waiting)));
'''+s[b:]
s=s.replace('napi_value InitPerformance(napi_env env) {','''void PerformanceMarkStart(bool engine) {
  (engine ? engine_start_ns : node_start_ns) = std::max(uv_hrtime(), (engine ? node_start_ns : process_start_ns) + 1);
}
void PerformanceMarkLoop(napi_env env, bool exit) {
  napi_value milestones = GetMilestonesArray(env);
  const uint32_t which = exit ? kLoopExit : kLoopStart;
  napi_value now = nullptr;
  double was = 0;
  if (milestones == nullptr || napi_get_element(env, milestones, which, &now) != napi_ok || napi_get_value_double(env, now, &was) != napi_ok) return;
  if (was < 0 || exit) SetMilestoneValue(env, milestones, which, static_cast<double>(uv_hrtime()));
}

napi_value InitPerformance(napi_env env) {''',1).replace('#include <chrono>\n','#include <algorithm>\n#include <chrono>\n',1)
open(P,'w').write(s)
sub('src/internal_binding/binding_performance.h',('bool PerformanceHasObserver(','// The marks of nodeTiming\nvoid PerformanceMarkStart(bool engine);\nvoid PerformanceMarkLoop(napi_env env, bool exit);\nbool PerformanceHasObserver('))
sub('src/edge_main.cc',('int main(int argc, char** argv) {\n','int main(int argc, char** argv) {\n  internal_binding::PerformanceMarkStart(false);\n'),
  ('  EdgeInitializeCliProcess();\n','  EdgeInitializeCliProcess();\n  internal_binding::PerformanceMarkStart(true);\n'),('#include "edge_cli.h"\n','#include "edge_cli.h"\n#include "internal_binding/binding_performance.h"\n'))
sub('src/edge_runtime.cc',('  int idle_drain_turns = 0;\n','  internal_binding::PerformanceMarkLoop(env, false);\n  int idle_drain_turns = 0;\n'),
  ('  if (!IsProcessExiting(env) && !IsEnvironmentExitRequested(env)) {\n    (void)ApplyUnsettled','  internal_binding::PerformanceMarkLoop(env, true);\n  if (!IsProcessExiting(env) && !IsEnvironmentExitRequested(env)) {\n    (void)ApplyUnsettled'),
  ('  if (!IsPromisePending(env, value)) return -1;\n\n  uv_loop_t* loop','  if (!IsPromisePending(env, value)) return -1;\n\n  internal_binding::PerformanceMarkLoop(env, false);\n  uv_loop_t* loop'),
  ('#include "edge_runtime.h"\n','#include "edge_runtime.h"\n#include "internal_binding/binding_performance.h"\n'))
# A type tag is no property to be seen
s=open('napi/quickjs/src/js_native_api_quickjs.cc').read()
import re
s=re.sub(r'JS_PROP_C_W_E\); // not enumerable would be nicer.*','JS_PROP_CONFIGURABLE);',s)
open('napi/quickjs/src/js_native_api_quickjs.cc','w').write(s)
sub('src/internal_binding/binding_messaging.cc',('''  if (IsBlockListHandleValue(env, value)) {
    return Remember(value, CreateBlockListHandleCloneMarker(env, value));
''','''  if (uint32_t id = 0; ShareHistogram(env, value, &id)) {
    napi_value number = nullptr;
    napi_create_uint32(env, id, &number);
    return Remember(value, CreateHandleCloneMarker(env, "__histogramCloneMarker", number));
  }
  if (IsBlockListHandleValue(env, value)) {
    return Remember(value, CreateBlockListHandleCloneMarker(env, value));
'''),('''  napi_value block_list_data = nullptr;
  if (IsBlockListHandleCloneMarker(''','''  if (napi_value number = nullptr; IsHandleCloneMarker(env, value, "__histogramCloneMarker", &number)) {
    uint32_t id = 0;
    napi_get_value_uint32(env, number, &id);
    return Remember(value, HistogramOf(env, id));
  }

  napi_value block_list_data = nullptr;
  if (IsBlockListHandleCloneMarker('''),('#include "internal_binding/helpers.h"\n','#include "internal_binding/helpers.h"\n#include "internal_binding/binding_histogram.h"\n'))
