#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <wasm_simd128.h>

unsigned char *__real_base64decode(const char *input, size_t *size);

enum { BASE64_BATCH_THRESHOLD = 4096 };

static const uint8_t digits[128] = {
    255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,
    255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,
    255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255,  62, 255, 255, 255,  63,
     52,  53,  54,  55,  56,  57,  58,  59,  60,  61, 255, 255, 255, 255, 255, 255,
    255,   0,   1,   2,   3,   4,   5,   6,   7,   8,   9,  10,  11,  12,  13,  14,
     15,  16,  17,  18,  19,  20,  21,  22,  23,  24,  25, 255, 255, 255, 255, 255,
    255,  26,  27,  28,  29,  30,  31,  32,  33,  34,  35,  36,  37,  38,  39,  40,
     41,  42,  43,  44,  45,  46,  47,  48,  49,  50,  51, 255, 255, 255, 255, 255,
};

static int decode_block(const uint8_t *input, uint8_t *output)
{
    v128_t bytes = wasm_v128_load(input);
    v128_t high = wasm_v128_and(wasm_u16x8_shr(bytes, 4), wasm_i8x16_splat(15));
    v128_t low = wasm_v128_and(bytes, wasm_i8x16_splat(15));
    v128_t minimum = wasm_i8x16_make(16, 16, 11, 0, 1, 0, 1, 0, 16, 16, 16, 16, 16, 16, 16, 16);
    v128_t maximum = wasm_i8x16_make(0, 0, 15, 9, 15, 10, 15, 10, 0, 0, 0, 0, 0, 0, 0, 0);
    v128_t valid = wasm_v128_and(wasm_u8x16_ge(low, wasm_i8x16_swizzle(minimum, high)),
                                 wasm_u8x16_le(low, wasm_i8x16_swizzle(maximum, high)));
    // In the 0x2 prefix range only '+' and '/' belong to the alphabet.
    v128_t symbols = wasm_i8x16_eq(wasm_v128_and(bytes, wasm_i8x16_splat(~4)), wasm_i8x16_splat('+'));
    valid = wasm_v128_and(valid, wasm_v128_or(symbols, wasm_i8x16_ne(high, wasm_i8x16_splat(2))));
    if (!wasm_i8x16_all_true(valid)) return 0;

    v128_t offsets = wasm_i8x16_make(0, 0, 62 - '+', 52 - '0', -'A', -'A', 26 - 'a', 26 - 'a',
                                    0, 0, 0, 0, 0, 0, 0, 0);
    v128_t sextets = wasm_i8x16_add(bytes, wasm_i8x16_swizzle(offsets, high));
    v128_t slash = wasm_i8x16_eq(bytes, wasm_i8x16_splat('/'));
    sextets = wasm_i8x16_add(sextets, wasm_v128_and(slash, wasm_i8x16_splat(-3)));
    v128_t a = wasm_i32x4_shl(wasm_v128_and(sextets, wasm_i32x4_splat(0x0000003f)), 18);
    v128_t b = wasm_i32x4_shl(wasm_v128_and(sextets, wasm_i32x4_splat(0x00003f00)), 4);
    v128_t c = wasm_u32x4_shr(wasm_v128_and(sextets, wasm_i32x4_splat(0x003f0000)), 10);
    v128_t d = wasm_u32x4_shr(sextets, 24);
    v128_t words = wasm_v128_or(wasm_v128_or(a, b), wasm_v128_or(c, d));
    v128_t packed = wasm_i8x16_shuffle(words, words, 2, 1, 0, 6, 5, 4, 10, 9, 8, 14, 13, 12, 0, 0, 0, 0);
    wasm_v128_store64_lane(output, packed, 0);
    wasm_v128_store32_lane(output + 8, packed, 2);
    return 1;
}

