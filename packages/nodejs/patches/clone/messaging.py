# binding_messaging.cc (run by ../node-serdes.py): host objects are told to the serializer through hooks, value by value;
# nothing is walked or copied before it, so a message keeps what the format keeps and getters run once.
M='src/internal_binding/binding_messaging.cc'
def cut(start, end, new='', keep=True):
    # replaces from `start` up to `end`, which stays when `keep`
    s=open(M).read(); a=s.index(start); b=s.index(end,a); b=b if keep else b+len(end)
    open(M,'w').write(s[:a]+new+s[b:])

# The walk keeps only its step for one value: Prepare gives the marker of a host object, Restore the object of a marker
s=open(M).read()
a=s.index('  napi_value Fail() {'); b=s.index('};\n',s.index('  napi_env env;\n  napi_value map_',a))
s=s[:a]+'''  napi_value Remember(napi_value, napi_value value) { return value; }

  napi_env env;
'''+s[b:]
s=s.replace('  napi_value CloneArray(napi_value array, bool allow_host_object_transfer);\n','')
a=s.index('napi_value StructuredCloneWalk::CloneArray('); b=s.index('napi_value StructuredCloneWalk::CloneProperties(',a); s=s[:a]+s[b:]
open(M,'w').write(s)
sub(M,('''    napi_value cloned = Prepare(item, allow_host_object_transfer);
    if (cloned == nullptr) return nullptr;
    if (napi_set_property(env, out, key, cloned) != napi_ok) return nullptr;''','''    if (napi_set_property(env, out, key, item) != napi_ok) return nullptr;'''),
  ('''  if (IsStructuredClonePassThroughValue(env, value)) return value;
  napi_value seen = Find(value);
  if (seen == nullptr || !IsUndefinedValue(env, seen)) return seen;
''','''  if (IsStructuredClonePassThroughValue(env, value)) return value;
'''),
  ('  napi_value prepared_data = Prepare(clone_data);\n  if (prepared_data == nullptr) return nullptr;\n','  napi_value prepared_data = clone_data;\n'))
cut('''  bool is_array = false;
  if (napi_is_array(env, value, &is_array) != napi_ok) return nullptr;
  if (is_array) return CloneArray(''','}\n\nnapi_value CreateBlobHandleFromCloneData','  return value;\n')
cut('''  bool is_array = false;
  if (napi_is_array(env, value, &is_array) != napi_ok) return nullptr;
  if (!is_array && ''','}\n\nnapi_value StructuredCloneWalk::RestoreJSTransferable','  return value;\n')

# The ports of the message that is being read
walk='class StructuredCloneWalk {'
sub(M,(walk,
  '''// The message that is being written
struct WritingMessage {
  napi_value transfer_list;
  napi_value nested;  // what transferred objects ask to have transferred with them
  std::vector<QueuedMessage::TransferredPortEntry>* ports;
};
thread_local const WritingMessage* g_writing = nullptr;
struct WritingScope {
  const WritingMessage message;
  const WritingMessage* const outer;
  WritingScope(napi_value list, napi_value nested, std::vector<QueuedMessage::TransferredPortEntry>* ports)
      : message{list, nested, ports}, outer(g_writing) { g_writing = &message; }
  ~WritingScope() { g_writing = outer; }
};

struct ReadingPorts {
  const QueuedMessage* message;
  ReceivedTransferredPortState* state;
};
thread_local const ReadingPorts* g_reading = nullptr;
struct ReadingScope {
  const ReadingPorts ports;
  const ReadingPorts* const outer;
  ReadingScope(const QueuedMessage& message, ReceivedTransferredPortState& state) : ports{&message, &state}, outer(g_reading) { g_reading = &ports; }
  ~ReadingScope() { g_reading = outer; }
};

'''+walk))

# The transfer mode is a private symbol of V8's, which is never inherited
s=open(M).read()
a='if (napi_has_property(env, value, transfer_mode_symbol, &has_mode)'
assert s.count(a)>=3
open(M,'w').write(s.replace(a,'if (napi_has_own_property(env, value, transfer_mode_symbol, &has_mode)'))

