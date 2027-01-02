// Export the JavaScript language with the Node-API type tag used by
// tree-sitter-javascript 0.25.0 (bindings/node/binding.cc).
#include <node_api.h>

typedef struct TSLanguage TSLanguage;
const TSLanguage *tree_sitter_javascript(void);

NAPI_MODULE_INIT() {
    static const napi_type_tag language_tag = {
        0x8AF2E5212AD58ABF, 0xD5006CAD83ABBA16
    };
    napi_value language;
    if (napi_create_external(env, (void *)tree_sitter_javascript(), NULL, NULL,
                             &language) != napi_ok ||
        napi_type_tag_object(env, language, &language_tag) != napi_ok ||
        napi_set_named_property(env, exports, "language", language) != napi_ok) {
        napi_throw_error(env, NULL, "Unable to initialize the JavaScript grammar");
        return NULL;
    }
    return exports;
}
