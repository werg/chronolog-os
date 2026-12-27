// Thread-safe functions, as Node has them (its src/node_api.cc): any thread puts calls into a queue, and the event loop makes them, one after
// the other, in the async context they were made for. Included by Edge's node_api.cc.
struct napi_threadsafe_function__ {
  enum : unsigned { kIdle = 0, kRunning = 1, kPending = 2 };
  static constexpr unsigned kMaxIterations = 1000;

  napi_env env = nullptr;
  napi_ref func = nullptr;
  napi_async_context async_context = nullptr;
  napi_threadsafe_function_call_js call_js_cb = nullptr;
  napi_finalize finalize_cb = nullptr;
  void* finalize_data = nullptr;
  void* context = nullptr;
  size_t max_queue_size = 0;

  std::mutex mutex;
  std::condition_variable room;
  std::deque<void*> queue;    // these three under the mutex
  size_t thread_count = 0;
  bool closing = false;
  bool closed = false;        // the loop is done with it: the last thread that leaves deletes it

  std::atomic<unsigned> dispatch_state{kIdle};
  uv_async_t async{};
  bool handles_closing = false;  // on the loop's thread only

  static void Cleanup(void* self) { static_cast<napi_threadsafe_function__*>(self)->Close(true); }

  void Send() {
    // A dispatch that is running looks again before it ends
    if ((dispatch_state.fetch_or(kPending) & kRunning) != 0) return;
    if (uv_async_send(&async) != 0) std::abort();
  }

  // For the thread that calls after the end: it gives up its share, and deletes what nobody else has
  napi_status Leave(std::unique_lock<std::mutex>& lock) {
    if (thread_count == 0) return napi_invalid_arg;
    thread_count--;
    const bool last = closed && thread_count == 0;
    lock.unlock();
    if (last) delete this;
    return napi_closing;
  }

  napi_status Push(void* data, napi_threadsafe_function_call_mode mode) {
    std::unique_lock<std::mutex> lock(mutex);
    while (max_queue_size > 0 && queue.size() >= max_queue_size && !closing) {
      if (mode == napi_tsfn_nonblocking) {
        // One thread runs at a time here. A caller that tries again at once would keep the reader from its turn
        lock.unlock();
        sched_yield();
        return napi_queue_full;
      }
      room.wait(lock);
    }
    if (closing) return Leave(lock);
    queue.push_back(data);
    Send();
    return napi_ok;
  }

  napi_status Acquire() {
    std::lock_guard<std::mutex> lock(mutex);
    if (closing) return napi_closing;
    thread_count++;
    return napi_ok;
  }

  napi_status Release(napi_threadsafe_function_release_mode mode) {
    std::unique_lock<std::mutex> lock(mutex);
    if (thread_count == 0) return napi_invalid_arg;
    thread_count--;
    if ((thread_count == 0 || mode == napi_tsfn_abort) && !closing) {
      closing = mode == napi_tsfn_abort;
      if (closing) room.notify_all();
      Send();
    }
    const bool last = closed && thread_count == 0;
    lock.unlock();
    if (last) delete this;
    return napi_ok;
  }

  // Runs `call` as a callback from the loop: whatever it throws is an uncaught exception
  template <typename Call>
  void Enter(Call&& call) {
    edge::HandleScope scope(env);
    if (!scope.is_open()) return;
    const bool entered = EnterAsyncContextScope(env, async_context) == napi_ok;
    call();
    const bool failed = HasPendingException(env);
    if (failed) (void)EdgeHandlePendingExceptionNow(env, nullptr);
    if (entered) ExitAsyncContextScope(env, async_context, failed);
  }

  bool DispatchOne() {
    void* data = nullptr;
    bool popped = false, more = false, end = false;
    {
      std::lock_guard<std::mutex> lock(mutex);
      if (closing) {
        end = true;
      } else {
        if (!queue.empty()) {
          data = queue.front();
          queue.pop_front();
          popped = true;
          if (max_queue_size > 0) room.notify_one();
        }
        more = !queue.empty();
        // Nobody can call it any more, and everything was called
        if (!more && thread_count == 0) { closing = true; end = true; }
      }
    }
    if (popped) Enter([&] {
      napi_value callback = nullptr;
      if (func != nullptr) (void)napi_get_reference_value(env, func, &callback);
      Call(env, callback, data);
    });
    if (end) Close(false);
    return more;
  }

  void Call(napi_env to, napi_value callback, void* data) {
    if (call_js_cb != nullptr) return call_js_cb(to, callback, context, data);
    if (to == nullptr || callback == nullptr) return;
    napi_value receiver = nullptr;
    if (napi_get_undefined(to, &receiver) == napi_ok) (void)napi_call_function(to, receiver, callback, 0, nullptr, nullptr);
  }

  void Dispatch() {
    bool more = true;
    // Other work of the loop gets its turn
    for (unsigned left = kMaxIterations; more && left > 0; left--) {
      dispatch_state = kRunning;
      more = DispatchOne();
      if (dispatch_state.exchange(kIdle) != kRunning) more = true;
      if (handles_closing) return;
    }
    if (more) Send();
  }

