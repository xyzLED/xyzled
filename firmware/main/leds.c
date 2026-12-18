// LED outputs. All outputs share one logical RGB buffer (g_leds.px); leds_show() scales it
// (brightness, segment limiters, gamma, power limiter), converts each output's part to its
// chip's wire format and sends it:
//   one-wire chips  RMT. The chip has only a few TX channels, so when there are more outputs
//                   than channels, a channel is switched between pins and sends them in turn.
//   clocked chips   bit-banged on two GPIOs (any pins, no peripheral needed)
//   network         DDP, E1.31 or Art-Net over UDP
#include "leds.h"
#include <string.h>
#include <stdlib.h>
#include <math.h>
#include "esp_log.h"
#include "esp_cpu.h"
#include "esp_mac.h"
#include "esp_rom_sys.h"
#include "driver/rmt_tx.h"
#include "driver/gpio.h"
#include "hal/gpio_ll.h"
#include "soc/gpio_struct.h"
#include "soc/soc_caps.h"
#include "lwip/sockets.h"
#include "config.h"
#include "ledtypes.h"

static const char *TAG = "leds";

#if CONFIG_IDF_TARGET_ESP32
#define RMT_TX_CHANNELS 8
#elif CONFIG_IDF_TARGET_ESP32S2 || CONFIG_IDF_TARGET_ESP32S3
#define RMT_TX_CHANNELS 4
#else
#define RMT_TX_CHANNELS 2  // ESP32-C3, ESP32-C6
#endif
#define RMT_HZ 20000000  // 50 ns ticks

// ------------------------------------------------------------------ one-wire RMT encoder
// bytes encoder for the bits, then one symbol holding the line idle for the latch time
typedef struct {
    rmt_encoder_t base;
    rmt_encoder_handle_t bytes, copy;
    int state;
    rmt_symbol_word_t reset;
} ow_encoder_t;

static size_t ow_encode(rmt_encoder_t *enc, rmt_channel_handle_t ch, const void *data, size_t size, rmt_encode_state_t *ret) {
    ow_encoder_t *e = __containerof(enc, ow_encoder_t, base);
    rmt_encode_state_t st = RMT_ENCODING_RESET, out = RMT_ENCODING_RESET;
    size_t n = 0;
    if (e->state == 0) {
        n += e->bytes->encode(e->bytes, ch, data, size, &st);
        if (st & RMT_ENCODING_COMPLETE) e->state = 1;
        if (st & RMT_ENCODING_MEM_FULL) {
            *ret = RMT_ENCODING_MEM_FULL;
            return n;
        }
    }
    if (e->state == 1) {
        n += e->copy->encode(e->copy, ch, &e->reset, sizeof(e->reset), &st);
        if (st & RMT_ENCODING_COMPLETE) {
            e->state = RMT_ENCODING_RESET;
            out |= RMT_ENCODING_COMPLETE;
        }
        if (st & RMT_ENCODING_MEM_FULL) out |= RMT_ENCODING_MEM_FULL;
    }
    *ret = out;
    return n;
}
static esp_err_t ow_reset(rmt_encoder_t *enc) {
    ow_encoder_t *e = __containerof(enc, ow_encoder_t, base);
    rmt_encoder_reset(e->bytes);
    rmt_encoder_reset(e->copy);
    e->state = RMT_ENCODING_RESET;
    return ESP_OK;
}
static esp_err_t ow_del(rmt_encoder_t *enc) {
    ow_encoder_t *e = __containerof(enc, ow_encoder_t, base);
    rmt_del_encoder(e->bytes);
    rmt_del_encoder(e->copy);
    free(e);
    return ESP_OK;
}
static inline uint16_t ticks(uint32_t ns) { return (uint16_t)((ns * (uint64_t)RMT_HZ + 500000000ull) / 1000000000ull); }

