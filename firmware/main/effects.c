#include "effects.h"
#include <math.h>
#include <string.h>
#include "esp_random.h"

enum {
    FX_SOLID, FX_RAINBOW, FX_HUE_AXIS, FX_PLANE, FX_WHEEL, FX_BREATHE,
    FX_TWINKLE, FX_FIRE, FX_RIPPLES, FX_SPIRAL, FX_SNOW, FX_PLASMA, FX_LIGHTHOUSE, FX_CHASE,
    // 3D effects added Dec 2026 (appended so stored presets keep their ids)
    FX_FIREWORKS, FX_BALLS, FX_LAVA, FX_AURORA, FX_HELIX, FX_TIDE, FX_DISCO, FX_ORBITS, FX_METEORS,
    FX_SPHERES, FX_TUMBLE, FX_DIGIRAIN,
    FX_COUNT
};

static const effect_info_t INFO[FX_COUNT] = {
    [FX_SOLID] = {"Solid", NULL, NULL, 1, NULL, false},
    [FX_RAINBOW] = {"Rainbow (LED order)", "Speed", "Repeats", 0, NULL, false},
    [FX_HUE_AXIS] = {"Hue along axis", "Cycle speed", "Repeats", 0, "Gradient direction", true},
    [FX_PLANE] = {"Plane sweep", "Speed", "Thickness", 1, NULL, true},
    [FX_WHEEL] = {"Color wheel", "Rotation speed", "Repeats", 0, "Rotation axis", true},
    [FX_BREATHE] = {"Breathe", "Speed", NULL, 2, NULL, false},
    [FX_TWINKLE] = {"Twinkle", "Fade speed", "Density", 1, NULL, false},
    [FX_FIRE] = {"Fire", "Speed", "Flame height", 0, "Up direction", true},
    [FX_RIPPLES] = {"Ripples", "Speed", "Ring width", 1, NULL, true},
    [FX_SPIRAL] = {"Candy spiral", "Speed", "Stripes", 2, "Spiral axis", true},
    [FX_SNOW] = {"Snowfall", "Fall speed", "Amount", 2, "Up direction", true},
    [FX_PLASMA] = {"Plasma", "Flow speed", "Scale", 0, NULL, true},
    [FX_LIGHTHOUSE] = {"Lighthouse", "Rotation speed", "Beam width", 2, "Rotation axis", true},
    [FX_CHASE] = {"Chase (LED order)", "Speed", "Spacing", 2, NULL, false},
    [FX_FIREWORKS] = {"Fireworks", "Launch rate", "Burst size", 0, "Up direction", true},
    [FX_BALLS] = {"Bouncing balls", "Speed", "Ball size", 0, "Up direction", true},
    [FX_LAVA] = {"Lava lamp", "Speed", "Blob size", 2, "Up direction", true},
    [FX_AURORA] = {"Aurora", "Speed", "Detail", 0, "Up direction", true},
    [FX_HELIX] = {"Double helix", "Speed", "Turns", 2, "Helix axis", true},
    [FX_TIDE] = {"Rising tide", "Speed", "Wave height", 2, "Up direction", true},
    [FX_DISCO] = {"Disco ball", "Rotation speed", "Beams", 0, "Rotation axis", true},
    [FX_ORBITS] = {"Orbiting comets", "Speed", "Comets", 1, NULL, true},
    [FX_METEORS] = {"Meteor shower", "Speed", "Meteors", 1, NULL, true},
    [FX_SPHERES] = {"Rainbow spheres", "Speed", "Repeats", 0, NULL, true},
    [FX_TUMBLE] = {"Tumbling rainbow", "Tumble speed", "Repeats", 0, NULL, true},
    [FX_DIGIRAIN] = {"Digital rain", "Fall speed", "Density", 1, "Up direction", true},
};

int effects_count(void) { return FX_COUNT; }
const effect_info_t *effect_info(int fx) { return fx >= 0 && fx < FX_COUNT ? &INFO[fx] : NULL; }

// ------------------------------------------------------------------ helpers
static inline void hue_rgb(float h, uint8_t *o) {
    h -= floorf(h);
    float h6 = h * 6.0f;
    int i = (int)h6;
    float f = h6 - i;
    uint8_t q = (uint8_t)(255 * (1 - f)), t = (uint8_t)(255 * f);
    switch (i) {
        case 0: o[0] = 255, o[1] = t, o[2] = 0; break;
        case 1: o[0] = q, o[1] = 255, o[2] = 0; break;
        case 2: o[0] = 0, o[1] = 255, o[2] = t; break;
        case 3: o[0] = 0, o[1] = q, o[2] = 255; break;
        case 4: o[0] = t, o[1] = 0, o[2] = 255; break;
        default: o[0] = 255, o[1] = 0, o[2] = q; break;
    }
}

// atan2 approximation, max error ~0.005 rad; returns turns in [-0.5, 0.5)
static inline float atan2_turns(float y, float x) {
    float ax = fabsf(x), ay = fabsf(y);
    float mx = ax > ay ? ax : ay;
    if (mx < 1e-9f) return 0;
    float a = (ax < ay ? ax : ay) / mx;
    float s = a * a;
    float r = ((-0.0464964749f * s + 0.15931422f) * s - 0.327622764f) * s * a + a;
    if (ay > ax) r = 1.57079637f - r;
    if (x < 0) r = 3.14159274f - r;
    if (y < 0) r = -r;
    return r * 0.159154943f;
}

static inline void mix(const uint8_t *a, const uint8_t *b, float t, uint8_t *o) {
    for (int k = 0; k < 3; k++) o[k] = (uint8_t)(a[k] + (b[k] - a[k]) * t);
}

static float speed_hz(uint8_t speed, float max_hz) {
    float s = speed / 255.0f;
    return s * s * max_hz;  // fine control at the slow end
}

// Integrate phase so that changing speed does not make the effect jump.
static float advance(float *phase, uint32_t *last, uint32_t t_ms, float hz) {
    uint32_t dt = *last ? t_ms - *last : 0;
    if (dt > 500) dt = 0;  // after a pause (mapping, power off) continue smoothly
    *last = t_ms;
    *phase += hz * dt / 1000.0f;
    *phase -= floorf(*phase);
    return *phase;
}

static inline const float *pos_of(const ledmap_t *m, int i) {
    return (m && i < m->count && m->valid[i]) ? &m->pos[i * 3] : NULL;
}

static inline float frand(void) { return esp_random() / 4294967296.0f; }