sub(M,('!has_mode) return true;\n\n  napi_value transfer_mode = nullptr;','!has_mode) return false;\n\n  napi_value transfer_mode = nullptr;'))

sub(M,('  std::vector<QueuedMessage::TransferredPortEntry> nested_ports;\n  if (!CollectTransferredPorts(env, nested_transfer_list, &nested_ports)) {',
  '''  uint32_t nested_length = 0, at = 0;
  if (g_writing != nullptr && g_writing->nested != nullptr && nested_transfer_list != nullptr &&
      napi_get_array_length(env, nested_transfer_list, &nested_length) == napi_ok &&
      napi_get_array_length(env, g_writing->nested, &at) == napi_ok) {
    for (uint32_t i = 0; i < nested_length; ++i) {
      napi_value item = nullptr;
      if (napi_get_element(env, nested_transfer_list, i, &item) == napi_ok) napi_set_element(env, g_writing->nested, at + i, item);
    }
  }
  std::vector<QueuedMessage::TransferredPortEntry> nested_ports;
  if (!CollectTransferredPorts(env, nested_transfer_list, &nested_ports)) {'''))

# A handle that is a plain object carries a private symbol, so that the serializer asks about it
sub('src/internal_binding/binding_blob.cc',('namespace internal_binding {\n','namespace internal_binding {\n\nvoid EdgeMarkUntransferable(napi_env env, napi_value value);\n'),
  ('      napi_set_named_property(env, handle, "slice", slice_fn) != napi_ok) {\n    return Undefined(env);\n  }\n',
   '      napi_set_named_property(env, handle, "slice", slice_fn) != napi_ok) {\n    return Undefined(env);\n  }\n  EdgeMarkUntransferable(env, handle);\n'))

# the clone of an empty Blob has no parts, as the original has none
sub(M,('  if (napi_create_array_with_length(env, 1, &sources) != napi_ok || sources == nullptr) return nullptr;\n  if (napi_set_element(env, sources, 0, blob_data) != napi_ok) return nullptr;',
  '  if (napi_create_array_with_length(env, byte_length != 0, &sources) != napi_ok || sources == nullptr) return nullptr;\n  if (byte_length != 0 && napi_set_element(env, sources, 0, blob_data) != napi_ok) return nullptr;'),
  # what a clone method throws is what the caller gets
  ('      clone_result = nullptr;\n    }\n  }\n  if (clone_result == nullptr) {\n    ClearPendingException(env);',
   '      bool thrown = false;\n      if (napi_is_exception_pending(env, &thrown) == napi_ok && thrown) return nullptr;\n      clone_result = nullptr;\n    }\n  }\n  if (clone_result == nullptr) {\n    ClearPendingException(env);'))

# V8's private symbols are not inherited
sub('lib/internal/buffer.js',('  Number,\n  Uint8Array,\n} = primordials;','  Number,\n  ObjectPrototypeHasOwnProperty,\n  Uint8Array,\n} = primordials;'),
  ('  return obj[untransferable_object_private_symbol] !== undefined;',
  '  return ObjectPrototypeHasOwnProperty(obj, untransferable_object_private_symbol);'))