static rmt_encoder_handle_t ow_new(uint32_t t0h, uint32_t t0l, uint32_t t1h, uint32_t t1l, uint32_t reset_us) {
    ow_encoder_t *e = calloc(1, sizeof(*e));
    if (!e) return NULL;
    e->base.encode = ow_encode;
    e->base.reset = ow_reset;
    e->base.del = ow_del;
    rmt_bytes_encoder_config_t bc = {
        .bit0 = {.level0 = 1, .duration0 = ticks(t0h), .level1 = 0, .duration1 = ticks(t0l)},
        .bit1 = {.level0 = 1, .duration0 = ticks(t1h), .level1 = 0, .duration1 = ticks(t1l)},
        .flags.msb_first = 1,
    };
    rmt_copy_encoder_config_t cc = {};
    if (rmt_new_bytes_encoder(&bc, &e->bytes) != ESP_OK || rmt_new_copy_encoder(&cc, &e->copy) != ESP_OK) {
        if (e->bytes) rmt_del_encoder(e->bytes);
        free(e);
        return NULL;
    }
    uint32_t half = ticks(reset_us * 1000) / 2;
    if (half > 32767) half = 32767;
    e->reset = (rmt_symbol_word_t){.level0 = 0, .duration0 = half, .level1 = 0, .duration1 = half};
    return &e->base;
}

// ------------------------------------------------------------------ state
typedef struct {
    output_cfg_t c;
    const led_type_t *t;
    uint16_t first;      // index of this output's first LED in g_leds
    uint8_t *wire;       // encoded frame (one-wire / clocked / network channel data)
    size_t wire_len;
    uint8_t nch;         // channels per LED
    // one-wire
    rmt_encoder_handle_t enc;
    int8_t rmt;          // RMT channel slot
    bool ok;
} out_t;

ledbuf_t g_leds;
static out_t s_o[MAX_OUTPUTS];
static int s_n;
static rmt_channel_handle_t s_rmt[RMT_TX_CHANNELS];
static int8_t s_rmt_pin[RMT_TX_CHANNELS];  // GPIO the channel is currently routed to
static bool s_rmt_inv[RMT_TX_CHANNELS];
static int s_n_rmt;
static int s_sock = -1;
static uint8_t s_seq;
static uint8_t *s_limit;  // per-LED brightness limiter (0..255)
static uint8_t *s_out;    // scaled RGB, count*3
static uint8_t s_gamma[256];
static uint32_t s_ma;
static bool s_abl;
static char s_err[96];

const char *leds_last_error(void) { return s_err; }
uint32_t leds_estimated_ma(void) { return s_ma; }
bool leds_abl_active(void) { return s_abl; }

static void set_err(const char *fmt, int i, const char *what) {
    if (s_err[0]) return;  // keep the first problem
    snprintf(s_err, sizeof(s_err), fmt, i + 1, what);
    ESP_LOGE(TAG, "%s", s_err);
}

static void park(int pin, bool high) {
    gpio_set_level(pin, high);
    gpio_set_direction(pin, GPIO_MODE_OUTPUT);
}

static void release(void) {
    for (int i = 0; i < s_n_rmt; i++) {
        rmt_disable(s_rmt[i]);
        rmt_del_channel(s_rmt[i]);
        s_rmt[i] = NULL;
    }
    s_n_rmt = 0;
    for (int i = 0; i < s_n; i++) {
        out_t *o = &s_o[i];
        if (o->enc) rmt_del_encoder(o->enc);
        int np = ledtype_pins(o->c.type);
        for (int k = 0; k < np; k++)
            if (o->c.pins[k] >= 0) gpio_reset_pin(o->c.pins[k]);
        free(o->wire);
        memset(o, 0, sizeof(*o));
    }
    s_n = 0;
}

static size_t wire_size(const out_t *o) {
    size_t leds = o->c.skip + o->c.count;
    size_t bpl = o->nch * (o->t->bits / 8);
    switch (o->t->kind) {
        case LK_ONEWIRE: {
            size_t n = leds * bpl;
            if (n % 3) n += 3 - n % 3;  // whole chips for packed white/CCT strips
            return 8 + n + 4;           // header + data + trailer
        }
        case LK_CLOCKED: return 16 + leds * 4 + leds / 8 + 8;
        case LK_NET: return o->c.count * o->nch;
        default: return 0;
    }
}