// Position relative to the map center, scaled so the largest dimension is 1 (-0.5..0.5).
static inline bool npos(const ledmap_t *m, int i, float o[3]) {
    const float *q = pos_of(m, i);
    if (!q) return false;
    float k = m->extent > 0 ? 1.0f / m->extent : 1;
    for (int c = 0; c < 3; c++) o[c] = (q[c] - m->center[c]) * k;
    return true;
}

static inline float dot3f(const float *a, const float *b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

// Orthonormal basis (u, v) perpendicular to axis a.
static void basis(const float *a, float u[3], float v[3]) {
    float h[3] = {1, 0, 0};
    if (fabsf(a[0]) > 0.9f) h[0] = 0, h[1] = 1;
    u[0] = a[1] * h[2] - a[2] * h[1], u[1] = a[2] * h[0] - a[0] * h[2], u[2] = a[0] * h[1] - a[1] * h[0];
    float un = sqrtf(dot3f(u, u));
    for (int k = 0; k < 3; k++) u[k] /= un;
    v[0] = a[1] * u[2] - a[2] * u[1], v[1] = a[2] * u[0] - a[0] * u[2], v[2] = a[0] * u[1] - a[1] * u[0];
}

// Height along axis a, 0 at the lowest LED .. 1 at the highest.
static void axis_range(const ledmap_t *m, const float *a, float *lo, float *inv) {
    float l = 1e9f, h = -1e9f;
    for (int c = 0; c < 8; c++) {
        float v = 0;
        for (int k = 0; k < 3; k++) v += ((c >> k) & 1 ? m->max[k] : m->min[k]) * a[k];
        if (v < l) l = v;
        if (v > h) h = v;
    }
    *lo = l;
    *inv = h > l ? 1.0f / (h - l) : 0;
}

// Smooth 3D value noise in [0, 1].
static inline float lattice(int x, int y, int z) {
    uint32_t h = (uint32_t)x * 374761393u + (uint32_t)y * 668265263u + (uint32_t)z * 2147483647u;
    h = (h ^ (h >> 13)) * 1274126177u;
    return ((h ^ (h >> 16)) & 0xffff) / 65535.0f;
}
static float noise3(float x, float y, float z) {
    int xi = (int)floorf(x), yi = (int)floorf(y), zi = (int)floorf(z);
    float fx = x - xi, fy = y - yi, fz = z - zi;
    fx = fx * fx * (3 - 2 * fx), fy = fy * fy * (3 - 2 * fy), fz = fz * fz * (3 - 2 * fz);
    float r = 0;
    for (int c = 0; c < 8; c++) {
        float w = ((c & 1) ? fx : 1 - fx) * ((c & 2) ? fy : 1 - fy) * ((c & 4) ? fz : 1 - fz);
        r += w * lattice(xi + (c & 1), yi + ((c >> 1) & 1), zi + ((c >> 2) & 1));
    }
    return r;
}

// ------------------------------------------------------------------ effects
static void fx_rainbow(const state_t *s, uint32_t t, uint8_t *px, int n) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, speed_hz(s->speed, 2));
    float reps = 0.25f + s->intensity / 255.0f * 4.75f;
    for (int i = 0; i < n; i++) hue_rgb((float)i / (n ? n : 1) * reps - p, &px[i * 3]);
}

static void fx_hue_axis(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, speed_hz(s->speed, 2));
    float reps = 0.25f + s->intensity / 255.0f * 4.75f;
    if (!m) {
        fx_rainbow(s, t, px, n);
        return;
    }
    // project onto the axis, normalize over the extent of the map along that axis
    float lo = 1e9f, hi = -1e9f;
    for (int c = 0; c < 8; c++) {
        float v = 0;
        for (int k = 0; k < 3; k++) v += ((c >> k) & 1 ? m->max[k] : m->min[k]) * s->axis[k];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
    }
    float inv = hi > lo ? 1.0f / (hi - lo) : 0;
    for (int i = 0; i < n; i++) {
        const float *q = pos_of(m, i);
        float v = q ? (q[0] * s->axis[0] + q[1] * s->axis[1] + q[2] * s->axis[2] - lo) * inv : 0.5f;
        hue_rgb(v * reps - p, &px[i * 3]);
    }
}

static void fx_plane(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float ph;
    static uint32_t last;
    static float dir[3] = {0, 0, 1};
    static float hue;
    static bool init;
    float before = ph;
    float p = advance(&ph, &last, t, 0.05f + speed_hz(s->speed, 1.5f));
    if (!init || p < before) {  // new pass: random direction (uniform on the sphere) and color
        init = true;
        float z = (esp_random() / 4294967296.0f) * 2 - 1;
        float a = (esp_random() / 4294967296.0f) * 6.2831853f;
        float r = sqrtf(1 - z * z);
        dir[0] = r * cosf(a), dir[1] = r * sinf(a), dir[2] = z;
        hue = esp_random() / 4294967296.0f;
    }
    uint8_t col[3];
    if (s->c1[0] | s->c1[1] | s->c1[2]) {
        // c1 set: use it; c1 = black means "random color per pass"
        memcpy(col, s->c1, 3);
    } else {
        hue_rgb(hue, col);
    }
    float lo, hi;
    float width = 0.02f + s->intensity / 255.0f * 0.4f;  // fraction of the extent
    if (!m) {
        // 1D fallback: a band moving along the string, direction by sign of dir[2]
        lo = 0, hi = n;
        width *= n;
        float pos = lo - width + (hi - lo + 2 * width) * p;
        if (dir[2] < 0) pos = hi + lo - pos;
        for (int i = 0; i < n; i++) {
            float w = 1 - fabsf(i - pos) / width;
            mix(s->c2, col, w > 0 ? w : 0, &px[i * 3]);
        }
        return;
    }
    lo = 1e9f, hi = -1e9f;
    for (int c = 0; c < 8; c++) {
        float v = 0;
        for (int k = 0; k < 3; k++) v += ((c >> k) & 1 ? m->max[k] : m->min[k]) * dir[k];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
    }
    width *= m->extent;
    float pos = lo - width + (hi - lo + 2 * width) * p;
    for (int i = 0; i < n; i++) {
        const float *q = pos_of(m, i);
        float d = q ? q[0] * dir[0] + q[1] * dir[1] + q[2] * dir[2] : lo - 2 * width;
        float w = 1 - fabsf(d - pos) / width;
        mix(s->c2, col, w > 0 ? w : 0, &px[i * 3]);
    }
}

