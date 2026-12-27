/* What the value serializer asks of QuickJS beyond its public API; quickjs-clone.c, the end of quickjs.c, answers. */
#ifndef QUICKJS_CLONE_H
#define QUICKJS_CLONE_H
#ifdef __cplusplus
extern "C" {
#endif

/* What kind of object something is; everything that is none of these cannot be cloned */
typedef enum {
    JSC_OTHER, JSC_OBJECT, JSC_ARRAY, JSC_DATE, JSC_NUMBER, JSC_STRING, JSC_BOOLEAN, JSC_BIGINT, JSC_SYMBOL,
    JSC_REGEXP, JSC_MAP, JSC_SET, JSC_BUFFER, JSC_SHARED_BUFFER, JSC_VIEW, JSC_ERROR
} JSCloneClass;

typedef struct { uint8_t *data; size_t len; int64_t max; bool detached; } JSCloneBuffer; /* max < 0: not resizable */
/* type: a JSTypedArrayEnum, or -1 for a DataView */
typedef struct { uint32_t offset, length; int type; bool tracking, outside; } JSCloneView;

JSCloneClass JS_CloneClass(JSValueConst obj);
bool JS_CloneStackFull(JSContext *ctx);
/* An object of Object.prototype or of none, without private symbols */
bool JS_CloneIsPlain(JSContext *ctx, JSValueConst obj);
/* A string key: 1 and `index` when it is an array index, else 0 and its characters, which live as long as the atom */
int JS_CloneKey(JSContext *ctx, JSAtom atom, uint32_t *index, const uint8_t **p8, const uint16_t **p16, uint32_t *len);
/* The own enumerable string keys in their order, when there are at most `max` and no array index among them; else -1 */
int JS_ClonePlainKeys(JSContext *ctx, JSValueConst obj, JSAtom *atoms, int max);
/* The value of an own enumerable data property, without a call of anything; 0 when `atom` is not one */
int JS_CloneOwnData(JSContext *ctx, JSValueConst obj, JSAtom atom, JSValue *value);
JSValue JS_CloneData(JSValueConst obj); /* of a Date or of a boxed primitive */
/* The characters of a string; *keep is to be freed after their use */
int JS_CloneString(JSContext *ctx, JSValueConst val, const uint8_t **p8, const uint16_t **p16, uint32_t *len, JSValue *keep);
JSValue JS_CloneNewString8(JSContext *ctx, const uint8_t *buf, uint32_t len);
/* A BigInt as sign and magnitude: *words (js_free) has *count 32-bit words, the lowest first */
int JS_CloneBigInt(JSContext *ctx, JSValueConst val, int *sign, uint32_t **words, uint32_t *count);
JSValue JS_CloneNewBigInt(JSContext *ctx, int sign, const uint8_t *bytes, size_t len);
/* The elements of an array that has no holes and nothing special */
bool JS_ClonePacked(JSValueConst obj, uint32_t *len);
bool JS_ClonePackedAt(JSValueConst obj, uint32_t i, JSValue *out);
/* The enumerable string keys of an array that are no indices */
int JS_CloneNamedKeys(JSContext *ctx, JSValueConst obj, JSAtom **atoms, uint32_t *count);
int JS_CloneRegExp(JSContext *ctx, JSValueConst obj, JSValue *source); /* gives V8's flags, or -1 */
JSValue JS_CloneNewRegExp(JSContext *ctx, JSValueConst source, uint32_t flags);
/* The keys and values of a map, one after the other, or the members of a set (js_free the table, free its values) */
int JS_CloneEntries(JSContext *ctx, JSValueConst obj, JSValue **tab, uint32_t *count);
JSValue JS_CloneNewCollection(JSContext *ctx, bool set);
int JS_CloneAdd(JSContext *ctx, JSValueConst coll, JSValueConst key, JSValueConst value, bool set);
void JS_CloneBufferInfo(JSValueConst obj, JSCloneBuffer *out);
JSValue JS_CloneNewBuffer(JSContext *ctx, const uint8_t *data, size_t len, int64_t max);
JSValue JS_CloneNewSharedBuffer(JSContext *ctx, uint8_t *data, size_t len, int64_t max);
JSValue JS_CloneViewInfo(JSContext *ctx, JSValueConst obj, JSCloneView *out); /* gives the buffer */
JSValue JS_CloneNewView(JSContext *ctx, JSValueConst buffer, int type, uint32_t offset, int64_t length); /* length < 0: tracking */
/* kind: 0 Error, 1 EvalError, 2 RangeError, 3 ReferenceError, 4 SyntaxError, 5 TypeError, 6 URIError; no stack is made */
JSValue JS_CloneNewError(JSContext *ctx, int kind);

#ifdef __cplusplus
}
#endif
#endif
