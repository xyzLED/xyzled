#include "config.h"
#include <string.h>
#include <math.h>
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_timer.h"
#include "nvs.h"
#include "driver/gpio.h"
#include "soc/soc_caps.h"

#include "ledtypes.h"
#include "effects.h"

static const char *TAG = "config";
config_t g_cfg;
state_t g_state;
SemaphoreHandle_t g_lock;
static int64_t s_dirty_since = 0;

// the mapper on the project's website; builds of a fork set their own (main/CMakeLists.txt)
#ifndef DEFAULT_MAPPER_URL
#define DEFAULT_MAPPER_URL "https://xyzled.github.io/xyzled/mapper/"
#endif

#if CONFIG_IDF_TARGET_ESP32 || CONFIG_IDF_TARGET_ESP32S3
#define DEFAULT_PIN 16
#else
#define DEFAULT_PIN 4
#endif

static void output_defaults(output_cfg_t *o) {
    memset(o, 0, sizeof(*o));
    memset(o->pins, -1, sizeof(o->pins));
    o->type = 0;  // WS2812B
    o->count = 50;
    strcpy(o->order, "GRB");
    o->white = WHITE_ACCURATE;
    o->cct = 127;
    o->t0h = 400, o->t1h = 800, o->period = 1250, o->reset_us = 300;
}

static void defaults(config_t *c) {
    memset(c, 0, sizeof(*c));
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_STA);
    snprintf(c->hostname, sizeof(c->hostname), "xyzled-%02x%02x", mac[4], mac[5]);
    strcpy(c->ap_pass, "xyzledsetup");
    strlcpy(c->mapper_url, DEFAULT_MAPPER_URL, sizeof(c->mapper_url));
    c->n_outputs = 1;
    output_defaults(&c->outputs[0]);
    c->outputs[0].pins[0] = DEFAULT_PIN;
    c->n_segments = 0;
    c->abl_max_ma = 2000;
    c->led_ma = 55;
    c->gamma = true;
    c->fps = 50;
    c->boot_preset = 0;
}

static void state_defaults(state_t *s) {
    *s = (state_t){.on = true, .bri = 80, .fx = 0, .speed = 128, .intensity = 128,
                   .c1 = {255, 160, 60}, .c2 = {0, 0, 0}, .axis = {0, 0, 1}};
}

uint16_t config_total_leds(const config_t *c) {
    uint32_t n = 0;
    for (int i = 0; i < c->n_outputs; i++) n += c->outputs[i].count;
    return n > MAX_LEDS ? MAX_LEDS : n;
}

// ------------------------------------------------------------------ JSON helpers
static int jint(const cJSON *o, const char *k, int def) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsNumber(v) ? (int)v->valuedouble : def;
}
static double jnum(const cJSON *o, const char *k, double def) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    return cJSON_IsNumber(v) ? v->valuedouble : def;
}
static void jstr(const cJSON *o, const char *k, char *dst, size_t n) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    if (cJSON_IsString(v)) strlcpy(dst, v->valuestring, n);
}
static int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }
static void jrgb(const cJSON *o, const char *k, uint8_t *dst) {
    const cJSON *v = cJSON_GetObjectItemCaseSensitive(o, k);
    if (!cJSON_IsArray(v) || cJSON_GetArraySize(v) < 3) return;
    for (int i = 0; i < 3; i++) dst[i] = clampi((int)cJSON_GetArrayItem(v, i)->valuedouble, 0, 255);
}
static cJSON *rgb_json(const uint8_t *c) {
    int v[3] = {c[0], c[1], c[2]};
    return cJSON_CreateIntArray(v, 3);
}

static bool valid_order(const char *o, int type) {
    size_t n = strlen(o);
    const led_type_t *t = &LED_TYPES[type];
    if (n < 1 || n > 6) return false;
    if (!t->var_channels && n != strlen(t->order)) return false;
    if (t->kind == LK_NET && n != 3 && n != 4) return false;
    for (size_t i = 0; i < n; i++) {
        if (!strchr("RGBWCAX", o[i])) return false;
        if (o[i] != 'X' && strchr(o + i + 1, o[i])) return false;
    }
    return true;
}