static void fx_wheel(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, speed_hz(s->speed, 2));
    int reps = 1 + s->intensity / 64;  // 1..4
    if (!m) {
        for (int i = 0; i < n; i++) hue_rgb((float)i / (n ? n : 1) * reps - p, &px[i * 3]);
        return;
    }
    // orthonormal basis (u, v) perpendicular to the axis
    const float *a = s->axis;
    float h[3] = {1, 0, 0};
    if (fabsf(a[0]) > 0.9f) h[0] = 0, h[1] = 1;
    float u[3] = {a[1] * h[2] - a[2] * h[1], a[2] * h[0] - a[0] * h[2], a[0] * h[1] - a[1] * h[0]};
    float un = sqrtf(u[0] * u[0] + u[1] * u[1] + u[2] * u[2]);
    for (int k = 0; k < 3; k++) u[k] /= un;
    float v[3] = {a[1] * u[2] - a[2] * u[1], a[2] * u[0] - a[0] * u[2], a[0] * u[1] - a[1] * u[0]};
    for (int i = 0; i < n; i++) {
        const float *q = pos_of(m, i);
        if (!q) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        float d[3] = {q[0] - m->center[0], q[1] - m->center[1], q[2] - m->center[2]};
        float x = d[0] * u[0] + d[1] * u[1] + d[2] * u[2];
        float y = d[0] * v[0] + d[1] * v[1] + d[2] * v[2];
        hue_rgb(atan2_turns(y, x) * reps + p, &px[i * 3]);
    }
}

static void fx_breathe(const state_t *s, uint32_t t, uint8_t *px, int n) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, 0.05f + speed_hz(s->speed, 1));
    float w = 0.5f - 0.5f * cosf(p * 6.2831853f);
    uint8_t c[3];
    mix(s->c2, s->c1, w, c);
    for (int i = 0; i < n; i++) memcpy(&px[i * 3], c, 3);
}

// Random LEDs flash up in c1 (black = random colors) and fade out.
static void fx_twinkle(const state_t *s, uint32_t t, uint8_t *px, int n) {
    static uint8_t level[MAX_LEDS], hue[MAX_LEDS];
    static uint32_t last;
    uint32_t dt = last && t - last < 200 ? t - last : 20;
    last = t;
    int fade = 1 + (int)(speed_hz(s->speed, 1) * dt * 1.5f);  // levels per frame
    float spawn = (0.002f + s->intensity / 255.0f * 0.05f) * dt / 20.0f;
    bool random_col = !(s->c1[0] | s->c1[1] | s->c1[2]);
    for (int i = 0; i < n && i < MAX_LEDS; i++) {
        level[i] = level[i] > fade ? level[i] - fade : 0;
        if (frand() < spawn) level[i] = 255, hue[i] = esp_random() & 0xff;
        uint8_t c[3];
        if (random_col) hue_rgb(hue[i] / 256.0f, c);
        else memcpy(c, s->c1, 3);
        float w = level[i] / 255.0f;
        w *= w;
        for (int k = 0; k < 3; k++) px[i * 3 + k] = (uint8_t)(c[k] * w);
    }
}

// Flames rising along the axis: noise moving upwards, hotter at the bottom.
static void fx_fire(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float rise;
    static uint32_t last;
    uint32_t dt = last && t - last < 200 ? t - last : 0;
    last = t;
    rise += (0.3f + speed_hz(s->speed, 3)) * dt / 1000.0f;
    float lo, inv;
    float height = 0.3f + s->intensity / 255.0f * 1.2f;
    if (m) axis_range(m, s->axis, &lo, &inv);
    for (int i = 0; i < n; i++) {
        float q[3], hgt;
        if (m && npos(m, i, q)) hgt = (dot3f(pos_of(m, i), s->axis) - lo) * inv;
        else if (!m) q[0] = q[1] = q[2] = 0, hgt = (float)i / (n ? n : 1);
        else {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        float nz = noise3(q[0] * 6 + (m ? 0 : i * 0.3f), q[1] * 6, hgt * 5 - rise * 4);
        float heat = nz * 1.4f - hgt / height + 0.25f;
        if (heat < 0) heat = 0;
        if (heat > 1) heat = 1;
        // black -> red -> orange -> yellow -> white
        float r = heat * 3, g = heat * 3 - 1, b = heat * 3 - 2;
        px[i * 3] = (uint8_t)(255 * (r > 1 ? 1 : r));
        px[i * 3 + 1] = (uint8_t)(200 * (g < 0 ? 0 : g > 1 ? 1 : g));
        px[i * 3 + 2] = (uint8_t)(120 * (b < 0 ? 0 : b > 1 ? 1 : b));
    }
}

// Rings expanding from random points inside the object (c1 = color, black = random colors).
#define RIPPLES 4
static void fx_ripples(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float cx[RIPPLES][3], rad[RIPPLES] = {9, 9, 9, 9}, hue[RIPPLES];
    static uint32_t last;
    uint32_t dt = last && t - last < 200 ? t - last : 0;
    last = t;
    float grow = (0.1f + speed_hz(s->speed, 1.2f)) * dt / 1000.0f;
    float width = 0.03f + s->intensity / 255.0f * 0.2f;
    bool random_col = !(s->c1[0] | s->c1[1] | s->c1[2]);
    for (int r = 0; r < RIPPLES; r++) {
        rad[r] += grow;
        // restart staggered: a ring restarts once it has left the object
        if (rad[r] > 1.0f + r * 0.25f && m && m->count) {
            int tries = 0, i;
            do i = esp_random() % m->count; while (!npos(m, i, cx[r]) && ++tries < 20);
            rad[r] = 0;
            hue[r] = frand();
        }
    }
    for (int i = 0; i < n; i++) {
        float q[3], acc[3] = {0, 0, 0};
        if (!m || !npos(m, i, q)) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        for (int r = 0; r < RIPPLES; r++) {
            if (rad[r] > 1.5f) continue;
            float d[3] = {q[0] - cx[r][0], q[1] - cx[r][1], q[2] - cx[r][2]};
            float e = (sqrtf(dot3f(d, d)) - rad[r]) / width;
            float w = 1 - e * e;
            if (w <= 0) continue;
            w *= 1 - rad[r] / 1.5f;  // fade as it grows
            uint8_t c[3];
            if (random_col) hue_rgb(hue[r], c);
            else memcpy(c, s->c1, 3);
            for (int k = 0; k < 3; k++) acc[k] += c[k] * w;
        }
        for (int k = 0; k < 3; k++) px[i * 3 + k] = (uint8_t)(acc[k] > 255 ? 255 : acc[k]);
    }
}

// Candy-cane stripes winding around the axis and scrolling.
static void fx_spiral(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, speed_hz(s->speed, 1.5f));
    int stripes = 1 + s->intensity / 43;  // 1..6
    float u[3], v[3], lo, inv;
    if (m) basis(s->axis, u, v), axis_range(m, s->axis, &lo, &inv);
    for (int i = 0; i < n; i++) {
        float q[3], ph2;
        if (m && npos(m, i, q)) ph2 = atan2_turns(dot3f(q, v), dot3f(q, u)) * stripes + (dot3f(pos_of(m, i), s->axis) - lo) * inv * 3 * stripes;
        else ph2 = (float)i / 10.0f;
        float f = ph2 - p;
        f -= floorf(f);
        // soft edge between the two colors
        float w = f < 0.5f ? (f < 0.05f ? f / 0.05f : f > 0.45f ? (0.5f - f) / 0.05f : 1) : 0;
        mix(s->c2, s->c1, w, &px[i * 3]);
    }
}

