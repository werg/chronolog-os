#pragma once
#include <cstdint>

#include "node_api.h"

namespace internal_binding {
// `Histogram` and `createELDHistogram` of internalBinding('performance')
bool DefineHistograms(napi_env env, napi_value binding);
// For a message: the number of a histogram, and in the thread that gets it the same histogram again
bool ShareHistogram(napi_env env, napi_value handle, uint32_t* id);
napi_value HistogramOf(napi_env env, uint32_t id);
}  // namespace internal_binding