  // On the loop's thread; `env_ends` when the environment goes away under it
  void Close(bool env_ends) {
    if (env_ends) {
      std::lock_guard<std::mutex> lock(mutex);
      closing = true;
      room.notify_all();
    }
    if (handles_closing) return;
    handles_closing = true;
    uv_close(reinterpret_cast<uv_handle_t*>(&async), [](uv_handle_t* handle) {
      static_cast<napi_threadsafe_function__*>(handle->data)->Finalize();
    });
  }

  void Finalize() {
    (void)napi_remove_env_cleanup_hook(env, Cleanup, this);
    if (finalize_cb != nullptr) Enter([&] { finalize_cb(env, finalize_data, context); });
    // Data that was never delivered goes back to its owner, who sees by the missing env that there is nothing to call
    std::deque<void*> rest;
    {
      std::lock_guard<std::mutex> lock(mutex);
      rest.swap(queue);
    }
    for (void* data : rest) Call(nullptr, nullptr, data);
    {
      edge::HandleScope scope(env);
      if (func != nullptr) (void)napi_delete_reference(env, std::exchange(func, nullptr));
      DestroyAsyncContext(async_context);
      delete std::exchange(async_context, nullptr);
    }
    std::unique_lock<std::mutex> lock(mutex);
    closed = true;
    const bool last = thread_count == 0;
    lock.unlock();
    if (last) delete this;
  }
};

extern "C" {

napi_status NAPI_CDECL napi_create_threadsafe_function(
    napi_env env, napi_value func, napi_value async_resource, napi_value async_resource_name, size_t max_queue_size,
    size_t initial_thread_count, void* thread_finalize_data, napi_finalize thread_finalize_cb, void* context,
    napi_threadsafe_function_call_js call_js_cb, napi_threadsafe_function* result) {
  if (!CheckEnv(env) || async_resource_name == nullptr || initial_thread_count == 0 || result == nullptr) return napi_invalid_arg;
  if (func == nullptr) {
    if (call_js_cb == nullptr) return napi_invalid_arg;
  } else {
    napi_valuetype type;
    if (napi_typeof(env, func, &type) != napi_ok || type != napi_function) return napi_function_expected;
  }
  uv_loop_t* loop = EdgeGetEnvLoop(env);
  if (loop == nullptr) return napi_generic_failure;
  auto* made = new (std::nothrow) napi_threadsafe_function__();
  if (made == nullptr) return napi_generic_failure;
  napi_status status = CreateAsyncContext(env, async_resource, async_resource_name, &made->async_context);
  if (status == napi_ok && func != nullptr) status = napi_create_reference(env, func, 1, &made->func);
  if (status == napi_ok && uv_async_init(loop, &made->async, [](uv_async_t* async) {
        static_cast<napi_threadsafe_function__*>(async->data)->Dispatch();
      }) != 0) status = napi_generic_failure;
  if (status != napi_ok) {
    if (made->func != nullptr) (void)napi_delete_reference(env, made->func);
    if (made->async_context != nullptr) { DestroyAsyncContext(made->async_context); delete made->async_context; }
    delete made;
    return status;
  }
  made->env = env;
  made->async.data = made;
  made->call_js_cb = call_js_cb;
  made->finalize_cb = thread_finalize_cb;
  made->finalize_data = thread_finalize_data;
  made->context = context;
  made->max_queue_size = max_queue_size;
  made->thread_count = initial_thread_count;
  (void)EdgeAddEnvCleanupHook(env, napi_threadsafe_function__::Cleanup, made);
  *result = made;
  return napi_ok;
}

napi_status NAPI_CDECL napi_get_threadsafe_function_context(napi_threadsafe_function func, void** result) {
  if (func == nullptr || result == nullptr) return napi_invalid_arg;
  *result = func->context;
  return napi_ok;
}

napi_status NAPI_CDECL napi_call_threadsafe_function(
    napi_threadsafe_function func, void* data, napi_threadsafe_function_call_mode is_blocking) {
  return func == nullptr ? napi_invalid_arg : func->Push(data, is_blocking);
}

napi_status NAPI_CDECL napi_acquire_threadsafe_function(napi_threadsafe_function func) {
  return func == nullptr ? napi_invalid_arg : func->Acquire();
}

napi_status NAPI_CDECL napi_release_threadsafe_function(
    napi_threadsafe_function func, napi_threadsafe_function_release_mode mode) {
  return func == nullptr ? napi_invalid_arg : func->Release(mode);
}

napi_status NAPI_CDECL napi_unref_threadsafe_function(node_api_basic_env, napi_threadsafe_function func) {
  if (func == nullptr) return napi_invalid_arg;
  if (!func->handles_closing) uv_unref(reinterpret_cast<uv_handle_t*>(&func->async));
  return napi_ok;
}

napi_status NAPI_CDECL napi_ref_threadsafe_function(node_api_basic_env, napi_threadsafe_function func) {
  if (func == nullptr) return napi_invalid_arg;
  if (!func->handles_closing) uv_ref(reinterpret_cast<uv_handle_t*>(&func->async));
  return napi_ok;
}

}  // extern "C"
