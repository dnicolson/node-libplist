#ifndef PLIST_NATIVE_ADDON_STATE_H
#define PLIST_NATIVE_ADDON_STATE_H

#include <node_api.h>

typedef napi_status (NAPI_CDECL *create_object_with_properties)(
    napi_env, napi_value, napi_value *, napi_value *, size_t, napi_value *);

struct addon_state {
    create_object_with_properties create_object;
    napi_ref object_prototype;
};

napi_value parse_small_binary(napi_env env, napi_callback_info info);

#endif
