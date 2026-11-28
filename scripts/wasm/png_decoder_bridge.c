#include <stdint.h>
#include <stddef.h>
#include "libdeflate.h"

extern unsigned char __heap_base;

__attribute__((export_name("get_heap_base")))
uint32_t get_heap_base(void) {
    return (uint32_t)(uintptr_t)&__heap_base;
}

static uint8_t decompressor_storage[65536] __attribute__((aligned(16)));
static int decompressor_in_use = 0;
static struct libdeflate_decompressor *cached_d = NULL;

static void *bridge_malloc(size_t size) {
    if (decompressor_in_use || size > sizeof(decompressor_storage)) {
        return NULL;
    }
    decompressor_in_use = 1;
    return decompressor_storage;
}

static void bridge_free(void *ptr) {
    (void)ptr;
    decompressor_in_use = 0;
}

__attribute__((export_name("decompress_zlib")))
int32_t decompress_zlib(const uint8_t *in, size_t in_len, uint8_t *out, size_t expected_out_len) {
    if (!in || !out || in_len < 6) {
        return -1;
    }

    uint8_t cmf = in[0];
    uint8_t flg = in[1];
    if ((cmf & 0x0f) != 8 || (cmf >> 4) > 7) {
        return -2;
    }
    if (((((uint16_t)cmf << 8) | flg) % 31) != 0) {
        return -3;
    }
    if (flg & 0x20) {
        return -4;
    }

    if (!cached_d) {
        struct libdeflate_options opts = {
            .sizeof_options = sizeof(opts),
            .malloc_func = bridge_malloc,
            .free_func = bridge_free,
        };
        cached_d = libdeflate_alloc_decompressor_ex(&opts);
        if (!cached_d) {
            return -5;
        }
    }

    enum libdeflate_result res = libdeflate_zlib_decompress(
        cached_d, in, in_len, out, expected_out_len, NULL
    );
    return (int32_t)res;
}

__attribute__((export_name("adler32")))
uint32_t adler32(const uint8_t *ptr, size_t len) {
    return libdeflate_adler32(1, ptr, len);
}

static inline int32_t iabs32(int32_t v) {
    return v < 0 ? -v : v;
}

static inline uint8_t paeth_pred(int32_t a, int32_t b, int32_t c) {
    int32_t p = a + b - c;
    int32_t pa = iabs32(p - a);
    int32_t pb = iabs32(p - b);
    int32_t pc = iabs32(p - c);
    if (pa <= pb && pa <= pc) return (uint8_t)a;
    if (pb <= pc) return (uint8_t)b;
    return (uint8_t)c;
}

__attribute__((export_name("unfilter")))
int32_t unfilter(const uint8_t *raw, uint8_t *out, int32_t width, int32_t height, int32_t bpp) {
    if (width <= 0 || height <= 0 || bpp <= 0 || bpp > 4) {
        return -1;
    }

    int32_t stride = width * bpp;
    for (int32_t y = 0; y < height; y++) {
        uint8_t ft = *raw++;
        if (ft > 4) {
            return -1;
        }

        uint8_t *row = out + (size_t)y * (size_t)stride;
        const uint8_t *prev = row - stride;

        if (ft == 0) {
            __builtin_memcpy(row, raw, (size_t)stride);
        } else if (ft == 1) {
            int32_t first = bpp < stride ? bpp : stride;
            for (int32_t x = 0; x < first; x++) {
                row[x] = raw[x];
            }
            for (int32_t x = first; x < stride; x++) {
                row[x] = (uint8_t)(raw[x] + row[x - bpp]);
            }
        } else if (ft == 2) {
            if (y == 0) {
                __builtin_memcpy(row, raw, (size_t)stride);
            } else {
                for (int32_t x = 0; x < stride; x++) {
                    row[x] = (uint8_t)(raw[x] + prev[x]);
                }
            }
        } else if (ft == 3) {
            if (y == 0) {
                int32_t first = bpp < stride ? bpp : stride;
                for (int32_t x = 0; x < first; x++) {
                    row[x] = raw[x];
                }
                for (int32_t x = first; x < stride; x++) {
                    row[x] = (uint8_t)(raw[x] + (row[x - bpp] >> 1));
                }
            } else {
                int32_t first = bpp < stride ? bpp : stride;
                for (int32_t x = 0; x < first; x++) {
                    row[x] = (uint8_t)(raw[x] + (prev[x] >> 1));
                }
                for (int32_t x = first; x < stride; x++) {
                    row[x] = (uint8_t)(raw[x] + ((row[x - bpp] + prev[x]) >> 1));
                }
            }
        } else {
            for (int32_t x = 0; x < stride; x++) {
                int32_t a = (x >= bpp) ? row[x - bpp] : 0;
                int32_t b = (y > 0) ? prev[x] : 0;
                int32_t c = (x >= bpp && y > 0) ? prev[x - bpp] : 0;
                row[x] = (uint8_t)(raw[x] + paeth_pred(a, b, c));
            }
        }

        raw += stride;
    }

    return 0;
}
