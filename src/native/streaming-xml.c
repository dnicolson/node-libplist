#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include "addon-state.h"
#include <dlfcn.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "base64.h"

#if defined(__ARM_NEON) && defined(__aarch64__)
#include <arm_neon.h>

static inline uint8x16_t base64_values(uint8x16_t bytes)
{
    const uint8x16_t upper = vsubq_u8(bytes, vdupq_n_u8('A'));
    const uint8x16_t lower = vsubq_u8(bytes, vdupq_n_u8('a'));
    const uint8x16_t digit = vsubq_u8(bytes, vdupq_n_u8('0'));
    uint8x16_t result = vbslq_u8(vcltq_u8(upper, vdupq_n_u8(26)), upper, vdupq_n_u8(255));
    result = vbslq_u8(vcltq_u8(lower, vdupq_n_u8(26)), vaddq_u8(lower, vdupq_n_u8(26)), result);
    result = vbslq_u8(vcltq_u8(digit, vdupq_n_u8(10)), vaddq_u8(digit, vdupq_n_u8(52)), result);
    result = vbslq_u8(vceqq_u8(bytes, vdupq_n_u8('+')), vdupq_n_u8(62), result);
    return vbslq_u8(vceqq_u8(bytes, vdupq_n_u8('/')), vdupq_n_u8(63), result);
}

static inline bool decode_64(const char *input, unsigned char *output)
{
    const uint8x16x4_t chars = vld4q_u8((const unsigned char *)input);
    const uint8x16_t a = base64_values(chars.val[0]);
    const uint8x16_t b = base64_values(chars.val[1]);
    const uint8x16_t c = base64_values(chars.val[2]);
    const uint8x16_t d = base64_values(chars.val[3]);
    if (vmaxvq_u8(vorrq_u8(vorrq_u8(a, b), vorrq_u8(c, d))) > 63) return false;
    const uint8x16x3_t bytes = {{
        vorrq_u8(vshlq_n_u8(a, 2), vshrq_n_u8(b, 4)),
        vorrq_u8(vshlq_n_u8(b, 4), vshrq_n_u8(c, 2)),
        vorrq_u8(vshlq_n_u8(c, 6), d)
    }};
    vst3q_u8(output, bytes);
    return true;
}

static unsigned base64_value(unsigned char c)
{
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return 255;
}