# Markers that stand in a value before it is written carry a private symbol, so that the serializer asks about them
sub(M,('''  SetInt32(env, out, "__ubiMessagePortTransferIndex", static_cast<int32_t>(index));
''','''  SetInt32(env, out, "__ubiMessagePortTransferIndex", static_cast<int32_t>(index));
  EdgeMarkUntransferable(env, out);
'''))
s=open(M).read()
s=s.replace('  napi_value prepared_data = StructuredCloneWalk(env).Prepare(transformed_data, true);\n','  napi_value prepared_data = transformed_data;\n')
s=s.replace('  if (napi_create_object(env, &marker) != napi_ok || marker == nullptr) return false;\n  napi_value true_value','  if (napi_create_object(env, &marker) != napi_ok || marker == nullptr) return false;\n  EdgeMarkUntransferable(env, marker);\n  napi_value true_value')
a='''  if (napi_create_object(env, &marker) != napi_ok || marker == nullptr) {
    DeleteTransferredPortRefs(env, &nested_ports);
    return false;
  }
'''
assert a in s; s=s.replace(a,a+'  EdgeMarkUntransferable(env, marker);\n')
# (declared before its use: patches/addons.py defines it further down)
s=s.replace('struct ReadingPorts {','}  // namespace\nvoid EdgeMarkUntransferable(napi_env env, napi_value value);\nnamespace {\n\nstruct ReadingPorts {',1)
open(M,'w').write(s)
cut('  napi_value cloned_marker = nullptr;\n  if (unofficial_napi_structured_clone','  return true;\n}','  if (marker_out != nullptr) *marker_out = marker;\n')
cut('  napi_value cloned = nullptr;\n  if (unofficial_napi_structured_clone(env, marker, nullptr, &cloned)','  return true;\n}','  if (cloned_out != nullptr) *cloned_out = marker;\n')

# The serializer throws what V8 throws; a getter's exception passes
s=open(M).read()
a=s.index('napi_value ReadPendingCloneErrorMessage('); b=s.index('\n}\n',a)+3
s=s[:a]+'''napi_value ReadPendingCloneErrorMessage(napi_env env, napi_value) {
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) == napi_ok && !pending) {
    napi_value err = CreateDataCloneError(env, "The object could not be cloned.");
    if (err != nullptr) napi_throw(env, err);
  }
  return nullptr;
}

// Refuses a transfer list with a buffer that is detached already
bool EnsureNoDetachedArrayBuffer(napi_env env, napi_value buffers) {
  uint32_t length = 0;
  if (buffers == nullptr || napi_get_array_length(env, buffers, &length) != napi_ok) return true;
  for (uint32_t i = 0; i < length; ++i) {
    napi_value item = nullptr;
    bool detached = false;
    if (napi_get_element(env, buffers, i, &item) == napi_ok && napi_is_detached_arraybuffer(env, item, &detached) == napi_ok && detached) {
      napi_value err = CreateDataCloneError(env, "An ArrayBuffer is detached and could not be cloned.");
      if (err != nullptr) napi_throw(env, err);
      return false;
    }
  }
  return true;
}

void DetachArrayBuffers(napi_env env, napi_value buffers) {
  uint32_t length = 0;
  if (buffers == nullptr || napi_get_array_length(env, buffers, &length) != napi_ok) return;
  for (uint32_t i = 0; i < length; ++i) {
    napi_value item = nullptr;
    if (napi_get_element(env, buffers, i, &item) == napi_ok && napi_detach_arraybuffer(env, item) != napi_ok) ClearPendingException(env);
  }
}
'''+s[b:]
open(M,'w').write(s)

# Transferred objects are met by the serializer too: nothing walks or copies the value before it
def function(signature, new=''):
    s=open(M).read(); a=s.index(signature); b=s.index('\n}\n',a)+3
    open(M,'w').write(s[:a]+new+s[b:])
for name in ('TransformTransferredPortsForQueue','TransformTransferredValuesForQueue','RestoreTransferredPortsInValue'):
    s=open(M).read(); a=s.index('napi_value %s(' % name); b=s.index(';\n',a)+2
    open(M,'w').write(s[:a]+s[b:])
    function('napi_value %s(' % name)
function('bool TransferRootJSTransferableValueForQueue(')
sub(M,('  std::vector<ValueTransformPair> nested_seen_pairs;\n  napi_value transformed_data =\n      TransformTransferredPortsForQueue(env, transfer_data, nested_ports, &nested_seen_pairs);\n  if (transformed_data == nullptr) {\n    DeleteTransferredPortRefs(env, &nested_ports);\n    return false;\n  }\n',
       '  napi_value transformed_data = transfer_data;\n'))
