#include <node_api.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#if defined(__ARM_NEON) && defined(__aarch64__)
#include <arm_neon.h>

static inline uint8x16_t to_ascii(uint8x16_t codes)
{
    static const uint8_t offsets[] = {
        65, 71, 252, 252, 252, 252, 252, 252,
        252, 252, 252, 252, 237, 240, 0, 0
    };
    uint8x16_t groups = vqsubq_u8(codes, vdupq_n_u8(51));
    groups = vsubq_u8(groups, vcgtq_u8(codes, vdupq_n_u8(25)));
    return vaddq_u8(codes, vqtbl1q_u8(vld1q_u8(offsets), groups));
}

static inline void encode_48(const unsigned char *input, char *out)
{
    const uint8x16x3_t s = vld3q_u8(input);
    uint8x16x4_t characters;
    characters.val[0] = to_ascii(vshrq_n_u8(s.val[0], 2));
    characters.val[1] = to_ascii(vorrq_u8(vshlq_n_u8(vandq_u8(s.val[0], vdupq_n_u8(3)), 4),
                                         vshrq_n_u8(s.val[1], 4)));
    characters.val[2] = to_ascii(vorrq_u8(vshlq_n_u8(vandq_u8(s.val[1], vdupq_n_u8(15)), 2),
                                         vshrq_n_u8(s.val[2], 6)));
    characters.val[3] = to_ascii(vandq_u8(s.val[2], vdupq_n_u8(63)));
    vst4q_u8((uint8_t*)out, characters);
}

static inline uint8x8_t to_ascii_8(uint8x8_t codes)
{
    return vget_low_u8(to_ascii(vcombine_u8(codes, vdup_n_u8(0))));
}

static inline void encode_24(const unsigned char *input, char *out)
{
    const uint8x8x3_t s = vld3_u8(input);
    uint8x8x4_t characters;
    characters.val[0] = to_ascii_8(vshr_n_u8(s.val[0], 2));
    characters.val[1] = to_ascii_8(vorr_u8(vshl_n_u8(vand_u8(s.val[0], vdup_n_u8(3)), 4),
                                         vshr_n_u8(s.val[1], 4)));
    characters.val[2] = to_ascii_8(vorr_u8(vshl_n_u8(vand_u8(s.val[1], vdup_n_u8(15)), 2),
                                         vshr_n_u8(s.val[2], 6)));
    characters.val[3] = to_ascii_8(vand_u8(s.val[2], vdup_n_u8(63)));
    vst4_u8((uint8_t*)out, characters);
}

static inline char *encode_line(const unsigned char *input, size_t count, char *out)
{
    static const char alphabet[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    if (count >= 48) {
        encode_48(input, out);
        input += 48;
        count -= 48;
        out += 64;
    }
    if (count >= 24) {
        encode_24(input, out);
        input += 24;
        count -= 24;
        out += 32;
    }
    while (count >= 3) {
        const unsigned a = input[0], b = input[1], c = input[2];
        out[0] = alphabet[a >> 2];
        out[1] = alphabet[((a & 3) << 4) | (b >> 4)];
        out[2] = alphabet[((b & 15) << 2) | (c >> 6)];
        out[3] = alphabet[c & 63];
        input += 3;
        out += 4;
        count -= 3;
    }
    if (count) {
        const unsigned a = input[0];
        const unsigned b = count > 1 ? input[1] : 0;
        out[0] = alphabet[a >> 2];
        out[1] = alphabet[((a & 3) << 4) | (b >> 4)];
        out[2] = count > 1 ? alphabet[(b & 15) << 2] : '=';
        out[3] = '=';
        out += 4;
    }
    return out;
}

struct wrapped_output {
    bool handing_off;
    bool finalized;
    char bytes[];
};

#if NAPI_VERSION >= 10
static void finalize_wrapped_string(node_api_basic_env env, void *data, void *hint)
{
    (void)env;
    (void)data;
    struct wrapped_output *output = hint;
    if (output->handing_off) {
        output->finalized = true;
    } else {
        free(output);
    }
}
#endif

napi_value encode_wrapped_base64(napi_env env, napi_callback_info info)
{
    size_t argc = 2;
    napi_value args[2], result;
    void *raw;
    size_t length;
    uint32_t depth;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
        napi_get_buffer_info(env, args[0], &raw, &length) != napi_ok ||
        napi_get_value_uint32(env, args[1], &depth) != napi_ok || depth > 8 ||
        length == 0 || length > 100 * 1024 * 1024) {
        return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
    }

    const size_t raw_width = (76 - depth * 8) / 4 * 3;
    const size_t lines = (length + raw_width - 1) / raw_width;
    const size_t size = (length + 2) / 3 * 4 + lines * (depth + 1);
    char small[2048 + 8];
    struct wrapped_output *output = NULL;
    char *bytes = small;
    if (size > 2048) {
        output = malloc(sizeof(*output) + size + 8);
        if (!output) return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
        bytes = output->bytes;
    }

    const unsigned char *input = raw;
    char *cursor = bytes;
    for (size_t remaining = length; remaining;) {
        const size_t count = remaining < raw_width ? remaining : raw_width;
        // The extra allocation allows the last store even on a short line.
        memcpy(cursor, "\t\t\t\t\t\t\t\t", 8);
        cursor = encode_line(input, count, cursor + depth);
        *cursor++ = '\n';
        input += count;
        remaining -= count;
    }

    if (!output) {
        return napi_create_string_latin1(env, bytes, size, &result) == napi_ok ? result : NULL;
    }
#if NAPI_VERSION >= 10
    // A runtime that copies the string can call the finalizer before returning.
    output->handing_off = true;
    output->finalized = false;
    const napi_status status = node_api_create_external_string_latin1(
        env, output->bytes, size, finalize_wrapped_string, output, &result, NULL);
    output->handing_off = false;
    if (status != napi_ok || output->finalized) free(output);
#else
    const napi_status status = napi_create_string_latin1(env, output->bytes, size, &result);
    free(output);
#endif
    return status == napi_ok ? result : NULL;
}
#endif