static const char *WHITE_NAMES[] = {"none", "brighter", "accurate", "max"};
static const char *KIND_NAMES[] = {"onewire", "clocked", "net"};

static cJSON *output_to_json(const output_cfg_t *o) {
    const led_type_t *t = &LED_TYPES[o->type];
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "type", t->id);
    int np = ledtype_pins(o->type), pins[MAX_PINS];
    for (int i = 0; i < np; i++) pins[i] = o->pins[i];
    cJSON_AddItemToObject(j, "pins", cJSON_CreateIntArray(pins, np));
    cJSON_AddNumberToObject(j, "pin", np ? o->pins[0] : -1);  // first pin, for older clients
    cJSON_AddNumberToObject(j, "count", o->count);
    cJSON_AddNumberToObject(j, "skip", o->skip);
    cJSON_AddStringToObject(j, "order", o->order);
    cJSON_AddBoolToObject(j, "reverse", o->reverse);
    cJSON_AddBoolToObject(j, "invert", o->invert);
    cJSON_AddStringToObject(j, "white", WHITE_NAMES[o->white & 3]);
    cJSON_AddNumberToObject(j, "cct", o->cct);
    cJSON_AddNumberToObject(j, "freq", o->freq);
    if (!strcmp(t->id, LEDTYPE_CUSTOM_ID)) {
        cJSON *tm = cJSON_AddObjectToObject(j, "timing");
        cJSON_AddNumberToObject(tm, "t0h", o->t0h);
        cJSON_AddNumberToObject(tm, "t1h", o->t1h);
        cJSON_AddNumberToObject(tm, "period", o->period);
        cJSON_AddNumberToObject(tm, "reset", o->reset_us);
    }
    if (t->kind == LK_NET) {
        char ip[16];
        snprintf(ip, sizeof(ip), "%d.%d.%d.%d", o->ip[0], o->ip[1], o->ip[2], o->ip[3]);
        cJSON_AddStringToObject(j, "ip", ip);
        cJSON_AddNumberToObject(j, "port", o->port);
        cJSON_AddNumberToObject(j, "universe", o->universe);
    }
    return j;
}

static void output_from_json(output_cfg_t *d, const cJSON *o) {
    output_defaults(d);
    char id[24] = "ws2812";
    jstr(o, "type", id, sizeof(id));
    int t = ledtype_find(id);
    d->type = t < 0 ? 0xff : t;  // rejected by validation
    if (t >= 0) strlcpy(d->order, LED_TYPES[t].order, sizeof(d->order));
    jstr(o, "order", d->order, sizeof(d->order));
    const cJSON *pins = cJSON_GetObjectItemCaseSensitive(o, "pins");
    if (cJSON_IsArray(pins)) {
        for (int i = 0; i < MAX_PINS && i < cJSON_GetArraySize(pins); i++) {
            const cJSON *p = cJSON_GetArrayItem(pins, i);
            d->pins[i] = cJSON_IsNumber(p) ? (int8_t)clampi((int)p->valuedouble, -1, 127) : -1;
        }
    } else {
        d->pins[0] = clampi(jint(o, "pin", -1), -1, 127);
    }
    d->count = clampi(jint(o, "count", 0), 0, MAX_LEDS_PER_OUTPUT);
    d->skip = clampi(jint(o, "skip", 0), 0, 255);
    const cJSON *b;
    if (cJSON_IsBool(b = cJSON_GetObjectItemCaseSensitive(o, "reverse"))) d->reverse = cJSON_IsTrue(b);
    if (cJSON_IsBool(b = cJSON_GetObjectItemCaseSensitive(o, "invert"))) d->invert = cJSON_IsTrue(b);
    char w[12] = "";
    jstr(o, "white", w, sizeof(w));
    for (int i = 0; i < 4; i++)
        if (!strcmp(w, WHITE_NAMES[i])) d->white = i;
    d->cct = clampi(jint(o, "cct", d->cct), 0, 255);
    d->freq = (uint32_t)fmax(0, fmin(40e6, jnum(o, "freq", 0)));
    const cJSON *tm = cJSON_GetObjectItemCaseSensitive(o, "timing");
    if (cJSON_IsObject(tm)) {
        d->t0h = clampi(jint(tm, "t0h", d->t0h), 0, 10000);
        d->t1h = clampi(jint(tm, "t1h", d->t1h), 0, 10000);
        d->period = clampi(jint(tm, "period", d->period), 0, 10000);
        d->reset_us = clampi(jint(tm, "reset", d->reset_us), 0, 1500);
    }
    char ip[16] = "";
    jstr(o, "ip", ip, sizeof(ip));
    int a[4];
    if (sscanf(ip, "%d.%d.%d.%d", &a[0], &a[1], &a[2], &a[3]) == 4)
        for (int i = 0; i < 4; i++) d->ip[i] = clampi(a[i], 0, 255);
    d->port = clampi(jint(o, "port", 0), 0, 65535);
    d->universe = clampi(jint(o, "universe", 1), 0, 63999);
}

