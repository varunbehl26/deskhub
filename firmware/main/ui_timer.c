// Timer page: presets, a countdown ring, start/pause and reset, and a Pomodoro mode
// that steps through focus sessions and breaks. It runs on the board alone, so it
// works without the PC; the companion only sets the lengths and is told when a focus
// session runs, to keep Windows quiet. While it runs, the rail tab shows the time
// left; when it ends, a full-screen card asks for a tap.
#include <stdio.h>
#include <string.h>

#include "display.h"
#include "esp_timer.h"
#include "hub_server.h"
#include "icons.h"
#include "nvs.h"
#include "ui_internal.h"

#define RING 300
static const int PRESETS[] = {1, 5, 10, 15, 25, 45};
#define N_PRESETS ((int)(sizeof(PRESETS) / sizeof(PRESETS[0])))

typedef enum { T_IDLE, T_RUNNING, T_PAUSED } tstate_t;
enum { P_FOCUS, P_SHORT, P_LONG, P_COUNT };
static const char *const PHASE_NAME[P_COUNT] = {"Focus", "Short break", "Long break"};
#define MAX_ROUNDS 8

static tstate_t s_state = T_IDLE;
static int s_total = 25 * 60;   // seconds the timer was set to
static int64_t s_end_us;        // when running: esp_timer time it ends
static int s_left = 25 * 60;    // when idle or paused: seconds left

static lv_obj_t *s_arc, *s_time, *s_status, *s_go, *s_go_lbl, *s_preset[N_PRESETS];
static lv_obj_t *s_done, *s_done_title, *s_done_sub, *s_done_left, *s_done_right;

// Pomodoro. The lengths, the mode and today's count are kept in NVS.
static bool s_pomo;                          // Pomodoro mode, not the plain timer
static int s_phase = P_FOCUS;
static int s_round;                          // focus sessions finished since the last long break
static int s_len[P_COUNT] = {25, 5, 15};     // minutes
static int s_every = 4;                      // a long break after this many sessions
static int s_today, s_today_date;            // finished today, and the day that was
static bool s_told_focus;                    // what the companion was last told
static lv_obj_t *s_mode_btn[2], *s_timer_box, *s_pomo_box, *s_phase_btn[P_COUNT], *s_phase_min[P_COUNT];
static lv_obj_t *s_dot[MAX_ROUNDS], *s_today_lbl;
static lv_timer_t *s_tick;

static int seconds_left(void)
{
    if (s_state != T_RUNNING) return s_left;
    int64_t us = s_end_us - esp_timer_get_time();
    return us <= 0 ? 0 : (int)((us + 999999) / 1000000);
}