function('napi_value TransformMessageTransfers(', '''bool CreateMessageValueForQueue(napi_env env, napi_value payload, EdgeMessagePayload* payload_out);

bool WriteMessageWithTransfers(napi_env env,
                               napi_value value,
                               napi_value transfer_list,
                               std::vector<QueuedMessage::TransferredPortEntry>* ports,
                               EdgeMessagePayload* out) {
  uint32_t length = 0;
  if (transfer_list != nullptr && napi_get_array_length(env, transfer_list, &length) != napi_ok) return false;
  for (uint32_t i = 0; i < length; ++i) {
    napi_value item = nullptr;
    bool is_buffer = false;
    if (napi_get_element(env, transfer_list, i, &item) != napi_ok) return false;
    if ((napi_is_arraybuffer(env, item, &is_buffer) != napi_ok || !is_buffer) && !IsMessagePortValue(env, item) &&
        !IsTransferableValue(env, item)) {
      napi_value err = CreateDataCloneError(env, "Found invalid value in transferList.");
      if (err != nullptr) napi_throw(env, err);
      return false;
    }
  }
  if (transfer_list != nullptr && !CollectTransferredPorts(env, transfer_list, ports)) return false;
  napi_value nested = nullptr;
  if (napi_create_array(env, &nested) != napi_ok) return false;
  WritingScope writing(transfer_list, nested, ports);
  return CreateMessageValueForQueue(env, value, out);
}
''')

# structuredClone: written and read here
cut('''  std::vector<QueuedMessage::TransferredPortEntry> transferred_ports;
  napi_value transformed_value = TransformMessageTransfers(env, value, transfer_list, &transferred_ports);''',
  'void EmitProcessWarning(', '''  napi_value buffers = CreateArrayBufferTransferList(env, normalized_transfer_arg);
  if (!EnsureNoDetachedArrayBuffer(env, buffers)) return nullptr;
  std::vector<QueuedMessage::TransferredPortEntry> transferred_ports;
  EdgeMessagePayload payload;
  if (!WriteMessageWithTransfers(env, value, transfer_list, &transferred_ports, &payload)) {
    DeleteTransferredPortRefs(env, &transferred_ports);
    return ReadPendingCloneErrorMessage(env, value);
  }
  DetachArrayBuffers(env, buffers);

  QueuedMessage message;
  message.transferred_ports = std::move(transferred_ports);
  DetachTransferredPorts(env, &message.transferred_ports);
  ReceivedTransferredPortState received_ports;
  napi_value cloned = nullptr;
  {
    ReadingScope reading(message, received_ports);
    if (payload.Take(env, &cloned) != napi_ok) cloned = nullptr;
  }
  DeleteTransferredPortRefs(env, &message.transferred_ports);
  return cloned;
}

napi_value CloneMessageValue(napi_env env, napi_value value, napi_value transfer_arg) {
  napi_value input = IsProcessEnvValue(env, value) ? StructuredCloneWalk(env).CloneProperties(value) : value;
  if (input == nullptr) return nullptr;
  WritingScope writing(nullptr, nullptr, nullptr);
  napi_value cloned = nullptr;
  if (unofficial_napi_structured_clone(env, input, nullptr, &cloned) != napi_ok || cloned == nullptr) {
    return ReadPendingCloneErrorMessage(env, input);
  }
  return cloned;
}

''')
sub(M,('''  napi_value queue_payload = StructuredCloneWalk(env).Prepare(payload);
  if (queue_payload == nullptr) return false;
  unofficial_napi_message message = nullptr;
  if (unofficial_napi_message_create(env, queue_payload, &message)''','''  unofficial_napi_message message = nullptr;
  if (unofficial_napi_message_create(env, payload, &message)'''))

# The serializer refuses these where it meets them
s=open(M).read()
for name, args in (('EnsureNoMissingTransferredMessagePorts','env, payload, normalized_transfer_arg'),('EnsureNoMarkedUncloneableValue','env, payload'),
                   ('EnsureNoMissingTransferredMessagePorts','env, argv[0], argc >= 2 ? argv[1] : nullptr'),('EnsureNoMarkedUncloneableValue','env, argv[0]')):
    a='  if (!%s(%s)) {\n    return nullptr;\n  }\n'%(name,args); assert a in s,a; s=s.replace(a,'')
