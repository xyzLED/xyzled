// Supported addressable LED chips and network outputs (the addressable set WLED supports).
#pragma once
#include <stdint.h>
#include <stdbool.h>

typedef enum {
    LK_ONEWIRE,  // one data pin, self-clocked (WS2812 and friends), sent with RMT
    LK_CLOCKED,  // data + clock pin (APA102, WS2801, ...), bit-banged
    LK_NET,      // sent over Wi-Fi to another controller
} led_kind_t;

typedef enum { HDR_NONE, HDR_TM1814, HDR_TM1914, HDR_SM16825 } led_header_t;
typedef enum { CLK_WS2801, CLK_APA102, CLK_LPD8806, CLK_LPD6803, CLK_P9813 } led_clocked_t;
typedef enum { NET_DDP, NET_E131, NET_ARTNET } led_net_t;

typedef struct {
    const char *id;     // stable id used in the config JSON
    const char *label;  // shown in the web UI
    uint8_t kind;       // led_kind_t
    uint8_t sub;        // led_header_t / led_clocked_t / led_net_t
    const char *order;  // default channel order on the wire (see below)
    uint8_t bits;       // 8 or 16 bits per channel
    bool var_channels;  // the channel order may have a different length than the default
    bool invert;        // 1-wire: the line idles high
    uint16_t t0h, t0l, t1h, t1l;  // 1-wire bit timing, ns
    uint16_t reset_us;            // 1-wire latch time
} led_type_t;

// Channel letters in an order string:
//   R G B  color          W  white (warm white on CCT strips)
//   C      cold white     A  amber            X  unused (always 0)

extern const led_type_t LED_TYPES[];
extern const int LED_TYPE_COUNT;

int ledtype_find(const char *id);   // index, or -1
int ledtype_pins(int type);         // number of GPIOs the output needs
#define LEDTYPE_CUSTOM_ID "custom"