static bool base64_space(char c)
{
    return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

static unsigned char *decode_wrapped_base64(const char *input, size_t *length)
{
    const char *end = input + *length;
    while (input < end && base64_space(*input)) input++;
    const char *line_end = memchr(input, '\n', end - input);
    const size_t width = line_end ? (size_t)(line_end - input) : 0;
    if (line_end && width < 64) return NULL;

    unsigned char *output = malloc((*length / 4) * 3);
    if (!output) return NULL;
    unsigned char *cursor = output;
    for (;;) {
        const char *line = line_end ? line_end : end;
        while (line > input && base64_space(line[-1])) line--;
        while (line - input >= 64) {
            if (!decode_64(input, cursor)) goto tail;
            input += 64;
            cursor += 48;
        }
        while (line - input >= 4) {
            const unsigned a = base64_value(input[0]), b = base64_value(input[1]);
            const unsigned c = base64_value(input[2]), d = base64_value(input[3]);
            if ((a | b | c | d) > 63) goto tail;
            cursor[0] = (a << 2) | (b >> 4);
            cursor[1] = (b << 4) | (c >> 2);
            cursor[2] = (c << 6) | d;
            input += 4;
            cursor += 3;
        }
        if (input != line) goto tail;
        if (!line_end) break;
        input = line_end + 1;
        while (input < end && base64_space(*input)) input++;
        if (input == end) break;
        line_end = width < (size_t)(end - input) && input[width] == '\n'
            ? input + width : memchr(input, '\n', end - input);
    }
    *length = cursor - output;
    return output;

tail:
    if (input < end) {
        size_t remaining = end - input;
        // Leave noncanonical interiors to the existing decoder without a second large allocation.
        if (remaining > 256) {
            free(output);
            return NULL;
        }
        unsigned char *suffix = base64decode(input, &remaining);
        if (!suffix) {
            free(output);
            return NULL;
        }
        memcpy(cursor, suffix, remaining);
        cursor += remaining;
        free(suffix);
    }
    *length = cursor - output;
    return output;
}
#endif

#define CHECK(call) do { if ((call) != napi_ok) return NULL; } while (0)
#define SAFE_INTEGER 9007199254740991.0

static void free_output(napi_env env, void *data, void *hint)
{
    (void)env;
    (void)hint;
    free(data);
}

struct input_span {
    const char *start;
    size_t size;
};

struct key_cache {
    struct input_span raw;
    napi_value key;
};

struct xml_reader {
    napi_env env;
    const char *cursor;
    const char *end;
    struct key_cache keys[64];
    const struct addon_state *state;
};

static const char xml_header[] =
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
    "<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n"
    "<plist version=\"1.0\">";

static void consume_space(struct xml_reader *reader)
{
    while (reader->cursor < reader->end) {
        char c = *reader->cursor;
        if (c != ' ' && c != '\t' && c != '\r' && c != '\n') break;
        reader->cursor++;
    }
}

static bool consume_literal(struct xml_reader *reader, const char *literal, size_t size)
{
    if ((size_t)(reader->end - reader->cursor) < size || memcmp(reader->cursor, literal, size)) return false;
    reader->cursor += size;
    return true;
}

#define TAKE(reader, literal) consume_literal(reader, literal, sizeof(literal) - 1)

static bool read_text_until(struct xml_reader *reader, const char *closing, size_t size, struct input_span *out)
{
    const char *mark = memchr(reader->cursor, '<', reader->end - reader->cursor);
    if (!mark || (size_t)(reader->end - mark) < size || memcmp(mark, closing, size)) return false;
    out->start = reader->cursor;
    out->size = mark - reader->cursor;
    reader->cursor = mark + size;
    return true;
}

#define CONTENT(reader, closing, out) read_text_until(reader, closing, sizeof(closing) - 1, out)

static napi_value make_text(struct xml_reader *reader, struct input_span span)
{
    napi_value result;
    const char *amp = memchr(span.start, '&', span.size);
    if (!amp) {
        if (memchr(span.start, 0, span.size)) return NULL;
        CHECK(napi_create_string_utf8(reader->env, span.start, span.size, &result));
        return result;
    }

    char small[512];
    char *buffer = span.size <= sizeof(small) ? small : malloc(span.size);
    if (!buffer) return NULL;
    const char *end = span.start + span.size;
    const char *cursor = span.start;
    char *dest = buffer;
    static const char *entities[] = {"&amp;", "&lt;", "&gt;", "&quot;", "&apos;"};
    static const unsigned lengths[] = {5, 4, 4, 6, 6};
    static const char replaced[] = {'&', '<', '>', '"', '\''};
    while (amp) {
        size_t text_size = amp - cursor;
        if (memchr(cursor, 0, text_size)) goto fail;
        memcpy(dest, cursor, text_size);
        dest += text_size;
        unsigned i;
        for (i = 0; i < 5; i++) {
            if ((size_t)(end - amp) >= lengths[i] && !memcmp(amp, entities[i], lengths[i])) {
                *dest++ = replaced[i];
                cursor = amp + lengths[i];
                break;
            }
        }
        if (i == 5) goto fail;
        amp = memchr(cursor, '&', end - cursor);
    }
    if (memchr(cursor, 0, end - cursor)) goto fail;
    memcpy(dest, cursor, end - cursor);
    if (napi_create_string_utf8(reader->env, buffer, (size_t)(dest - buffer) + (size_t)(end - cursor), &result) != napi_ok) goto fail;
    if (buffer != small) free(buffer);
    return result;

fail:
    if (buffer != small) free(buffer);
    return NULL;
}

static napi_value make_key(struct xml_reader *reader, struct input_span span)
{
    unsigned hash = 5381;
    for (size_t i = 0; i < span.size; i++) hash = (hash * 33) ^ (unsigned char)span.start[i];
    struct key_cache *cached = &reader->keys[hash & 63];
    if (cached->key && cached->raw.size == span.size && !memcmp(cached->raw.start, span.start, span.size)) {
        return cached->key;
    }
    napi_value result = make_text(reader, span);
    if (result) {
        cached->raw = span;
        cached->key = result;
    }
    return result;
}

static int read_digits(const char *text, unsigned count)
{
    int result = 0;
    for (unsigned i = 0; i < count; i++) {
        unsigned digit = (unsigned char)text[i] - '0';
        if (digit > 9) return -1;
        result = result * 10 + digit;
    }
    return result;
}

static napi_value make_date(struct xml_reader *reader, struct input_span span)
{
    const char *text = span.start;
    if (span.size != 20 || text[4] != '-' || text[7] != '-' || text[10] != 'T'
        || text[13] != ':' || text[16] != ':' || text[19] != 'Z') return NULL;
    int year = read_digits(text, 4);
    int month = read_digits(text + 5, 2);
    int day = read_digits(text + 8, 2);
    int hour = read_digits(text + 11, 2);
    int minute = read_digits(text + 14, 2);
    int second = read_digits(text + 17, 2);
    if (year < 1970 || year >= 2100 || month < 1 || month > 12 || day < 1
        || hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return NULL;
    const int month_days[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    int leap = year % 4 == 0;
    if (day > month_days[month - 1] + (leap && month == 2)) return NULL;
    int prior = year - 1;
    int days = (year - 1970) * 365 + prior / 4 - prior / 100 + prior / 400 - 477;
    for (int i = 1; i < month; i++) days += month_days[i - 1] + (leap && i == 2);
    days += day - 1;
    double seconds = (double)days * 86400 + hour * 3600 + minute * 60 + second;
    napi_value result;
    CHECK(napi_create_date(reader->env, seconds * 1000, &result));
    return result;
}

static napi_value make_integer(struct xml_reader *reader, struct input_span span)
{
    if (!span.size) return NULL;
    bool negative = span.start[0] == '-';
    uint64_t value = 0;
    if (span.size == 1 && negative) return NULL;
    for (size_t i = negative; i < span.size; i++) {
        unsigned digit = (unsigned char)span.start[i] - '0';
        if (digit > 9 || value > 900719925474099ULL) return NULL;
        value = value * 10 + digit;
    }
    if (value > (uint64_t)SAFE_INTEGER) return NULL;
    napi_value result;
    CHECK(napi_create_double(reader->env, value && negative ? -(double)value : (double)value, &result));
    return result;
}

static napi_value read_xml_node(struct xml_reader *reader, unsigned depth);

static napi_value create_dictionary(napi_env env, const struct addon_state *state, const napi_property_descriptor *properties, size_t count)
{
    napi_value prototype, names[16], values[16], object;
    CHECK(napi_get_reference_value(env, state->object_prototype, &prototype));
    for (size_t i = 0; i < count; i++) {
        names[i] = properties[i].name;
        values[i] = properties[i].value;
    }
    CHECK(state->create_object(env, prototype, names, values, count, &object));
    return object;
}

static napi_value read_xml_dictionary(struct xml_reader *reader, unsigned depth)
{
    napi_value object = NULL;
    napi_property_descriptor pending[16] = {0};
    unsigned count = 0;
    consume_space(reader);
    while (!TAKE(reader, "</dict>")) {
        struct input_span raw;
        if (!TAKE(reader, "<key>") || !CONTENT(reader, "</key>", &raw) || !raw.size) return NULL;
        if (raw.size == 6 && !memcmp(raw.start, "CF$UID", 6)) return NULL;
        if (memchr(raw.start, '&', raw.size)) return NULL;
        napi_value name = make_key(reader, raw);
        if (!name) return NULL;
        consume_space(reader);
        napi_value value = read_xml_node(reader, depth + 1);
        if (!value) return NULL;
        pending[count].name = name;
        pending[count].value = value;
        pending[count++].attributes = napi_default_jsproperty;
        if (count == 16) {
            if (!object) CHECK(napi_create_object(reader->env, &object));
            CHECK(napi_define_properties(reader->env, object, count, pending));
            count = 0;
        }
        consume_space(reader);
    }
    if (!object && count && reader->state && reader->state->create_object)
        return create_dictionary(reader->env, reader->state, pending, count);
    if (!object) CHECK(napi_create_object(reader->env, &object));
    if (count) CHECK(napi_define_properties(reader->env, object, count, pending));
    return object;
}

static napi_value read_xml_node(struct xml_reader *reader, unsigned depth)
{
    if (depth > 64 || reader->end - reader->cursor < 2 || reader->cursor[0] != '<') return NULL;
    const char tag = reader->cursor[1];
    struct input_span span;
    napi_value result;
    switch (tag) {
    case 'd':
        if (TAKE(reader, "<dict>")) return read_xml_dictionary(reader, depth);
        if (TAKE(reader, "<dict/>")) {
            CHECK(napi_create_object(reader->env, &result));
            return result;
        }
        if (TAKE(reader, "<date>")) {
            return CONTENT(reader, "</date>", &span) ? make_date(reader, span) : NULL;
        }
        if (TAKE(reader, "<data>")) {
            if (!CONTENT(reader, "</data>", &span)) return NULL;
            if (!span.size) {
                CHECK(napi_create_buffer(reader->env, 0, NULL, &result));
                return result;
            }
            size_t length = span.size;
            unsigned char *data = NULL;
#if defined(__ARM_NEON) && defined(__aarch64__)
            if (length >= 4096) data = decode_wrapped_base64(span.start, &length);
#endif
            if (!data) data = base64decode(span.start, &length);
            if (!data) return NULL;
            if (!length) {
                free(data);
                CHECK(napi_create_buffer(reader->env, 0, NULL, &result));
                return result;
            }
            if (napi_create_external_buffer(reader->env, length, (char*)data, free_output, NULL, &result) == napi_ok) {
                return result;
            }
            napi_status status = napi_create_buffer_copy(reader->env, length, data, NULL, &result);
            free(data);
            return status == napi_ok ? result : NULL;
        }
        break;
    case 'a':
        if (TAKE(reader, "<array/>")) {
            CHECK(napi_create_array(reader->env, &result));
            return result;
        }
        if (TAKE(reader, "<array>")) {
            CHECK(napi_create_array(reader->env, &result));
            uint32_t i = 0;
            consume_space(reader);
            while (!TAKE(reader, "</array>")) {
                napi_value value = read_xml_node(reader, depth + 1);
                if (!value) return NULL;
                CHECK(napi_set_element(reader->env, result, i++, value));
                consume_space(reader);
            }
            return result;
        }
        break;
    case 's':
        if (TAKE(reader, "<string>")) return CONTENT(reader, "</string>", &span) ? make_text(reader, span) : NULL;
        if (TAKE(reader, "<string/>")) return make_text(reader, (struct input_span){"", 0});
        break;
    case 't':
        if (TAKE(reader, "<true/>")) {
            CHECK(napi_get_boolean(reader->env, true, &result));
            return result;
        }
        break;
    case 'f':
        if (TAKE(reader, "<false/>")) {
            CHECK(napi_get_boolean(reader->env, false, &result));
            return result;
        }
        break;
    case 'i':
        if (TAKE(reader, "<integer>")) {
            return CONTENT(reader, "</integer>", &span) ? make_integer(reader, span) : NULL;
        }
        break;
    }
    return NULL;
}

static napi_value parse_streaming(napi_env env, napi_callback_info info)
{
    size_t argc = 1;
    napi_value input;
    void *bytes, *state;
    size_t length;
    CHECK(napi_get_cb_info(env, info, &argc, &input, NULL, &state));
    CHECK(napi_get_buffer_info(env, input, &bytes, &length));
    napi_value result = NULL;
    if (length >= sizeof(xml_header) - 1 && length <= 16 * 1024 * 1024 &&
        !memcmp(bytes, xml_header, sizeof(xml_header) - 1)) {
        struct xml_reader reader = {
            .env = env,
            .cursor = (const char*)bytes + sizeof(xml_header) - 1,
            .end = (const char*)bytes + length,
            .state = state,
        };
        consume_space(&reader);
        result = read_xml_node(&reader, 0);
        consume_space(&reader);
        if (!TAKE(&reader, "</plist>")) result = NULL;
        consume_space(&reader);
        if (reader.cursor != reader.end) result = NULL;
    }
    if (!result) CHECK(napi_get_undefined(env, &result));
    return result;
}

#if defined(__ARM_NEON) && defined(__aarch64__)
napi_value encode_wrapped_base64(napi_env env, napi_callback_info info);
#endif

NAPI_MODULE_INIT()
{
    struct addon_state *state = NULL;
    const create_object_with_properties create_object = (create_object_with_properties)dlsym(
        RTLD_DEFAULT, "node_api_create_object_with_properties");
    if (create_object) {
        napi_value empty, prototype;
        napi_ref prototype_ref;
        CHECK(napi_create_object(env, &empty));
        CHECK(napi_get_prototype(env, empty, &prototype));
        CHECK(napi_create_reference(env, prototype, 1, &prototype_ref));
        state = malloc(sizeof(*state));
        if (!state) {
            napi_delete_reference(env, prototype_ref);
            CHECK(napi_throw_error(env, NULL, "Failed to allocate native parser state"));
            return NULL;
        }
        state->create_object = create_object;
        state->object_prototype = prototype_ref;
        if (napi_add_env_cleanup_hook(env, free, state) != napi_ok) {
            napi_delete_reference(env, prototype_ref);
            free(state);
            CHECK(napi_throw_error(env, NULL, "Failed to register native parser cleanup"));
            return NULL;
        }
    }

    const napi_property_descriptor methods[] = {
        {
            .utf8name = "parseStreaming",
            .method = parse_streaming,
            .data = state
        },
#if defined(__ARM_NEON) && defined(__aarch64__)
        { .utf8name = "encodeWrappedBase64", .method = encode_wrapped_base64 },
#endif
    };
    CHECK(napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods));
    if (state) {
        const napi_property_descriptor binary = {
            .utf8name = "parseSmallBinary", .method = parse_small_binary, .data = state
        };
        CHECK(napi_define_properties(env, exports, 1, &binary));
    }
    return exports;
}