// Flakes falling along -axis (c1 flakes on c2 background).
#define FLAKES 40
static void fx_snow(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float fl[FLAKES][3];
    static bool init;
    static uint32_t last;
    uint32_t dt = last && t - last < 200 ? t - last : 0;
    last = t;
    int count = 4 + s->intensity * (FLAKES - 4) / 255;
    float fall = (0.05f + speed_hz(s->speed, 0.6f)) * dt / 1000.0f;
    float u[3], v[3];
    basis(s->axis, u, v);
    for (int f = 0; f < FLAKES; f++) {
        // flake coordinates: (along u, along v, height along axis) in normalized units
        fl[f][2] -= fall * (0.7f + 0.6f * ((f * 37 % 10) / 10.0f));
        if (!init || fl[f][2] < -0.7f) fl[f][0] = frand() - 0.5f, fl[f][1] = frand() - 0.5f, fl[f][2] = init ? 0.6f + frand() * 0.2f : frand() * 1.2f - 0.6f;
    }
    init = true;
    const float size2 = 0.05f * 0.05f;
    for (int i = 0; i < n; i++) {
        float q[3];
        if (!m || !npos(m, i, q)) {
            memcpy(&px[i * 3], s->c2, 3);
            continue;
        }
        float a = dot3f(q, u), b = dot3f(q, v), h = dot3f(q, s->axis), best = 0;
        for (int f = 0; f < count; f++) {
            float da = a - fl[f][0], db = b - fl[f][1], dh = h - fl[f][2];
            float d2 = da * da + db * db + dh * dh;
            if (d2 < size2) {
                float w = 1 - d2 / size2;
                if (w > best) best = w;
            }
        }
        mix(s->c2, s->c1, best, &px[i * 3]);
    }
}

// Slowly flowing color clouds (3D noise mapped to hue).
static void fx_plasma(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float flow;
    static uint32_t last;
    uint32_t dt = last && t - last < 200 ? t - last : 0;
    last = t;
    flow += (0.02f + speed_hz(s->speed, 0.8f)) * dt / 1000.0f;
    float sc = 1 + s->intensity / 255.0f * 6;
    for (int i = 0; i < n; i++) {
        float q[3];
        if (!m || !npos(m, i, q)) q[0] = i * 0.02f, q[1] = q[2] = 0;
        float h = noise3(q[0] * sc + flow, q[1] * sc - flow * 0.7f, q[2] * sc + flow * 0.4f);
        float h2 = noise3(q[0] * sc * 0.5f - 7, q[1] * sc * 0.5f + flow * 0.3f, q[2] * sc * 0.5f + 3);
        hue_rgb(h * 1.5f + h2 * 0.5f + flow * 0.1f, &px[i * 3]);
    }
}

// A beam sweeping around the axis (c1 beam on c2 background).
static void fx_lighthouse(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, 0.05f + speed_hz(s->speed, 1.5f));
    float width = 0.03f + s->intensity / 255.0f * 0.3f;  // turns
    float u[3], v[3];
    basis(s->axis, u, v);
    for (int i = 0; i < n; i++) {
        float q[3];
        float a = (m && npos(m, i, q)) ? atan2_turns(dot3f(q, v), dot3f(q, u)) : (float)i / (n ? n : 1);
        float d = a - p;
        d -= floorf(d + 0.5f);  // -0.5..0.5
        float w = 1 - fabsf(d) / width;
        mix(s->c2, s->c1, w > 0 ? w * w : 0, &px[i * 3]);
    }
}

// Theater chase along the string.
static void fx_chase(const state_t *s, uint32_t t, uint8_t *px, int n) {
    static float ph;
    static uint32_t last;
    int gap = 2 + s->intensity / 32;  // 2..9
    float p = advance(&ph, &last, t, (0.2f + speed_hz(s->speed, 10)) / gap);
    float off = p * gap;
    for (int i = 0; i < n; i++) {
        float d = fmodf(i - off + gap * 1000.0f, (float)gap);
        float w = d < 1 ? 1 - d : d > gap - 1 ? d - (gap - 1) : 0;
        mix(s->c2, s->c1, w, &px[i * 3]);
    }
}

// ------------------------------------------------------------------ 3D effects (Dec 2026)
// Shared helpers: frame time, a trail buffer for effects that leave streaks, and an
// (across, across, up) frame built from the effect axis. Without a map, LEDs are laid out
// on a cone spiral so these effects still show something.

static uint8_t s_trail[MAX_LEDS * 3];

static float dt_sec(uint32_t *last, uint32_t t) {
    uint32_t dt = *last && t - *last < 200 ? t - *last : 0;
    *last = t;
    return dt / 1000.0f;
}

// Fade the trail buffer by exp(-rate * dt).
static void trail_fade(int n, float dt, float rate) {
    int k = (int)(256 * expf(-rate * dt));
    if (k > 255) k = 255;
    for (int i = 0; i < n * 3; i++) s_trail[i] = (uint8_t)((s_trail[i] * k) >> 8);
}

static inline void trail_max(int i, const uint8_t c[3], float w) {
    if (w <= 0) return;
    if (w > 1) w = 1;
    for (int k = 0; k < 3; k++) {
        uint8_t v = (uint8_t)(c[k] * w);
        if (v > s_trail[i * 3 + k]) s_trail[i * 3 + k] = v;
    }
}

