# Values are cloned in V8's format (patches/clone): v8.serialize gives Node's bytes, and structuredClone, postMessage and
# child_process's 'advanced' IPC take what Node's take. Messaging says what its host objects are through hooks, so a
# value is walked once, by the serializer.
C=os.path.join(HERE,'patches','clone')
Q='napi/quickjs/deps/quickjs/'
for name in ('quickjs-clone.h','quickjs-clone.c'): shutil.copyfile(os.path.join(C,name),Q+name)
for name in ('value_serializer.h','value_serializer.cc','napi_serdes.cc'): shutil.copyfile(os.path.join(C,name),'napi/quickjs/src/internal/'+name)
s=open(Q+'quickjs.c').read(); open(Q+'quickjs.c','w').write(s+'\n#include "quickjs-clone.c"\n')
sub('napi/quickjs/CMakeLists.txt',('  src/internal/napi_serdes.cc\n','  src/internal/napi_serdes.cc\n  src/internal/value_serializer.cc\n'))

sub('napi/quickjs/src/internal/napi_serdes.h',
    ('        static void release_serialized_value(void *payload);\n','''        static void release_serialized_value(void *payload);
        static void *copy_serialized_value(void *payload);
        static void set_clone_hooks(const unofficial_napi_clone_hooks *hooks);
'''))
sub('napi/include/unofficial_napi.h',('// Unofficial helper for internalBinding(\'messaging\').structuredClone().\n','''// What the embedder's messaging knows of host objects, for messages and structured clones.
typedef struct unofficial_napi_clone_hooks {
  // Asked about objects that are not plain ones or carry a private symbol. NULL: `value` is no host object; else the object that is written in its place. A pending exception refuses it.
  napi_value (*write)(napi_env env, napi_value value, bool inside_host);
  // The host object that such an object stands for
  napi_value (*read)(napi_env env, napi_value marker);
  // Throws the error of a value that cannot be cloned
  void (*refuse)(napi_env env, const char* message);
} unofficial_napi_clone_hooks;
NAPI_EXTENSION_WASMER_EXTERN void unofficial_napi_set_clone_hooks(const unofficial_napi_clone_hooks* hooks);

// Unofficial helper for internalBinding('messaging').structuredClone().
'''),
    ('NAPI_EXTENSION_WASMER_EXTERN void unofficial_napi_message_drop(unofficial_napi_message message);\n','''NAPI_EXTENSION_WASMER_EXTERN void unofficial_napi_message_drop(unofficial_napi_message message);
// The same message once more, for another reader
NAPI_EXTENSION_WASMER_EXTERN unofficial_napi_message unofficial_napi_message_copy(unofficial_napi_message message);
'''))

# A structured clone is a message that is taken where it was made; then the transferred buffers are given up
U='napi/quickjs/src/unofficial_napi.cc'
s=open(U).read(); a=s.index('        size_t size = 0;\n        uint8_t *bytes = JS_WriteObject('); b=s.index('        if (transfer_list_or_null != nullptr)',a)
s=s[:a]+'''        void *message = nullptr;
        napi_status status = napi_serdes__::serialize_value(env, value, &message);
        if (status != napi_ok)
            return status;
        status = napi_serdes__::deserialize_value(env, message, result_out);
        napi_serdes__::release_serialized_value(message);
        if (status != napi_ok)
            return status;

'''+s[b:]
s=s.replace('''        return napi_util__::wrap_owned(env, cloned, result_out);
    }

    napi_status NAPI_CDECL unofficial_napi_structured_clone(''','''        return napi_ok;
    }

    void NAPI_CDECL unofficial_napi_set_clone_hooks(const unofficial_napi_clone_hooks *hooks)
    {
        napi_serdes__::set_clone_hooks(hooks);
    }

    unofficial_napi_message NAPI_CDECL unofficial_napi_message_copy(unofficial_napi_message message)
    {
        return reinterpret_cast<unofficial_napi_message>(
            napi_serdes__::copy_serialized_value(reinterpret_cast<void *>(message)));
    }

    napi_status NAPI_CDECL unofficial_napi_structured_clone(''')
open(U,'w').write(s)
exec(compile(open(os.path.join(C,'messaging.py')).read(),os.path.join(C,'messaging.py'),'exec'))