bool leds_apply_config(char *err, size_t errlen) {
    release();
    lock();
    config_t c = g_cfg;
    unlock();
    s_err[0] = 0;
    uint16_t total = config_total_leds(&c);
    free(g_leds.px);
    free(s_out);
    free(s_limit);
    g_leds.px = calloc(total ? total * 3 : 3, 1);
    s_out = calloc(total ? total * 3 : 3, 1);
    s_limit = malloc(total ? total : 1);
    memset(s_limit, 255, total ? total : 1);
    for (int i = 0; i < c.n_segments; i++)
        for (int k = c.segments[i].start; k < c.segments[i].stop && k < total; k++) s_limit[k] = c.segments[i].max_bri;
    for (int i = 0; i < 256; i++) s_gamma[i] = (uint8_t)(powf(i / 255.0f, 2.6f) * 255.0f + 0.5f);

    int n_ow = 0;
    for (int i = 0; i < c.n_outputs; i++)
        if (LED_TYPES[c.outputs[i].type].kind == LK_ONEWIRE && c.outputs[i].count) n_ow++;
    s_n_rmt = n_ow < RMT_TX_CHANNELS ? n_ow : RMT_TX_CHANNELS;
    // Spread RMT memory over the channels: more symbols per channel = fewer refill interrupts,
    // which keeps the output robust against Wi-Fi/BLE interrupt latency.
    int blocks = s_n_rmt ? RMT_TX_CHANNELS / s_n_rmt : 1;
    if (blocks > 4) blocks = 4;

    int ow_k = 0;
    uint16_t first = 0;
    for (int i = 0; i < c.n_outputs; i++) {
        out_t *o = &s_o[i];
        o->c = c.outputs[i];
        o->t = &LED_TYPES[o->c.type];
        o->first = first;
        first += o->c.count;
        o->nch = strlen(o->c.order);
        o->rmt = -1;
        s_n = i + 1;
        if (!o->c.count) continue;
        o->wire_len = wire_size(o);
        if (o->wire_len && !(o->wire = calloc(o->wire_len, 1))) {
            set_err("output %d: %s", i, "out of memory");
            continue;
        }
        const output_cfg_t *oc = &o->c;
        switch (o->t->kind) {
            case LK_ONEWIRE: {
                bool custom = !strcmp(o->t->id, LEDTYPE_CUSTOM_ID);
                uint32_t t0h = custom ? oc->t0h : o->t->t0h, t1h = custom ? oc->t1h : o->t->t1h;
                uint32_t t0l = custom ? oc->period - oc->t0h : o->t->t0l, t1l = custom ? oc->period - oc->t1h : o->t->t1l;
                o->enc = ow_new(t0h, t0l, t1h, t1l, custom ? oc->reset_us : o->t->reset_us);
                bool inv = o->t->invert ^ oc->invert;
                o->rmt = ow_k++ % RMT_TX_CHANNELS;
                if (o->rmt == ow_k - 1) {  // first output on this channel creates it
                    rmt_tx_channel_config_t tc = {
                        .gpio_num = oc->pins[0],
                        .clk_src = RMT_CLK_SRC_DEFAULT,
                        .resolution_hz = RMT_HZ,
                        .mem_block_symbols = blocks * SOC_RMT_MEM_WORDS_PER_CHANNEL,
                        .trans_queue_depth = 2,
                        .flags.invert_out = inv,
                    };
                    esp_err_t e = rmt_new_tx_channel(&tc, &s_rmt[o->rmt]);
                    if (e != ESP_OK) {
                        tc.mem_block_symbols = SOC_RMT_MEM_WORDS_PER_CHANNEL;
                        e = rmt_new_tx_channel(&tc, &s_rmt[o->rmt]);
                    }
                    if (e == ESP_OK) e = rmt_enable(s_rmt[o->rmt]);
                    if (e != ESP_OK) {
                        set_err("output %d: %s", i, esp_err_to_name(e));
                        s_rmt[o->rmt] = NULL;
                        break;
                    }
                    s_rmt_pin[o->rmt] = oc->pins[0];
                    s_rmt_inv[o->rmt] = inv;
                } else {
                    park(oc->pins[0], inv);  // shares a channel: hold the line idle until its turn
                }
                o->ok = o->enc && s_rmt[o->rmt];
                if (!o->enc) set_err("output %d: %s", i, "out of memory");
                break;
            }
            case LK_CLOCKED:
                park(oc->pins[0], false);
                park(oc->pins[1], false);
                o->ok = true;
                break;
            case LK_NET:
                if (s_sock < 0) s_sock = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
                if (s_sock >= 0) {
                    int fl = fcntl(s_sock, F_GETFL, 0);
                    fcntl(s_sock, F_SETFL, fl | O_NONBLOCK);
                }
                o->ok = s_sock >= 0;
                break;
        }
    }
    g_leds.count = total;
    ESP_LOGI(TAG, "%d outputs, %d LEDs, %d RMT channel(s)", s_n, total, s_n_rmt);
    if (err) strlcpy(err, s_err, errlen);
    return s_err[0] == 0;
}

