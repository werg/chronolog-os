// The histograms of node:perf_hooks: createHistogram() and monitorEventLoopDelay(), over Node's deps/histogram.
// A clone in another thread is the same histogram, as in Node.
#include "internal_binding/binding_histogram.h"

#include <hdr/hdr_histogram.h>
#include <uv.h>

#include <cmath>
#include <limits>
#include <memory>
#include <mutex>
#include <unordered_map>

#include "edge_env_loop.h"
#include "edge_environment.h"
#include "edge_handle_wrap.h"
#include "internal_binding/helpers.h"

namespace internal_binding {
namespace {

class Histogram {
 public:
  Histogram(int64_t lowest, int64_t highest, int figures) { hdr_init(lowest, highest, figures, &data_); }
  ~Histogram() { hdr_close(data_); }
  Histogram(const Histogram&) = delete;

  template <typename F>
  auto With(F&& f) {
    std::lock_guard<std::mutex> lock(mutex_);
    return f(*this);
  }
  void Record(int64_t value) {
    if (hdr_record_value(data_, value)) count++;
    else exceeds++;
  }
  // The time since the last call
  void RecordDelta() {
    const uint64_t now = uv_hrtime();
    if (last_ > 0) Record(static_cast<int64_t>(now - last_));
    last_ = now;
  }
  void Reset() {
    hdr_reset(data_);
    count = exceeds = last_ = 0;
  }
  double Add(Histogram& other) {
    if (&other == this) return With([&](Histogram& h) { return h.AddLocked(h); });
    std::scoped_lock lock(mutex_, other.mutex_);
    return AddLocked(other);
  }
  hdr_histogram* data() { return data_; }
  uint64_t count = 0, exceeds = 0;

