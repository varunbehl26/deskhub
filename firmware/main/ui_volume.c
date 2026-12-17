// Volume mixer: the PC's output volume across the top, a slider and mute button per
// app under it, and the output devices beside them. Windows does the mixing; the
// companion reports it about once a second and carries out what is changed here.
#include <stdio.h>
#include <string.h>

#include "esp_timer.h"
#include "hub_server.h"
#include "icons.h"
#include "ui_internal.h"

#define GAP 12
#define MASTER_H 96
#define DEV_W 224
#define SEND_EVERY_MS 100   // while a slider is dragged
#define HOLD_MS 1500        // after a change, ignore reports that may predate it

hub_mixer_t g_mixer;

typedef struct {
    int id;                 // 0 = the output itself
    lv_obj_t *row, *name, *slider, *pct, *btn;
    bool mute;
    int64_t sent_ms, hold_until;
} strip_t;

static lv_obj_t *s_body, *s_empty, *s_empty_msg, *s_empty_sub;
static lv_obj_t *s_apps, *s_no_apps, *s_devs;
static strip_t s_master, s_strip[HUB_MIX_APPS];
static lv_obj_t *s_dev[HUB_MIX_DEVICES], *s_dev_name[HUB_MIX_DEVICES];
static int s_dev_id[HUB_MIX_DEVICES];
static lv_timer_t *s_recheck;
static int64_t s_dev_hold;
static int s_list_h;        // height the app rows and the device buttons share out

static int64_t now_ms(void)
{
    return esp_timer_get_time() / 1000;
}

// Reports are ignored for a moment after a change. The companion only sends one when
// something changes, so show the latest again once that's over.
static int64_t hold(void)
{
    lv_timer_reset(s_recheck);
    lv_timer_resume(s_recheck);
    return now_ms() + HOLD_MS;
}

static void recheck_cb(lv_timer_t *t)
{
    lv_timer_pause(t);
    volume_refresh();
}

static void send(const char *cmd, int id, int value)
{
    char buf[96];
    snprintf(buf, sizeof(buf), "{\"type\":\"volume\",\"cmd\":\"%s\",\"id\":%d,\"value\":%d}", cmd, id, value);
    hub_server_send(buf);
}