// GPIOs that can drive LEDs on this chip (suggestions for the web UI)
#if CONFIG_IDF_TARGET_ESP32
static const int PIN_LIST[] = {16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33, 2, 4, 5, 12, 13, 14, 15};
#elif CONFIG_IDF_TARGET_ESP32S3
static const int PIN_LIST[] = {16, 17, 18, 8, 9, 10, 11, 12, 13, 14, 15, 21, 1, 2, 4, 5, 6, 7, 38, 39, 40, 41, 42};
#elif CONFIG_IDF_TARGET_ESP32S2
static const int PIN_LIST[] = {16, 17, 18, 8, 9, 10, 11, 12, 13, 14, 15, 21, 1, 2, 4, 5, 6, 7, 33, 34, 35, 36};
#elif CONFIG_IDF_TARGET_ESP32C6
static const int PIN_LIST[] = {4, 5, 6, 7, 10, 11, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3};
#else
static const int PIN_LIST[] = {4, 5, 6, 7, 8, 10, 0, 1, 2, 3, 20, 21};
#endif

static const char *pin_problem(int pin) {
    if (pin < 0 || !GPIO_IS_VALID_OUTPUT_GPIO(pin)) return "invalid or input-only GPIO";
#if CONFIG_IDF_TARGET_ESP32
    if (pin >= 6 && pin <= 11) return "GPIO 6-11 are used by the flash chip";
#elif CONFIG_IDF_TARGET_ESP32S3
    if (pin >= 26 && pin <= 32) return "GPIO 26-32 are used by the flash chip";
    if (pin >= 33 && pin <= 37) return "GPIO 33-37 are used by octal PSRAM on most S3 modules";
    if (pin == 19 || pin == 20) return "GPIO 19/20 are the USB pins";
#elif CONFIG_IDF_TARGET_ESP32S2
    if (pin >= 26 && pin <= 32) return "GPIO 26-32 are used by the flash chip";
    if (pin == 19 || pin == 20) return "GPIO 19/20 are the USB pins";
#elif CONFIG_IDF_TARGET_ESP32C3
    if (pin >= 11 && pin <= 17) return "GPIO 11-17 are used by the flash chip";
    if (pin == 18 || pin == 19) return "GPIO 18/19 are the USB pins";
#elif CONFIG_IDF_TARGET_ESP32C6
    if (pin >= 24 && pin <= 30) return "GPIO 24-30 are used by the flash chip";
    if (pin == 12 || pin == 13) return "GPIO 12/13 are the USB pins";
#endif
    return NULL;
}

