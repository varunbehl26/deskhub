// Break reminder: a card over the lower half of any page after a long stretch at the
// PC. The companion decides when; the rest of the page stays usable around it.
#include <stdio.h>
#include <string.h>

#include "display.h"
#include "hub_server.h"
#include "icons.h"
#include "ui.h"
#include "ui_internal.h"

#define CARD_W 640
#define CARD_H 184
#define BTN_W 180
#define BTN_H 56

static lv_obj_t *s_card, *s_title, *s_text, *s_snooze;
static bool s_on;

static void answer_cb(lv_event_t *e)
{
    char buf[64];
    snprintf(buf, sizeof(buf), "{\"type\":\"break_action\",\"action\":\"%s\"}", (const char *)lv_event_get_user_data(e));
    hub_server_send(buf);
    s_on = false;
    lv_obj_add_flag(s_card, LV_OBJ_FLAG_HIDDEN);
}

static lv_obj_t *button(int x, uint32_t bg, uint32_t color, const char *text, const char *action)
{
    lv_obj_t *b = lv_button_create(s_card);
    lv_obj_remove_style_all(b);
    lv_obj_set_size(b, BTN_W, BTN_H);
    lv_obj_align(b, LV_ALIGN_BOTTOM_RIGHT, x, 0);
    lv_obj_set_style_radius(b, BTN_H / 2, 0);
    lv_obj_set_style_bg_color(b, lv_color_hex(bg), 0);
    lv_obj_set_style_bg_opa(b, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_color(b, lv_color_hex(bg == COL_ACCENT ? COL_ACCENT_PRESSED : COL_PRESSED), LV_STATE_PRESSED);
    lv_obj_t *l = ui_label(b, g_font_20, color, text);
    lv_obj_center(l);
    lv_obj_add_event_cb(b, answer_cb, LV_EVENT_CLICKED, (void *)action);
    return l;
}

static void build(void)
{
    s_card = ui_card(lv_layer_top());
    lv_obj_set_size(s_card, CARD_W, CARD_H);
    lv_obj_set_style_border_color(s_card, lv_color_hex(COL_GOOD), 0);
    lv_obj_set_style_border_width(s_card, 2, 0);
    lv_obj_set_style_pad_all(s_card, 20, 0);
    // Centred over the page, clear of the navigation bar.
    int x = (g_nav == NAV_LEFT ? RAIL_W : 0) + (PAGE_W - CARD_W) / 2;
    lv_obj_set_pos(s_card, x, PAGE_H - CARD_H - PAD);

    lv_obj_align(ui_label(s_card, g_icon_48, COL_GOOD, ICON_LOCAL_CAFE), LV_ALIGN_TOP_LEFT, 0, 4);
    const int tx = 68, tw = CARD_W - 44 - tx;
    s_title = ui_label(s_card, g_font_24, COL_TEXT, "");
    lv_obj_set_pos(s_title, tx, 0);
    s_text = ui_label(s_card, g_font_20, COL_MUTED, "");
    ui_marquee(s_text);
    lv_obj_set_width(s_text, tw);
    lv_obj_set_pos(s_text, tx, 36);
    button(0, COL_ACCENT, COL_ON_ACCENT, "Done", "done");
    s_snooze = button(-BTN_W - 12, COL_CARD_HI, COL_TEXT, "", "snooze");
}

void break_refresh(void)
{
    if (!s_card) return;
    // Its buttons need the PC.
    if (s_on && g_pc_online) lv_obj_remove_flag(s_card, LV_OBJ_FLAG_HIDDEN);
    else lv_obj_add_flag(s_card, LV_OBJ_FLAG_HIDDEN);
}

void ui_set_break(const hub_break_t *b)
{
    bool is_new = b->on && !s_on;
    s_on = b->on;
    if (b->on) {
        if (!s_card) build();
        char buf[64];
        if (b->minutes >= 120) snprintf(buf, sizeof(buf), "Time for a break: %d h %02d min at the PC", b->minutes / 60, b->minutes % 60);
        else snprintf(buf, sizeof(buf), "Time for a break: %d minutes at the PC", b->minutes);
        lv_label_set_text(s_title, buf);
        lv_label_set_text(s_text, b->text);
        snprintf(buf, sizeof(buf), "Snooze %d min", b->snooze);
        lv_label_set_text(s_snooze, buf);
    }
    break_refresh();
    if (is_new) display_wake();
}