 private:
  double AddLocked(Histogram& other) {
    count += other.count;
    exceeds += other.exceeds;
    last_ = std::max(last_, other.last_);
    return static_cast<double>(hdr_add(data_, other.data_));
  }
  std::mutex mutex_;
  hdr_histogram* data_ = nullptr;
  uint64_t last_ = 0;
};

constexpr napi_type_tag kTag = {0x6368726f6e6f6c6f, 0x672d686973746f67};
struct Wrap {
  explicit Wrap(std::shared_ptr<Histogram> of) : histogram(std::move(of)) {}
  std::shared_ptr<Histogram> histogram;
  // Of monitorEventLoopDelay()
  EdgeHandleWrap handle{};
  uv_timer_t timer{};
  int32_t interval = 0;
  bool enabled = false;
};

Wrap* Of(napi_env env, napi_value value) {
  bool mine = false;
  void* data = nullptr;
  if (value == nullptr || napi_check_object_type_tag(env, value, &kTag, &mine) != napi_ok || !mine || napi_unwrap(env, value, &data) != napi_ok) return nullptr;
  return static_cast<Wrap*>(data);
}

struct Call {
  Call(napi_env env, napi_callback_info info) {
    napi_get_cb_info(env, info, &argc, argv, &self, nullptr);
    wrap = Of(env, self);
    if (wrap == nullptr) napi_throw_type_error(env, "ERR_INVALID_THIS", "Value of \"this\" must be of type Histogram");
  }
  size_t argc = 3;
  napi_value argv[3] = {nullptr, nullptr, nullptr}, self = nullptr;
  Wrap* wrap = nullptr;
};

napi_value Number(napi_env env, double value) {
  napi_value out = nullptr;
  napi_create_double(env, value, &out);
  return out;
}
napi_value Big(napi_env env, int64_t value) {
  napi_value out = nullptr;
  napi_create_bigint_int64(env, value, &out);
  return out;
}

// One number of a histogram, as a Number and as a BigInt
template <int64_t (*Get)(Histogram&), napi_value (*Make)(napi_env, int64_t)>
napi_value One(napi_env env, napi_callback_info info) {
  Call call(env, info);
  return call.wrap == nullptr ? nullptr : Make(env, call.wrap->histogram->With(Get));
}
napi_value AsNumber(napi_env env, int64_t value) { return Number(env, static_cast<double>(value)); }
int64_t Count(Histogram& h) { return static_cast<int64_t>(h.count); }
int64_t Exceeds(Histogram& h) { return static_cast<int64_t>(h.exceeds); }
int64_t Min(Histogram& h) { return hdr_min(h.data()); }
int64_t Max(Histogram& h) { return hdr_max(h.data()); }

template <double (*Get)(const hdr_histogram*)>
napi_value Fraction(napi_env env, napi_callback_info info) {
  Call call(env, info);
  return call.wrap == nullptr ? nullptr : Number(env, call.wrap->histogram->With([](Histogram& h) { return Get(h.data()); }));
}

template <napi_value (*Make)(napi_env, int64_t)>
napi_value Percentile(napi_env env, napi_callback_info info) {
  Call call(env, info);
  double at = 0;
  if (call.wrap == nullptr || napi_get_value_double(env, call.argv[0], &at) != napi_ok) return nullptr;
  return Make(env, call.wrap->histogram->With([at](Histogram& h) { return hdr_value_at_percentile(h.data(), at); }));
}

// Sets percentile -> value in the Map given
template <napi_value (*Make)(napi_env, int64_t)>
napi_value Percentiles(napi_env env, napi_callback_info info) {
  Call call(env, info);
  napi_value set = nullptr;
  if (call.wrap == nullptr || napi_get_named_property(env, call.argv[0], "set", &set) != napi_ok) return nullptr;
  std::vector<std::pair<double, int64_t>> all;
  call.wrap->histogram->With([&](Histogram& h) {
    hdr_iter at;
    hdr_iter_percentile_init(&at, h.data(), 1);
    while (hdr_iter_next(&at)) all.emplace_back(at.specifics.percentiles.percentile, at.value);
  });
  for (const auto& [key, value] : all) {
    napi_value argv[] = {Number(env, key), Make(env, value)};
    if (napi_call_function(env, call.argv[0], set, 2, argv, nullptr) != napi_ok) return nullptr;
  }
  return nullptr;
}

bool Whole(napi_env env, napi_value value, int64_t* out) {
  napi_valuetype type = napi_undefined;
  bool lossless = true;
  napi_typeof(env, value, &type);
  if (type == napi_bigint) return napi_get_value_bigint_int64(env, value, out, &lossless) == napi_ok && lossless;
  return napi_get_value_int64(env, value, out) == napi_ok;
}

napi_value Record(napi_env env, napi_callback_info info) {
  Call call(env, info);
  int64_t value = 0;
  if (call.wrap == nullptr) return nullptr;
  if (!Whole(env, call.argv[0], &value) || value < 1) napi_throw_range_error(env, "ERR_OUT_OF_RANGE", "value is out of range");
  else call.wrap->histogram->With([value](Histogram& h) { h.Record(value); });
  return nullptr;
}
napi_value RecordDelta(napi_env env, napi_callback_info info) {
  Call call(env, info);
  if (call.wrap != nullptr) call.wrap->histogram->With([](Histogram& h) { h.RecordDelta(); });
  return nullptr;
}
napi_value Reset(napi_env env, napi_callback_info info) {
  Call call(env, info);
  if (call.wrap != nullptr) call.wrap->histogram->With([](Histogram& h) { h.Reset(); });
  return nullptr;
}
napi_value Add(napi_env env, napi_callback_info info) {
  Call call(env, info);
  Wrap* other = call.wrap == nullptr ? nullptr : Of(env, call.argv[0]);
  return other == nullptr ? nullptr : Number(env, call.wrap->histogram->Add(*other->histogram));
}

void Delete(void* data) { delete static_cast<Wrap*>(data); }
void Close(void* data) {
  auto* wrap = static_cast<Wrap*>(data);
  if (wrap->handle.state != kEdgeHandleInitialized) return;
  wrap->handle.state = kEdgeHandleClosing;
  wrap->enabled = false;
  uv_close(reinterpret_cast<uv_handle_t*>(&wrap->timer), [](uv_handle_t* handle) {
    auto* closed = static_cast<Wrap*>(handle->data);
    EdgeHandleWrapCompleteClose(&closed->handle, closed, Delete);
  });
}
void Finalize(napi_env env, void* data, void*) {
  auto* wrap = static_cast<Wrap*>(data);
  if (wrap->interval == 0) return Delete(wrap);
  Close(wrap);
  EdgeHandleWrapFinalizeNative(env, &wrap->handle, wrap, Delete);
}

napi_value Start(napi_env env, napi_callback_info info) {
  Call call(env, info);
  Wrap* wrap = call.wrap;
  if (wrap == nullptr || wrap->enabled || wrap->handle.state != kEdgeHandleInitialized) return nullptr;
  bool reset = false;
  if (call.argc > 0) napi_get_value_bool(env, call.argv[0], &reset);
  if (reset) wrap->histogram->With([](Histogram& h) { h.Reset(); });
  wrap->enabled = true;
  uv_timer_start(
      &wrap->timer, [](uv_timer_t* timer) { static_cast<Wrap*>(timer->data)->histogram->With([](Histogram& h) { h.RecordDelta(); }); },
      wrap->interval, wrap->interval);
  uv_unref(reinterpret_cast<uv_handle_t*>(&wrap->timer));
  return nullptr;
}
napi_value Stop(napi_env env, napi_callback_info info) {
  Call call(env, info);
  if (call.wrap == nullptr || !call.wrap->enabled) return nullptr;
  call.wrap->enabled = false;
  uv_timer_stop(&call.wrap->timer);
  return nullptr;
}

const napi_property_descriptor kMethods[] = {
#define METHOD(name, ...) {name, nullptr, __VA_ARGS__, nullptr, nullptr, nullptr, napi_default_method, nullptr}
    METHOD("count", One<Count, AsNumber>),
    METHOD("countBigInt", One<Count, Big>),
    METHOD("exceeds", One<Exceeds, AsNumber>),
    METHOD("exceedsBigInt", One<Exceeds, Big>),
    METHOD("min", One<Min, AsNumber>),
    METHOD("minBigInt", One<Min, Big>),
    METHOD("max", One<Max, AsNumber>),
    METHOD("maxBigInt", One<Max, Big>),
    METHOD("mean", Fraction<hdr_mean>),
    METHOD("stddev", Fraction<hdr_stddev>),
    METHOD("percentile", Percentile<AsNumber>),
    METHOD("percentileBigInt", Percentile<Big>),
    METHOD("percentiles", Percentiles<AsNumber>),
    METHOD("percentilesBigInt", Percentiles<Big>),
    METHOD("reset", Reset),
};
const napi_property_descriptor kRecording[] = {METHOD("record", Record), METHOD("recordDelta", RecordDelta), METHOD("add", Add)};
const napi_property_descriptor kWatching[] = {METHOD("start", Start), METHOD("stop", Stop)};
#undef METHOD

// An object of a class of its own: a plain one would be cloned by its properties
napi_value Instance(napi_env env, const napi_property_descriptor* more, size_t count) {
  std::vector<napi_property_descriptor> all(std::begin(kMethods), std::end(kMethods));
  all.insert(all.end(), more, more + count);
  napi_value type = nullptr, self = nullptr;
  auto self_only = [](napi_env env, napi_callback_info info) {
    napi_value self = nullptr;
    napi_get_cb_info(env, info, nullptr, nullptr, &self, nullptr);
    return self;
  };
  if (napi_define_class(env, "Histogram", NAPI_AUTO_LENGTH, self_only, nullptr, all.size(), all.data(), &type) != napi_ok ||
      napi_new_instance(env, type, 0, nullptr, &self) != napi_ok)
    return nullptr;
  return self;
}

Wrap* Put(napi_env env, napi_value object, std::shared_ptr<Histogram> histogram, bool keep) {
  auto* wrap = new Wrap(std::move(histogram));
  if (napi_wrap(env, object, wrap, Finalize, nullptr, keep ? &wrap->handle.wrapper_ref : nullptr) != napi_ok) {
    delete wrap;
    return nullptr;
  }
  return napi_type_tag_object(env, object, &kTag) == napi_ok ? wrap : nullptr;
}

napi_value New(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3] = {nullptr, nullptr, nullptr}, self = nullptr;
  napi_get_cb_info(env, info, &argc, argv, &self, nullptr);
  int64_t lowest = 1, highest = std::numeric_limits<int64_t>::max();
  int32_t figures = 3;
  if (argc > 0) Whole(env, argv[0], &lowest);
  if (argc > 1) Whole(env, argv[1], &highest);
  if (argc > 2) napi_get_value_int32(env, argv[2], &figures);
  return Put(env, self, std::make_shared<Histogram>(lowest, highest, figures), false) != nullptr ? self : nullptr;
}

napi_value CreateDelay(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {nullptr}, self = nullptr;
  napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr);
  int32_t interval = 0;
  uv_loop_t* loop = EdgeGetEnvLoop(env);
  if (argc < 1 || napi_get_value_int32(env, argv[0], &interval) != napi_ok || interval < 1 || loop == nullptr) return nullptr;
  self = Instance(env, kWatching, std::size(kWatching));
  if (self == nullptr) return nullptr;
  // As Node has it: from 1 ns to an hour
  Wrap* wrap = Put(env, self, std::make_shared<Histogram>(1, 3600000000000, 3), true);
  if (wrap == nullptr) return nullptr;
  napi_ref own = wrap->handle.wrapper_ref;
  EdgeHandleWrapInit(&wrap->handle, env);
  wrap->handle.wrapper_ref = own;
  wrap->interval = interval;
  uv_timer_init(loop, &wrap->timer);
  uv_unref(reinterpret_cast<uv_handle_t*>(&wrap->timer));
  wrap->timer.data = wrap;
  EdgeHandleWrapAttach(&wrap->handle, wrap, reinterpret_cast<uv_handle_t*>(&wrap->timer), Close);
  wrap->handle.state = kEdgeHandleInitialized;
  return self;
}