cJSON *config_to_json(const config_t *c, bool include_secrets) {
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "hostname", c->hostname);
    cJSON *w = cJSON_AddObjectToObject(j, "wifi");
    cJSON_AddStringToObject(w, "ssid", c->ssid);
    cJSON_AddStringToObject(w, "pass", include_secrets ? c->pass : "");
    cJSON_AddBoolToObject(w, "hasPass", c->pass[0] != 0);
    cJSON_AddStringToObject(w, "apPass", include_secrets ? c->ap_pass : "");
    cJSON_AddStringToObject(j, "mapperUrl", c->mapper_url);
    cJSON *outs = cJSON_AddArrayToObject(j, "outputs");
    for (int i = 0; i < c->n_outputs; i++) cJSON_AddItemToArray(outs, output_to_json(&c->outputs[i]));
    cJSON *segs = cJSON_AddArrayToObject(j, "segments");
    for (int i = 0; i < c->n_segments; i++) {
        const segment_cfg_t *s = &c->segments[i];
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "name", s->name);
        cJSON_AddNumberToObject(o, "start", s->start);
        cJSON_AddNumberToObject(o, "stop", s->stop);
        cJSON_AddNumberToObject(o, "spacingMm", s->spacing_mm);
        cJSON_AddNumberToObject(o, "leadMm", s->lead_mm);
        cJSON_AddNumberToObject(o, "maxBri", s->max_bri);
        cJSON_AddItemToArray(segs, o);
    }
    cJSON *abl = cJSON_AddObjectToObject(j, "abl");
    cJSON_AddNumberToObject(abl, "maxMa", c->abl_max_ma);
    cJSON_AddNumberToObject(abl, "ledMa", c->led_ma);
    cJSON_AddBoolToObject(j, "gamma", c->gamma);
    cJSON_AddNumberToObject(j, "fps", c->fps);
    cJSON_AddNumberToObject(j, "bootPreset", c->boot_preset);
    cJSON *lim = cJSON_AddObjectToObject(j, "limits");
    cJSON_AddNumberToObject(lim, "outputs", MAX_OUTPUTS);
    cJSON_AddNumberToObject(lim, "segments", MAX_SEGMENTS);
    cJSON_AddNumberToObject(lim, "leds", MAX_LEDS);
    cJSON_AddNumberToObject(lim, "ledsPerOutput", MAX_LEDS_PER_OUTPUT);
    cJSON_AddItemToObject(lim, "pins", cJSON_CreateIntArray(PIN_LIST, sizeof(PIN_LIST) / sizeof(PIN_LIST[0])));
    cJSON *types = cJSON_AddArrayToObject(lim, "types");
    for (int i = 0; i < LED_TYPE_COUNT; i++) {
        const led_type_t *t = &LED_TYPES[i];
        cJSON *o = cJSON_CreateObject();
        cJSON_AddStringToObject(o, "id", t->id);
        cJSON_AddStringToObject(o, "label", t->label);
        cJSON_AddStringToObject(o, "kind", KIND_NAMES[t->kind]);
        cJSON_AddStringToObject(o, "order", t->order);
        cJSON_AddNumberToObject(o, "bits", t->bits);
        cJSON_AddBoolToObject(o, "varChannels", t->var_channels);
        cJSON_AddItemToArray(types, o);
    }
    return j;
}

