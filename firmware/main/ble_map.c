#include "ble_map.h"
#include <string.h>
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "host/ble_hs.h"
#include "host/util/util.h"
#include "nimble/nimble_port.h"
#include "nimble/nimble_port_freertos.h"
#include "services/gap/ble_svc_gap.h"
#include "services/gatt/ble_svc_gatt.h"

static const char *TAG = "ble";

// 8f6b000X-5a1e-4c1b-9a43-6c0f7c1ad001, little-endian byte order
#define LM_UUID(x) BLE_UUID128_INIT(0x01, 0xd0, 0x1a, 0x7c, 0x0f, 0x6c, 0x43, 0x9a, 0x1b, 0x4c, 0x1e, 0x5a, x, 0x00, 0x6b, 0x8f)
static const ble_uuid128_t SVC_UUID = LM_UUID(0x01);
static const ble_uuid128_t RX_UUID = LM_UUID(0x02);
static const ble_uuid128_t TX_UUID = LM_UUID(0x03);

static uint16_t s_tx_handle;
static volatile uint16_t s_conn = BLE_HS_CONN_HANDLE_NONE;
static volatile bool s_running;
static uint8_t s_own_addr_type;
static ble_map_write_cb s_on_write;
static ble_map_conn_cb s_on_conn;
static uint8_t s_rxbuf[520];  // only touched by the host task

static int rx_access(uint16_t conn, uint16_t attr, struct ble_gatt_access_ctxt *ctxt, void *arg) {
    if (ctxt->op != BLE_GATT_ACCESS_OP_WRITE_CHR) return BLE_ATT_ERR_UNLIKELY;
    uint16_t len = 0;
    if (ble_hs_mbuf_to_flat(ctxt->om, s_rxbuf, sizeof(s_rxbuf), &len) != 0) return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    if (len && s_on_write) s_on_write(s_rxbuf, len);
    return 0;
}

static int tx_access(uint16_t conn, uint16_t attr, struct ble_gatt_access_ctxt *ctxt, void *arg) {
    return ctxt->op == BLE_GATT_ACCESS_OP_READ_CHR ? 0 : BLE_ATT_ERR_UNLIKELY;
}

static const struct ble_gatt_svc_def SVCS[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &SVC_UUID.u,
        .characteristics =
            (struct ble_gatt_chr_def[]){
                {.uuid = &RX_UUID.u, .access_cb = rx_access, .flags = BLE_GATT_CHR_F_WRITE | BLE_GATT_CHR_F_WRITE_NO_RSP},
                {.uuid = &TX_UUID.u, .access_cb = tx_access, .flags = BLE_GATT_CHR_F_NOTIFY, .val_handle = &s_tx_handle},
                {0},
            },
    },
    {0},
};

static void advertise(void);

static int gap_event(struct ble_gap_event *ev, void *arg) {
    switch (ev->type) {
        case BLE_GAP_EVENT_CONNECT:
            if (ev->connect.status == 0) {
                s_conn = ev->connect.conn_handle;
                ESP_LOGI(TAG, "connected");
                if (s_on_conn) s_on_conn(true);
            } else {
                advertise();
            }
            break;
        case BLE_GAP_EVENT_DISCONNECT:
            ESP_LOGI(TAG, "disconnected (reason %d)", ev->disconnect.reason);
            s_conn = BLE_HS_CONN_HANDLE_NONE;
            if (s_on_conn) s_on_conn(false);
            if (s_running) advertise();
            break;
        case BLE_GAP_EVENT_ADV_COMPLETE:
            if (s_running && s_conn == BLE_HS_CONN_HANDLE_NONE) advertise();
            break;
        case BLE_GAP_EVENT_MTU:
            ESP_LOGI(TAG, "MTU %d", ev->mtu.value);
            break;
        default:
            break;
    }
    return 0;
}

static void advertise(void) {
    struct ble_hs_adv_fields f = {0};
    f.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    const char *name = ble_svc_gap_device_name();
    f.name = (uint8_t *)name;
    f.name_len = strlen(name);
    f.name_is_complete = 1;
    int rc = ble_gap_adv_set_fields(&f);
    if (rc) {
        ESP_LOGE(TAG, "adv fields: %d", rc);
        return;
    }
    struct ble_hs_adv_fields rsp = {0};
    rsp.uuids128 = (ble_uuid128_t *)&SVC_UUID;
    rsp.num_uuids128 = 1;
    rsp.uuids128_is_complete = 1;
    ble_gap_adv_rsp_set_fields(&rsp);
    struct ble_gap_adv_params p = {0};
    p.conn_mode = BLE_GAP_CONN_MODE_UND;
    p.disc_mode = BLE_GAP_DISC_MODE_GEN;
    rc = ble_gap_adv_start(s_own_addr_type, NULL, BLE_HS_FOREVER, &p, gap_event, NULL);
    if (rc && rc != BLE_HS_EALREADY) ESP_LOGE(TAG, "adv start: %d", rc);
}

static void on_sync(void) {
    ble_hs_util_ensure_addr(0);
    ble_hs_id_infer_auto(0, &s_own_addr_type);
    advertise();
}

static void on_reset(int reason) { ESP_LOGW(TAG, "host reset, reason %d", reason); }

static void host_task(void *param) {
    nimble_port_run();  // returns after nimble_port_stop()
    nimble_port_freertos_deinit();
}

esp_err_t ble_map_start(const char *name, ble_map_write_cb on_write, ble_map_conn_cb on_conn) {
    if (s_running) return ESP_OK;
    s_on_write = on_write;
    s_on_conn = on_conn;
    esp_err_t e = nimble_port_init();
    if (e != ESP_OK) {
        ESP_LOGE(TAG, "nimble_port_init: %s", esp_err_to_name(e));
        return e;
    }
    ble_hs_cfg.sync_cb = on_sync;
    ble_hs_cfg.reset_cb = on_reset;
    ble_svc_gap_init();
    ble_svc_gatt_init();
    int rc = ble_gatts_count_cfg(SVCS);
    if (!rc) rc = ble_gatts_add_svcs(SVCS);
    if (rc) {
        ESP_LOGE(TAG, "gatt setup: %d", rc);
        nimble_port_deinit();
        return ESP_FAIL;
    }
    ble_svc_gap_device_name_set(name);
    s_running = true;
    nimble_port_freertos_init(host_task);
    ESP_LOGI(TAG, "advertising as %s", name);
    return ESP_OK;
}

void ble_map_stop(void) {
    if (!s_running) return;
    s_running = false;
    if (s_conn != BLE_HS_CONN_HANDLE_NONE) {
        ble_gap_terminate(s_conn, BLE_ERR_REM_USER_CONN_TERM);
        for (int i = 0; i < 20 && s_conn != BLE_HS_CONN_HANDLE_NONE; i++) vTaskDelay(pdMS_TO_TICKS(25));
    }
    ble_gap_adv_stop();
    if (nimble_port_stop() == 0) nimble_port_deinit();
    s_conn = BLE_HS_CONN_HANDLE_NONE;
    ESP_LOGI(TAG, "stopped");
}

bool ble_map_running(void) { return s_running; }
bool ble_map_connected(void) { return s_conn != BLE_HS_CONN_HANDLE_NONE; }

bool ble_map_notify(const uint8_t *data, size_t len) {
    uint16_t c = s_conn;
    if (c == BLE_HS_CONN_HANDLE_NONE) return false;
    struct os_mbuf *om = ble_hs_mbuf_from_flat(data, len);
    if (!om) return false;
    return ble_gatts_notify_custom(c, s_tx_handle, om) == 0;
}