static void show(lv_obj_t *o, bool on)
{
    if (on) lv_obj_remove_flag(o, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(o, LV_OBJ_FLAG_HIDDEN);
}

static void set_text(lv_obj_t *label, const char *text)
{
    if (strcmp(lv_label_get_text(label), text) != 0) lv_label_set_text(label, text);
}

static void show_pct(strip_t *s)
{
    char buf[8];
    snprintf(buf, sizeof(buf), "%d", (int)lv_slider_get_value(s->slider));
    set_text(s->pct, buf);
}

static void show_mute(strip_t *s, bool mute)
{
    s->mute = mute;
    lv_obj_t *icon = lv_obj_get_child(s->btn, 0);
    set_text(icon, mute ? ICON_VOLUME_OFF : ICON_VOLUME_UP);
    lv_obj_set_style_text_color(icon, lv_color_hex(mute ? COL_BAD : COL_TEXT), 0);
    uint32_t fill = mute ? COL_DIM : s->id == 0 ? COL_ACCENT : COL_TEXT;
    lv_obj_set_style_bg_color(s->slider, lv_color_hex(fill), LV_PART_INDICATOR);
    lv_obj_set_style_bg_color(s->slider, lv_color_hex(fill), LV_PART_KNOB);
}

static void slider_cb(lv_event_t *e)
{
    strip_t *s = lv_event_get_user_data(e);
    int64_t now = now_ms();
    show_pct(s);
    s->hold_until = hold();
    // Follow the finger without flooding the link; the release sends the final value.
    if (lv_event_get_code(e) == LV_EVENT_VALUE_CHANGED && now - s->sent_ms < SEND_EVERY_MS) return;
    s->sent_ms = now;
    send("set", s->id, lv_slider_get_value(s->slider));
}

static void mute_cb(lv_event_t *e)
{
    strip_t *s = lv_event_get_user_data(e);
    show_mute(s, !s->mute);
    s->hold_until = hold();
    send("mute", s->id, s->mute);
}

static void mark_device(int i, bool on)
{
    lv_obj_set_style_border_color(s_dev[i], lv_color_hex(on ? COL_ACCENT : COL_BORDER), 0);
    lv_obj_set_style_text_color(s_dev_name[i], lv_color_hex(on ? COL_TEXT : COL_MUTED), 0);
}

static void device_cb(lv_event_t *e)
{
    int i = (int)(intptr_t)lv_event_get_user_data(e);
    for (int k = 0; k < HUB_MIX_DEVICES; k++) mark_device(k, k == i);
    s_dev_hold = hold();
    send("device", s_dev_id[i], 0);
}

static lv_obj_t *plain(lv_obj_t *parent, int w, int h)
{
    lv_obj_t *o = lv_obj_create(parent);
    lv_obj_remove_style_all(o);
    lv_obj_set_size(o, w, h);
    lv_obj_remove_flag(o, LV_OBJ_FLAG_SCROLLABLE);
    return o;
}

// Mute button, then the name over the slider, then the percentage. h fits both lines.
static void strip_create(strip_t *s, lv_obj_t *parent, int w, int h, bool master)
{
    const int btn = master ? 56 : 48, pct_w = master ? 60 : 44, x = btn + 18;
    s->row = plain(parent, w, h);
    s->btn = ui_round_button(s->row, btn, COL_CARD_HI, master ? g_icon_32 : g_icon_24, ICON_VOLUME_UP, mute_cb, s);
    lv_obj_align(s->btn, LV_ALIGN_LEFT_MID, 0, 0);
    s->name = ui_label(s->row, master ? g_font_20 : g_font_16, COL_TEXT, "");
    ui_marquee(s->name);
    lv_obj_set_width(s->name, w - x - pct_w - 8);
    lv_obj_align(s->name, LV_ALIGN_LEFT_MID, x, master ? -18 : -13);
    s->pct = ui_label(s->row, master ? g_font_28 : g_font_20, COL_TEXT, "");
    lv_obj_set_width(s->pct, pct_w);
    lv_obj_set_style_text_align(s->pct, LV_TEXT_ALIGN_RIGHT, 0);
    lv_obj_align(s->pct, LV_ALIGN_RIGHT_MID, 0, 0);

    s->slider = lv_slider_create(s->row);
    lv_obj_set_size(s->slider, w - x - pct_w - 20, master ? 10 : 8);
    lv_obj_align(s->slider, LV_ALIGN_LEFT_MID, x + 6, master ? 16 : 13);
    lv_slider_set_range(s->slider, 0, 100);
    lv_obj_set_style_bg_color(s->slider, lv_color_hex(0x3a3f49), LV_PART_MAIN);
    lv_obj_set_style_bg_opa(s->slider, LV_OPA_COVER, LV_PART_MAIN);
    lv_obj_set_style_bg_opa(s->slider, LV_OPA_COVER, LV_PART_INDICATOR);
    lv_obj_set_style_bg_opa(s->slider, LV_OPA_COVER, LV_PART_KNOB);
    lv_obj_set_style_pad_all(s->slider, 6, LV_PART_KNOB);
    lv_obj_set_ext_click_area(s->slider, 14);
    lv_obj_add_event_cb(s->slider, slider_cb, LV_EVENT_VALUE_CHANGED, s);
    lv_obj_add_event_cb(s->slider, slider_cb, LV_EVENT_RELEASED, s);
    show_mute(s, false);
}

static void strip_fill(strip_t *s, const char *name, int vol, bool mute)
{
    set_text(s->name, name);
    if (lv_slider_is_dragged(s->slider) || now_ms() < s->hold_until) return;
    lv_slider_set_value(s->slider, vol, LV_ANIM_OFF);
    show_pct(s);
    if (mute != s->mute) show_mute(s, mute);
}

// A column that scrolls once its rows no longer fit.
static lv_obj_t *list_create(lv_obj_t *card, int y, int w, int h)
{
    lv_obj_t *l = plain(card, w, h);
    lv_obj_set_pos(l, 0, y);
    lv_obj_add_flag(l, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_set_scroll_dir(l, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(l, LV_SCROLLBAR_MODE_OFF);
    lv_obj_set_flex_flow(l, LV_FLEX_FLOW_COLUMN);
    return l;
}

static int share(int n, int gap, int min, int max)
{
    if (n < 1) return max;
    return LV_CLAMP(min, (s_list_h - (n - 1) * gap) / n, max);
}

void volume_page_create(lv_obj_t *page)
{
    s_recheck = lv_timer_create(recheck_cb, HOLD_MS + 100, NULL);
    lv_timer_pause(s_recheck);
    s_body = plain(page, CONTENT_W, CONTENT_H);
    lv_obj_t *top = ui_card(s_body);
    lv_obj_set_size(top, CONTENT_W, MASTER_H);
    s_master.id = 0;
    strip_create(&s_master, top, CONTENT_W - 34, MASTER_H - 34, true);

    const int y = MASTER_H + GAP, h = CONTENT_H - y, apps_w = CONTENT_W - DEV_W - GAP;
    s_list_h = h - 34 - 26;
    lv_obj_t *apps = ui_card(s_body);
    lv_obj_set_size(apps, apps_w, h);
    lv_obj_set_pos(apps, 0, y);
    ui_caption(apps, "APPS");
    s_apps = list_create(apps, 26, apps_w - 34, s_list_h);
    for (int i = 0; i < HUB_MIX_APPS; i++) {
        s_strip[i].id = -1;
        strip_create(&s_strip[i], s_apps, apps_w - 34, 56, false);
    }
    s_no_apps = ui_label(apps, g_font_20, COL_MUTED, "No apps are using sound");
    lv_obj_center(s_no_apps);

    lv_obj_t *dev = ui_card(s_body);
    lv_obj_set_size(dev, DEV_W, h);
    lv_obj_set_pos(dev, apps_w + GAP, y);
    ui_caption(dev, "OUTPUT");
    s_devs = list_create(dev, 26, DEV_W - 34, s_list_h);
    lv_obj_set_style_pad_row(s_devs, 8, 0);
    for (int i = 0; i < HUB_MIX_DEVICES; i++) {
        lv_obj_t *b = s_dev[i] = lv_button_create(s_devs);
        lv_obj_remove_style_all(b);
        lv_obj_set_size(b, DEV_W - 34, 48);
        lv_obj_set_style_radius(b, 12, 0);
        lv_obj_set_style_bg_color(b, lv_color_hex(COL_CARD_HI), 0);
        lv_obj_set_style_bg_color(b, lv_color_hex(COL_PRESSED), LV_STATE_PRESSED);
        lv_obj_set_style_bg_opa(b, LV_OPA_COVER, 0);
        lv_obj_set_style_border_width(b, 2, 0);
        s_dev_name[i] = ui_label(b, g_font_16, COL_MUTED, "");
        ui_marquee(s_dev_name[i]);
        lv_obj_set_width(s_dev_name[i], DEV_W - 34 - 24);
        lv_obj_set_style_text_align(s_dev_name[i], LV_TEXT_ALIGN_LEFT, 0);
        lv_obj_align(s_dev_name[i], LV_ALIGN_LEFT_MID, 10, 0);
        lv_obj_add_event_cb(b, device_cb, LV_EVENT_CLICKED, (void *)(intptr_t)i);
    }

    s_empty = plain(page, CONTENT_W, CONTENT_H);
    lv_obj_align(ui_label(s_empty, g_icon_80, COL_DIM, ICON_VOLUME_OFF), LV_ALIGN_CENTER, 0, -40);
    s_empty_msg = ui_label(s_empty, g_font_24, COL_MUTED, "");
    lv_obj_align(s_empty_msg, LV_ALIGN_CENTER, 0, 24);
    s_empty_sub = ui_label(s_empty, g_font_16, COL_DIM, "");
    lv_obj_align(s_empty_sub, LV_ALIGN_CENTER, 0, 56);
    volume_refresh();
}

static void fill_apps(const hub_mixer_t *m)
{
    // Rows can change places as apps start and stop: not under a finger.
    for (int i = 0; i < HUB_MIX_APPS; i++) {
        if (lv_slider_is_dragged(s_strip[i].slider)) return;
    }
    int row_h = share(m->app_count, 0, 56, 84);
    bool fits = row_h * m->app_count <= s_list_h;
    lv_obj_set_flex_align(s_apps, fits ? LV_FLEX_ALIGN_SPACE_EVENLY : LV_FLEX_ALIGN_START,
                          LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_START);
    for (int i = 0; i < HUB_MIX_APPS; i++) {
        strip_t *s = &s_strip[i];
        show(s->row, i < m->app_count);
        if (i >= m->app_count) {
            s->id = -1;
            continue;
        }
        const hub_mix_app_t *a = &m->apps[i];
        if (s->id != a->id) {
            s->id = a->id;
            s->hold_until = 0;   // that was about the app that had this row
        }
        lv_obj_set_height(s->row, row_h);
        lv_obj_set_style_text_color(s->name, lv_color_hex(a->active ? COL_TEXT : COL_MUTED), 0);
        strip_fill(s, a->name, a->vol, a->mute);
    }
    show(s_no_apps, m->app_count == 0);
}

static void fill_devices(const hub_mixer_t *m)
{
    if (now_ms() < s_dev_hold) return;
    static int s_on;
    lv_obj_t *on = NULL;
    int h = share(m->device_count, 8, 48, 98);
    for (int i = 0; i < HUB_MIX_DEVICES; i++) {
        show(s_dev[i], i < m->device_count);
        if (i >= m->device_count) continue;
        s_dev_id[i] = m->devices[i].id;
        lv_obj_set_height(s_dev[i], h);
        set_text(s_dev_name[i], m->devices[i].name);
        mark_device(i, m->devices[i].on);
        if (m->devices[i].on && s_dev_id[i] != s_on) {
            s_on = s_dev_id[i];
            on = s_dev[i];
        }
    }
    if (on) lv_obj_scroll_to_view(on, LV_ANIM_OFF);   // the one in use may be below the fold
}

void volume_refresh(void)
{
    const hub_mixer_t *m = &g_mixer;
    bool on = g_pc_online && m->valid && m->found;
    show(s_body, on);
    show(s_empty, !on);
    if (!on) {
        bool none = g_pc_online && m->valid;
        set_text(s_empty_msg, none ? "No sound output" : g_pc_online ? "Reading the volume" : "PC offline");
        set_text(s_empty_sub, none ? "Connect speakers or headphones to your PC"
                                   : g_pc_online ? "" : "Start the companion app on your PC");
        return;
    }
    const char *out = "Volume";
    for (int i = 0; i < m->device_count; i++) {
        if (m->devices[i].on) out = m->devices[i].name;
    }
    strip_fill(&s_master, out, m->vol, m->mute);
    fill_apps(m);
    fill_devices(m);
}
