// Render task: runs effects at the configured frame rate, or serves mapping commands.
#include "render.h"
#include <string.h>
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "config.h"
#include "effects.h"
#include "ledmap.h"
#include "leds.h"
#include "mapping.h"

static volatile bool s_reconfig;
static volatile float s_fps;

void render_request_reconfig(void) { s_reconfig = true; }
float render_fps(void) { return s_fps; }

static void render_task(void *arg) {
    leds_apply_config(NULL, 0);
    bool was_mapping = false;
    float cur_bri = 0;  // animated towards the target for smooth on/off/brightness changes
    int frames = 0;
    int64_t fps_t0 = esp_timer_get_time();
    TickType_t wake = xTaskGetTickCount();
    for (;;) {
        if (s_reconfig) {
            s_reconfig = false;
            leds_apply_config(NULL, 0);
        }
        if (mapping_active()) {
            if (!was_mapping) {
                was_mapping = true;
                mapping_enter();
            }
            mapping_process(pdMS_TO_TICKS(20));
            wake = xTaskGetTickCount();
            continue;
        }
        if (was_mapping) {
            was_mapping = false;
            cur_bri = 0;
        }

        lock();
        state_t s = g_state;
        uint8_t fps = g_cfg.fps;
        bool gamma = g_cfg.gamma;
        uint32_t now = (uint32_t)(esp_timer_get_time() / 1000);
        if (s.on || cur_bri > 0) effect_render(&s, now, g_leds.px, g_leds.count, ledmap_get());
        unlock();

        float target = s.on ? s.bri : 0;
        float step = 255.0f / (0.4f * fps);  // ~0.4 s for a full fade
        if (cur_bri < target) cur_bri = cur_bri + step > target ? target : cur_bri + step;
        else if (cur_bri > target) cur_bri = cur_bri - step < target ? target : cur_bri - step;
        leds_show((uint8_t)(cur_bri + 0.5f), gamma);

        state_save_if_due();
        frames++;
        int64_t t = esp_timer_get_time();
        if (t - fps_t0 > 2000000) {
            s_fps = frames * 1e6f / (t - fps_t0);
            frames = 0;
            fps_t0 = t;
        }
        TickType_t period = pdMS_TO_TICKS(1000 / (fps ? fps : 50));
        if (!s.on && cur_bri == 0) period = pdMS_TO_TICKS(100);  // idle while off
        if (period < 1) period = 1;
        // never fall behind by more than a frame (e.g. after a slow refresh)
        if (xTaskGetTickCount() - wake > period) wake = xTaskGetTickCount();
        vTaskDelayUntil(&wake, period);
    }
}

void render_start(void) {
    // core 1 on dual-core chips, away from Wi-Fi/BLE on core 0
    xTaskCreatePinnedToCore(render_task, "render", 6144, NULL, 10, NULL, portNUM_PROCESSORS - 1);
}
