// "On air": an app on the PC is using the microphone or camera. Shown as a red bar
// in the empty margin above every page, so it covers nothing, or as a red sign over
// the whole screen that a tap takes down to the bar until the next call.
#include <stdio.h>
#include <string.h>

#include "display.h"
#include "icons.h"
#include "ui.h"
#include "ui_internal.h"

#define COL_ON_AIR 0xc92a2a   // dark enough for white text
#define BAR_H 18              // fits the pages' top padding (PAD)

static hub_on_air_t s_now;
static lv_obj_t *s_bar, *s_bar_icon, *s_bar_text;
static lv_obj_t *s_sign, *s_sign_icon, *s_sign_app;
static lv_timer_t *s_awake;
static bool s_tapped;         // the sign was tapped away during this call

static void show(lv_obj_t *o, bool on)
{
    if (on) lv_obj_remove_flag(o, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN);
}

static lv_obj_t *red(lv_obj_t *parent, int x, int w, int h)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_size(o, w, h);
    lv_obj_set_pos(o, x, 0);
    lv_obj_set_style_bg_color(o, lv_color_hex(COL_ON_AIR), 0);
    lv_obj_set_style_bg_opa(o, LV_OPA_COVER, 0);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_SCROLLABLE);
    return o;
}

static void apply(void);

static void sign_tapped(lv_event_t *e)
{
    (void)e;
    s_tapped = true;
    apply();
}

// The sign is for the room, so it stays lit while it's up.
static void awake_cb(lv_timer_t *t)
{
    (void)t;
    display_wake();
}

static void build(void)
{
    s_bar = red(lv_screen_active(), g_nav == NAV_LEFT ? RAIL_W : 0, PAGE_W, BAR_H);
    lv_obj_remove_flag(s_bar, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_set_flex_flow(s_bar, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(s_bar, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(s_bar, 8, 0);
    s_bar_icon = ui_label(s_bar, g_icon_20, 0xffffff, ICON_MIC);
    lv_obj_t *on_air = ui_label(s_bar, g_font_14, 0xffffff, "ON AIR");
    lv_obj_set_style_text_letter_space(on_air, 2, 0);
    s_bar_text = ui_label(s_bar, g_font_14, 0xffffff, "");

    s_sign = red(lv_layer_top(), 0, 800, 480);
    lv_obj_add_flag(s_sign, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(s_sign, sign_tapped, LV_EVENT_CLICKED, NULL);
    s_sign_icon = ui_label(s_sign, g_icon_80, 0xffffff, ICON_MIC);
    lv_obj_align(s_sign_icon, LV_ALIGN_CENTER, 0, -130);
    lv_obj_t *big = ui_label(s_sign, g_font_clock, 0xffffff, "ON AIR");
    lv_obj_align(big, LV_ALIGN_CENTER, 0, -8);
    s_sign_app = ui_label(s_sign, g_font_32, 0xffffff, "");
    lv_obj_align(s_sign_app, LV_ALIGN_CENTER, 0, 96);
    lv_obj_align(ui_label(s_sign, g_font_16, 0xffffff, "Tap to hide"), LV_ALIGN_BOTTOM_MID, 0, -24);

    show(s_bar, false);
    show(s_sign, false);
    s_awake = lv_timer_create(awake_cb, 1000, NULL);
    lv_timer_pause(s_awake);
}

static void apply(void)
{
    bool on = s_now.on && g_pc_online;
    bool sign = on && s_now.full && !s_tapped;
    if (!s_bar) {
        if (!on) return;
        build();
    }
    if (on) {
        char text[96];
        const char *what = s_now.cam && s_now.mic ? "camera and microphone" : s_now.cam ? "camera" : "microphone";
        snprintf(text, sizeof(text), "%s%s%s", s_now.app, s_now.app[0] ? ": " : "", what);
        lv_label_set_text(s_bar_text, text);
        lv_label_set_text(s_bar_icon, s_now.cam ? ICON_VIDEOCAM : ICON_MIC);
        lv_label_set_text(s_sign_icon, s_now.cam ? ICON_VIDEOCAM : ICON_MIC);
        lv_label_set_text(s_sign_app, s_now.app);
    }
    show(s_bar, on && !sign);
    if (sign && lv_obj_has_flag(s_sign, LV_OBJ_FLAG_HIDDEN)) {
        ui_saver_show(false);
        lv_obj_move_foreground(s_sign);
        display_wake();
        lv_timer_resume(s_awake);
    } else if (!sign) {
        lv_timer_pause(s_awake);
    }
    show(s_sign, sign);
}

void ui_set_on_air(const hub_on_air_t *a)
{
    if (!a->on) s_tapped = false;   // the next call gets the sign again
    s_now = *a;
    apply();
}

void on_air_refresh(void)
{
    apply();
}
