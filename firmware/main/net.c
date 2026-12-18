#include "net.h"
#include <string.h>
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "esp_wifi.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/sockets.h"
#include "mdns.h"
#include "config.h"

static const char *TAG = "net";
#define AP_AFTER_US (20LL * 1000000)  // open the AP after 20 s without a connection

static esp_netif_t *s_sta, *s_ap;
static volatile bool s_connected, s_ap_on;
static volatile int64_t s_disconnected_since;
static char s_ap_ssid[33];
static esp_ip4_addr_t s_ip;

bool net_ap_active(void) { return s_ap_on; }

static void set_ap(bool on) {
    if (on == s_ap_on) return;
    s_ap_on = on;
    lock();
    bool has_sta = g_cfg.ssid[0] != 0;
    unlock();
    ESP_LOGI(TAG, "access point %s", on ? "on" : "off");
    esp_wifi_set_mode(on ? (has_sta ? WIFI_MODE_APSTA : WIFI_MODE_AP) : WIFI_MODE_STA);
    if (has_sta && !s_connected) esp_wifi_connect();
}

static void on_event(void *arg, esp_event_base_t base, int32_t id, void *data) {
    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START) {
        esp_wifi_connect();
    } else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED) {
        if (s_connected) s_disconnected_since = esp_timer_get_time();
        s_connected = false;
        // retry; the supervisor opens the AP if this keeps failing
        esp_wifi_connect();
    } else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP) {
        ip_event_got_ip_t *e = data;
        s_ip = e->ip_info.ip;
        s_connected = true;
        ESP_LOGI(TAG, "connected, IP " IPSTR, IP2STR(&s_ip));
    }
}

static void apply_wifi_config(void) {
    lock();
    config_t c = g_cfg;
    unlock();
    wifi_config_t sta = {0};
    strlcpy((char *)sta.sta.ssid, c.ssid, sizeof(sta.sta.ssid));
    strlcpy((char *)sta.sta.password, c.pass, sizeof(sta.sta.password));
    sta.sta.threshold.authmode = c.pass[0] ? WIFI_AUTH_WPA_PSK : WIFI_AUTH_OPEN;
    wifi_config_t ap = {0};
    strlcpy((char *)ap.ap.ssid, s_ap_ssid, sizeof(ap.ap.ssid));
    ap.ap.ssid_len = strlen(s_ap_ssid);
    strlcpy((char *)ap.ap.password, c.ap_pass, sizeof(ap.ap.password));
    ap.ap.authmode = WIFI_AUTH_WPA2_PSK;
    ap.ap.max_connection = 4;
    ap.ap.channel = 1;
    bool has_sta = c.ssid[0] != 0;
    s_ap_on = !has_sta;
    esp_wifi_set_mode(has_sta ? WIFI_MODE_STA : WIFI_MODE_AP);
    if (has_sta) esp_wifi_set_config(WIFI_IF_STA, &sta);
    // AP config can only be set while the AP interface exists
    esp_wifi_set_mode(has_sta ? WIFI_MODE_APSTA : WIFI_MODE_AP);
    esp_wifi_set_config(WIFI_IF_AP, &ap);
    esp_wifi_set_mode(has_sta ? WIFI_MODE_STA : WIFI_MODE_AP);
    esp_netif_set_hostname(s_sta, c.hostname);
    s_disconnected_since = esp_timer_get_time();
}

// Opens the AP when the station has been disconnected for a while, closes it once
// connected (unless someone is using it).
static void supervisor(void *arg) {
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(2000));
        lock();
        bool has_sta = g_cfg.ssid[0] != 0;
        unlock();
        if (!has_sta) continue;
        if (!s_connected && esp_timer_get_time() - s_disconnected_since > AP_AFTER_US) set_ap(true);
        if (s_connected && s_ap_on) {
            wifi_sta_list_t l = {0};
            if (esp_wifi_ap_get_sta_list(&l) == ESP_OK && l.num == 0) set_ap(false);
        }
    }
}

// Captive portal: answer every DNS query with the AP address while the AP is on.
static void dns_task(void *arg) {
    int sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(53), .sin_addr.s_addr = htonl(INADDR_ANY)};
    if (sock < 0 || bind(sock, (struct sockaddr *)&a, sizeof(a)) < 0) {
        ESP_LOGE(TAG, "dns socket");
        vTaskDelete(NULL);
    }
    uint8_t buf[512];
    for (;;) {
        struct sockaddr_in from;
        socklen_t fl = sizeof(from);
        int n = recvfrom(sock, buf, sizeof(buf) - 16, 0, (struct sockaddr *)&from, &fl);
        if (n < 12 || !s_ap_on) continue;
        // only standard queries with one question
        if ((buf[2] & 0x80) || buf[4] != 0 || buf[5] != 1) continue;
        int q = 12;
        while (q < n && buf[q]) q += buf[q] + 1;
        q += 5;  // terminator + type + class
        if (q > n) continue;
        uint16_t qtype = (buf[q - 4] << 8) | buf[q - 3];
        buf[2] = 0x84 | (buf[2] & 0x01);  // response, authoritative, keep RD
        buf[3] = 0x80;                    // RA, no error
        buf[6] = 0, buf[7] = qtype == 1 ? 1 : 0;  // answers
        buf[8] = buf[9] = buf[10] = buf[11] = 0;
        int len = q;
        if (qtype == 1) {
            esp_netif_ip_info_t ip;
            esp_netif_get_ip_info(s_ap, &ip);
            const uint8_t ans[] = {0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4};
            memcpy(buf + len, ans, sizeof(ans));
            len += sizeof(ans);
            memcpy(buf + len, &ip.ip.addr, 4);
            len += 4;
        }
        sendto(sock, buf, len, 0, (struct sockaddr *)&from, fl);
    }
}