static void fmt_mmss(char *buf, size_t n, int s)
{
    if (s >= 3600) snprintf(buf, n, "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60);
    else snprintf(buf, n, "%d:%02d", s / 60, s % 60);
}

// The day as one number, 0 until the clock is set.
static int date_now(void)
{
    time_t now = time(NULL);
    struct tm tm;
    localtime_r(&now, &tm);
    return tm.tm_year < 120 ? 0 : tm.tm_year * 400 + tm.tm_yday;
}

static int today_count(void)
{
    return s_today_date == date_now() ? s_today : 0;
}

static void save(void)
{
    nvs_handle_t h;
    if (nvs_open("hub", NVS_READWRITE, &h) != ESP_OK) return;
    int32_t v[] = {s_pomo, s_len[P_FOCUS], s_len[P_SHORT], s_len[P_LONG], s_every, s_today, s_today_date};
    nvs_set_blob(h, "pomo", v, sizeof(v));
    nvs_commit(h);
    nvs_close(h);
}

static bool lengths_ok(int focus, int brk, int long_brk, int every)
{
    return focus >= 1 && focus <= 180 && brk >= 1 && brk <= 60 && long_brk >= 1 && long_brk <= 120 &&
           every >= 2 && every <= MAX_ROUNDS;
}

static void load(void)
{
    nvs_handle_t h;
    if (nvs_open("hub", NVS_READONLY, &h) != ESP_OK) return;
    int32_t v[7];
    size_t len = sizeof(v);
    if (nvs_get_blob(h, "pomo", v, &len) == ESP_OK && len == sizeof(v) && lengths_ok(v[1], v[2], v[3], v[4])) {
        s_pomo = v[0];
        for (int i = 0; i < P_COUNT; i++) s_len[i] = v[1 + i];
        s_every = v[4];
        s_today = v[5];
        s_today_date = v[6];
    }
    nvs_close(h);
}

// Tell the companion when a focus session runs (and for how long, in case the link
// drops before it ends).
static void tell_focus(bool again)
{
    bool on = s_pomo && s_phase == P_FOCUS && s_state == T_RUNNING;
    if (on == s_told_focus && !again) return;
    s_told_focus = on;
    char buf[64];
    snprintf(buf, sizeof(buf), "{\"type\":\"focus\",\"on\":%s,\"left\":%d}", on ? "true" : "false", on ? seconds_left() : 0);
    hub_server_send(buf);
}

static void set_phase(int phase)
{
    s_phase = phase;
    if (phase == P_FOCUS && s_round >= s_every) s_round = 0;
    s_total = s_left = s_len[phase] * 60;
}

static void show(lv_obj_t *o, bool on)
{
    if (on) lv_obj_remove_flag(o, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN);
}

static void mark(lv_obj_t *btn, bool sel)
{
    lv_obj_set_style_border_color(btn, lv_color_hex(sel ? COL_ACCENT : COL_BORDER), 0);
    for (int i = 0; i < (int)lv_obj_get_child_count(btn); i++) {
        lv_obj_set_style_text_color(lv_obj_get_child(btn, i), lv_color_hex(sel ? COL_TEXT : COL_MUTED), 0);
    }
}

static void refresh_pomo(void)
{
    char buf[24];
    for (int i = 0; i < 2; i++) {
        bool sel = s_pomo == (i == 1);
        lv_obj_set_style_bg_color(s_mode_btn[i], lv_color_hex(sel ? COL_ACCENT : COL_CARD_HI), 0);
        lv_obj_set_style_text_color(lv_obj_get_child(s_mode_btn[i], 0),
                                    lv_color_hex(sel ? COL_ON_ACCENT : s_state == T_IDLE ? COL_MUTED : COL_DIM), 0);
    }
    show(s_timer_box, !s_pomo);
    show(s_pomo_box, s_pomo);
    lv_obj_set_style_arc_color(s_arc, lv_color_hex(s_pomo && s_phase != P_FOCUS ? COL_GOOD : COL_ACCENT),
                               LV_PART_INDICATOR);
    if (!s_pomo) return;
    for (int i = 0; i < P_COUNT; i++) {
        snprintf(buf, sizeof(buf), "%d", s_len[i]);
        lv_label_set_text(s_phase_min[i], buf);
        mark(s_phase_btn[i], i == s_phase);
    }
    for (int i = 0; i < MAX_ROUNDS; i++) {
        show(s_dot[i], i < s_every);
        lv_obj_set_style_bg_color(s_dot[i], lv_color_hex(i < s_round ? COL_ACCENT : COL_PRESSED), 0);
    }
    snprintf(buf, sizeof(buf), "%d today", today_count());
    lv_label_set_text(s_today_lbl, buf);
    if (s_state == T_PAUSED) return;
    if (s_phase == P_FOCUS) snprintf(buf, sizeof(buf), "Focus %d of %d", s_round + 1, s_every);
    else strlcpy(buf, PHASE_NAME[s_phase], sizeof(buf));
    lv_label_set_text(s_status, buf);
}

static void refresh(void)
{
    int left = seconds_left();
    char buf[16];
    fmt_mmss(buf, sizeof(buf), left);
    lv_label_set_text(s_time, buf);
    // The ring empties as time runs out (1000 steps so it moves smoothly).
    lv_arc_set_value(s_arc, s_total > 0 ? (int)(1000LL * left / s_total) : 0);

    static const char *status[] = {"Ready", "Running", "Paused"};
    lv_label_set_text(s_status, status[s_state]);
    lv_label_set_text(s_go_lbl, s_state == T_RUNNING ? ICON_PAUSE : ICON_PLAY_ARROW);
    for (int i = 0; i < N_PRESETS; i++) {
        mark(s_preset[i], PRESETS[i] * 60 == s_total);
    }
    refresh_pomo();
    tell_focus(false);

    // Countdown on the rail tab while the timer is set, the icon otherwise.
    if (s_state == T_IDLE) ui_rail_set_text(PAGE_TIMER, NULL);
    else ui_rail_set_text(PAGE_TIMER, buf);
}

static void set_done(const char *title, const char *sub, const char *left, const char *right)
{
    lv_label_set_text(s_done_title, title);
    lv_label_set_text(s_done_sub, sub);
    lv_label_set_text(lv_obj_get_child(s_done_left, 0), left);
    lv_label_set_text(lv_obj_get_child(s_done_right, 0), right);
}

// A phase ran out: count it, line up the next one and offer to start it.
static void pomo_done(void)
{
    char buf[64];
    if (s_phase == P_FOCUS) {
        s_today = today_count() + 1;
        s_today_date = date_now();
        s_round++;
        set_phase(s_round >= s_every ? P_LONG : P_SHORT);
        save();
        snprintf(buf, sizeof(buf), "%d today. Time for a %d-minute break.", s_today, s_len[s_phase]);
        set_done("Focus done", buf, "Not now", "Start break");
    } else {
        set_phase(P_FOCUS);
        snprintf(buf, sizeof(buf), "Next: focus %d of %d", s_round + 1, s_every);
        set_done("Break's over", buf, "Not now", "Start focus");
    }
}

static void show_done(void)
{
    char buf[48];
    if (s_pomo) {
        lv_obj_remove_flag(s_done, LV_OBJ_FLAG_HIDDEN);
        lv_obj_move_foreground(s_done);
        display_wake();
        return;
    }
    if (s_total % 60 == 0) snprintf(buf, sizeof(buf), "%d-minute timer", s_total / 60);
    else snprintf(buf, sizeof(buf), "%d-second timer", s_total);
    set_done("Time's up", buf, "Again", "Done");
    lv_obj_remove_flag(s_done, LV_OBJ_FLAG_HIDDEN);
    lv_obj_move_foreground(s_done);
    display_wake();
}

static void tick_cb(lv_timer_t *t)
{
    (void)t;
    static int s_last = -1;
    if (s_state != T_RUNNING) return;
    int left = seconds_left();
    if (left == s_last) return;   // redraw once per second, not every tick
    s_last = left;
    if (left <= 0) {
        s_state = T_IDLE;
        s_left = s_total;
        lv_timer_pause(s_tick);
        if (s_pomo) pomo_done();
        refresh();
        show_done();
        return;
    }
    refresh();
}

static void start(void)
{
    s_end_us = esp_timer_get_time() + (int64_t)s_left * 1000000;
    s_state = T_RUNNING;
    lv_timer_resume(s_tick);
    tell_focus(true);
}

static void go_cb(lv_event_t *e)
{
    (void)e;
    if (s_state == T_RUNNING) {
        s_left = seconds_left();
        s_state = T_PAUSED;
        lv_timer_pause(s_tick);
    } else {
        start();
    }
    refresh();
}

static void reset_cb(lv_event_t *e)
{
    (void)e;
    // A second reset starts the Pomodoro cycle over.
    if (s_pomo && s_state == T_IDLE) {
        s_round = 0;
        set_phase(P_FOCUS);
    }
    s_state = T_IDLE;
    s_left = s_total;
    lv_timer_pause(s_tick);
    refresh();
}

static void preset_cb(lv_event_t *e)
{
    int min = (int)(intptr_t)lv_event_get_user_data(e);
    s_total = s_left = min * 60;
    bool was_running = s_state == T_RUNNING;
    s_state = T_IDLE;
    if (was_running) start();   // switching preset while running restarts it
    refresh();
}

static void phase_cb(lv_event_t *e)
{
    bool was_running = s_state == T_RUNNING;
    s_state = T_IDLE;
    set_phase((int)(intptr_t)lv_event_get_user_data(e));
    if (was_running) start();
    refresh();
}

static void set_mode(bool pomo)
{
    s_pomo = pomo;
    if (pomo) set_phase(s_phase);
    else s_total = s_left = 25 * 60;
}

static void mode_cb(lv_event_t *e)
{
    bool pomo = (bool)(intptr_t)lv_event_get_user_data(e);
    if (pomo == s_pomo || s_state != T_IDLE) return;   // one countdown: reset it first
    set_mode(pomo);
    save();
    refresh();
}

void timer_set_pomodoro(int focus, int brk, int long_brk, int every)
{
    if (!lengths_ok(focus, brk, long_brk, every)) return;
    if (focus == s_len[P_FOCUS] && brk == s_len[P_SHORT] && long_brk == s_len[P_LONG] && every == s_every) return;
    s_len[P_FOCUS] = focus;
    s_len[P_SHORT] = brk;
    s_len[P_LONG] = long_brk;
    s_every = every;
    if (s_round >= every) s_round = 0;
    if (s_pomo && s_state == T_IDLE) set_phase(s_phase);   // a running one keeps its length
    save();
    refresh();
}

void timer_pc_online(void)
{
    tell_focus(true);
}

void timer_minute(void)
{
    if (s_pomo) refresh_pomo();   // "today" starts over at midnight
}

static void done_dismiss_cb(lv_event_t *e)
{
    (void)e;
    lv_obj_add_flag(s_done, LV_OBJ_FLAG_HIDDEN);
}

static void done_again_cb(lv_event_t *e)
{
    (void)e;
    lv_obj_add_flag(s_done, LV_OBJ_FLAG_HIDDEN);
    s_left = s_total;
    start();
    refresh();
}

// Left button: Again, or Not now after a Pomodoro phase. Right: Done, or start the next.
static void done_left_cb(lv_event_t *e)
{
    if (s_pomo) done_dismiss_cb(e);
    else done_again_cb(e);
}

static void done_right_cb(lv_event_t *e)
{
    if (s_pomo) done_again_cb(e);   // the next phase is already lined up
    else done_dismiss_cb(e);
}

static lv_obj_t *pill(lv_obj_t *parent, int w, int h, uint32_t bg, const lv_font_t *font, const char *text,
                      lv_event_cb_t cb, void *user)
{
    lv_obj_t *b = lv_button_create(parent);
    lv_obj_remove_style_all(b);
    lv_obj_set_size(b, w, h);
    lv_obj_set_style_radius(b, h / 2, 0);
    lv_obj_set_style_bg_color(b, lv_color_hex(bg), 0);
    lv_obj_set_style_bg_opa(b, LV_OPA_COVER, 0);
    lv_obj_set_style_border_color(b, lv_color_hex(COL_BORDER), 0);
    lv_obj_set_style_border_width(b, bg == COL_ACCENT ? 0 : 1, 0);
    lv_obj_set_style_bg_color(b, lv_color_hex(COL_ACCENT_PRESSED), LV_STATE_PRESSED);
    lv_obj_set_ext_click_area(b, 6);
    lv_obj_t *l = ui_label(b, font, bg == COL_ACCENT ? COL_BG : COL_TEXT, text);
    lv_obj_center(l);
    lv_obj_add_event_cb(b, cb, LV_EVENT_CLICKED, user);
    return b;
}

static void build_done(void)
{
    s_done = lv_obj_create(lv_layer_top());
    lv_obj_remove_style_all(s_done);
    lv_obj_set_size(s_done, 800, 480);
    lv_obj_set_style_bg_color(s_done, lv_color_hex(COL_BG), 0);
    lv_obj_set_style_bg_opa(s_done, LV_OPA_COVER, 0);
    lv_obj_add_flag(s_done, LV_OBJ_FLAG_CLICKABLE | LV_OBJ_FLAG_HIDDEN);
    lv_obj_remove_flag(s_done, LV_OBJ_FLAG_SCROLLABLE);

    lv_obj_t *card = ui_card(s_done);
    lv_obj_set_size(card, 560, 360);
    lv_obj_center(card);
    lv_obj_set_style_border_color(card, lv_color_hex(COL_GOOD), 0);
    lv_obj_set_style_border_width(card, 2, 0);
    lv_obj_set_style_pad_all(card, 32, 0);

    lv_obj_t *icon = ui_label(card, g_icon_80, COL_GOOD, ICON_TIMER);
    lv_obj_align(icon, LV_ALIGN_TOP_MID, 0, 0);
    s_done_title = ui_label(card, g_font_48, COL_TEXT, "");
    lv_obj_align(s_done_title, LV_ALIGN_TOP_MID, 0, 96);
    s_done_sub = ui_label(card, g_font_20, COL_MUTED, "");
    lv_obj_align(s_done_sub, LV_ALIGN_TOP_MID, 0, 156);

    s_done_left = pill(card, 220, 64, COL_CARD_HI, g_font_24, "Again", done_left_cb, NULL);
    lv_obj_align(s_done_left, LV_ALIGN_BOTTOM_LEFT, 0, 0);
    s_done_right = pill(card, 220, 64, COL_ACCENT, g_font_24, "Done", done_right_cb, NULL);
    lv_obj_align(s_done_right, LV_ALIGN_BOTTOM_RIGHT, 0, 0);
}

static lv_obj_t *box(lv_obj_t *parent, int y, int w, int h)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_size(o, w, h);
    lv_obj_set_pos(o, 0, y);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_SCROLLABLE);
    return o;
}

