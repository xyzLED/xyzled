#include "mapping.h"
#include <string.h>
#include <stdlib.h>
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_timer.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "ble_map.h"
#include "config.h"
#include "ledmap.h"
#include "leds.h"
#include "effects.h"

static const char *TAG = "mapping";

enum {
    CMD_INFO = 1, CMD_CONFIG, CMD_BRIGHT, CMD_FILL, CMD_PALETTE, CMD_FRAME, CMD_SHOWFRAME, CMD_PIXELS, CMD_SHOW,
    CMD_HIGHLIGHT, CMD_SEGMENTS, CMD_MAPDATA, CMD_MAPCOMMIT, CMD_END, CMD_PREVIEW,
};
enum { RSP_INFO = 0x81, RSP_SEGMENTS = 0x82, RSP_ACK = 0xA0, RSP_ERR = 0xE0 };
#define MAX_FRAMES 32  // two banks of 3 + 8 frames for continuous scanning
#define IDLE_TIMEOUT_US (10LL * 60 * 1000000)  // turn Bluetooth off after 10 min without a phone

typedef struct {
    uint8_t len;
    uint8_t d[63];
} cmd_t;

static QueueHandle_t s_q;
static volatile bool s_active;
static volatile int64_t s_last_activity;
static volatile uint32_t s_cmds;
static uint8_t *s_frames;  // MAX_FRAMES * s_frame_bytes
static size_t s_frame_bytes;
static uint8_t s_palette[4][3] = {{0, 0, 0}, {255, 0, 0}, {0, 255, 0}, {0, 0, 255}};
static volatile uint8_t s_bri = 40;
static int16_t *s_stage;  // uploaded map, staged until commit
static uint16_t s_stage_n;
static char s_name[20];
static TaskHandle_t s_stopper;
static bool s_prev_on;  // effect preview running (render task only)
static state_t s_prev_state;

const char *mapping_device_name(void) { return s_name; }
bool mapping_active(void) { return s_active; }
bool mapping_connected(void) { return s_active && ble_map_connected(); }
uint32_t mapping_command_count(void) { return s_cmds; }

static void ack(uint8_t seq) { ble_map_notify((uint8_t[]){RSP_ACK, seq}, 2); }
static void err(uint8_t code) { ble_map_notify((uint8_t[]){RSP_ERR, code}, 2); }

static void alloc_frames(void) {
    free(s_frames);
    s_frame_bytes = (g_leds.count + 3) / 4;
    s_frames = calloc(MAX_FRAMES, s_frame_bytes ? s_frame_bytes : 1);
}

static void send_info(void) {
    lock();
    uint8_t b[6 + 5 * MAX_OUTPUTS];
    size_t n = 0;
    uint16_t total = config_total_leds(&g_cfg);
    b[n++] = RSP_INFO;
    b[n++] = MAPPING_PROTOCOL_VERSION;
    b[n++] = g_cfg.n_outputs;
    b[n++] = MAX_FRAMES;
    b[n++] = total & 0xff;
    b[n++] = total >> 8;
    for (int i = 0; i < g_cfg.n_outputs; i++) {
        const output_cfg_t *o = &g_cfg.outputs[i];
        b[n++] = (uint8_t)o->pins[0];  // 0xFF: network output
        b[n++] = o->count & 0xff;
        b[n++] = o->count >> 8;
        b[n++] = MAX_LEDS_PER_OUTPUT & 0xff;
        b[n++] = MAX_LEDS_PER_OUTPUT >> 8;
    }
    unlock();
    ble_map_notify(b, n);
}

static void put16(uint8_t *p, uint32_t v) {
    if (v > 0xffff) v = 0xffff;
    p[0] = v & 0xff;
    p[1] = v >> 8;
}

static void send_segments(void) {
    uint8_t b[2 + 9 * MAX_SEGMENTS];
    size_t n = 0;
    lock();
    b[n++] = RSP_SEGMENTS;
    b[n++] = g_cfg.n_segments;
    for (int i = 0; i < g_cfg.n_segments; i++) {
        const segment_cfg_t *s = &g_cfg.segments[i];
        put16(&b[n], s->start), n += 2;
        put16(&b[n], s->stop), n += 2;
        put16(&b[n], (uint32_t)(s->spacing_mm * 10 + 0.5f)), n += 2;
        put16(&b[n], (uint32_t)(s->lead_mm * 10 + 0.5f)), n += 2;
        b[n++] = s->max_bri;
    }
    unlock();
    ble_map_notify(b, n);
}