// Partial update: only keys present in j are changed. Validates the result as a whole.
bool config_from_json(config_t *out, const cJSON *j, const char **err) {
    config_t c = *out;
    jstr(j, "hostname", c.hostname, sizeof(c.hostname));
    jstr(j, "mapperUrl", c.mapper_url, sizeof(c.mapper_url));
    const cJSON *w = cJSON_GetObjectItemCaseSensitive(j, "wifi");
    if (cJSON_IsObject(w)) {
        jstr(w, "ssid", c.ssid, sizeof(c.ssid));
        const cJSON *p = cJSON_GetObjectItemCaseSensitive(w, "pass");
        // empty password string keeps the stored one unless clearPass is set
        if (cJSON_IsString(p) && (p->valuestring[0] || cJSON_IsTrue(cJSON_GetObjectItem(w, "clearPass"))))
            strlcpy(c.pass, p->valuestring, sizeof(c.pass));
        const cJSON *ap = cJSON_GetObjectItemCaseSensitive(w, "apPass");
        if (cJSON_IsString(ap) && ap->valuestring[0]) strlcpy(c.ap_pass, ap->valuestring, sizeof(c.ap_pass));
    }
    const cJSON *outs = cJSON_GetObjectItemCaseSensitive(j, "outputs");
    if (cJSON_IsArray(outs)) {
        int n = cJSON_GetArraySize(outs);
        if (n < 1 || n > MAX_OUTPUTS) { *err = "outputs: between 1 and 16 outputs"; return false; }
        c.n_outputs = n;
        for (int i = 0; i < n; i++) output_from_json(&c.outputs[i], cJSON_GetArrayItem(outs, i));
    }
    const cJSON *segs = cJSON_GetObjectItemCaseSensitive(j, "segments");
    if (cJSON_IsArray(segs)) {
        int n = cJSON_GetArraySize(segs);
        if (n > MAX_SEGMENTS) { *err = "segments: too many (max 16)"; return false; }
        c.n_segments = n;
        for (int i = 0; i < n; i++) {
            const cJSON *o = cJSON_GetArrayItem(segs, i);
            segment_cfg_t *s = &c.segments[i];
            memset(s, 0, sizeof(*s));
            jstr(o, "name", s->name, sizeof(s->name));
            s->start = clampi(jint(o, "start", 0), 0, MAX_LEDS);
            s->stop = clampi(jint(o, "stop", 0), 0, MAX_LEDS);
            s->spacing_mm = fmax(0, jnum(o, "spacingMm", 0));
            s->lead_mm = fmax(0, jnum(o, "leadMm", 0));
            s->max_bri = clampi(jint(o, "maxBri", 255), 0, 255);
        }
    }
    const cJSON *abl = cJSON_GetObjectItemCaseSensitive(j, "abl");
    if (cJSON_IsObject(abl)) {
        c.abl_max_ma = clampi(jint(abl, "maxMa", c.abl_max_ma), 0, 65000);
        c.led_ma = clampi(jint(abl, "ledMa", c.led_ma), 1, 255);
    }
    const cJSON *g = cJSON_GetObjectItemCaseSensitive(j, "gamma");
    if (cJSON_IsBool(g)) c.gamma = cJSON_IsTrue(g);
    c.fps = clampi(jint(j, "fps", c.fps), 5, 120);
    c.boot_preset = clampi(jint(j, "bootPreset", c.boot_preset), 0, MAX_PRESETS);

    // ---- validation
    uint32_t total = 0;
    static char msg[96];
    int used[MAX_OUTPUTS * MAX_PINS], n_used = 0;
    for (int i = 0; i < c.n_outputs; i++) {
        const output_cfg_t *o = &c.outputs[i];
        if (o->type >= LED_TYPE_COUNT) { *err = "outputs: unknown LED type"; return false; }
        const led_type_t *t = &LED_TYPES[o->type];
        if (!valid_order(o->order, o->type)) {
            snprintf(msg, sizeof(msg), "output %d: invalid channel order for %s", i + 1, t->id);
            *err = msg;
            return false;
        }
        int np = ledtype_pins(o->type);
        for (int k = 0; k < np; k++) {
            const char *p = pin_problem(o->pins[k]);
            for (int u = 0; !p && u < n_used; u++)
                if (used[u] == o->pins[k]) p = "the same GPIO is used twice";
            if (p) {
                snprintf(msg, sizeof(msg), "output %d: %s", i + 1, p);
                *err = msg;
                return false;
            }
            used[n_used++] = o->pins[k];
        }
        if (t->kind == LK_NET && !o->ip[0]) {
            snprintf(msg, sizeof(msg), "output %d: enter the receiver's IP address", i + 1);
            *err = msg;
            return false;
        }
        if (!strcmp(t->id, LEDTYPE_CUSTOM_ID) &&
            !(o->period >= 600 && o->period <= 5000 && o->t0h >= 100 && o->t0h < o->t1h && o->t1h < o->period && o->reset_us >= 10)) {
            snprintf(msg, sizeof(msg), "output %d: timing needs 100 <= T0H < T1H < period (600-5000 ns)", i + 1);
            *err = msg;
            return false;
        }
        total += o->count;
    }
    if (total > MAX_LEDS) { *err = "outputs: too many LEDs in total (max 4096)"; return false; }
    for (int i = 0; i < c.n_segments; i++) {
        const segment_cfg_t *s = &c.segments[i];
        if (s->start >= s->stop) { *err = "segments: start must be below stop"; return false; }
        if (s->stop > total) { *err = "segments: stop is beyond the last LED"; return false; }
        for (int k = 0; k < i; k++)
            if (s->start < c.segments[k].stop && c.segments[k].start < s->stop) { *err = "segments: ranges overlap"; return false; }
    }
    if (strlen(c.ap_pass) < 8) { *err = "wifi: AP password needs at least 8 characters"; return false; }
    if (!c.hostname[0]) { *err = "hostname is empty"; return false; }
    for (char *p = c.hostname; *p; p++)
        if (!((*p >= 'a' && *p <= 'z') || (*p >= '0' && *p <= '9') || *p == '-')) { *err = "hostname: use a-z, 0-9 and -"; return false; }
    *out = c;
    return true;
}