// ------------------------------------------------------------------ color conversion
// Channel values of one LED in the output's order, from scaled RGB.
static void channels(const out_t *o, const uint8_t *rgb, uint8_t *ch) {
    int r = rgb[0], g = rgb[1], b = rgb[2], w = 0;
    const char *ord = o->c.order;
    bool has_rgb = strchr(ord, 'R') != NULL;
    bool has_w = strchr(ord, 'W') || strchr(ord, 'C');
    if (!has_rgb) {
        // white-only output: show the brightness of the color
        w = r > g ? (r > b ? r : b) : (g > b ? g : b);
    } else if (has_w) {
        int mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        switch (o->c.white) {
            case WHITE_BRIGHTER: w = mn; break;
            case WHITE_ACCURATE: w = mn, r -= mn, g -= mn, b -= mn; break;
            case WHITE_MAX: w = r > g ? (r > b ? r : b) : (g > b ? g : b); break;
            default: break;
        }
    }
    // warm/cold split: both full in the middle, one fading out towards either end
    int cct = o->c.cct;
    bool both = strchr(ord, 'W') && strchr(ord, 'C');
    int ww = both ? w * (cct < 128 ? 255 : 2 * (255 - cct)) / 255 : w;
    int cw = both ? w * (cct >= 128 ? 255 : 2 * cct) / 255 : w;
    int amber = rgb[0] < rgb[1] ? rgb[0] : rgb[1];
    for (int i = 0; i < o->nch; i++) {
        int v = 0;
        switch (ord[i]) {
            case 'R': v = r; break;
            case 'G': v = g; break;
            case 'B': v = b; break;
            case 'W': v = ww; break;
            case 'C': v = cw; break;
            case 'A': v = has_rgb ? 0 : amber; break;
            default: v = 0;
        }
        ch[i] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
}

// scaled RGB of LED k (0 = first LED of the output, honoring reverse)
static inline const uint8_t *led_rgb(const out_t *o, int k) {
    int idx = o->c.reverse ? o->c.count - 1 - k : k;
    return &s_out[(o->first + idx) * 3];
}

// ------------------------------------------------------------------ one-wire
static size_t encode_onewire(out_t *o) {
    uint8_t *p = o->wire;
    size_t n = 0;
    if (o->t->sub == HDR_TM1814) {  // constant current, max (38 mA): 4 bytes, then their complement
        for (int i = 0; i < 4; i++) p[n++] = 63;
        for (int i = 0; i < 4; i++) p[n++] = (uint8_t)~63;
    } else if (o->t->sub == HDR_TM1914) {  // mode: DIN input only
        const uint8_t h[6] = {0xFF, 0xFF, 0xF5, 0x00, 0x00, 0x0A};
        memcpy(p, h, 6), n = 6;
    }
    size_t data0 = n;
    bool b16 = o->t->bits == 16, tm1829 = !strcmp(o->t->id, "tm1829");
    size_t bpl = o->nch * (b16 ? 2 : 1);
    memset(p + n, 0, o->c.skip * bpl), n += o->c.skip * bpl;
    uint8_t ch[8];
    for (int k = 0; k < o->c.count; k++) {
        channels(o, led_rgb(o, k), ch);
        for (int i = 0; i < o->nch; i++) {
            uint8_t v = ch[i];
            if (tm1829 && v == 255) v = 254;  // 0xFF is a command byte on the TM1829
            if (b16) p[n++] = v, p[n++] = v;  // v * 257, big-endian
            else p[n++] = v;
        }
    }
    while ((n - data0) % 3) p[n++] = 0;
    if (o->t->sub == HDR_SM16825) {  // current gain for R, G, B, W, C (mid-range: 16 of 31)
        const uint8_t g = 16;
        p[n++] = (g << 3) | (g >> 2);
        p[n++] = (uint8_t)((g << 6) | (g << 1) | (g >> 4));
        p[n++] = (uint8_t)((g << 4) | (g >> 1));
        p[n++] = (uint8_t)((g << 7) | 0x1F);
    }
    return n;
}

static void route(int slot, int pin, bool inv) {
    if (s_rmt_pin[slot] == pin && s_rmt_inv[slot] == inv) return;
    int old = s_rmt_pin[slot];
    bool old_inv = s_rmt_inv[slot];
    rmt_disable(s_rmt[slot]);
    if (rmt_tx_switch_gpio(s_rmt[slot], pin, inv) == ESP_OK) {
        s_rmt_pin[slot] = pin;
        s_rmt_inv[slot] = inv;
    }
    rmt_enable(s_rmt[slot]);
    if (old >= 0 && old != pin) park(old, old_inv);
}

static void send_onewire(void) {
    // round r sends the r-th output of every channel, all channels in parallel
    for (int r = 0;; r++) {
        bool any = false;
        int busy[RMT_TX_CHANNELS], nb = 0;
        for (int slot = 0; slot < s_n_rmt; slot++) {
            int seen = 0;
            for (int i = 0; i < s_n; i++) {
                out_t *o = &s_o[i];
                if (o->rmt != slot || !o->ok) continue;
                if (seen++ != r) continue;
                any = true;
                size_t len = encode_onewire(o);
                route(slot, o->c.pins[0], o->t->invert ^ o->c.invert);
                rmt_transmit_config_t tc = {.loop_count = 0};
                if (rmt_transmit(s_rmt[slot], o->enc, o->wire, len, &tc) == ESP_OK) busy[nb++] = slot;
                break;
            }
        }
        for (int k = 0; k < nb; k++) rmt_tx_wait_all_done(s_rmt[busy[k]], 200);
        if (!any) break;
    }
}

// ------------------------------------------------------------------ clocked (bit-banged)
static uint32_t s_half;  // CPU cycles per half clock period

static inline void wait_cycles(uint32_t c) {
    if (!c) return;
    uint32_t t = esp_cpu_get_cycle_count();
    while (esp_cpu_get_cycle_count() - t < c) {
    }
}

static void clk_bytes(int dp, int cp, const uint8_t *d, size_t n) {
    for (size_t i = 0; i < n; i++) {
        uint8_t v = d[i];
        for (int b = 7; b >= 0; b--) {
            gpio_ll_set_level(&GPIO, dp, (v >> b) & 1);
            wait_cycles(s_half);
            gpio_ll_set_level(&GPIO, cp, 1);
            wait_cycles(s_half);
            gpio_ll_set_level(&GPIO, cp, 0);
        }
    }
}

static void send_clocked(out_t *o) {
    uint8_t *p = o->wire;
    size_t n = 0;
    int leds = o->c.skip + o->c.count;
    uint8_t ch[8] = {0};
    switch (o->t->sub) {
        case CLK_APA102:
        case CLK_P9813:
        case CLK_LPD6803:
            memset(p, 0, 4), n = 4;
            break;
        case CLK_LPD8806:
            memset(p, 0, (leds + 31) / 32), n = (leds + 31) / 32;
            break;
    }
    for (int k = 0; k < leds; k++) {
        if (k >= o->c.skip) channels(o, led_rgb(o, k - o->c.skip), ch);
        else memset(ch, 0, sizeof(ch));
        switch (o->t->sub) {
            case CLK_WS2801: p[n++] = ch[0], p[n++] = ch[1], p[n++] = ch[2]; break;
            case CLK_APA102: p[n++] = 0xFF, p[n++] = ch[0], p[n++] = ch[1], p[n++] = ch[2]; break;
            case CLK_LPD8806: for (int i = 0; i < 3; i++) p[n++] = 0x80 | (ch[i] >> 1); break;
            case CLK_LPD6803: {
                uint16_t v = 0x8000 | (ch[0] & 0xF8) << 7 | (ch[1] & 0xF8) << 2 | (ch[2] & 0xF8) >> 3;
                p[n++] = v >> 8, p[n++] = v & 0xFF;
                break;
            }
            case CLK_P9813:
                p[n++] = 0xC0 | ((~ch[0] & 0xC0) >> 2) | ((~ch[1] & 0xC0) >> 4) | ((~ch[2] & 0xC0) >> 6);
                p[n++] = ch[0], p[n++] = ch[1], p[n++] = ch[2];
                break;
        }
    }
    switch (o->t->sub) {
        case CLK_APA102: {  // reset frame for SK9822, then enough clocks to push the data through
            size_t e = 4 + (leds + 15) / 16;
            memset(p + n, 0, e), n += e;
            break;
        }
        case CLK_LPD8806: memset(p + n, 0xFF, (leds + 31) / 32), n += (leds + 31) / 32; break;
        case CLK_LPD6803: memset(p + n, 0, (leds + 7) / 8), n += (leds + 7) / 8; break;
        case CLK_P9813: memset(p + n, 0, 4), n += 4; break;
    }
    uint32_t hz = o->c.freq ? o->c.freq : 2000000;
    s_half = esp_rom_get_cpu_ticks_per_us() * 1000000u / (2 * hz);
    s_half = s_half > 12 ? s_half - 12 : 0;  // the loop itself takes a few cycles
    clk_bytes(o->c.pins[0], o->c.pins[1], p, n);
    gpio_ll_set_level(&GPIO, o->c.pins[0], 0);
}

// ------------------------------------------------------------------ network
static void udp_send(const out_t *o, uint16_t def_port, const uint8_t *buf, size_t len) {
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(o->c.port ? o->c.port : def_port)};
    memcpy(&a.sin_addr.s_addr, o->c.ip, 4);
    sendto(s_sock, buf, len, 0, (struct sockaddr *)&a, sizeof(a));
}

