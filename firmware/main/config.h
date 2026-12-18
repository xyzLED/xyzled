// Persistent configuration (hardware, network) and runtime state (what is shown).
#pragma once
#include <stdbool.h>
#include <stdint.h>
#include "cJSON.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"

#define FW_VERSION "0.3.0"
#define MAX_OUTPUTS 16
#define MAX_SEGMENTS 16
#define MAX_LEDS 4096
#define MAX_LEDS_PER_OUTPUT 2048
#define MAX_PRESETS 8
#define MAX_PINS 2

// White handling for outputs with white channels (like WLED's "auto white")
enum { WHITE_NONE, WHITE_BRIGHTER, WHITE_ACCURATE, WHITE_MAX };

typedef struct {
    uint8_t type;           // index into LED_TYPES
    int8_t pins[MAX_PINS];  // data[, clock]; unused = -1
    uint16_t count;         // LEDs on this output
    uint16_t skip;          // LEDs at the start that stay dark (e.g. a level-shifter pixel)
    char order[8];          // channel order on the wire, e.g. "GRB" (see ledtypes.h)
    bool reverse;           // LED 0 is at the far end
    bool invert;            // invert the data signal (one-wire, e.g. an inverting level shifter)
    uint8_t white;          // WHITE_* for outputs with a white channel
    uint8_t cct;            // warm (0) to cold (255) white for strips with both
    uint32_t freq;          // clocked chips: clock in Hz (0 = 2 MHz)
    uint16_t t0h, t1h, period, reset_us;  // custom one-wire timing (ns, us)
    uint8_t ip[4];          // network outputs
    uint16_t port;          // 0 = protocol default
    uint16_t universe;      // E1.31 / Art-Net start universe
} output_cfg_t;

// A range of LEDs (global indices, start inclusive, stop exclusive) with physical properties.
// Segments let LEDs with different spacings be chained on one output.
typedef struct {
    char name[16];
    uint16_t start, stop;
    float spacing_mm;  // wire length between adjacent LEDs (0 = unknown)
    float lead_mm;     // extra wire before the first LED of this segment (jumper), 0 = none
    uint8_t max_bri;   // brightness limiter for this segment, 0..255
} segment_cfg_t;

typedef struct {
    char hostname[32];
    char ssid[33];
    char pass[65];
    char ap_pass[65];
    char mapper_url[160];
    uint8_t n_outputs;
    output_cfg_t outputs[MAX_OUTPUTS];
    uint8_t n_segments;
    segment_cfg_t segments[MAX_SEGMENTS];
    uint16_t abl_max_ma;  // automatic brightness limiter: PSU budget in mA (0 = off)
    uint8_t led_ma;       // current of one LED at full white, mA
    bool gamma;           // gamma-correct effect colors
    uint8_t fps;          // target frame rate
    uint8_t boot_preset;  // 0 = restore last state, 1..MAX_PRESETS = load that preset
} config_t;

typedef struct {
    bool on;
    uint8_t bri;
    uint8_t fx;
    uint8_t speed;      // 0..255
    uint8_t intensity;  // 0..255 (effect specific: size / repeats)
    uint8_t c1[3], c2[3];
    float axis[3];      // effect axis in map coordinates (z = up)
} state_t;

extern config_t g_cfg;
extern state_t g_state;
extern SemaphoreHandle_t g_lock;  // guards g_cfg and g_state

static inline void lock(void) { xSemaphoreTakeRecursive(g_lock, portMAX_DELAY); }
static inline void unlock(void) { xSemaphoreGiveRecursive(g_lock); }

void config_init(void);  // load from NVS (or defaults)
uint16_t config_total_leds(const config_t *c);

// JSON conversion. *_from_json validate; on error they return false and set *err.
cJSON *config_to_json(const config_t *c, bool include_secrets);
bool config_from_json(config_t *c, const cJSON *j, const char **err);
bool config_save(void);

cJSON *state_to_json(const state_t *s);
void state_from_json(state_t *s, const cJSON *j);
void state_mark_dirty(void);  // schedule a (debounced) save
void state_save_if_due(void);

// Presets (stored in NVS as JSON strings)
cJSON *presets_list(void);
bool preset_save(int slot, const char *name);
bool preset_load(int slot);
bool preset_delete(int slot);