// ------------------------------------------------------------------ NVS
// NVS namespace from before the project was named xyzLED; kept so existing settings survive updates.
static bool nvs_put_json(const char *key, cJSON *j) {
    char *s = cJSON_PrintUnformatted(j);
    if (!s) return false;
    nvs_handle_t h;
    bool ok = nvs_open("ledmapper", NVS_READWRITE, &h) == ESP_OK;
    if (ok) {
        ok = nvs_set_str(h, key, s) == ESP_OK && nvs_commit(h) == ESP_OK;
        nvs_close(h);
    }
    cJSON_free(s);
    return ok;
}

static cJSON *nvs_get_json(const char *key) {
    nvs_handle_t h;
    if (nvs_open("ledmapper", NVS_READONLY, &h) != ESP_OK) return NULL;
    size_t len = 0;
    cJSON *j = NULL;
    if (nvs_get_str(h, key, NULL, &len) == ESP_OK && len > 0) {
        char *buf = malloc(len);
        if (buf && nvs_get_str(h, key, buf, &len) == ESP_OK) j = cJSON_Parse(buf);
        free(buf);
    }
    nvs_close(h);
    return j;
}

static bool nvs_erase(const char *key) {
    nvs_handle_t h;
    if (nvs_open("ledmapper", NVS_READWRITE, &h) != ESP_OK) return false;
    esp_err_t e = nvs_erase_key(h, key);
    nvs_commit(h);
    nvs_close(h);
    return e == ESP_OK || e == ESP_ERR_NVS_NOT_FOUND;
}

bool config_save(void) {
    lock();
    cJSON *j = config_to_json(&g_cfg, true);
    unlock();
    bool ok = nvs_put_json("cfg", j);
    cJSON_Delete(j);
    return ok;
}

void config_init(void) {
    g_lock = xSemaphoreCreateRecursiveMutex();
    defaults(&g_cfg);
    state_defaults(&g_state);
    cJSON *j = nvs_get_json("cfg");
    if (j) {
        const char *err = NULL;
        if (!config_from_json(&g_cfg, j, &err)) ESP_LOGW(TAG, "stored config rejected (%s), using defaults", err);
        cJSON_Delete(j);
    }
    if (g_cfg.boot_preset > 0 && preset_load(g_cfg.boot_preset - 1)) {
        ESP_LOGI(TAG, "boot preset %d", g_cfg.boot_preset);
    } else if ((j = nvs_get_json("state"))) {
        state_from_json(&g_state, j);
        cJSON_Delete(j);
    }
    ESP_LOGI(TAG, "%d outputs, %d LEDs, %d segments", g_cfg.n_outputs, config_total_leds(&g_cfg), g_cfg.n_segments);
}