void net_init(void) {
    ESP_ERROR_CHECK(esp_netif_init());
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    s_sta = esp_netif_create_default_wifi_sta();
    s_ap = esp_netif_create_default_wifi_ap();
    wifi_init_config_t wc = WIFI_INIT_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(esp_wifi_init(&wc));
    esp_wifi_set_storage(WIFI_STORAGE_RAM);
    esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, on_event, NULL);
    esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, on_event, NULL);
    uint8_t mac[6];
    esp_read_mac(mac, ESP_MAC_WIFI_SOFTAP);
    snprintf(s_ap_ssid, sizeof(s_ap_ssid), "xyzLED-%02X%02X", mac[4], mac[5]);
    apply_wifi_config();
    ESP_ERROR_CHECK(esp_wifi_start());
    esp_wifi_set_ps(WIFI_PS_NONE);  // lower latency for the web UI
#if CONFIG_IDF_TARGET_ESP32C3
    // Many small C3 boards have a poorly matched antenna: at full power the WPA2
    // handshake fails (reason 15). 8.5 dBm (units of 0.25 dBm) is the usual fix.
    esp_wifi_set_max_tx_power(34);
#endif

    if (mdns_init() == ESP_OK) {
        lock();
        mdns_hostname_set(g_cfg.hostname);
        unlock();
        mdns_instance_name_set("xyzLED");
        mdns_service_add(NULL, "_http", "_tcp", 80, NULL, 0);
    }
    xTaskCreate(supervisor, "wifi_sup", 3072, NULL, 3, NULL);
    xTaskCreate(dns_task, "dns", 3072, NULL, 3, NULL);
}

void net_reconnect(void) {
    esp_wifi_disconnect();
    s_connected = false;
    apply_wifi_config();
    lock();
    mdns_hostname_set(g_cfg.hostname);
    bool has_sta = g_cfg.ssid[0] != 0;
    unlock();
    if (has_sta) esp_wifi_connect();
}

cJSON *net_status_json(void) {
    cJSON *j = cJSON_CreateObject();
    char ip[16] = "";
    if (s_connected) snprintf(ip, sizeof(ip), IPSTR, IP2STR(&s_ip));
    cJSON_AddBoolToObject(j, "connected", s_connected);
    cJSON_AddStringToObject(j, "ip", ip);
    lock();
    cJSON_AddStringToObject(j, "ssid", g_cfg.ssid);
    cJSON_AddStringToObject(j, "hostname", g_cfg.hostname);
    unlock();
    wifi_ap_record_t r;
    if (s_connected && esp_wifi_sta_get_ap_info(&r) == ESP_OK) cJSON_AddNumberToObject(j, "rssi", r.rssi);
    cJSON_AddBoolToObject(j, "apActive", s_ap_on);
    cJSON_AddStringToObject(j, "apSsid", s_ap_ssid);
    return j;
}

cJSON *net_scan_json(void) {
    cJSON *arr = cJSON_CreateArray();
    wifi_mode_t mode;
    esp_wifi_get_mode(&mode);
    if (mode == WIFI_MODE_AP) esp_wifi_set_mode(WIFI_MODE_APSTA);  // scanning needs the station interface
    wifi_scan_config_t sc = {0};
    if (esp_wifi_scan_start(&sc, true) == ESP_OK) {
        uint16_t n = 20;
        wifi_ap_record_t recs[20];
        esp_wifi_scan_get_ap_records(&n, recs);
        for (int i = 0; i < n; i++) {
            if (!recs[i].ssid[0]) continue;
            cJSON *o = cJSON_CreateObject();
            cJSON_AddStringToObject(o, "ssid", (char *)recs[i].ssid);
            cJSON_AddNumberToObject(o, "rssi", recs[i].rssi);
            cJSON_AddBoolToObject(o, "open", recs[i].authmode == WIFI_AUTH_OPEN);
            cJSON_AddItemToArray(arr, o);
        }
    }
    if (mode == WIFI_MODE_AP) esp_wifi_set_mode(WIFI_MODE_AP);
    return arr;
}
