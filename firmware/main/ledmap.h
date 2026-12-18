// 3D LED positions, stored in the "ledmap" flash partition.
// Coordinates are int16 millimeters (units = MM) or relative units x1000 (units = REL); z is up.
#pragma once
#include <stdbool.h>
#include <stdint.h>

#define LEDMAP_MISSING INT16_MIN
enum { LEDMAP_UNITS_REL = 0, LEDMAP_UNITS_MM = 1 };

typedef struct {
    uint16_t count;      // number of entries (may differ from the current LED count)
    uint8_t units;
    float *pos;          // count * 3, valid only where valid[i]
    uint8_t *valid;
    float min[3], max[3], center[3];
    float extent;        // largest bounding-box dimension
} ledmap_t;

void ledmap_init(void);                 // load from flash
const ledmap_t *ledmap_get(void);       // NULL if no map; valid until the next ledmap_set/clear (call under lock())
bool ledmap_set(const int16_t *xyz, uint16_t count, uint8_t units);  // store to flash + activate
bool ledmap_clear(void);
bool ledmap_get_raw(uint16_t i, int16_t out[3]);  // for CSV export
// RAM-only map used to preview effects during mapping (not stored). Get under lock().
bool ledmap_preview_set(const int16_t *xyz, uint16_t count, uint8_t units);
void ledmap_preview_clear(void);
const ledmap_t *ledmap_preview_get(void);