static void send_net(out_t *o) {
    // channel data for all LEDs
    for (int k = 0; k < o->c.count; k++) channels(o, led_rgb(o, k), &o->wire[k * o->nch]);
    static uint8_t pkt[640];
    size_t total = o->wire_len;
    s_seq++;
    if (o->t->sub == NET_DDP) {
        // DDP: 10-byte header, up to 1440 data bytes per packet, push flag on the last one
        for (size_t off = 0; off < total;) {
            size_t len = total - off > 480 ? 480 : total - off;
            len -= len % o->nch;
            if (!len) break;
            bool last = off + len >= total;
            pkt[0] = 0x40 | (last ? 0x01 : 0);
            pkt[1] = s_seq & 0x0F;
            pkt[2] = o->nch == 4 ? 0x1B : 0x0B;  // RGBW or RGB, 8 bit
            pkt[3] = 1;
            pkt[4] = off >> 24, pkt[5] = off >> 16, pkt[6] = off >> 8, pkt[7] = off;
            pkt[8] = len >> 8, pkt[9] = len;
            memcpy(pkt + 10, o->wire + off, len);
            udp_send(o, 4048, pkt, 10 + len);
            off += len;
        }
        return;
    }
    size_t per_uni = 512 / o->nch * o->nch;  // whole LEDs per universe
    uint16_t uni = o->c.universe;
    for (size_t off = 0; off < total; off += per_uni, uni++) {
        size_t len = total - off > per_uni ? per_uni : total - off;
        if (o->t->sub == NET_ARTNET) {
            size_t dl = len + (len & 1);  // even length
            memcpy(pkt, "Art-Net\0", 8);
            pkt[8] = 0x00, pkt[9] = 0x50;  // OpDmx
            pkt[10] = 0, pkt[11] = 14;     // protocol version
            pkt[12] = s_seq ? s_seq : 1, pkt[13] = 0;
            pkt[14] = uni & 0xFF, pkt[15] = (uni >> 8) & 0x7F;
            pkt[16] = dl >> 8, pkt[17] = dl & 0xFF;
            memcpy(pkt + 18, o->wire + off, len);
            if (dl != len) pkt[18 + len] = 0;
            udp_send(o, 6454, pkt, 18 + dl);
        } else {
            // E1.31: root, framing and DMP layers (ANSI E1.31-2018)
            static uint8_t cid[16];
            if (!cid[0]) {
                uint8_t mac[6];
                esp_read_mac(mac, ESP_MAC_WIFI_STA);
                memcpy(cid, "xyzled-", 7);
                memcpy(cid + 7, mac, 6);
            }
            size_t props = 1 + len;
            size_t dmp = 10 + props, frame = 77 + dmp, root = 22 + frame;
            memset(pkt, 0, 126);
            pkt[1] = 0x10;  // preamble size
            memcpy(pkt + 4, "ASC-E1.17\0\0\0", 12);
            pkt[16] = 0x70 | ((root >> 8) & 0x0F), pkt[17] = root & 0xFF;
            pkt[21] = 0x04;  // VECTOR_ROOT_E131_DATA
            memcpy(pkt + 22, cid, 16);
            pkt[38] = 0x70 | ((frame >> 8) & 0x0F), pkt[39] = frame & 0xFF;
            pkt[43] = 0x02;  // VECTOR_E131_DATA_PACKET
            lock();
            strlcpy((char *)pkt + 44, g_cfg.hostname, 64);
            unlock();
            pkt[108] = 100;  // priority
            pkt[111] = s_seq;
            pkt[113] = uni >> 8, pkt[114] = uni & 0xFF;
            pkt[115] = 0x70 | ((dmp >> 8) & 0x0F), pkt[116] = dmp & 0xFF;
            pkt[117] = 0x02;  // VECTOR_DMP_SET_PROPERTY
            pkt[118] = 0xA1;  // address and data type
            pkt[122] = 0x01;  // address increment
            pkt[123] = props >> 8, pkt[124] = props & 0xFF;
            pkt[125] = 0;  // DMX start code
            memcpy(pkt + 126, o->wire + off, len);
            udp_send(o, 5568, pkt, 126 + len);
        }
    }
}

