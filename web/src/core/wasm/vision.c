// The mapper's per-pixel image processing, compiled to WebAssembly and called from src/core/vision.ts and
// capture.ts. Several times faster than JavaScript, and over 10x on phones where Chrome's JavaScript
// optimizer is off (Android's Advanced Protection turns it off).
// Built by web/scripts/build-effects.mjs into src/core/gen/vision.wasm.
//
// One frame size at a time. JS copies each RGBA frame into `frame`; the aligned background lives in `out`
// (JS sees it as a Float32Array), so frame and background never have to be copied back.
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <math.h>

#define EXPORT(name) __attribute__((export_name(#name)))

static int W, H;
static uint8_t *frame;    // RGBA, W*H*4
static float *bgsum;      // background accumulator, W*H*3
static float *dil;        // dilated background, W*H*3
static float *out;        // aligned background, W*H*3
static uint8_t *full;     // background luma, W*H
static uint8_t *lum;      // background luma at quarter resolution
static uint8_t *fl;       // frame luma (full search)
static uint8_t *fq;       // frame luma at quarter resolution
static uint8_t *val;      // LED signal, W*H
static uint8_t *visited;  // W*H
static int32_t *stack;    // W*H
static float *grid;       // cell levels
static double *blobs;     // x, y, area, peak per blob
static int blob_cap;
static double *pts;       // x, y, radius per point
static float *colors;     // r, g, b per point
static double *ring;      // ring samples for measure
static double *costs;     // descend cache
static int pts_cap;
static double result[4];
static int32_t layout[16];

static void release(void) {
    void *all[] = {frame, bgsum, dil, out, full, lum, fl, fq, val, visited, stack, grid, blobs, pts, colors, ring, costs};
    for (unsigned i = 0; i < sizeof(all) / sizeof(all[0]); i++) free(all[i]);
}

// Allocate buffers for frames of w*h and up to `points` tracked points. Returns a table of offsets:
// frame, out, val, blobs, pts, colors, result, blob_cap, pts_cap (0 when out of memory).
EXPORT(init) int32_t *vs_init(int w, int h, int points) {
    release();
    W = w, H = h;
    int n = w * h;
    blob_cap = n / 4 + 16;
    pts_cap = points;
    frame = malloc((size_t)n * 4);
    bgsum = malloc((size_t)n * 3 * sizeof(float));
    dil = malloc((size_t)n * 3 * sizeof(float));
    out = malloc((size_t)n * 3 * sizeof(float));
    full = malloc(n);
    lum = malloc((w >> 2) * (h >> 2) + 1);
    fl = malloc(n);
    fq = malloc((w >> 2) * (h >> 2) + 1);
    val = malloc(n);
    visited = malloc(n);
    stack = malloc((size_t)n * sizeof(int32_t));
    grid = malloc(((w + 31) / 32) * ((h + 31) / 32) * sizeof(float) + 4);
    blobs = malloc((size_t)blob_cap * 4 * sizeof(double));
    pts = malloc((size_t)points * 3 * sizeof(double) + 8);
    colors = malloc((size_t)points * 3 * sizeof(float) + 4);
    ring = malloc(4096 * sizeof(double));
    costs = malloc(97 * 97 * sizeof(double));
    if (!frame || !bgsum || !dil || !out || !full || !lum || !fl || !fq || !val || !visited || !stack || !grid || !blobs || !pts ||
        !colors || !ring || !costs) {
        release();
        frame = 0, bgsum = dil = out = 0, full = lum = fl = fq = val = visited = 0, stack = 0, grid = 0, blobs = pts = ring = costs = 0, colors = 0;
        W = H = 0;
        return 0;
    }
    layout[0] = (int32_t)(intptr_t)frame;
    layout[1] = (int32_t)(intptr_t)out;
    layout[2] = (int32_t)(intptr_t)val;
    layout[3] = (int32_t)(intptr_t)blobs;
    layout[4] = (int32_t)(intptr_t)pts;
    layout[5] = (int32_t)(intptr_t)colors;
    layout[6] = (int32_t)(intptr_t)result;
    layout[7] = blob_cap;
    layout[8] = pts_cap;
    return layout;
}

// ------------------------------------------------------------------ background

EXPORT(bg_reset) void bg_reset(void) { memset(bgsum, 0, (size_t)W * H * 3 * sizeof(float)); }