// Those that went to another thread, kept as long as the process
std::mutex shared_mutex;
std::unordered_map<uint32_t, std::shared_ptr<Histogram>> shared;

}  // namespace

bool ShareHistogram(napi_env env, napi_value handle, uint32_t* id) {
  Wrap* wrap = Of(env, handle);
  if (wrap == nullptr) return false;
  *id = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(wrap->histogram.get()));
  std::lock_guard<std::mutex> lock(shared_mutex);
  shared[*id] = wrap->histogram;
  return true;
}

napi_value HistogramOf(napi_env env, uint32_t id) {
  std::shared_ptr<Histogram> histogram;
  {
    std::lock_guard<std::mutex> lock(shared_mutex);
    auto at = shared.find(id);
    if (at == shared.end()) return nullptr;
    histogram = at->second;
  }
  napi_value self = Instance(env, kRecording, std::size(kRecording));
  if (self == nullptr) return nullptr;
  return Put(env, self, std::move(histogram), false) != nullptr ? self : nullptr;
}

bool DefineHistograms(napi_env env, napi_value binding) {
  std::vector<napi_property_descriptor> all(std::begin(kMethods), std::end(kMethods));
  all.insert(all.end(), std::begin(kRecording), std::end(kRecording));
  napi_value type = nullptr, delay = nullptr;
  return napi_define_class(env, "Histogram", NAPI_AUTO_LENGTH, New, nullptr, all.size(), all.data(), &type) == napi_ok &&
         napi_set_named_property(env, binding, "Histogram", type) == napi_ok &&
         napi_create_function(env, "createELDHistogram", NAPI_AUTO_LENGTH, CreateDelay, nullptr, &delay) == napi_ok &&
         napi_set_named_property(env, binding, "createELDHistogram", delay) == napi_ok;
}

}  // namespace internal_binding
