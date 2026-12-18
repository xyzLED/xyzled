// Effects. Spatial effects use the 3D map (z = up); without a map they fall back to LED index order.
#pragma once
#include <stdint.h>
#include "config.h"
#include "ledmap.h"

typedef struct {
    const char *name;
    const char *speed_label;      // NULL = parameter unused
    const char *intensity_label;  // NULL = parameter unused
    uint8_t colors;               // how many of c1/c2 are used
    const char *axis_label;       // NULL = axis unused
    bool needs_map;
} effect_info_t;

int effects_count(void);
const effect_info_t *effect_info(int fx);
// Render into px (n*3 bytes). map may be NULL. t_ms = milliseconds since boot.
void effect_render(const state_t *s, uint32_t t_ms, uint8_t *px, int n, const ledmap_t *map);