// add the frame in `frame` to the background average
EXPORT(bg_add) void bg_add(void) {
    int n = W * H;
    for (int p = 0; p < n; p++) {
        bgsum[p * 3] += frame[p * 4];
        bgsum[p * 3 + 1] += frame[p * 4 + 1];
        bgsum[p * 3 + 2] += frame[p * 4 + 2];
    }
}

static void quarter(const uint8_t *src, uint8_t *dst, int w, int h) {
    int w4 = w >> 2, h4 = h >> 2;
    for (int y = 0; y < h4; y++)
        for (int x = 0; x < w4; x++) {
            int s = 0;
            for (int j = 0; j < 4; j++)
                for (int i = 0; i < 4; i++) s += src[(y * 4 + j) * w + x * 4 + i];
            dst[y * w4 + x] = s >> 4;
        }
}

// 3-tap max along lines of `len` samples `stride` apart, for each of the 3 channels; r passes in each
// direction make a (2r+1)² max filter
static void max3(const float *a, float *b, int stride, int len, int lines, int line_stride) {
    for (int l = 0; l < lines; l++)
        for (int c = 0; c < 3; c++) {
            int o = l * line_stride + c;
            float prev = a[o], cur = prev;
            for (int k = 0; k < len; k++) {
                int i = o + k * stride;
                float next = k + 1 < len ? a[i + stride] : cur;
                float m = cur > prev ? cur : prev;
                if (next > m) m = next;
                b[i] = m;
                prev = cur;
                cur = next;
            }
        }
}

// finish the background: average of `frames` frames, dilated by r; luma at full and quarter resolution
EXPORT(bg_finish) void bg_finish(int frames, int r) {
    int n = W * H;
    for (int j = 0; j < n * 3; j++) bgsum[j] /= frames;
    for (int p = 0; p < n; p++) full[p] = ((int32_t)((double)bgsum[p * 3] + 2.0 * bgsum[p * 3 + 1] + bgsum[p * 3 + 2])) >> 2;
    quarter(full, lum, W, H);
    // dilate: passes alternate between dil and out; bgsum is kept as the source
    memcpy(dil, bgsum, (size_t)n * 3 * sizeof(float));
    float *a = dil, *b = out;
    for (int k = 0; k < r; k++) { max3(a, b, 3, W, H, W * 3); float *t = a; a = b; b = t; }
    for (int k = 0; k < r; k++) { max3(a, b, W * 3, H, W, 3); float *t = a; a = b; b = t; }
    if (a != dil) memcpy(dil, a, (size_t)n * 3 * sizeof(float));
}

// ------------------------------------------------------------------ alignment

static int iabs(int v) { return v < 0 ? -v : v; }

// Translation (dx, dy) minimizing a truncated absolute difference between a(x) and b(x - d), searched within
// ±R of (cx, cy), sampling every `step` pixels. Truncation keeps the LEDs themselves (which change between
// frames) from dominating; the small distance penalty keeps a featureless (dark) scene at zero shift.
static void best_shift(const uint8_t *a, const uint8_t *b, int w, int h, int cx, int cy, int R, int step, double penalty, int *bx, int *by) {
    double best_cost = INFINITY;
    *bx = cx, *by = cy;
    int m = R + (iabs(cx) > iabs(cy) ? iabs(cx) : iabs(cy));
    for (int dy = cy - R; dy <= cy + R; dy++)
        for (int dx = cx - R; dx <= cx + R; dx++) {
            double cost = 0;
            int n = 0;
            for (int y = m; y < h - m; y += step) {
                int ra = y * w, rb = (y - dy) * w - dx;
                for (int x = m; x < w - m; x += step) {
                    int d = a[ra + x] - b[rb + x];
                    cost += d < 0 ? (d < -30 ? 30 : -d) : d > 30 ? 30 : d;
                    n++;
                }
            }
            cost = cost / (n > 1 ? n : 1) + penalty * sqrt((double)(dx * dx + dy * dy)) * 0.05;
            if (cost < best_cost) { best_cost = cost; *bx = dx; *by = dy; }
        }
}

// coarse search at quarter resolution, then refined at full resolution
static void full_search(int max_shift, int *rx, int *ry) {
    int n = W * H;
    for (int p = 0, i = 0; p < n; p++, i += 4) fl[p] = (frame[i] + 2 * frame[i + 1] + frame[i + 2]) >> 2;
    quarter(fl, fq, W, H);
    int cx, cy, R4 = (max_shift + 3) / 4;
    best_shift(fq, lum, W >> 2, H >> 2, 0, 0, R4, 2, 2, &cx, &cy);
    best_shift(fl, full, W, H, cx * 4, cy * 4, 3, 3, 0.25, rx, ry);
}