for arg in ('payload','argv[0]'):
    a='  if (ThrowDirectCloneFailureIfDetected(env, %s)) {\n    return nullptr;\n  }\n'%arg; assert a in s,a; s=s.replace(a,'')
open(M,'w').write(s)

# postMessage: written once, at once
cut('''  std::vector<QueuedMessage::TransferredPortEntry> transferred_ports;
  napi_value cloned_payload = nullptr;
  EdgeMessagePayload message_payload;''','  if (wrap == nullptr || wrap->handle_wrap.state != kEdgeHandleInitialized || !wrap->data) {\n    DetachTransferredPorts',
'''  napi_value buffers = CreateArrayBufferTransferList(env, normalized_transfer_arg);
  if (!EnsureNoDetachedArrayBuffer(env, buffers)) return nullptr;
  std::vector<QueuedMessage::TransferredPortEntry> transferred_ports;
  EdgeMessagePayload message_payload;
  if (!WriteMessageWithTransfers(env, payload, transfer_list, &transferred_ports, &message_payload)) {
    DeleteTransferredPortRefs(env, &transferred_ports);
    return ReadPendingCloneErrorMessage(env, payload);
  }
  DetachArrayBuffers(env, buffers);
  ClearPendingException(env);

''')
s=open(M).read()
a=s.index('    if (message_payload) {\n      EnqueueMessagePayloadToPort('); b=s.index('    napi_value true_value = nullptr;',a)
s=s[:a]+'''    EnqueueMessagePayloadToPort(env, peer, std::move(message_payload), false, nullptr, std::move(transferred_ports));
'''+s[b:]
a='      EnqueueMessageToPort(env, broadcast_targets[i], cloned_payload, false, nullptr, std::move(per_target_ports));\n'; assert a in s
s=s.replace(a,'''      EnqueueMessagePayloadToPort(env, broadcast_targets[i], EdgeMessagePayload(message_payload.Copy()), false, nullptr, std::move(per_target_ports));
''')
open(M,'w').write(s)

# Reading: ports and host objects are made as the value is read
cut('''    napi_value payload = nullptr;
    napi_value message_error = nullptr;
    if (next.payload) {''','      if (message_error == nullptr) {\n        DeleteTransferredPortRefs(wrap->handle_wrap.env, &next.transferred_ports);','''    napi_value payload = nullptr;
    napi_value message_error = nullptr;
    ReceivedTransferredPortState received_ports;
    if (next.payload) {
      ReadingScope reading(next, received_ports);
      if (next.payload.Take(wrap->handle_wrap.env, &payload) != napi_ok) {
        payload = nullptr;
        message_error = TakePendingException(wrap->handle_wrap.env);
        if (message_error == nullptr) {
          message_error = CreateErrorWithMessage(wrap->handle_wrap.env, nullptr, "Message could not be deserialized");
        }
      }
    }
    if (self != nullptr && message_error == nullptr) {
      napi_value ports = nullptr;
      if (!next.transferred_ports.empty()) {
        ports = BuildTransferredPortsArray(wrap->handle_wrap.env, next, &received_ports);
        message_error = TakePendingException(wrap->handle_wrap.env);
      }
''')
cut('''  napi_value value = nullptr;
  if (next.payload) {
    if (next.payload.Take(env, &value)''','  DeleteTransferredPortRefs(env, &next.transferred_ports);\n  return value != nullptr ? value : Undefined(env);','''  napi_value value = nullptr;
  ReceivedTransferredPortState received_ports;
  if (next.payload) {
    ReadingScope reading(next, received_ports);
    if (next.payload.Take(env, &value) != napi_ok) {
      value = nullptr;
    }
  }
  if (value == nullptr) {
    napi_value exception = TakePendingException(env);
    if (exception == nullptr) {
      exception = CreateErrorWithMessage(env, nullptr, "Message could not be deserialized");
    }
    DeleteTransferredPortRefs(env, &next.transferred_ports);
    if (exception != nullptr) napi_throw(env, exception);
    return nullptr;
  }
''')

