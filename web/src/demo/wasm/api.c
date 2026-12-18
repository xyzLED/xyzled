// WebAssembly interface to the firmware's effects (firmware/main/effects.c),
// used by the controller demo on the website. Built by web/scripts/build-effects.mjs.
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "effects.h"

#define EXPORT(name) __attribute__((export_name(#name)))

static state_t s_state = {.on = true, .bri = 128, .speed = 128, .intensity = 128, .axis = {0, 0, 1}};
static ledmap_t s_map;
static bool s_has_map;
static uint8_t *s_px;
static int s_n;

uint32_t esp_random(void) {
    static uint32_t x = 2463534242u;
    x ^= x << 13, x ^= x >> 17, x ^= x << 5;
    return x;
}

EXPORT(alloc) void *wa_alloc(int bytes) { return malloc(bytes); }
EXPORT(release) void wa_free(void *p) { free(p); }

// Set the LED count; returns the RGB buffer (n * 3 bytes) that render() fills.
EXPORT(set_count) uint8_t *wa_set_count(int n) {
    free(s_px);
    s_n = n;
    s_px = calloc(n ? n * 3 : 3, 1);
    return s_px;
}

// Positions in mm, count * 3 floats; NaN x = no position. count 0 clears the map.
EXPORT(set_map) void wa_set_map(const float *xyz, int count) {
    free(s_map.pos);
    free(s_map.valid);
    memset(&s_map, 0, sizeof(s_map));
    s_has_map = false;
    if (!count) return;
    s_map.count = count;
    s_map.units = LEDMAP_UNITS_MM;
    s_map.pos = malloc(sizeof(float) * 3 * count);
    s_map.valid = calloc(count, 1);
    for (int k = 0; k < 3; k++) s_map.min[k] = 1e9f, s_map.max[k] = -1e9f;
    int n = 0;
    for (int i = 0; i < count; i++) {
        if (isnan(xyz[i * 3])) continue;
        s_map.valid[i] = 1;
        n++;
        for (int k = 0; k < 3; k++) {
            float v = xyz[i * 3 + k];
            s_map.pos[i * 3 + k] = v;
            if (v < s_map.min[k]) s_map.min[k] = v;
            if (v > s_map.max[k]) s_map.max[k] = v;
        }
    }
    s_map.extent = 1;
    for (int k = 0; k < 3; k++) {
        if (!n) s_map.min[k] = s_map.max[k] = 0;
        s_map.center[k] = (s_map.min[k] + s_map.max[k]) / 2;
        float e = s_map.max[k] - s_map.min[k];
        if (e > s_map.extent) s_map.extent = e;
    }
    for (int i = 0; i < count; i++)
        if (!s_map.valid[i])
            for (int k = 0; k < 3; k++) s_map.pos[i * 3 + k] = s_map.center[k];
    s_has_map = n > 0;
}

EXPORT(set_state) void wa_set_state(int fx, int speed, int intensity, int c1r, int c1g, int c1b, int c2r, int c2g, int c2b,
                                    float ax, float ay, float az) {
    s_state.fx = fx < 0 ? 0 : fx >= effects_count() ? effects_count() - 1 : fx;
    s_state.speed = speed, s_state.intensity = intensity;
    s_state.c1[0] = c1r, s_state.c1[1] = c1g, s_state.c1[2] = c1b;
    s_state.c2[0] = c2r, s_state.c2[1] = c2g, s_state.c2[2] = c2b;
    s_state.axis[0] = ax, s_state.axis[1] = ay, s_state.axis[2] = az;
}

EXPORT(render) void wa_render(uint32_t t_ms) {
    if (s_px) effect_render(&s_state, t_ms, s_px, s_n, s_has_map ? &s_map : NULL);
}

EXPORT(fx_count) int wa_fx_count(void) { return effects_count(); }
EXPORT(fx_name) const char *wa_fx_name(int i) { return effect_info(i)->name; }
EXPORT(fx_speed) const char *wa_fx_speed(int i) { return effect_info(i)->speed_label; }
EXPORT(fx_intensity) const char *wa_fx_intensity(int i) { return effect_info(i)->intensity_label; }
EXPORT(fx_axis) const char *wa_fx_axis(int i) { return effect_info(i)->axis_label; }
EXPORT(fx_colors) int wa_fx_colors(int i) { return effect_info(i)->colors; }
EXPORT(fx_needs_map) int wa_fx_needs_map(int i) { return effect_info(i)->needs_map; }
