// LED outputs: any number of outputs of any supported chip type (see ledtypes.h), one logical
// RGB buffer across all outputs, per-segment brightness limiter, gamma and power limiter.
#pragma once
#include <stdint.h>
#include <stdbool.h>

typedef struct {
    uint8_t *px;     // logical colors, count*3 (r,g,b), written by effects / mapping
    uint16_t count;  // total LEDs across outputs
} ledbuf_t;

extern ledbuf_t g_leds;

// (Re)create outputs from g_cfg. Call only from the render task.
bool leds_apply_config(char *err, size_t errlen);
// Scale px by bri (0..255), segment limiters, optional gamma and the power limiter; send to all outputs.
void leds_show(uint8_t bri, bool gamma);
uint32_t leds_estimated_ma(void);  // last frame, after limiting
bool leds_abl_active(void);
const char *leds_last_error(void);