sub(M,('''napi_value ResolveDOMExceptionValue(napi_env env) {''','''void RefuseToClone(napi_env env, const char* message) {
  napi_value err = CreateDataCloneError(env, message);
  if (err != nullptr) napi_throw(env, err);
}

// The WebAssembly objects that do not travel are class instances here
bool IsWebAssemblyObject(napi_env env, napi_value value) {
  napi_value to_string = GetNamed(env, GetNamed(env, GetNamed(env, GetGlobal(env), "Object"), "prototype"), "toString");
  napi_value said = nullptr;
  char text[21] = "";
  size_t length = 0;
  if (!IsFunction(env, to_string) || napi_call_function(env, value, to_string, 0, nullptr, &said) != napi_ok ||
      napi_get_value_string_utf8(env, said, text, sizeof text, &length) != napi_ok) {
    ClearPendingException(env);
    return false;
  }
  return std::string_view(text) == "[object WebAssembly.";
}

// What the serializer asks about host objects
napi_value WriteHostObject(napi_env env, napi_value value, bool inside_host) {
  uint32_t index = 0;
  if (IsJSTransferableCloneMarker(env, value, nullptr, nullptr) || ReadTransferPlaceholderIndex(env, value, &index)) return value;
  if (g_writing != nullptr && g_writing->ports != nullptr) {
    if (FindTransferredPortIndex(env, value, *g_writing->ports, &index)) return CreateTransferPlaceholder(env, index);
    if (g_writing->transfer_list != nullptr && IsTransferableValue(env, value) &&
        (TransferListContainsValue(env, g_writing->transfer_list, value) || TransferListContainsValue(env, g_writing->nested, value))) {
      napi_value marker = nullptr;
      if (CreateTransferredJSTransferableMarkerForQueue(env, value, &marker, g_writing->ports)) return marker;
      bool pending = false;
      if (napi_is_exception_pending(env, &pending) == napi_ok && !pending) RefuseToClone(env, "The object could not be cloned.");
      return nullptr;
    }
  }
  const char* refused = nullptr;
  if (IsMarkedUncloneableValue(env, value)) {
    refused = "The object could not be cloned.";
  } else if (IsMessagePortValue(env, value) || (IsTransferableValue(env, value) && !IsCloneableTransferableValue(env, value))) {
    refused = "Object that needs transfer was found in message but not listed in transferList";
  } else {
    napi_value marker = StructuredCloneWalk(env).Prepare(value, inside_host);
    if (marker != nullptr && marker != value) return marker;
    if (marker != nullptr && !IsWebAssemblyObject(env, value)) return nullptr;
    bool pending = false;
    if (napi_is_exception_pending(env, &pending) != napi_ok || pending) return nullptr;
    refused = "The object could not be cloned.";
  }
  napi_value err = CreateDataCloneError(env, refused);
  if (err != nullptr) napi_throw(env, err);
  return nullptr;
}

napi_value ReadHostObject(napi_env env, napi_value marker) {
  uint32_t index = 0;
  if (ReadTransferPlaceholderIndex(env, marker, &index)) {
    return g_reading == nullptr ? marker : GetOrCreateReceivedTransferredPort(env, *g_reading->message, g_reading->state, index);
  }
  return StructuredCloneWalk(env).Restore(marker);
}

constexpr unofficial_napi_clone_hooks kCloneHooks = {WriteHostObject, ReadHostObject, RefuseToClone};

napi_value ResolveDOMExceptionValue(napi_env env) {'''),
  ('''  napi_value structured_clone = nullptr;
  if (napi_create_function(env,''','''  unofficial_napi_set_clone_hooks(&kCloneHooks);
  napi_value structured_clone = nullptr;
  if (napi_create_function(env,'''))

sub(M,('''  void Reset(unofficial_napi_message message = nullptr) {''','''  // the message once more, for another reader
  unofficial_napi_message Copy() const { return message_ != nullptr ? unofficial_napi_message_copy(message_) : nullptr; }

  void Reset(unofficial_napi_message message = nullptr) {'''))