// descend's cost (same as the full-resolution step of full_search, over a fixed region)
static int d_m, d_step;
static double descend_cost(int dx, int dy, int max_shift) {
    if (iabs(dx) > max_shift || iabs(dy) > max_shift) return INFINITY;
    double *slot = &costs[(dy + 48) * 97 + dx + 48];
    if (max_shift <= 48 && !isnan(*slot)) return *slot;
    double sum = 0;
    int n = 0;
    for (int y = d_m; y < H - d_m; y += d_step) {
        int ra = y * W, rb = (y - dy) * W - dx;
        for (int x = d_m; x < W - d_m; x += d_step) {
            int i = (ra + x) * 4;
            int a = (frame[i] + 2 * frame[i + 1] + frame[i + 2]) >> 2;
            int e = a - full[rb + x];
            sum += e < 0 ? (e < -30 ? 30 : -e) : e > 30 ? 30 : e;
            n++;
        }
    }
    double c = sum / n + 0.25 * sqrt((double)(dx * dx + dy * dy)) * 0.05;
    if (max_shift <= 48) *slot = c;
    return c;
}

// local search from the previous shift: move to the best of the 8 neighbors until none is better. A phone
// moves only a pixel or two between frames, so this needs ~50x less work than full_search.
static int descend(int max_shift, int px, int py, int *rx, int *ry) {
    d_step = 3, d_m = max_shift + 1;
    if (d_m >= W - d_m || d_m >= H - d_m) return 0;
    for (int i = 0; i < 97 * 97; i++) costs[i] = NAN;
    int bx = px, by = py;
    double best = descend_cost(bx, by, max_shift);
    for (int it = 0; it < 20; it++) {
        int nx = bx, ny = by;
        for (int oy = -1; oy <= 1; oy++)
            for (int ox = -1; ox <= 1; ox++) {
                double c = descend_cost(bx + ox, by + oy, max_shift);
                if (c < best) { best = c; nx = bx + ox; ny = by + oy; }
            }
        if (nx == bx && ny == by) { *rx = bx, *ry = by; return 1; }
        bx = nx, by = ny;
    }
    return 0;
}

// the background shifted by (dx, dy) into `out`, edges clamped
EXPORT(shifted) void shifted(int dx, int dy) {
    for (int y = 0; y < H; y++) {
        int sy = y - dy;
        if (sy < 0) sy = 0;
        if (sy > H - 1) sy = H - 1;
        int x0 = dx > 0 ? dx : 0, x1 = W + dx < W ? W + dx : W;
        int row = y * W * 3, srow = sy * W * 3;
        if (x1 > x0) memcpy(out + row + x0 * 3, dil + srow + (x0 - dx) * 3, (size_t)(x1 - x0) * 3 * sizeof(float));
        for (int x = 0; x < x0; x++) memcpy(out + row + x * 3, dil + srow, 3 * sizeof(float));
        int last = srow + (W - 1) * 3;
        for (int x = x1 > 0 ? x1 : 0; x < W; x++) memcpy(out + row + x * 3, dil + last, 3 * sizeof(float));
    }
}

// align the frame to the background: a local search from the previous shift when `tracked`, a full search
// otherwise or when the local one strays; result[0..1] = shift, `out` = aligned background
EXPORT(align) void align(int max_shift, int tracked, int pdx, int pdy) {
    int sx = 0, sy = 0, ok = tracked && descend(max_shift, pdx, pdy, &sx, &sy);
    if (!ok || iabs(sx - pdx) > 12 || iabs(sy - pdy) > 12) full_search(max_shift, &sx, &sy);
    result[0] = sx, result[1] = sy;
    shifted(sx, sy);
}

// ------------------------------------------------------------------ LED signal and blobs

static void cell_levels(int cell, double pct, int *gw_out, int *gh_out) {
    int gw = (W + cell - 1) / cell, gh = (H + cell - 1) / cell;
    uint32_t hist[256];
    for (int gy = 0; gy < gh; gy++)
        for (int gx = 0; gx < gw; gx++) {
            memset(hist, 0, sizeof(hist));
            int n = 0;
            int ye = (gy + 1) * cell < H ? (gy + 1) * cell : H, xe = (gx + 1) * cell < W ? (gx + 1) * cell : W;
            for (int y = gy * cell; y < ye; y += 2)
                for (int x = gx * cell, i = y * W + x; x < xe; x += 2, i += 2, n++) hist[val[i]]++;
            int k = 0;
            double acc = 0, target = pct * n;
            while (k < 255 && acc + hist[k] <= target) acc += hist[k++];
            grid[gy * gw + gx] = k;
        }
    *gw_out = gw, *gh_out = gh;
}

