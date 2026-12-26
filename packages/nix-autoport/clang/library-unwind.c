/* SPDX-License-Identifier: MIT */
/* For a library that catches C++ exceptions: `__wasm_lpad_context`, where the compiler's code and the C++ runtime
 * tell each other which exception it is and who wants it. libunwind has one for each thread, and a library cannot
 * use another module's thread_local variable. So it has its own, with the one function of libunwind's that shares it
 * with the compiler's code (Unwind-wasm.c). */
#include <stdint.h>
#include <unwind.h>

_Unwind_Reason_Code __gxx_personality_wasm0(int version, _Unwind_Action actions, uint64_t exception_class,
  _Unwind_Exception *exception, struct _Unwind_Context *context);

__attribute__((visibility("hidden"))) _Thread_local struct { uintptr_t lpad_index, lsda, selector; } __wasm_lpad_context;

__attribute__((visibility("hidden"))) _Unwind_Reason_Code _Unwind_CallPersonality(void *exception) {
  __wasm_lpad_context.selector = 0;
  _Unwind_Exception *thrown = exception;
  return __gxx_personality_wasm0(1, _UA_SEARCH_PHASE, thrown->exception_class, thrown, (struct _Unwind_Context *)&__wasm_lpad_context);
}
