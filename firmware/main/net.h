// Wi-Fi: joins the configured network; opens an access point (with captive-portal DNS)
// when no network is configured or it cannot be reached, like WLED. mDNS: <hostname>.local
#pragma once
#include <stdbool.h>
#include "cJSON.h"

void net_init(void);
void net_reconnect(void);  // after the Wi-Fi config changed
cJSON *net_status_json(void);
cJSON *net_scan_json(void);  // blocking scan (~2 s)
bool net_ap_active(void);