// The three phases with their minutes, then the rounds so far and today's count.
static void build_pomo(lv_obj_t *card, int y, int w, int h)
{
    s_pomo_box = box(card, y, w, h);
    const int foot = 24, gap = 10, bh = (h - foot - 3 * gap) / 3;
    for (int i = 0; i < P_COUNT; i++) {
        lv_obj_t *b = s_phase_btn[i] = pill(s_pomo_box, w, bh, COL_CARD_HI, g_font_20, PHASE_NAME[i], phase_cb,
                                            (void *)(intptr_t)i);
        lv_obj_set_style_radius(b, 16, 0);
        lv_obj_set_pos(b, 0, i * (bh + gap));
        lv_obj_align(lv_obj_get_child(b, 0), LV_ALIGN_LEFT_MID, 16, 0);
        s_phase_min[i] = ui_label(b, g_font_24, COL_MUTED, "");
        lv_obj_align(s_phase_min[i], LV_ALIGN_RIGHT_MID, -16, 0);
    }
    for (int i = 0; i < MAX_ROUNDS; i++) {
        lv_obj_t *d = s_dot[i] = box(s_pomo_box, h - foot / 2 - 6, 12, 12);
        lv_obj_set_x(d, 4 + i * 18);
        lv_obj_set_style_radius(d, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_bg_opa(d, LV_OPA_COVER, 0);
    }
    s_today_lbl = ui_label(s_pomo_box, g_font_16, COL_MUTED, "");
    lv_obj_align(s_today_lbl, LV_ALIGN_BOTTOM_RIGHT, -4, -2);
}

void timer_page_create(lv_obj_t *page)
{
    load();
    if (s_pomo) set_phase(P_FOCUS);

    // Left: the ring with the time in it.
    lv_obj_t *left = ui_card(page);
    lv_obj_set_size(left, 400, CONTENT_H);
    lv_obj_set_pos(left, 0, 0);

    s_arc = lv_arc_create(left);
    lv_obj_set_size(s_arc, RING, RING);
    lv_obj_align(s_arc, LV_ALIGN_CENTER, 0, -10);
    lv_arc_set_rotation(s_arc, 270);
    lv_arc_set_bg_angles(s_arc, 0, 360);
    lv_arc_set_range(s_arc, 0, 1000);
    lv_obj_remove_style(s_arc, NULL, LV_PART_KNOB);
    lv_obj_remove_flag(s_arc, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_style_arc_width(s_arc, 16, LV_PART_MAIN);
    lv_obj_set_style_arc_width(s_arc, 16, LV_PART_INDICATOR);
    lv_obj_set_style_arc_rounded(s_arc, true, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(s_arc, lv_color_hex(COL_CARD_HI), LV_PART_MAIN);
    lv_obj_set_style_arc_color(s_arc, lv_color_hex(COL_ACCENT), LV_PART_INDICATOR);

    s_time = ui_label(left, ui_timer_font(), COL_TEXT, "");
    lv_obj_align_to(s_time, s_arc, LV_ALIGN_CENTER, 0, -10);
    s_status = ui_label(left, g_font_20, COL_MUTED, "");
    lv_obj_align_to(s_status, s_arc, LV_ALIGN_CENTER, 0, 50);
    lv_obj_set_style_text_align(s_time, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_width(s_time, RING - 40);
    lv_obj_set_style_text_align(s_status, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_width(s_status, RING - 40);
    lv_obj_align_to(s_time, s_arc, LV_ALIGN_CENTER, 0, -10);
    lv_obj_align_to(s_status, s_arc, LV_ALIGN_CENTER, 0, 50);

    // Right: presets, then start/pause and reset.
    const int rx = 412, rw = CONTENT_W - rx;
    lv_obj_t *right = ui_card(page);
    lv_obj_set_size(right, rw, CONTENT_H);
    lv_obj_set_pos(right, rx, 0);
    // Timer or Pomodoro, then that mode's choices down to the buttons.
    const int w = rw - 34, mode_h = 36, mid_y = mode_h + 14, mid_h = CONTENT_H - 34 - mid_y - 88 - 16;
    static const char *const modes[] = {"Timer", "Pomodoro"};
    const int mode_w[] = {w * 42 / 100, w - w * 42 / 100 - 8};
    for (int i = 0; i < 2; i++) {
        s_mode_btn[i] = pill(right, mode_w[i], mode_h, COL_CARD_HI, g_font_16, modes[i], mode_cb, (void *)(intptr_t)i);
        lv_obj_set_pos(s_mode_btn[i], i ? mode_w[0] + 8 : 0, 0);
    }
    s_timer_box = box(right, mid_y, w, mid_h);
    build_pomo(right, mid_y, w, mid_h);
    const int bw = (w - 12) / 2, bh = (mid_h - 24) / 3;
    for (int i = 0; i < N_PRESETS; i++) {
        char buf[8];
        snprintf(buf, sizeof(buf), "%d", PRESETS[i]);
        s_preset[i] = pill(s_timer_box, bw, bh, COL_CARD_HI, g_font_24, buf, preset_cb,
                           (void *)(intptr_t)PRESETS[i]);
        lv_obj_set_style_radius(s_preset[i], 16, 0);
        lv_obj_set_pos(s_preset[i], (i % 2) * (bw + 12), (i / 2) * (bh + 12));
    }

    lv_obj_t *reset = ui_round_button(right, 72, COL_CARD, g_icon_32, ICON_REPLAY, reset_cb, NULL);
    lv_obj_align(reset, LV_ALIGN_BOTTOM_LEFT, 12, 0);
    s_go = ui_round_button(right, 88, COL_ACCENT, g_icon_48, ICON_PLAY_ARROW, go_cb, NULL);
    lv_obj_align(s_go, LV_ALIGN_BOTTOM_RIGHT, -12, 0);
    s_go_lbl = lv_obj_get_child(s_go, 0);
    lv_obj_set_style_text_color(s_go_lbl, lv_color_hex(COL_BG), 0);

    build_done();
    s_tick = lv_timer_create(tick_cb, 250, NULL);
    lv_timer_pause(s_tick);
    refresh();
}