static inline void add_rgb(uint8_t *p, const uint8_t c[3], float w) {
    if (w <= 0) return;
    for (int k = 0; k < 3; k++) {
        float v = p[k] + c[k] * w;
        p[k] = (uint8_t)(v > 255 ? 255 : v);
    }
}

static inline float clamp01(float x) { return x < 0 ? 0 : x > 1 ? 1 : x; }
static inline bool is_black(const uint8_t *c) { return !(c[0] | c[1] | c[2]); }

// c1, or a hue when c1 is black ("random colors")
static inline void col_or_hue(const state_t *s, float hue, uint8_t o[3]) {
    if (is_black(s->c1)) hue_rgb(hue, o);
    else memcpy(o, s->c1, 3);
}

static bool p3(const ledmap_t *m, int i, int n, float q[3]) {
    if (m) return npos(m, i, q);
    float f = n > 1 ? (float)i / (n - 1) : 0.5f;
    float r = 0.4f * (1 - f) + 0.03f, a = f * 12 * 6.2831853f;
    q[0] = r * cosf(a), q[1] = r * sinf(a), q[2] = f - 0.5f;
    return true;
}

typedef struct {
    float u[3], v[3], a[3];
    float lo[3], hi[3];  // bounds of (x, y, h) over the LEDs
} frame_t;

static inline void to_frame(const frame_t *F, const float q[3], float o[3]) {
    o[0] = dot3f(q, F->u), o[1] = dot3f(q, F->v), o[2] = dot3f(q, F->a);
}

static void frame_init(frame_t *F, const float *axis, const ledmap_t *m, int n) {
    memcpy(F->a, axis, sizeof F->a);
    basis(axis, F->u, F->v);
    for (int k = 0; k < 3; k++) F->lo[k] = 1e9f, F->hi[k] = -1e9f;
    for (int i = 0; i < n; i++) {
        float q[3], f[3];
        if (!p3(m, i, n, q)) continue;
        to_frame(F, q, f);
        for (int k = 0; k < 3; k++) {
            if (f[k] < F->lo[k]) F->lo[k] = f[k];
            if (f[k] > F->hi[k]) F->hi[k] = f[k];
        }
    }
    for (int k = 0; k < 3; k++)
        if (F->lo[k] > F->hi[k]) F->lo[k] = -0.5f, F->hi[k] = 0.5f;
}

static inline float span(const frame_t *F, int k) { return F->hi[k] - F->lo[k] > 1e-3f ? F->hi[k] - F->lo[k] : 1e-3f; }

// Rockets rise from the bottom and burst into glittering shells that sag and fade.
#define ROCKETS 4
static void fx_fireworks(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static struct { int stage; float x, y, h, top, age, hue; } R[ROCKETS];
    static uint32_t last;
    static float wait;
    float dt = dt_sec(&last, t);
    frame_t F;
    frame_init(&F, s->axis, m, n);
    float H = span(&F, 2);
    float rate = 0.25f + speed_hz(s->speed, 2.5f);  // launches per second
    float size = (0.2f + s->intensity / 255.0f * 0.45f) * H;
    trail_fade(n, dt, 3.5f);
    wait -= dt;
    for (int r = 0; r < ROCKETS; r++) {
        if (R[r].stage == 0 && wait <= 0) {
            R[r].stage = 1;
            R[r].x = F.lo[0] + span(&F, 0) * (0.3f + 0.4f * frand());
            R[r].y = F.lo[1] + span(&F, 1) * (0.3f + 0.4f * frand());
            R[r].h = F.lo[2];
            R[r].top = F.lo[2] + H * (0.5f + 0.35f * frand());
            R[r].hue = frand();
            wait = (0.5f + frand()) / rate;
        } else if (R[r].stage == 1) {
            R[r].h += H * 1.1f * dt;
            if (R[r].h >= R[r].top) R[r].stage = 2, R[r].age = 0;
        } else if (R[r].stage == 2) {
            R[r].age += dt;
            if (R[r].age > 1.8f) R[r].stage = 0;
        }
    }
    const uint8_t spark[3] = {255, 190, 120};
    float head = 0.04f * H, shell = 0.05f * H;
    for (int i = 0; i < n; i++) {
        float q[3], f[3];
        if (!p3(m, i, n, q)) continue;
        to_frame(&F, q, f);
        for (int r = 0; r < ROCKETS; r++) {
            if (R[r].stage == 0) continue;
            if (R[r].stage == 1) {
                float d[3] = {f[0] - R[r].x, f[1] - R[r].y, f[2] - R[r].h};
                trail_max(i, spark, 1 - sqrtf(dot3f(d, d)) / head);
                continue;
            }
            float age = R[r].age;
            float rad = size * (1 - expf(-age * 3.5f));
            float cz = R[r].top - 0.12f * H * age * age;  // sag under gravity
            float d[3] = {f[0] - R[r].x, f[1] - R[r].y, f[2] - cz};
            float e = fabsf(sqrtf(dot3f(d, d)) - rad) / shell;
            if (e >= 1) continue;
            float w = (1 - e) * (1 - age / 1.8f);
            if (frand() < 0.35f) w *= 0.3f;  // glitter
            uint8_t c[3];
            hue_rgb(R[r].hue, c);
            if (age < 0.15f) mix(c, (const uint8_t[3]){255, 255, 255}, 1 - age / 0.15f, c);  // white flash
            trail_max(i, c, w);
        }
    }
    memcpy(px, s_trail, n * 3);
}

// Glowing balls bouncing around inside the object, under gravity along -axis.
#define BALLS 5
static void fx_balls(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float P[BALLS][3], V[BALLS][3];
    static bool init;
    static uint32_t last;
    float rdt = dt_sec(&last, t), dt = rdt * (0.3f + s->speed / 255.0f * 1.7f);
    frame_t F;
    frame_init(&F, s->axis, m, n);
    float H = span(&F, 2), g = 2.0f * H;
    float rad = 0.05f + s->intensity / 255.0f * 0.2f;
    if (!init) {
        init = true;
        for (int b = 0; b < BALLS; b++)
            for (int k = 0; k < 3; k++) P[b][k] = F.lo[k] + span(&F, k) * frand(), V[b][k] = (frand() - 0.5f) * span(&F, k);
    }
    for (int b = 0; b < BALLS; b++) {
        V[b][2] -= g * dt;
        for (int k = 0; k < 3; k++) {
            P[b][k] += V[b][k] * dt;
            if (P[b][k] < F.lo[k]) {
                P[b][k] = F.lo[k];
                V[b][k] = fabsf(V[b][k]);
                // floor: kick back up to a random height so the balls never settle
                if (k == 2) V[b][2] = sqrtf(2 * g * H * (0.5f + 0.5f * frand()));
            } else if (P[b][k] > F.hi[k]) {
                P[b][k] = F.hi[k];
                V[b][k] = -fabsf(V[b][k]);
            }
        }
    }
    trail_fade(n, rdt, 8.0f);
    float r2 = rad * rad;
    for (int i = 0; i < n; i++) {
        float q[3], f[3];
        if (!p3(m, i, n, q)) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        to_frame(&F, q, f);
        for (int b = 0; b < BALLS; b++) {
            float d[3] = {f[0] - P[b][0], f[1] - P[b][1], f[2] - P[b][2]};
            float w = 1 - dot3f(d, d) / r2;
            if (w <= 0) continue;
            uint8_t c[3];
            hue_rgb((float)b / BALLS + t * 0.00002f, c);
            trail_max(i, c, w * w);
        }
        memcpy(&px[i * 3], &s_trail[i * 3], 3);
    }
}