// ------------------------------------------------------------------ frame
void leds_show(uint8_t bri, bool gamma) {
    lock();
    uint16_t abl_max = g_cfg.abl_max_ma;
    uint8_t led_ma = g_cfg.led_ma;
    unlock();
    const uint16_t n = g_leds.count;
    // pass 1: gamma, brightness and segment limiter; sum channel values for the power estimate
    uint32_t sum = 0;
    for (uint32_t i = 0; i < n; i++) {
        uint32_t scale = (uint32_t)bri * s_limit[i];  // 0..65025
        for (int k = 0; k < 3; k++) {
            uint8_t v = g_leds.px[i * 3 + k];
            if (gamma) v = s_gamma[v];
            uint8_t o = (uint8_t)((v * scale + 32512) / 65025);
            s_out[i * 3 + k] = o;
            sum += o;
        }
    }
    // pass 2: automatic brightness limiter (like WLED's ABL). ~1 mA idle per LED,
    // led_ma at full white, linear in the channel sum.
    uint32_t idle = n;
    uint32_t ma = idle + (uint32_t)((uint64_t)sum * led_ma / 765);
    s_abl = false;
    if (abl_max && ma > abl_max && ma > idle) {
        uint32_t budget = abl_max > idle ? abl_max - idle : 0;
        uint32_t factor = (uint32_t)((uint64_t)budget * 256 / (ma - idle));
        s_abl = true;
        ma = idle + (ma - idle) * factor / 256;
        for (uint32_t i = 0; i < (uint32_t)n * 3; i++) s_out[i] = s_out[i] * factor >> 8;
    }
    s_ma = ma;

    send_onewire();
    for (int i = 0; i < s_n; i++) {
        out_t *o = &s_o[i];
        if (!o->ok || !o->c.count) continue;
        switch (o->t->kind) {
            case LK_CLOCKED: send_clocked(o); break;
            case LK_NET: send_net(o); break;
            default: break;
        }
    }
}
