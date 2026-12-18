// xyzLED controller firmware (ESP-IDF).
#include "esp_log.h"
#include "nvs_flash.h"
#include "config.h"
#include "ledmap.h"
#include "mapping.h"
#include "net.h"
#include "render.h"
#include "web.h"

void app_main(void) {
    esp_err_t e = nvs_flash_init();
    if (e == ESP_ERR_NVS_NO_FREE_PAGES || e == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        e = nvs_flash_init();
    }
    ESP_ERROR_CHECK(e);
    config_init();
    ledmap_init();
    mapping_init();
    render_start();
    net_init();
    web_start();
    ESP_LOGI("main", "xyzLED %s ready", FW_VERSION);
}