// NimBLE host task: data commands are applied immediately, actions go to the render task.
static void on_write(const uint8_t *d, size_t len) {
    s_last_activity = esp_timer_get_time();
    s_cmds++;
    switch (d[0]) {
        case CMD_PALETTE:
            if (len >= 13) memcpy(s_palette, d + 1, 12);
            return;
        case CMD_BRIGHT:
            if (len >= 2) s_bri = d[1];
            return;
        case CMD_FRAME: {
            if (len < 4 || !s_frames) return;
            size_t off = d[2] | (d[3] << 8), n = len - 4;
            if (d[1] >= MAX_FRAMES || off + n > s_frame_bytes) {
                err(1);
                return;
            }
            memcpy(s_frames + d[1] * s_frame_bytes + off, d + 4, n);
            return;
        }
        case CMD_PIXELS: {
            if (len < 3) return;
            uint32_t i = d[1] | (d[2] << 8);
            for (size_t k = 3; k + 2 < len && i < g_leds.count; k += 3, i++) memcpy(&g_leds.px[i * 3], d + k, 3);
            return;
        }
        case CMD_MAPDATA: {
            if (len < 3) return;
            uint16_t total = g_leds.count;
            if (!s_stage || s_stage_n != total) {
                free(s_stage);
                s_stage = malloc((size_t)total * 6 + 6);
                s_stage_n = total;
                for (uint32_t i = 0; s_stage && i < (uint32_t)total * 3; i++) s_stage[i] = INT16_MIN;
            }
            if (!s_stage) {
                err(5);
                return;
            }
            uint32_t i = d[1] | (d[2] << 8);
            for (size_t k = 3; k + 5 < len + 0 && i < total; k += 6, i++)
                for (int c = 0; c < 3; c++) s_stage[i * 3 + c] = (int16_t)(d[k + 2 * c] | (d[k + 2 * c + 1] << 8));
            return;
        }
        case CMD_SEGMENTS:
            send_segments();
            return;
        default: {
            cmd_t c = {.len = len > sizeof(c.d) ? sizeof(c.d) : len};
            memcpy(c.d, d, c.len);
            if (xQueueSend(s_q, &c, 0) != pdTRUE) err(0xFE);
        }
    }
}

static void on_conn(bool connected) { s_last_activity = esp_timer_get_time(); }

