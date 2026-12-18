#include "ledmap.h"
#include <string.h>
#include <stdlib.h>
#include "esp_log.h"
#include "esp_partition.h"
#include "esp_rom_crc.h"
#include "config.h"

static const char *TAG = "ledmap";
#define MAGIC 0x50414d4cu  // "LMAP"

typedef struct __attribute__((packed)) {
    uint32_t magic;
    uint16_t version;
    uint16_t count;
    uint8_t units;
    uint8_t reserved[3];
    uint32_t crc;  // over the int16 data
} header_t;

static const esp_partition_t *s_part;
static ledmap_t s_map;
static int16_t *s_raw;  // count*3
static bool s_loaded;

static ledmap_t s_prev;  // RAM-only map for previews during mapping
static bool s_prev_loaded;

// (Re)build float positions and bounds of `m` from int16 data. Returns true if any LED has a position.
static bool build_map(ledmap_t *m, const int16_t *raw) {
    free(m->pos);
    free(m->valid);
    m->pos = malloc(sizeof(float) * 3 * (m->count ? m->count : 1));
    m->valid = calloc(m->count ? m->count : 1, 1);
    if (!m->pos || !m->valid) return false;
    for (int k = 0; k < 3; k++) {
        m->min[k] = 1e9f;
        m->max[k] = -1e9f;
    }
    int n = 0;
    for (int i = 0; i < m->count; i++) {
        const int16_t *r = &raw[i * 3];
        if (r[0] == LEDMAP_MISSING) continue;
        m->valid[i] = 1;
        n++;
        for (int k = 0; k < 3; k++) {
            float v = r[k];
            m->pos[i * 3 + k] = v;
            if (v < m->min[k]) m->min[k] = v;
            if (v > m->max[k]) m->max[k] = v;
        }
    }
    m->extent = 1;
    for (int k = 0; k < 3; k++) {
        if (!n) m->min[k] = m->max[k] = 0;
        m->center[k] = (m->min[k] + m->max[k]) / 2;
        float e = m->max[k] - m->min[k];
        if (e > m->extent) m->extent = e;
    }
    // LEDs without a position sit at the center so effects still give them a sensible color
    for (int i = 0; i < m->count; i++)
        if (!m->valid[i])
            for (int k = 0; k < 3; k++) m->pos[i * 3 + k] = m->center[k];
    return n > 0;
}

static void build(void) { s_loaded = build_map(&s_map, s_raw); }

bool ledmap_preview_set(const int16_t *xyz, uint16_t count, uint8_t units) {
    if (count == 0 || count > MAX_LEDS) return false;
    lock();
    s_prev.count = count;
    s_prev.units = units;
    s_prev_loaded = build_map(&s_prev, xyz);
    unlock();
    return s_prev_loaded;
}

void ledmap_preview_clear(void) {
    lock();
    s_prev_loaded = false;
    unlock();
}

const ledmap_t *ledmap_preview_get(void) { return s_prev_loaded ? &s_prev : NULL; }

void ledmap_init(void) {
    s_part = esp_partition_find_first(ESP_PARTITION_TYPE_DATA, 0x40, "ledmap");
    if (!s_part) {
        ESP_LOGE(TAG, "no 'ledmap' partition (check partitions.csv)");
        return;
    }
    header_t h;
    if (esp_partition_read(s_part, 0, &h, sizeof(h)) != ESP_OK || h.magic != MAGIC || h.version != 1 ||
        h.count == 0 || h.count > MAX_LEDS) {
        ESP_LOGI(TAG, "no map stored");
        return;
    }
    size_t bytes = (size_t)h.count * 6;
    int16_t *raw = malloc(bytes);
    if (!raw || esp_partition_read(s_part, sizeof(h), raw, bytes) != ESP_OK ||
        esp_rom_crc32_le(0, (const uint8_t *)raw, bytes) != h.crc) {
        ESP_LOGW(TAG, "stored map is corrupt");
        free(raw);
        return;
    }
    s_raw = raw;
    s_map.count = h.count;
    s_map.units = h.units;
    build();
    ESP_LOGI(TAG, "loaded map: %d LEDs (%s)", h.count, h.units == LEDMAP_UNITS_MM ? "mm" : "relative");
}

const ledmap_t *ledmap_get(void) { return s_loaded ? &s_map : NULL; }

bool ledmap_set(const int16_t *xyz, uint16_t count, uint8_t units) {
    if (!s_part || count == 0 || count > MAX_LEDS) return false;
    size_t bytes = (size_t)count * 6;
    header_t h = {.magic = MAGIC, .version = 1, .count = count, .units = units,
                  .crc = esp_rom_crc32_le(0, (const uint8_t *)xyz, bytes)};
    size_t total = (sizeof(h) + bytes + 4095) & ~4095u;
    if (total > s_part->size) return false;
    if (esp_partition_erase_range(s_part, 0, total) != ESP_OK) return false;
    if (esp_partition_write(s_part, sizeof(h), xyz, bytes) != ESP_OK) return false;
    if (esp_partition_write(s_part, 0, &h, sizeof(h)) != ESP_OK) return false;  // header last
    int16_t *raw = malloc(bytes);
    if (!raw) return false;
    memcpy(raw, xyz, bytes);
    lock();
    free(s_raw);
    s_raw = raw;
    s_map.count = count;
    s_map.units = units;
    build();
    unlock();
    ESP_LOGI(TAG, "stored map: %d LEDs", count);
    return true;
}

bool ledmap_clear(void) {
    if (!s_part) return false;
    esp_partition_erase_range(s_part, 0, 4096);
    lock();
    s_loaded = false;
    s_map.count = 0;
    unlock();
    return true;
}

bool ledmap_get_raw(uint16_t i, int16_t out[3]) {
    if (!s_loaded || i >= s_map.count) return false;
    memcpy(out, &s_raw[i * 3], 6);
    return out[0] != LEDMAP_MISSING;
}
