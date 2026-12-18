// HTTP server: embedded UI + JSON API (+ WLED-style /json/state for on/bri).
#include "web.h"
#include <stdlib.h>
#include <string.h>
#include <math.h>
#include "esp_app_desc.h"
#include "esp_chip_info.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "esp_ota_ops.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "config.h"
#include "effects.h"
#include "ledmap.h"
#include "leds.h"
#include "mapping.h"
#include "net.h"
#include "render.h"

static const char *TAG = "web";
extern const char index_html_start[] asm("_binary_index_html_start");
extern const char index_html_end[] asm("_binary_index_html_end");

// ------------------------------------------------------------------ helpers
static esp_err_t send_json(httpd_req_t *req, cJSON *j) {
    char *s = cJSON_PrintUnformatted(j);
    cJSON_Delete(j);
    httpd_resp_set_type(req, "application/json");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t e = httpd_resp_sendstr(req, s ? s : "{}");
    cJSON_free(s);
    return e;
}

static esp_err_t send_error(httpd_req_t *req, const char *status, const char *msg) {
    httpd_resp_set_status(req, status);
    cJSON *j = cJSON_CreateObject();
    cJSON_AddStringToObject(j, "error", msg);
    return send_json(req, j);
}

static esp_err_t send_ok(httpd_req_t *req) {
    cJSON *j = cJSON_CreateObject();
    cJSON_AddBoolToObject(j, "ok", true);
    return send_json(req, j);
}