void mapping_process(TickType_t wait) {
    if (s_active && !ble_map_connected() && esp_timer_get_time() - s_last_activity > IDLE_TIMEOUT_US) {
        ESP_LOGI(TAG, "no phone for 10 minutes, leaving mapping mode");
        mapping_request_stop();
    }
    cmd_t c;
    uint8_t *px = g_leds.px;
    const uint16_t n = g_leds.count;
    if (xQueueReceive(s_q, &c, wait) != pdTRUE) {
        if (s_prev_on) {
            lock();
            const ledmap_t *m = ledmap_preview_get();
            effect_render(&s_prev_state, (uint32_t)(esp_timer_get_time() / 1000), px, n, m ? m : ledmap_get());
            bool gamma = g_cfg.gamma;
            unlock();
            leds_show(s_bri, gamma);
        }
        return;
    }
    const uint8_t *d = c.d;
    // any direct LED command ends an effect preview
    if (d[0] == CMD_FILL || d[0] == CMD_SHOWFRAME || d[0] == CMD_SHOW || d[0] == CMD_HIGHLIGHT) s_prev_on = false;
    switch (d[0]) {
        case CMD_INFO:
            send_info();
            break;
        case CMD_CONFIG: {
            lock();
            bool ok = c.len >= 2 && d[1] == g_cfg.n_outputs && c.len >= 2 + 2 * d[1];
            uint32_t total = 0;
            config_t nc = g_cfg;
            for (int i = 0; ok && i < d[1]; i++) {
                uint16_t v = d[2 + 2 * i] | (d[3 + 2 * i] << 8);
                nc.outputs[i].count = v > MAX_LEDS_PER_OUTPUT ? MAX_LEDS_PER_OUTPUT : v;
                total += nc.outputs[i].count;
            }
            if (ok && total <= MAX_LEDS) {
                // drop segments that no longer fit
                int k = 0;
                for (int i = 0; i < nc.n_segments; i++)
                    if (nc.segments[i].stop <= total) nc.segments[k++] = nc.segments[i];
                nc.n_segments = k;
                g_cfg = nc;
            } else {
                ok = false;
            }
            unlock();
            if (!ok) {
                err(2);
                break;
            }
            config_save();
            leds_apply_config(NULL, 0);
            alloc_frames();
            send_info();
            break;
        }
        case CMD_FILL:
            if (c.len < 5) break;
            for (int i = 0; i < n; i++) memcpy(&px[i * 3], d + 1, 3);
            leds_show(s_bri, false);
            ack(d[4]);
            break;
        case CMD_SHOWFRAME: {
            if (c.len < 3) break;
            if (d[1] >= MAX_FRAMES || !s_frames) {
                err(3);
                break;
            }
            const uint8_t *f = s_frames + d[1] * s_frame_bytes;
            for (int i = 0; i < n; i++) memcpy(&px[i * 3], s_palette[(f[i >> 2] >> ((i & 3) * 2)) & 3], 3);
            leds_show(s_bri, false);
            ack(d[2]);
            break;
        }
        case CMD_SHOW:
            if (c.len < 2) break;
            leds_show(s_bri, false);
            ack(d[1]);
            break;
        case CMD_HIGHLIGHT: {
            if (c.len < 7) break;
            memset(px, 0, (size_t)n * 3);
            uint16_t i = d[1] | (d[2] << 8);
            if (i < n) memcpy(&px[i * 3], d + 3, 3);
            leds_show(s_bri, false);
            ack(d[6]);
            break;
        }
        case CMD_MAPCOMMIT: {
            if (c.len < 5) break;
            uint16_t cnt = d[1] | (d[2] << 8);
            if (!s_stage || cnt == 0 || cnt > s_stage_n || !ledmap_set(s_stage, cnt, d[3])) {
                err(4);
                break;
            }
            free(s_stage);
            s_stage = NULL;
            ack(d[4]);
            break;
        }
        case CMD_PREVIEW: {
            if (c.len < 8) break;
            if (d[1] == 0xFF) {
                s_prev_on = false;
                memset(px, 0, (size_t)n * 3);
                leds_show(s_bri, false);
                ack(d[7]);
                break;
            }
            if (d[1] >= effects_count()) {
                err(6);
                break;
            }
            if (s_stage) ledmap_preview_set(s_stage, s_stage_n, LEDMAP_UNITS_REL);
            s_prev_state = (state_t){.on = true, .bri = 255, .fx = d[1], .speed = d[2], .intensity = d[3],
                                     .c1 = {d[4], d[5], d[6]}, .axis = {0, 0, 1}};
            s_prev_on = true;
            ack(d[7]);
            break;
        }
        case CMD_END:
            if (c.len >= 2) ack(d[1]);
            mapping_request_stop();
            break;
        default:
            err(0xFF);
    }
}

void mapping_enter(void) {
    alloc_frames();
    memset(g_leds.px, 0, (size_t)g_leds.count * 3);
    leds_show(0, false);
}

esp_err_t mapping_start(void) {
    if (s_active) return ESP_OK;
    xQueueReset(s_q);
    s_last_activity = esp_timer_get_time();
    s_cmds = 0;
    s_active = true;  // render task stops effects and calls mapping_enter()
    esp_err_t e = ble_map_start(s_name, on_write, on_conn);
    if (e != ESP_OK) s_active = false;
    return e;
}

void mapping_stop(void) {
    if (!s_active) return;
    ble_map_stop();
    s_active = false;
    s_prev_on = false;
    ledmap_preview_clear();
    free(s_stage);
    s_stage = NULL;
    ESP_LOGI(TAG, "mapping mode off");
}

static void stopper_task(void *arg) {
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        vTaskDelay(pdMS_TO_TICKS(400));  // let the last ACK go out
        mapping_stop();
    }
}

void mapping_request_stop(void) { xTaskNotifyGive(s_stopper); }

void mapping_init(void) {
    s_q = xQueueCreate(8, sizeof(cmd_t));
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_BT);
    snprintf(s_name, sizeof(s_name), "xyzLED-%02X%02X", mac[4], mac[5]);
    xTaskCreate(stopper_task, "map_stop", 4096, NULL, 3, &s_stopper);
}