// Metaballs drifting up and down: c1 blobs in a c2 lamp.
#define BLOBS 6
static void fx_lava(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float tt;
    static uint32_t last;
    tt += dt_sec(&last, t) * (0.05f + speed_hz(s->speed, 0.8f));
    frame_t F;
    frame_init(&F, s->axis, m, n);
    float B[BLOBS][3];
    for (int b = 0; b < BLOBS; b++) {
        float k = 1 + b * 0.17f;
        B[b][0] = F.lo[0] + span(&F, 0) * (0.5f + 0.3f * sinf(tt * 0.7f * k + b * 1.3f));
        B[b][1] = F.lo[1] + span(&F, 1) * (0.5f + 0.3f * cosf(tt * 0.6f * k + b * 2.1f));
        B[b][2] = F.lo[2] + span(&F, 2) * (0.5f + 0.45f * sinf(tt * 0.45f * k + b * 0.9f));
    }
    float rr = 0.06f + s->intensity / 255.0f * 0.14f, r2 = rr * rr;
    for (int i = 0; i < n; i++) {
        float q[3], f[3];
        if (!p3(m, i, n, q)) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        to_frame(&F, q, f);
        float field = 0;
        for (int b = 0; b < BLOBS; b++) {
            float d[3] = {f[0] - B[b][0], f[1] - B[b][1], f[2] - B[b][2]};
            field += r2 / (dot3f(d, d) + 1e-4f);
        }
        float w = clamp01((field - 0.6f) / 0.5f);
        mix(s->c2, s->c1, w * w * (3 - 2 * w), &px[i * 3]);
    }
}

// Northern lights: rippling green-to-purple curtains around the axis with shimmering rays.
static void fx_aurora(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float tt;
    static uint32_t last;
    tt += dt_sec(&last, t) * (0.03f + speed_hz(s->speed, 0.6f));
    frame_t F;
    frame_init(&F, s->axis, m, n);
    float sc = 1 + s->intensity / 255.0f * 3;
    for (int i = 0; i < n; i++) {
        float q[3], f[3];
        if (!p3(m, i, n, q)) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        to_frame(&F, q, f);
        float r = sqrtf(f[0] * f[0] + f[1] * f[1]) + 1e-6f;
        float cx = f[0] / r, cy = f[1] / r;  // point on a circle: the pattern wraps around
        float hn = (f[2] - F.lo[2]) / span(&F, 2);
        float c = noise3(cx * sc + 11, cy * sc, tt);
        c = 1 - fabsf(c * 2 - 1);  // ridges = curtain folds
        c = c * c * c;
        float ray = noise3(cx * sc * 4, cy * sc * 4, hn * 1.5f - tt * 3);
        float b = c * (0.35f + 0.65f * ray) * (0.25f + 0.75f * hn);
        uint8_t col[3];
        hue_rgb(0.36f + hn * 0.45f + (c - 0.5f) * 0.08f, col);
        for (int k = 0; k < 3; k++) px[i * 3 + k] = (uint8_t)(col[k] * clamp01(b * 1.6f));
    }
}

// Two strands (c1, c2) winding around the axis and turning, with faint rungs between them.
static void fx_helix(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, speed_hz(s->speed, 1.0f));
    frame_t F;
    frame_init(&F, s->axis, m, n);
    float turns = 1 + s->intensity / 255.0f * 4;
    const float width = 0.09f;
    for (int i = 0; i < n; i++) {
        float q[3], f[3];
        uint8_t *o = &px[i * 3];
        o[0] = o[1] = o[2] = 0;
        if (!p3(m, i, n, q)) continue;
        to_frame(&F, q, f);
        float hn = (f[2] - F.lo[2]) / span(&F, 2);
        float a = atan2_turns(f[1], f[0]) - hn * turns - p;
        float d1 = a - floorf(a + 0.5f);   // distance (turns) to strand 1
        float d2 = a + 0.5f - floorf(a + 1.0f);
        add_rgb(o, s->c1, 1 - fabsf(d1) / width);
        add_rgb(o, s->c2, 1 - fabsf(d2) / width);
        float rung = hn * turns * 8;
        rung -= floorf(rung);
        if (rung < 0.12f) {
            const uint8_t wht[3] = {70, 70, 70};
            add_rgb(o, wht, 1 - rung / 0.12f);
        }
    }
}

// Water (c1) filling the object and draining again, with waves and foam on the surface; c2 above.
static void fx_tide(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float tt;
    static uint32_t last;
    tt += dt_sec(&last, t) * (0.05f + speed_hz(s->speed, 0.6f));
    frame_t F;
    frame_init(&F, s->axis, m, n);
    float level = 0.5f - 0.45f * cosf(tt * 1.2f);
    float amp = 0.03f + s->intensity / 255.0f * 0.2f;
    const uint8_t foam[3] = {255, 255, 255};
    for (int i = 0; i < n; i++) {
        float q[3], f[3];
        uint8_t *o = &px[i * 3];
        if (!p3(m, i, n, q)) {
            o[0] = o[1] = o[2] = 0;
            continue;
        }
        to_frame(&F, q, f);
        float hn = (f[2] - F.lo[2]) / span(&F, 2);
        float wave = (noise3(f[0] * 5 + tt * 2, f[1] * 5 - tt * 1.5f, tt) - 0.5f) * 2 * amp;
        float d = hn - (level + wave);
        if (d < 0) {
            float depth = clamp01(-d * 2.5f);  // deeper = darker
            uint8_t c[3];
            for (int k = 0; k < 3; k++) c[k] = (uint8_t)(s->c1[k] * (1 - 0.7f * depth));
            mix(c, foam, clamp01(1 + d / 0.03f) * 0.8f, o);
        } else {
            mix(foam, s->c2, clamp01(d / 0.03f), o);
            if (d >= 0.03f) memcpy(o, s->c2, 3);
        }
    }
}