// Reads a JSON body (max 8 KB). Returns NULL and sends an error on failure.
static cJSON *read_json(httpd_req_t *req) {
    if (req->content_len == 0 || req->content_len > 8192) {
        send_error(req, "400 Bad Request", "body missing or too large");
        return NULL;
    }
    char *buf = malloc(req->content_len + 1);
    if (!buf) {
        send_error(req, "500 Internal Server Error", "out of memory");
        return NULL;
    }
    size_t got = 0;
    while (got < req->content_len) {
        int r = httpd_req_recv(req, buf + got, req->content_len - got);
        if (r == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (r <= 0) {
            free(buf);
            return NULL;
        }
        got += r;
    }
    buf[got] = 0;
    cJSON *j = cJSON_Parse(buf);
    free(buf);
    if (!j) send_error(req, "400 Bad Request", "invalid JSON");
    return j;
}

// ------------------------------------------------------------------ pages
static esp_err_t h_index(httpd_req_t *req) {
    httpd_resp_set_type(req, "text/html; charset=utf-8");
    return httpd_resp_send(req, index_html_start, index_html_end - index_html_start);
}

// Captive portal: any unknown URL while the AP is up redirects to the UI.
static esp_err_t h_404(httpd_req_t *req, httpd_err_code_t code) {
    if (net_ap_active() && strncmp(req->uri, "/api/", 5) != 0) {
        httpd_resp_set_status(req, "302 Found");
        httpd_resp_set_hdr(req, "Location", "http://192.168.4.1/");
        return httpd_resp_send(req, NULL, 0);
    }
    return send_error(req, "404 Not Found", "not found");
}

// ------------------------------------------------------------------ API
static esp_err_t h_info(httpd_req_t *req) {
    cJSON *j = cJSON_CreateObject();
    const esp_app_desc_t *app = esp_app_get_description();
    cJSON_AddStringToObject(j, "version", FW_VERSION);
    cJSON_AddStringToObject(j, "build", app->date);
    esp_chip_info_t chip;
    esp_chip_info(&chip);
    cJSON_AddStringToObject(j, "chip", CONFIG_IDF_TARGET);
    cJSON_AddNumberToObject(j, "cores", chip.cores);
    cJSON_AddNumberToObject(j, "uptimeS", (double)(esp_timer_get_time() / 1000000));
    cJSON_AddNumberToObject(j, "freeHeap", esp_get_free_heap_size());
    cJSON_AddNumberToObject(j, "minFreeHeap", esp_get_minimum_free_heap_size());
    cJSON_AddNumberToObject(j, "leds", g_leds.count);
    cJSON_AddNumberToObject(j, "fps", render_fps());
    cJSON_AddNumberToObject(j, "currentMa", leds_estimated_ma());
    cJSON_AddBoolToObject(j, "ablActive", leds_abl_active());
    cJSON_AddStringToObject(j, "ledError", leds_last_error());
    cJSON_AddItemToObject(j, "wifi", net_status_json());
    cJSON *m = cJSON_AddObjectToObject(j, "map");
    lock();
    const ledmap_t *lm = ledmap_get();
    cJSON_AddBoolToObject(m, "loaded", lm != NULL);
    cJSON_AddNumberToObject(m, "count", lm ? lm->count : 0);
    cJSON_AddStringToObject(m, "units", lm ? (lm->units == LEDMAP_UNITS_MM ? "mm" : "relative") : "");
    if (lm) {
        cJSON_AddItemToObject(m, "min", cJSON_CreateFloatArray(lm->min, 3));
        cJSON_AddItemToObject(m, "max", cJSON_CreateFloatArray(lm->max, 3));
    }
    unlock();
    cJSON *mp = cJSON_AddObjectToObject(j, "mapping");
    cJSON_AddBoolToObject(mp, "active", mapping_active());
    cJSON_AddBoolToObject(mp, "connected", mapping_connected());
    cJSON_AddNumberToObject(mp, "commands", mapping_command_count());
    cJSON_AddStringToObject(mp, "bleName", mapping_device_name());
    return send_json(req, j);
}

static esp_err_t h_state_get(httpd_req_t *req) {
    lock();
    cJSON *j = state_to_json(&g_state);
    unlock();
    return send_json(req, j);
}

static esp_err_t h_state_post(httpd_req_t *req) {
    cJSON *j = read_json(req);
    if (!j) return ESP_OK;
    const cJSON *ps = cJSON_GetObjectItem(j, "ps");  // WLED-style preset load
    if (cJSON_IsNumber(ps)) preset_load(ps->valueint);
    lock();
    state_from_json(&g_state, j);
    unlock();
    cJSON_Delete(j);
    state_mark_dirty();
    return h_state_get(req);
}

static esp_err_t h_effects(httpd_req_t *req) {
    cJSON *arr = cJSON_CreateArray();
    for (int i = 0; i < effects_count(); i++) {
        const effect_info_t *e = effect_info(i);
        cJSON *o = cJSON_CreateObject();
        cJSON_AddNumberToObject(o, "id", i);
        cJSON_AddStringToObject(o, "name", e->name);
        if (e->speed_label) cJSON_AddStringToObject(o, "speed", e->speed_label);
        if (e->intensity_label) cJSON_AddStringToObject(o, "intensity", e->intensity_label);
        cJSON_AddNumberToObject(o, "colors", e->colors);
        if (e->axis_label) cJSON_AddStringToObject(o, "axis", e->axis_label);
        cJSON_AddBoolToObject(o, "needsMap", e->needs_map);
        cJSON_AddItemToArray(arr, o);
    }
    return send_json(req, arr);
}

// GET /api/live -> current LED colors, 3 bytes (r, g, b) per LED, before brightness/limiter/gamma.
// Used by the web page's 3D preview.
static esp_err_t h_live(httpd_req_t *req) {
    lock();
    int n = g_leds.count;
    uint8_t *buf = n ? malloc((size_t)n * 3) : NULL;
    if (buf) memcpy(buf, g_leds.px, (size_t)n * 3);
    unlock();
    if (n && !buf) return send_error(req, "500 Internal Server Error", "out of memory");
    httpd_resp_set_type(req, "application/octet-stream");
    httpd_resp_set_hdr(req, "Cache-Control", "no-store");
    esp_err_t e = httpd_resp_send(req, (const char *)buf, (ssize_t)n * 3);
    free(buf);
    return e;
}

static esp_err_t h_config_get(httpd_req_t *req) {
    lock();
    cJSON *j = config_to_json(&g_cfg, false);
    unlock();
    return send_json(req, j);
}

static esp_err_t h_config_post(httpd_req_t *req) {
    cJSON *j = read_json(req);
    if (!j) return ESP_OK;
    const char *err = NULL;
    lock();
    config_t old = g_cfg, c = g_cfg;
    bool ok = config_from_json(&c, j, &err);
    bool leds_changed = ok && (old.n_outputs != c.n_outputs || memcmp(old.outputs, c.outputs, sizeof(c.outputs)) ||
                               old.n_segments != c.n_segments || memcmp(old.segments, c.segments, sizeof(c.segments)));
    bool net_changed = ok && (strcmp(old.ssid, c.ssid) || strcmp(old.pass, c.pass) || strcmp(old.ap_pass, c.ap_pass) ||
                              strcmp(old.hostname, c.hostname));
    if (ok && leds_changed && mapping_active()) {
        ok = false;
        err = "finish mapping before changing outputs or segments";
    }
    if (ok) g_cfg = c;
    unlock();
    cJSON_Delete(j);
    if (!ok) return send_error(req, "400 Bad Request", err);
    config_save();
    if (leds_changed) render_request_reconfig();
    esp_err_t e = h_config_get(req);
    if (net_changed) net_reconnect();
    return e;
}

static esp_err_t h_presets_get(httpd_req_t *req) { return send_json(req, presets_list()); }

static esp_err_t h_presets_post(httpd_req_t *req) {
    cJSON *j = read_json(req);
    if (!j) return ESP_OK;
    const char *action = cJSON_GetStringValue(cJSON_GetObjectItem(j, "action"));
    const cJSON *slot = cJSON_GetObjectItem(j, "slot");
    const char *name = cJSON_GetStringValue(cJSON_GetObjectItem(j, "name"));
    bool ok = false;
    if (action && cJSON_IsNumber(slot)) {
        if (!strcmp(action, "save")) ok = preset_save(slot->valueint, name);
        else if (!strcmp(action, "load")) ok = preset_load(slot->valueint);
        else if (!strcmp(action, "delete")) ok = preset_delete(slot->valueint);
    }
    cJSON_Delete(j);
    if (!ok) return send_error(req, "400 Bad Request", "preset action failed");
    return h_presets_get(req);
}

static esp_err_t h_mapping_post(httpd_req_t *req) {
    cJSON *j = read_json(req);
    if (!j) return ESP_OK;
    bool on = cJSON_IsTrue(cJSON_GetObjectItem(j, "active"));
    cJSON_Delete(j);
    if (on) {
        esp_err_t e = mapping_start();
        if (e != ESP_OK) return send_error(req, "500 Internal Server Error", esp_err_to_name(e));
    } else {
        mapping_stop();
    }
    return send_ok(req);
}

static esp_err_t h_scan(httpd_req_t *req) { return send_json(req, net_scan_json()); }

// GET /api/map -> CSV (meters if the map is metric)
static esp_err_t h_map_get(httpd_req_t *req) {
    lock();
    const ledmap_t *m = ledmap_get();
    uint16_t n = m ? m->count : 0;
    const float div = 1000.0f;  // stored as mm (metric) or relative x1000
    unlock();
    httpd_resp_set_type(req, "text/csv");
    httpd_resp_set_hdr(req, "Content-Disposition", "attachment; filename=\"ledmap.csv\"");
    httpd_resp_sendstr_chunk(req, "index,x,y,z\n");
    char line[64];
    for (uint16_t i = 0; i < n; i++) {
        int16_t p[3];
        if (!ledmap_get_raw(i, p)) continue;
        snprintf(line, sizeof(line), "%u,%.4f,%.4f,%.4f\n", i, p[0] / div, p[1] / div, p[2] / div);
        if (httpd_resp_sendstr_chunk(req, line) != ESP_OK) return ESP_FAIL;
    }
    return httpd_resp_sendstr_chunk(req, NULL);
}

static void parse_csv_line(char *line, int16_t *xyz, uint16_t cap, uint16_t *count) {
    char *f[5] = {0};
    int nf = 0;
    for (char *p = strtok(line, ",;\t"); p && nf < 5; p = strtok(NULL, ",;\t")) f[nf++] = p;
    if (nf < 4) return;
    char *end;
    long idx = strtol(f[0], &end, 10);
    if (end == f[0] || idx < 0 || idx >= cap) return;  // header or out of range
    if (nf >= 5 && strncmp(f[4], "missing", 7) == 0) return;
    for (int k = 0; k < 3; k++) {
        double v = strtod(f[k + 1], &end) * 1000.0;
        if (end == f[k + 1] || !isfinite(v)) return;
        if (v > 32767) v = 32767;
        if (v < -32767) v = -32767;
        xyz[idx * 3 + k] = (int16_t)lround(v);
    }
    if (idx + 1 > *count) *count = idx + 1;
}

// POST /api/map?units=m|rel  body: CSV "index,x,y,z[,...]" (the phone app's CSV export works as is)
static esp_err_t h_map_post(httpd_req_t *req) {
    char q[32] = "", units[8] = "m";
    if (httpd_req_get_url_query_str(req, q, sizeof(q)) == ESP_OK) httpd_query_key_value(q, "units", units, sizeof(units));
    uint16_t cap = MAX_LEDS;
    int16_t *xyz = malloc((size_t)cap * 6);
    if (!xyz) return send_error(req, "500 Internal Server Error", "out of memory");
    for (int i = 0; i < cap * 3; i++) xyz[i] = INT16_MIN;
    uint16_t count = 0;
    char buf[512], line[160];
    size_t ll = 0;
    int remaining = req->content_len;
    while (remaining > 0) {
        int r = httpd_req_recv(req, buf, remaining < (int)sizeof(buf) ? remaining : (int)sizeof(buf));
        if (r == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (r <= 0) {
            free(xyz);
            return ESP_FAIL;
        }
        remaining -= r;
        for (int i = 0; i < r; i++) {
            char ch = buf[i];
            if (ch == '\n' || ch == '\r') {
                line[ll] = 0;
                if (ll) parse_csv_line(line, xyz, cap, &count);
                ll = 0;
            } else if (ll < sizeof(line) - 1) {
                line[ll++] = ch;
            }
        }
    }
    line[ll] = 0;
    if (ll) parse_csv_line(line, xyz, cap, &count);
    bool ok = count > 0 && ledmap_set(xyz, count, strcmp(units, "rel") ? LEDMAP_UNITS_MM : LEDMAP_UNITS_REL);
    free(xyz);
    if (!ok) return send_error(req, "400 Bad Request", "no valid rows (expected index,x,y,z)");
    return h_info(req);
}

static esp_err_t h_map_delete(httpd_req_t *req) {
    ledmap_clear();
    return send_ok(req);
}

static void reboot_task(void *arg) {
    vTaskDelay(pdMS_TO_TICKS(800));
    esp_restart();
}

static esp_err_t h_reboot(httpd_req_t *req) {
    send_ok(req);
    xTaskCreate(reboot_task, "reboot", 2048, NULL, 5, NULL);
    return ESP_OK;
}

// POST /api/update  body: raw firmware .bin
static esp_err_t h_update(httpd_req_t *req) {
    if (mapping_active()) return send_error(req, "409 Conflict", "finish mapping first");
    const esp_partition_t *part = esp_ota_get_next_update_partition(NULL);
    esp_ota_handle_t ota;
    if (!part || esp_ota_begin(part, OTA_SIZE_UNKNOWN, &ota) != ESP_OK)
        return send_error(req, "500 Internal Server Error", "cannot start update");
    char *buf = malloc(4096);
    int remaining = req->content_len;
    bool ok = buf != NULL;
    while (ok && remaining > 0) {
        int r = httpd_req_recv(req, buf, remaining < 4096 ? remaining : 4096);
        if (r == HTTPD_SOCK_ERR_TIMEOUT) continue;
        if (r <= 0 || esp_ota_write(ota, buf, r) != ESP_OK) ok = false;
        else remaining -= r;
    }
    free(buf);
    if (!ok) {
        esp_ota_abort(ota);
        return send_error(req, "400 Bad Request", "upload failed");
    }
    if (esp_ota_end(ota) != ESP_OK || esp_ota_set_boot_partition(part) != ESP_OK)
        return send_error(req, "400 Bad Request", "image is not valid firmware");
    ESP_LOGI(TAG, "update written to %s, rebooting", part->label);
    return h_reboot(req);
}

void web_start(void) {
    httpd_config_t c = HTTPD_DEFAULT_CONFIG();
    c.max_uri_handlers = 24;
    c.stack_size = 8192;
    c.lru_purge_enable = true;
    c.uri_match_fn = httpd_uri_match_wildcard;
    httpd_handle_t s;
    if (httpd_start(&s, &c) != ESP_OK) {
        ESP_LOGE(TAG, "httpd_start failed");
        return;
    }
    const httpd_uri_t uris[] = {
        {"/", HTTP_GET, h_index, NULL},
        {"/api/info", HTTP_GET, h_info, NULL},
        {"/api/state", HTTP_GET, h_state_get, NULL},
        {"/api/state", HTTP_POST, h_state_post, NULL},
        {"/json/state", HTTP_GET, h_state_get, NULL},
        {"/json/state", HTTP_POST, h_state_post, NULL},
        {"/api/effects", HTTP_GET, h_effects, NULL},
        {"/api/live", HTTP_GET, h_live, NULL},
        {"/api/config", HTTP_GET, h_config_get, NULL},
        {"/api/config", HTTP_POST, h_config_post, NULL},
        {"/api/presets", HTTP_GET, h_presets_get, NULL},
        {"/api/presets", HTTP_POST, h_presets_post, NULL},
        {"/api/mapping", HTTP_POST, h_mapping_post, NULL},
        {"/api/scan", HTTP_GET, h_scan, NULL},
        {"/api/map", HTTP_GET, h_map_get, NULL},
        {"/api/map", HTTP_POST, h_map_post, NULL},
        {"/api/map", HTTP_DELETE, h_map_delete, NULL},
        {"/api/update", HTTP_POST, h_update, NULL},
        {"/api/reboot", HTTP_POST, h_reboot, NULL},
    };
    for (size_t i = 0; i < sizeof(uris) / sizeof(uris[0]); i++) httpd_register_uri_handler(s, &uris[i]);
    httpd_register_err_handler(s, HTTPD_404_NOT_FOUND, h_404);
    ESP_LOGI(TAG, "web server on port 80");
}