// ------------------------------------------------------------------ state
cJSON *state_to_json(const state_t *s) {
    cJSON *j = cJSON_CreateObject();
    cJSON_AddBoolToObject(j, "on", s->on);
    cJSON_AddNumberToObject(j, "bri", s->bri);
    cJSON_AddNumberToObject(j, "fx", s->fx);
    cJSON_AddNumberToObject(j, "speed", s->speed);
    cJSON_AddNumberToObject(j, "intensity", s->intensity);
    cJSON_AddItemToObject(j, "c1", rgb_json(s->c1));
    cJSON_AddItemToObject(j, "c2", rgb_json(s->c2));
    cJSON_AddItemToObject(j, "axis", cJSON_CreateFloatArray(s->axis, 3));
    return j;
}

void state_from_json(state_t *s, const cJSON *j) {
    const cJSON *on = cJSON_GetObjectItemCaseSensitive(j, "on");
    if (cJSON_IsBool(on)) s->on = cJSON_IsTrue(on);
    else if (cJSON_IsString(on) && !strcmp(on->valuestring, "t")) s->on = !s->on;  // WLED-style toggle
    s->bri = clampi(jint(j, "bri", s->bri), 0, 255);
    s->fx = clampi(jint(j, "fx", s->fx), 0, effects_count() - 1);
    s->speed = clampi(jint(j, "speed", s->speed), 0, 255);
    s->intensity = clampi(jint(j, "intensity", s->intensity), 0, 255);
    jrgb(j, "c1", s->c1);
    jrgb(j, "c2", s->c2);
    const cJSON *a = cJSON_GetObjectItemCaseSensitive(j, "axis");
    if (cJSON_IsArray(a) && cJSON_GetArraySize(a) == 3) {
        float v[3];
        for (int i = 0; i < 3; i++) v[i] = (float)cJSON_GetArrayItem(a, i)->valuedouble;
        float n = sqrtf(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
        if (n > 1e-6f)
            for (int i = 0; i < 3; i++) s->axis[i] = v[i] / n;
    }
}

void state_mark_dirty(void) { s_dirty_since = esp_timer_get_time(); }

void state_save_if_due(void) {
    // debounce: save 5 s after the last change, to limit flash wear while dragging sliders
    if (!s_dirty_since || esp_timer_get_time() - s_dirty_since < 5000000) return;
    s_dirty_since = 0;
    lock();
    cJSON *j = state_to_json(&g_state);
    unlock();
    nvs_put_json("state", j);
    cJSON_Delete(j);
}

// ------------------------------------------------------------------ presets
static void preset_key(int slot, char *k) { snprintf(k, 8, "p%d", slot); }

cJSON *presets_list(void) {
    cJSON *arr = cJSON_CreateArray();
    for (int i = 0; i < MAX_PRESETS; i++) {
        char k[8];
        preset_key(i, k);
        cJSON *p = nvs_get_json(k);
        if (!p) {
            cJSON_AddItemToArray(arr, cJSON_CreateNull());
            continue;
        }
        cJSON_AddItemToArray(arr, p);
    }
    return arr;
}

bool preset_save(int slot, const char *name) {
    if (slot < 0 || slot >= MAX_PRESETS) return false;
    lock();
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "name", name && name[0] ? name : "Preset");
    cJSON_AddItemToObject(j, "state", state_to_json(&g_state));
    unlock();
    char k[8];
    preset_key(slot, k);
    bool ok = nvs_put_json(k, j);
    cJSON_Delete(j);
    return ok;
}

bool preset_load(int slot) {
    if (slot < 0 || slot >= MAX_PRESETS) return false;
    char k[8];
    preset_key(slot, k);
    cJSON *j = nvs_get_json(k);
    if (!j) return false;
    lock();
    state_from_json(&g_state, cJSON_GetObjectItem(j, "state"));
    unlock();
    cJSON_Delete(j);
    state_mark_dirty();
    return true;
}

bool preset_delete(int slot) {
    if (slot < 0 || slot >= MAX_PRESETS) return false;
    char k[8];
    preset_key(slot, k);
    return nvs_erase(k);
}