// Colored light beams from the center, turning like a mirror ball.
#define BEAMS_MAX 12
static void fx_disco(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, 0.02f + speed_hz(s->speed, 0.5f));
    int beams = 3 + s->intensity * (BEAMS_MAX - 3) / 255;
    float u[3], v[3];
    basis(s->axis, u, v);
    float th = p * 6.2831853f, ct = cosf(th), st = sinf(th);
    float D[BEAMS_MAX][3];
    for (int b = 0; b < beams; b++) {
        // fixed directions spread over the sphere (golden spiral), rotated about the axis
        float z = 1 - 2 * (b + 0.5f) / beams, r = sqrtf(1 - z * z), a = b * 2.39996323f;
        float x = r * cosf(a), y = r * sinf(a);
        float xr = x * ct - y * st, yr = x * st + y * ct;
        for (int k = 0; k < 3; k++) D[b][k] = xr * u[k] + yr * v[k] + z * s->axis[k];
    }
    const float cmin = 0.94f;  // cos of the beam half-angle (~20 degrees)
    for (int i = 0; i < n; i++) {
        float q[3];
        uint8_t *o = &px[i * 3];
        o[0] = o[1] = o[2] = 0;
        if (!p3(m, i, n, q)) continue;
        float l = sqrtf(dot3f(q, q));
        if (l < 1e-4f) continue;
        for (int b = 0; b < beams; b++) {
            float c = dot3f(q, D[b]) / l;
            if (c <= cmin) continue;
            uint8_t col[3];
            hue_rgb((float)b / beams + p * 0.5f, col);
            float w = (c - cmin) / (1 - cmin);
            add_rgb(o, col, w * 1.5f);
        }
    }
}

// Comets on tilted orbits around the center, scaled to the object's shape, leaving trails.
#define COMETS 7
static void fx_orbits(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float E1[COMETS][3], E2[COMETS][3], rad[COMETS], ang[COMETS], spd[COMETS], hue[COMETS];
    static bool init;
    static uint32_t last;
    float dt = dt_sec(&last, t);
    if (!init) {
        init = true;
        for (int c = 0; c < COMETS; c++) {
            float z = frand() * 2 - 1, a = frand() * 6.2831853f, r = sqrtf(1 - z * z);
            float nrm[3] = {r * cosf(a), r * sinf(a), z};
            basis(nrm, E1[c], E2[c]);
            rad[c] = 0.6f + 0.35f * frand();
            ang[c] = frand();
            spd[c] = (0.7f + 0.6f * frand()) * (c & 1 ? -1 : 1);
            hue[c] = frand();
        }
    }
    int count = 2 + s->intensity * (COMETS - 2) / 255;
    float sp = 0.05f + speed_hz(s->speed, 0.8f);
    // half sizes of the object in normalized units, so orbits fill tall or flat objects
    float hs[3] = {0.5f, 0.5f, 0.5f};
    if (m)
        for (int k = 0; k < 3; k++) hs[k] = (m->max[k] - m->min[k]) / (2 * m->extent) + 0.02f;
    float C[COMETS][3];
    for (int c = 0; c < count; c++) {
        ang[c] += spd[c] * sp * dt;
        float ca = cosf(ang[c] * 6.2831853f), sa = sinf(ang[c] * 6.2831853f);
        for (int k = 0; k < 3; k++) C[c][k] = (E1[c][k] * ca + E2[c][k] * sa) * rad[c] * hs[k];
    }
    trail_fade(n, dt, 2.5f + sp * 4);
    const float r2 = 0.06f * 0.06f;
    for (int i = 0; i < n; i++) {
        float q[3];
        if (!p3(m, i, n, q)) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        for (int c = 0; c < count; c++) {
            float d[3] = {q[0] - C[c][0], q[1] - C[c][1], q[2] - C[c][2]};
            float w = 1 - dot3f(d, d) / r2;
            if (w <= 0) continue;
            uint8_t col[3];
            col_or_hue(s, hue[c], col);
            trail_max(i, col, w);
        }
        memcpy(&px[i * 3], &s_trail[i * 3], 3);
    }
}

// Meteors streaking through the object in random directions, with fading tails.
#define METEORS 8
static void fx_meteors(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float P[METEORS][3], D[METEORS][3], left[METEORS], wait[METEORS], hue[METEORS];
    static uint32_t last;
    float dt = dt_sec(&last, t);
    int count = 1 + s->intensity * (METEORS - 1) / 255;
    float sp = 0.4f + speed_hz(s->speed, 2.5f);
    for (int k = 0; k < count; k++) {
        if (left[k] > 0) {
            for (int c = 0; c < 3; c++) P[k][c] += D[k][c] * sp * dt;
            left[k] -= sp * dt;
        } else if ((wait[k] -= dt) <= 0) {
            // start on a sphere around the object, aim through a random point near the middle
            float z = frand() * 2 - 1, a = frand() * 6.2831853f, r = sqrtf(1 - z * z);
            float st[3] = {0.75f * r * cosf(a), 0.75f * r * sinf(a), 0.75f * z};
            float tg[3] = {(frand() - 0.5f) * 0.3f, (frand() - 0.5f) * 0.3f, (frand() - 0.5f) * 0.5f};
            float d[3] = {tg[0] - st[0], tg[1] - st[1], tg[2] - st[2]};
            float l = sqrtf(dot3f(d, d));
            for (int c = 0; c < 3; c++) P[k][c] = st[c], D[k][c] = d[c] / l;
            left[k] = 1.6f;
            wait[k] = frand() * 1.5f;
            hue[k] = frand();
        }
    }
    trail_fade(n, dt, 3 + sp * 2);
    const float r2 = 0.05f * 0.05f;
    for (int i = 0; i < n; i++) {
        float q[3];
        if (!p3(m, i, n, q)) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        for (int k = 0; k < count; k++) {
            if (left[k] <= 0) continue;
            float d[3] = {q[0] - P[k][0], q[1] - P[k][1], q[2] - P[k][2]};
            float w = 1 - dot3f(d, d) / r2;
            if (w <= 0) continue;
            uint8_t col[3];
            col_or_hue(s, hue[k], col);
            mix(col, (const uint8_t[3]){255, 255, 255}, 0.4f, col);  // hot white-ish head
            trail_max(i, col, w);
        }
        memcpy(&px[i * 3], &s_trail[i * 3], 3);
    }
}

