// NimBLE GATT server used only while mapping. Started/stopped at runtime.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

typedef void (*ble_map_write_cb)(const uint8_t *data, size_t len);  // runs in the NimBLE host task
typedef void (*ble_map_conn_cb)(bool connected);

esp_err_t ble_map_start(const char *name, ble_map_write_cb on_write, ble_map_conn_cb on_conn);
void ble_map_stop(void);  // must not be called from the NimBLE host task
bool ble_map_running(void);
bool ble_map_connected(void);
bool ble_map_notify(const uint8_t *data, size_t len);