unsigned char *__wrap_base64decode(const char *input, size_t *size)
{
    if (!input || !size || *size < BASE64_BATCH_THRESHOLD) {
        return __real_base64decode(input, size);
    }

    const uint8_t *cursor = (const uint8_t *)input;
    const uint8_t *end = cursor + *size;
    uint8_t *output = malloc((*size / 4) * 3 + 3);
    if (!output) {
        return NULL;
    }

    size_t written = 0;
    while ((size_t)(end - cursor) >= 4) {
        if ((size_t)(end - cursor) >= 16 && decode_block(cursor, output + written)) {
            cursor += 16;
            written += 12;
            continue;
        }
        uint8_t a = cursor[0], b = cursor[1], c = cursor[2], d = cursor[3];
        if ((a | b | c | d) < 128) {
            uint8_t x = digits[a], y = digits[b], z = digits[c], w = digits[d];
            if ((x | y | z | w) < 64) {
                output[written++] = (uint8_t)((x << 2) | (y >> 4));
                output[written++] = (uint8_t)((y << 4) | (z >> 2));
                output[written++] = (uint8_t)((z << 6) | w);
                cursor += 4;
                continue;
            }
        }
        if (a == ' ' || a == '\t' || a == '\n' || a == '\r') {
            cursor++;
            continue;
        }
        break;
    }

    // At a quartet boundary libplist can decode the remaining bytes independently.
    size_t remaining = (size_t)(end - cursor);
    if (remaining > BASE64_BATCH_THRESHOLD) {
        free(output);
        return __real_base64decode(input, size);
    }
    if (remaining) {
        uint8_t *tail = __real_base64decode((const char *)cursor, &remaining);
        if (!tail) {
            free(output);
            return NULL;
        }
        memcpy(output + written, tail, remaining);
        written += remaining;
        free(tail);
    }

    output[written] = 0;
    *size = written;
    return output;
}

size_t __real_base64encode(char *output, const unsigned char *input, size_t size);

static v128_t encode_block(v128_t bytes)
{
    // Each triplet becomes two lanes containing the adjacent byte pairs.
    v128_t pairs = wasm_i8x16_shuffle(bytes, bytes, 1, 0, 2, 1, 4, 3, 5, 4,
                                      7, 6, 8, 7, 10, 9, 11, 10);
    v128_t first = wasm_v128_and(wasm_u16x8_shr(pairs, 10), wasm_i32x4_splat(0x0000003f));
    v128_t second = wasm_v128_and(wasm_i16x8_shl(pairs, 4), wasm_i32x4_splat(0x00003f00));
    v128_t third = wasm_v128_and(wasm_u16x8_shr(pairs, 6), wasm_i32x4_splat(0x003f0000));
    v128_t fourth = wasm_v128_and(wasm_i16x8_shl(pairs, 8), wasm_i32x4_splat(0x3f000000));
    v128_t sextets = wasm_v128_or(wasm_v128_or(first, second), wasm_v128_or(third, fourth));

    // The lookup selects an ASCII offset for each of the five alphabet ranges.
    v128_t groups = wasm_u8x16_sub_sat(sextets, wasm_i8x16_splat(51));
    groups = wasm_i8x16_sub(groups, wasm_u8x16_gt(sextets, wasm_i8x16_splat(25)));
    v128_t offsets = wasm_i8x16_make('A', 'a' - 26,
        '0' - 52, '0' - 52, '0' - 52, '0' - 52, '0' - 52,
        '0' - 52, '0' - 52, '0' - 52, '0' - 52, '0' - 52,
        '+' - 62, '/' - 63, 0, 0);
    return wasm_i8x16_add(sextets, wasm_i8x16_swizzle(offsets, groups));
}

size_t __wrap_base64encode(char *output, const unsigned char *input, size_t size)
{
    if (!output || !input || size < 16) {
        return __real_base64encode(output, input, size);
    }

    char *start = output;
    do {
        // The load reads 16 bytes, of which the first 12 supply the four groups.
        wasm_v128_store(output, encode_block(wasm_v128_load(input)));
        input += 12;
        output += 16;
        size -= 12;
    } while (size >= 16);

    return (size_t)(output - start) + __real_base64encode(output, input, size);
}

size_t plist_base64_wrapped(char *output, const unsigned char *input, size_t size, unsigned depth)
{
    if (!output || !input || !size || depth > 8) return 0;

    char *start = output;
    const size_t width = (76 - depth * 8) / 4 * 3;
    while (size) {
        const size_t count = size < width ? size : width;
        if (count >= 6) {
            memcpy(output, "\t\t\t\t\t\t\t\t", 8);
        } else {
            memset(output, '\t', depth);
        }
        output += depth;
        size_t remaining = count;
        while (remaining >= 16) {
            wasm_v128_store(output, encode_block(wasm_v128_load(input)));
            input += 12;
            output += 16;
            remaining -= 12;
        }
        if (remaining >= 12) {
            v128_t bytes = wasm_v128_load64_zero(input);
            bytes = wasm_v128_load32_lane(input + 8, bytes, 2);
            wasm_v128_store(output, encode_block(bytes));
            input += 12;
            output += 16;
            remaining -= 12;
        }
        if (remaining) output += __real_base64encode(output, input, remaining);
        input += remaining;
        size -= count;
        *output++ = '\n';
    }
    return output - start;
}