// Rainbow shells expanding out of the center.
static void fx_spheres(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float ph;
    static uint32_t last;
    float p = advance(&ph, &last, t, speed_hz(s->speed, 1.5f));
    float reps = 0.5f + s->intensity / 255.0f * 4.5f;
    for (int i = 0; i < n; i++) {
        float q[3];
        if (!p3(m, i, n, q)) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        hue_rgb(sqrtf(dot3f(q, q)) * 2 * reps - p, &px[i * 3]);
    }
}

// A rainbow gradient whose direction slowly tumbles through 3D.
static void fx_tumble(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float tt;
    static uint32_t last;
    tt += dt_sec(&last, t) * (0.05f + speed_hz(s->speed, 1.0f));
    float reps = 0.5f + s->intensity / 255.0f * 3.5f;
    float a = tt * 1.3f, b = tt * 0.7f;
    float d[3] = {sinf(a) * cosf(b), sinf(a) * sinf(b), cosf(a)};
    for (int i = 0; i < n; i++) {
        float q[3];
        if (!p3(m, i, n, q)) {
            px[i * 3] = px[i * 3 + 1] = px[i * 3 + 2] = 0;
            continue;
        }
        hue_rgb(dot3f(q, d) * reps + tt * 0.3f, &px[i * 3]);
    }
}

// Code-rain: drops falling down columns around the axis with fading tails (c1, black = green).
#define RAIN_COLS 32
static void fx_digirain(const state_t *s, uint32_t t, uint8_t *px, int n, const ledmap_t *m) {
    static float head[RAIN_COLS], spd[RAIN_COLS];
    static bool init;
    static uint32_t last;
    float dt = dt_sec(&last, t);
    frame_t F;
    frame_init(&F, s->axis, m, n);
    int cols = 8 + s->intensity * (RAIN_COLS - 8) / 255;
    float fall = 0.15f + speed_hz(s->speed, 1.5f);
    if (!init) {
        init = true;
        for (int c = 0; c < RAIN_COLS; c++) head[c] = frand() * 1.5f, spd[c] = 0.6f + 0.8f * frand();
    }
    for (int c = 0; c < cols; c++) {
        head[c] -= fall * spd[c] * dt;
        if (head[c] < -0.6f) head[c] = 1.0f + frand() * 0.6f, spd[c] = 0.6f + 0.8f * frand();
    }
    uint8_t col[3] = {40, 255, 70};
    if (!is_black(s->c1)) memcpy(col, s->c1, 3);
    const float tail = 0.45f;
    for (int i = 0; i < n; i++) {
        float q[3], f[3];
        uint8_t *o = &px[i * 3];
        o[0] = o[1] = o[2] = 0;
        if (!p3(m, i, n, q)) continue;
        to_frame(&F, q, f);
        float a = atan2_turns(f[1], f[0]) + 0.5f;  // 0..1
        int c = (int)(a * cols);
        if (c >= cols) c = cols - 1;
        float hn = (f[2] - F.lo[2]) / span(&F, 2);
        float d = hn - head[c];  // above the head = tail
        if (d < -0.03f || d > tail) continue;
        if (d < 0.03f) {
            const uint8_t wht[3] = {200, 255, 200};
            memcpy(o, wht, 3);
            continue;
        }
        float w = 1 - d / tail;
        // flicker like changing glyphs
        if (((i * 2654435761u) ^ (uint32_t)(head[c] * 40)) % 5 == 0) w *= 0.4f;
        for (int k = 0; k < 3; k++) o[k] = (uint8_t)(col[k] * w * w);
    }
}

void effect_render(const state_t *s, uint32_t t_ms, uint8_t *px, int n, const ledmap_t *map) {
    static int last_fx = -1;
    if (n > MAX_LEDS) n = MAX_LEDS;
    if (s->fx != last_fx) {
        last_fx = s->fx;
        memset(s_trail, 0, sizeof s_trail);  // no streaks left over from the previous effect
    }
    switch (s->fx) {
        case FX_RAINBOW: fx_rainbow(s, t_ms, px, n); break;
        case FX_HUE_AXIS: fx_hue_axis(s, t_ms, px, n, map); break;
        case FX_PLANE: fx_plane(s, t_ms, px, n, map); break;
        case FX_WHEEL: fx_wheel(s, t_ms, px, n, map); break;
        case FX_BREATHE: fx_breathe(s, t_ms, px, n); break;
        case FX_TWINKLE: fx_twinkle(s, t_ms, px, n); break;
        case FX_FIRE: fx_fire(s, t_ms, px, n, map); break;
        case FX_RIPPLES: fx_ripples(s, t_ms, px, n, map); break;
        case FX_SPIRAL: fx_spiral(s, t_ms, px, n, map); break;
        case FX_SNOW: fx_snow(s, t_ms, px, n, map); break;
        case FX_PLASMA: fx_plasma(s, t_ms, px, n, map); break;
        case FX_LIGHTHOUSE: fx_lighthouse(s, t_ms, px, n, map); break;
        case FX_CHASE: fx_chase(s, t_ms, px, n); break;
        case FX_FIREWORKS: fx_fireworks(s, t_ms, px, n, map); break;
        case FX_BALLS: fx_balls(s, t_ms, px, n, map); break;
        case FX_LAVA: fx_lava(s, t_ms, px, n, map); break;
        case FX_AURORA: fx_aurora(s, t_ms, px, n, map); break;
        case FX_HELIX: fx_helix(s, t_ms, px, n, map); break;
        case FX_TIDE: fx_tide(s, t_ms, px, n, map); break;
        case FX_DISCO: fx_disco(s, t_ms, px, n, map); break;
        case FX_ORBITS: fx_orbits(s, t_ms, px, n, map); break;
        case FX_METEORS: fx_meteors(s, t_ms, px, n, map); break;
        case FX_SPHERES: fx_spheres(s, t_ms, px, n, map); break;
        case FX_TUMBLE: fx_tumble(s, t_ms, px, n, map); break;
        case FX_DIGIRAIN: fx_digirain(s, t_ms, px, n, map); break;
        default:
            for (int i = 0; i < n; i++) memcpy(&px[i * 3], s->c1, 3);
    }
}