static double clampd(double v, double lo, double hi) { return v < lo ? lo : v > hi ? hi : v; }

// Per-pixel LED signal into `val`: max channel of (frame - background, if use_bg), minus the local level of
// that, zeroed below threshold. The local level (a low percentile over 32 px cells, interpolated) removes broad
// brightening that isn't an LED: the LEDs lighting up the tree and walls around them, and the camera
// re-exposing when they switch on.
EXPORT(led_signal) void led_signal(double threshold, int use_bg) {
    int n = W * H;
    if (use_bg)
        for (int p = 0, i = 0, j = 0; p < n; p++, i += 4, j += 3) {
            double r = frame[i] - (double)out[j], g = frame[i + 1] - (double)out[j + 1], b = frame[i + 2] - (double)out[j + 2];
            double m = r > g ? (r > b ? r : b) : g > b ? g : b;
            val[p] = m > 0 ? (uint8_t)m : 0;
        }
    else
        for (int p = 0, i = 0; p < n; p++, i += 4) {
            int r = frame[i], g = frame[i + 1], b = frame[i + 2];
            val[p] = r > g ? (r > b ? r : b) : g > b ? g : b;
        }
    const int cell = 32;
    int gw, gh;
    cell_levels(cell, 0.3, &gw, &gh);
    for (int y = 0; y < H; y++) {
        double fy = clampd((y + 0.5) / cell - 0.5, 0, gh - 1);
        int y0 = (int)floor(fy), y1 = y0 + 1 < gh - 1 ? y0 + 1 : gh - 1;
        double ty = fy - y0;
        int row = y * W;
        for (int x = 0; x < W; x++) {
            int v0 = val[row + x];
            if (v0 <= threshold) {
                val[row + x] = 0;
                continue;
            }
            double fx = clampd((x + 0.5) / cell - 0.5, 0, gw - 1);
            int x0 = (int)floor(fx), x1 = x0 + 1 < gw - 1 ? x0 + 1 : gw - 1;
            double tx = fx - x0;
            double a = grid[y0 * gw + x0] * (1 - tx) + grid[y0 * gw + x1] * tx;
            double b = grid[y1 * gw + x0] * (1 - tx) + grid[y1 * gw + x1] * tx;
            double v = v0 - (a * (1 - ty) + b * ty);
            val[row + x] = v > threshold ? (uint8_t)v : 0;
        }
    }
}

// connected components of `val` with an area in [min_area, max_area]; returns the blob count (-1 when they
// don't fit), blobs in `blobs` as weighted centroid x, y, area, peak
EXPORT(detect_blobs) int detect_blobs(double threshold, int min_area, int max_area) {
    int n = W * H, count = 0;
    memset(visited, 0, n);
    for (int p = 0; p < n; p++) {
        if (!val[p] || visited[p]) continue;
        int sp = 0;
        stack[sp++] = p;
        visited[p] = 1;
        double sw = 0, sx = 0, sy = 0;
        int area = 0, peak = 0;
        while (sp > 0) {
            int q = stack[--sp];
            int x = q % W, y = q / W;
            double v = val[q] - threshold + 1;
            sw += v;
            sx += v * x;
            sy += v * y;
            area++;
            if (val[q] > peak) peak = val[q];
            if (x > 0 && val[q - 1] && !visited[q - 1]) { visited[q - 1] = 1; stack[sp++] = q - 1; }
            if (x < W - 1 && val[q + 1] && !visited[q + 1]) { visited[q + 1] = 1; stack[sp++] = q + 1; }
            if (y > 0 && val[q - W] && !visited[q - W]) { visited[q - W] = 1; stack[sp++] = q - W; }
            if (y < H - 1 && val[q + W] && !visited[q + W]) { visited[q + W] = 1; stack[sp++] = q + W; }
        }
        if (area >= min_area && area <= max_area) {
            if (count >= blob_cap) return -1;
            double *b = &blobs[count++ * 4];
            b[0] = sx / sw + 0.5, b[1] = sy / sw + 0.5, b[2] = area, b[3] = peak;
        }
    }
    return count;
}

