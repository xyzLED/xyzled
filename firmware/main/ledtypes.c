#include "ledtypes.h"
#include <string.h>

// Timings follow NeoPixelBus (which WLED uses) where it defines them; the rest use the
// common 800 kbit/s timing from the datasheets.
#define T800 400, 850, 800, 450
#define T_WS2811 300, 950, 900, 350
#define T400 800, 1700, 1600, 900
#define T_WS2805 300, 790, 790, 300
#define T_TM1814 360, 890, 720, 530

const led_type_t LED_TYPES[] = {
    // ---- one data pin
    {"ws2812", "WS2812B, WS2813, WS2815, SK6812 (RGB)", LK_ONEWIRE, HDR_NONE, "GRB", 8, false, false, T800, 300},
    {"ws2811", "WS2811 (800 kHz)", LK_ONEWIRE, HDR_NONE, "RGB", 8, false, false, T_WS2811, 300},
    {"ws2811_400", "WS2811 (400 kHz)", LK_ONEWIRE, HDR_NONE, "RGB", 8, false, false, T400, 80},
    {"sk6812w", "SK6812 (RGBW)", LK_ONEWIRE, HDR_NONE, "GRBW", 8, false, false, T800, 80},
    {"ws2814", "WS2814 (RGBW)", LK_ONEWIRE, HDR_NONE, "RGBW", 8, false, false, T_WS2805, 300},
    {"ws2805", "WS2805 (RGB + warm and cold white)", LK_ONEWIRE, HDR_NONE, "RGBWC", 8, false, false, T_WS2805, 300},
    {"tm1814", "TM1814 (RGBW)", LK_ONEWIRE, HDR_TM1814, "WRGB", 8, false, true, T_TM1814, 200},
    {"tm1829", "TM1829", LK_ONEWIRE, HDR_NONE, "RGB", 8, false, true, 300, 900, 800, 400, 200},
    {"tm1914", "TM1914", LK_ONEWIRE, HDR_TM1914, "RGB", 8, false, true, T_TM1814, 200},
    {"apa106", "APA106, PL9823", LK_ONEWIRE, HDR_NONE, "RGB", 8, false, false, 350, 1350, 1350, 350, 50},
    {"gs8208", "GS8208", LK_ONEWIRE, HDR_NONE, "GRB", 8, false, false, T800, 300},
    {"ucs8903", "UCS8903 (16-bit RGB)", LK_ONEWIRE, HDR_NONE, "RGB", 16, false, false, T800, 300},
    {"ucs8904", "UCS8904 (16-bit RGBW)", LK_ONEWIRE, HDR_NONE, "RGBW", 16, false, false, T800, 300},
    {"sm16825", "SM16825 (16-bit RGB + warm and cold white)", LK_ONEWIRE, HDR_SM16825, "RGBWC", 16, false, false, T800, 300},
    {"fw1906", "FW1906 (RGB + cold and warm white)", LK_ONEWIRE, HDR_NONE, "GRBCWX", 8, false, false, T800, 300},
    {"ws2811_white", "White strip, WS2811 driving 3 LEDs per chip", LK_ONEWIRE, HDR_NONE, "W", 8, false, false, T_WS2811, 300},
    {"ws2811_cct", "CCT strip (warm and cold white), WS2811", LK_ONEWIRE, HDR_NONE, "WC", 8, false, false, T_WS2811, 300},
    {"ws2811_wwa", "Warm, cold white and amber strip, WS2811", LK_ONEWIRE, HDR_NONE, "WCA", 8, false, false, T_WS2811, 300},
    {LEDTYPE_CUSTOM_ID, "Other one-wire chip (custom timing)", LK_ONEWIRE, HDR_NONE, "GRB", 8, true, false, T800, 300},
    // ---- data and clock pins
    {"apa102", "APA102, SK9822, HD107 (DotStar)", LK_CLOCKED, CLK_APA102, "BGR", 8, false, false, 0, 0, 0, 0, 0},
    {"ws2801", "WS2801", LK_CLOCKED, CLK_WS2801, "RGB", 8, false, false, 0, 0, 0, 0, 0},
    {"lpd8806", "LPD8806", LK_CLOCKED, CLK_LPD8806, "GRB", 8, false, false, 0, 0, 0, 0, 0},
    {"lpd6803", "LPD6803", LK_CLOCKED, CLK_LPD6803, "RGB", 8, false, false, 0, 0, 0, 0, 0},
    {"p9813", "P9813", LK_CLOCKED, CLK_P9813, "BGR", 8, false, false, 0, 0, 0, 0, 0},
    // ---- network
    {"ddp", "DDP over Wi-Fi", LK_NET, NET_DDP, "RGB", 8, true, false, 0, 0, 0, 0, 0},
    {"e131", "E1.31 (sACN) over Wi-Fi", LK_NET, NET_E131, "RGB", 8, true, false, 0, 0, 0, 0, 0},
    {"artnet", "Art-Net over Wi-Fi", LK_NET, NET_ARTNET, "RGB", 8, true, false, 0, 0, 0, 0, 0},
};
const int LED_TYPE_COUNT = sizeof(LED_TYPES) / sizeof(LED_TYPES[0]);

int ledtype_find(const char *id) {
    for (int i = 0; i < LED_TYPE_COUNT; i++)
        if (!strcmp(LED_TYPES[i].id, id)) return i;
    return -1;
}

int ledtype_pins(int type) {
    switch (LED_TYPES[type].kind) {
        case LK_ONEWIRE: return 1;
        case LK_CLOCKED: return 2;
        default: return 0;
    }
}
