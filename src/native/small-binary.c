#include "addon-state.h"

#include <math.h>
#include <stdint.h>
#include <string.h>

#define CHECK(call) do { if ((call) != napi_ok) return NULL; } while (0)

struct binary_reader {
    napi_env env;
    const struct addon_state *state;
    napi_value prototype;
    const unsigned char *bytes;
    size_t offsets;
    unsigned offset_width, count, budget;
    size_t copy_budget;
};

static uint32_t read_be32(const unsigned char *p)
{
    return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

static napi_value read_binary(struct binary_reader *reader, unsigned index, unsigned depth)
{
    if (depth > 16 || reader->budget-- == 0 || index >= reader->count) return NULL;
    const unsigned char *p = reader->bytes + reader->offsets + index * reader->offset_width;
    const unsigned offset = reader->offset_width == 1 ? p[0] : p[0] * 256 + p[1];
    if (offset < 8 || offset >= reader->offsets) return NULL;

    p = reader->bytes + offset;
    const unsigned char *end = reader->bytes + reader->offsets;
    const unsigned marker = *p++;
    unsigned length = marker & 15;
    napi_env env = reader->env;
    napi_value value;
    switch (marker) {
    case 0x00:
        CHECK(napi_get_null(env, &value));
        return value;
    case 0x08:
    case 0x09:
        CHECK(napi_get_boolean(env, marker == 9, &value));
        return value;
    case 0x10:
    case 0x11:
    case 0x12: {
        const unsigned width = 1u << length;
        if ((size_t)(end - p) < width) return NULL;
        const uint32_t integer = width == 1 ? p[0] : width == 2 ? p[0] * 256u + p[1] : read_be32(p);
        CHECK(napi_create_uint32(env, integer, &value));
        return value;
    }
    case 0x33: {
        if (end - p < 8) return NULL;
        const uint64_t bits = (uint64_t)read_be32(p) << 32 | read_be32(p + 4);
        double seconds;
        memcpy(&seconds, &bits, sizeof(seconds));
        const double ms = (seconds + 978307200.0) * 1000;
        if (!isfinite(ms)) return NULL;
        CHECK(napi_create_date(env, floor(ms) + (ms - floor(ms) >= 0.5), &value));
        return value;
    }
    }
    const unsigned type = marker >> 4;
    if (length == 15) {
        if (p == end) return NULL;
        const unsigned size_marker = *p++;
        if (size_marker != 0x10 && size_marker != 0x11) return NULL;
        const unsigned width = 1u << (size_marker - 0x10);
        if ((size_t)(end - p) < width) return NULL;
        length = width == 1 ? p[0] : p[0] * 256u + p[1];
        p += width;
    }

    switch (type) {
    case 4:
        if ((size_t)(end - p) < length || reader->copy_budget < length) return NULL;
        reader->copy_budget -= length;
        CHECK(napi_create_buffer_copy(env, length, p, NULL, &value));
        return value;
    case 5: {
        if ((size_t)(end - p) < length) return NULL;
        const unsigned char *nul = memchr(p, 0, length);
        if (nul) length = nul - p;
        CHECK(napi_create_string_utf8(env, (const char *)p, length, &value));
        return value;
    }
    case 13: {
        if (length > 15 || length * 2 > (size_t)(end - p) || length * 2 > reader->budget) return NULL;
        napi_value names[15], values[15];
        for (unsigned i = 0; i < length; i++) {
            const unsigned key_index = p[i];
            if (key_index >= reader->count) return NULL;
            const unsigned char *key_offset = reader->bytes + reader->offsets + key_index * reader->offset_width;
            const unsigned key_start = reader->offset_width == 1 ? key_offset[0] : key_offset[0] * 256 + key_offset[1];
            if (key_start < 8 || key_start >= reader->offsets) return NULL;
            const unsigned char *key = reader->bytes + key_start;
            const unsigned key_length = *key & 15;
            if ((*key++ >> 4) != 5 || key_length == 15 || (size_t)(end - key) < key_length) return NULL;
            const unsigned char *nul = memchr(key, 0, key_length);
            CHECK(napi_create_string_utf8(env, (const char *)key, nul ? (size_t)(nul - key) : key_length, &names[i]));
            values[i] = read_binary(reader, p[length + i], depth + 1);
            if (!values[i]) return NULL;
        }
        if (!reader->prototype) CHECK(napi_get_reference_value(env, reader->state->object_prototype, &reader->prototype));
        CHECK(reader->state->create_object(env, reader->prototype, names, values, length, &value));
        return value;
    }
    }
    return NULL;
}

napi_value parse_small_binary(napi_env env, napi_callback_info info)
{
    size_t argc = 1, length;
    napi_value input, result = NULL;
    void *raw, *state;
    CHECK(napi_get_cb_info(env, info, &argc, &input, NULL, &state));
    CHECK(napi_get_buffer_info(env, input, &raw, &length));
    const unsigned char *bytes = raw;
    if (state && length >= 41 && length <= 2048 && !memcmp(bytes, "bplist00", 8)) {
        const size_t trailer = length - 32;
        const unsigned char *t = bytes + trailer;
        const unsigned width = t[6], count = read_be32(t + 12), root = read_be32(t + 20);
        const uint32_t offsets = read_be32(t + 28);
        if ((width == 1 || width == 2) && t[7] == 1 && count <= 64 && root < count &&
            offsets >= 8 && offsets <= trailer && width * count <= trailer - offsets &&
            !read_be32(t + 8) && !read_be32(t + 16) && !read_be32(t + 24)) {
            struct binary_reader reader = {
                .env = env, .state = state,
                .bytes = bytes, .offsets = offsets, .offset_width = width, .count = count, .budget = 128, .copy_budget = length * 2
            };
            result = read_binary(&reader, root, 0);
        }
    }
    if (!result) CHECK(napi_get_undefined(env, &result));
    return result;
}