// ------------------------------------------------------------------ measurement

// k-th smallest of a[0..n) (reorders a)
static double select_kth(double *a, int n, int k) {
    int lo = 0, hi = n - 1;
    while (lo < hi) {
        double pivot = a[(lo + hi) >> 1];
        int i = lo, j = hi;
        while (i <= j) {
            while (a[i] < pivot) i++;
            while (a[j] > pivot) j--;
            if (i <= j) { double t = a[i]; a[i] = a[j]; a[j] = t; i++, j--; }
        }
        if (k <= j) hi = j;
        else if (k >= i) lo = i;
        else break;
    }
    return a[k];
}

static double sq(double v) { return v * v; }

// Mean background-subtracted RGB in a disc around each of the n points in `pts` (x, y, radius), into `colors`.
// With a background, the light the LEDs throw on their surroundings (the 25th percentile of a ring around the
// disc) is subtracted.
EXPORT(measure) void measure(int n, int use_bg) {
    static double rv[3][16384];
    for (int i = 0; i < n; i++) {
        double px = pts[i * 3], py = pts[i * 3 + 1], r = pts[i * 3 + 2], r2 = r * r;
        int x0 = (int)fmax(0, floor(px - r)), x1 = (int)fmin(W - 1, ceil(px + r));
        int y0 = (int)fmax(0, floor(py - r)), y1 = (int)fmin(H - 1, ceil(py + r));
        double R = 0, G = 0, B = 0;
        int cnt = 0;
        for (int y = y0; y <= y1; y++)
            for (int x = x0; x <= x1; x++) {
                if (sq(x + 0.5 - px) + sq(y + 0.5 - py) > r2) continue;
                int p = y * W + x;
                double rr = frame[p * 4], gg = frame[p * 4 + 1], bb = frame[p * 4 + 2];
                if (use_bg) {
                    rr -= out[p * 3];
                    gg -= out[p * 3 + 1];
                    bb -= out[p * 3 + 2];
                }
                R += rr > 0 ? rr : 0;
                G += gg > 0 ? gg : 0;
                B += bb > 0 ? bb : 0;
                cnt++;
            }
        float *o = &colors[i * 3];
        o[0] = o[1] = o[2] = 0;
        if (cnt) {
            o[0] = R / cnt;
            o[1] = G / cnt;
            o[2] = B / cnt;
        }
        if (use_bg && cnt) {
            double ra = r + 2, rb = r + 5;
            int m = 0;
            for (int y = (int)fmax(0, floor(py - rb)); y <= (int)fmin(H - 1, ceil(py + rb)); y++)
                for (int x = (int)fmax(0, floor(px - rb)); x <= (int)fmin(W - 1, ceil(px + rb)); x++) {
                    double d2 = sq(x + 0.5 - px) + sq(y + 0.5 - py);
                    if (d2 < ra * ra || d2 > rb * rb) continue;
                    int p = y * W + x;
                    if (m < 16384) {
                        rv[0][m] = frame[p * 4] - (double)out[p * 3];
                        rv[1][m] = frame[p * 4 + 1] - (double)out[p * 3 + 1];
                        rv[2][m] = frame[p * 4 + 2] - (double)out[p * 3 + 2];
                    }
                    m++;
                }
            if (m > 16384) m = 16384;
            if (m * 3 >= 24)
                for (int c = 0; c < 3; c++) {
                    double lvl = select_kth(rv[c], m, (int)floor(0.25 * (m - 1)));
                    if (lvl > 0) {
                        double v = (double)o[c] - lvl;
                        o[c] = v > 0 ? v : 0;
                    }
                }
        }
    }
}

// sum of above-threshold brightness (max channel, minus the background's if use_bg) over a 2-px grid
EXPORT(lit_energy) double lit_energy(double thr, int use_bg) {
    double e = 0;
    for (int y = 0; y < H; y += 2)
        for (int x = 0; x < W; x += 2) {
            int p = y * W + x, i = p * 4;
            int mi = frame[i] > frame[i + 1] ? frame[i] : frame[i + 1];
            if (frame[i + 2] > mi) mi = frame[i + 2];
            double m = mi;
            if (use_bg) {
                float a = out[p * 3] > out[p * 3 + 1] ? out[p * 3] : out[p * 3 + 1];
                if (out[p * 3 + 2] > a) a = out[p * 3 + 2];
                m -= a;
            }
            if (m > thr) e += m - thr;
        }
    return e;
}
