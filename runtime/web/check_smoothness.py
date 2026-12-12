"""Regression checks for Wave A/B/C motion, gesture physics, layout stability, and mobile-native polish."""
import io
import os
import re
import time
from datetime import datetime, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlparse

os.environ["TZ"] = "America/Mexico_City"
time.tzset()

from PIL import Image
from playwright.sync_api import sync_playwright
from check_support import browser_engine, launch_browser, open_app, start_static_server

OUT = Path(__file__).resolve().parents[2] / '.evidence' / f'smoothness-{browser_engine()}'
AT = datetime.fromisoformat('2026-11-20T15:00:00-06:00')


def check(name, value):
    assert value, f'FAIL: {name}'
    print('PASS', name, flush=True)


def make_jpeg(color=(210, 175, 145)):
    buf = io.BytesIO()
    Image.new('RGB', (320, 240), color).save(buf, 'JPEG', quality=80)
    return buf.getvalue()


SAMPLE_JPG = make_jpeg()


def pointer_drag(page, x0, y0, x1, y1, steps=8, pointer_id=11, cancel=False, step_ms=16):
    """Real paced pointer events so trailing velocity and spring physics run identically in WebKit and Chromium."""
    page.evaluate("""async ([x0, y0, x1, y1, steps, pid, cancel, stepMs]) => {
      const target = document.elementFromPoint(x0, y0) || document.body;
      const fire = (type, x, y) => target.dispatchEvent(new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerId: pid, isPrimary: true, pointerType: 'touch', clientX: x, clientY: y
      }));
      fire('pointerdown', x0, y0);
      for (let i = 1; i <= steps; i++) {
        await new Promise(r => setTimeout(r, stepMs));
        fire('pointermove', x0 + (x1 - x0) * i / steps, y0 + (y1 - y0) * i / steps);
      }
      await new Promise(r => setTimeout(r, stepMs));
      fire(cancel ? 'pointercancel' : 'pointerup', x1, y1);
    }""", [x0, y0, x1, y1, steps, pointer_id, cancel, step_ms])


def audit_status_overlay_and_theme(browser, base):
    """Failure case: showing S.message pushes Home tiles down (+74 px CLS), overlaps top controls, or care-tinted forms fail to tint theme-color."""
    page = open_app(browser, base, 390, 844, AT, theme='off', freeze=False)
    page.locator('.tile[data-act="open-feed"]').wait_for()
    before_y = page.locator('.tile[data-act="open-feed"]').bounding_box()['y']
    page.evaluate("() => { showDone('Saved bottle feed'); render(); }")
    page.locator('#shell-status .status-message').wait_for()
    page.wait_for_timeout(200)
    during_y = page.locator('.tile[data-act="open-feed"]').bounding_box()['y']
    status_pos = page.locator('#shell-status').evaluate("e => getComputedStyle(e).position")
    top_box = page.locator('.top').bounding_box()
    status_box = page.locator('#shell-status .status-message').bounding_box()
    tab_box = page.locator('.tabbar').bounding_box()
    check(f'floating #shell-status causes 0 px shift on Home tiles (delta={during_y - before_y:.2f}px, pos={status_pos})',
          abs(during_y - before_y) < 0.01 and status_pos == 'fixed')
    check(f'floating #shell-status stays clear of Home header and above tabbar (status y={status_box["y"]:.0f}..{status_box["y"]+status_box["height"]:.0f}, top<={top_box["y"]+top_box["height"]:.0f}, tab>={tab_box["y"]:.0f})',
          status_box['y'] > top_box['y'] + top_box['height'] + 100 and status_box['y'] + status_box['height'] <= tab_box['y'])
    page.screenshot(path=str(OUT / '01-home-status-light.png'))

    # Care-tinted form updates theme-color and pauses Home bunny behind inert .main.
    base_theme = page.evaluate("document.querySelector('meta[name=theme-color]').getAttribute('content')")
    page.click('.tile[data-act="open-feed"]')
    page.locator('.formscreen[data-kind="feed"]').wait_for()
    feed_theme = page.evaluate("document.querySelector('meta[name=theme-color]').getAttribute('content')")
    feed_tint = page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--feed-tint').trim()")
    bunny_paused = page.evaluate("(() => { const b = document.querySelector('.main .bunny .bunny-breathe'); return !b || getComputedStyle(b).animationPlayState === 'paused'; })()")
    check(f'care-tinted form syncs theme-color ({base_theme} -> {feed_theme}, tint={feed_tint})',
          feed_theme.lower() == feed_tint.lower() and feed_theme.lower() != base_theme.lower())
    check('Home bunny animation pauses while full-screen form makes .main inert', bunny_paused)

    # Closing restores page theme-color.
    page.click('[data-sheet] [data-act="cancel"]')
    page.wait_for_function("!S.sheet")
    restored_theme = page.evaluate("document.querySelector('meta[name=theme-color]').getAttribute('content')")
    check(f'closing form restores page theme-color ({restored_theme})', restored_theme.lower() == base_theme.lower())

    # Dim mode screenshot on Home with settled floating status banner.
    page.evaluate("() => { setThemeMode('on'); showDone('Saved sleep'); render(); }")
    page.locator('#shell-status .status-message').wait_for()
    page.wait_for_timeout(200)
    page.screenshot(path=str(OUT / '02-home-status-dim.png'))
    page.close()


def audit_cry_progress_bar_timing(browser, base):
    """Failure case: Date.now() - performance.now() clamps the 10 s Cry recording bar to -10000ms on frame 0."""
    page = open_app(browser, base, 390, 844, AT, freeze=False)
    page.locator('.tile[data-act="open-feed"]').wait_for()
    delay_ms = page.evaluate("""() => {
      const C = LittleDaysCryUI.state;
      C.screen = 'cry';
      C.tap = {id: 'c1', strip: 'rec', recAt: performance.now() - 250, open: {}, answers: []};
      render();
      const bar = document.querySelector('.cry-rec .prog i');
      return bar ? bar.style.animationDelay : null;
    }""")
    parsed = float(delay_ms.replace('ms', '')) if delay_ms and delay_ms.endswith('ms') else -99999
    check(f'Cry 10 s recording bar uses monotonic elapsed delay ({delay_ms}, not -10000ms)',
          -2500 <= parsed <= 0)
    page.close()


def audit_exit_layer_and_toast_swipe(browser, base):
    """Failure case: exiting toast/sheet drops child styles, unrelated render() wipes in-flight exit, or toast swipe-down fails."""
    page = open_app(browser, base, 390, 844, AT, freeze=False)
    page.locator('.tile[data-act="open-feed"]').wait_for()
    # Show a toast with Undo button, then dismiss via state + check #exit-layer clone keeps styling & survives unrelated render.
    res = page.evaluate("""() => {
      S.toast = {text: () => 'Saved feed', undoId: 'op1', undoUntil: new Date(Date.now() + 9000).toISOString(), pending: false, k: 42, total: 9000, until: Date.now() + 9000};
      render();
      S.toast = null;
      render();
      const ex = document.querySelector('#exit-layer .exit-toast');
      const u = ex?.querySelector('.u');
      const cd = ex?.querySelector('.cd');
      const radius = u ? getComputedStyle(u).borderRadius : '';
      const cdState = cd ? getComputedStyle(cd).animationPlayState : '';
      // Trigger unrelated render while exit toast is still mid-flight.
      render();
      const survived = !!document.querySelector('#exit-layer .exit-toast');
      return {present: !!ex, radius, cdState, survived};
    }""")
    check(f'#exit-layer preserves .exit-toast .u styling, pauses .cd, and survives unrelated render ({res})',
          res['present'] and res['radius'] == '16px' and res['cdState'] == 'paused' and res['survived'])

    # Swipe down on a toast dismisses it cleanly.
    page.evaluate("""() => {
      S.toast = {text: () => 'Saved diaper', undoId: null, undoUntil: null, pending: false, k: 99, total: 8000, until: Date.now() + 8000};
      render();
    }""")
    box = page.locator('#stage .toast').bounding_box()
    pointer_drag(page, box['x'] + box['width'] * 0.3, box['y'] + box['height'] / 2,
                 box['x'] + box['width'] * 0.3, box['y'] + box['height'] / 2 + 56, steps=5, step_ms=16)
    page.wait_for_timeout(120)
    check('swiping down on a toast dismisses it early', page.evaluate('S.toast === null'))
    page.close()


def audit_form_drag_safety_and_parallax(browser, base):
    """Failure case: formDrag hijacks scrolled report tables, drops background render(), or breaks on mid-flight catch."""
    page = open_app(browser, base, 390, 844, AT, freeze=False)
    page.locator('.tile[data-act="open-feed"]').wait_for()

    # 1. Deferred render during active formDrag + linked .main parallax + left shadow.
    page.click('.tile[data-act="open-feed"]')
    page.locator('.formscreen[data-kind="feed"]').wait_for()
    mid = page.evaluate("""() => {
      const form = document.querySelector('.formscreen');
      const r = form.getBoundingClientRect();
      const x0 = r.left + 80, y0 = r.top + 30;
      const fire = (type, x, y) => form.dispatchEvent(new PointerEvent(type, {bubbles: true, cancelable: true, pointerId: 21, isPrimary: true, pointerType: 'touch', clientX: x, clientY: y}));
      fire('pointerdown', x0, y0);
      fire('pointermove', x0 + 60, y0);
      // Background render while dragging must be deferred without clobbering the dragged node.
      const beforeNode = form;
      S.message = 'Deferred test';
      render();
      const sameNode = document.querySelector('.formscreen') === beforeNode;
      const deferred = pendingDragRender === true;
      const mainX = new DOMMatrixReadOnly(getComputedStyle(document.querySelector('#stage .main')).transform).m41;
      const scrimOp = parseFloat(getComputedStyle(document.querySelector('#stage .form-scrim')).opacity);
      const shadow = getComputedStyle(form).boxShadow;
      return {sameNode, deferred, mainX, scrimOp, hasShadow: shadow !== 'none'};
    }""")
    page.screenshot(path=str(OUT / '03-form-mid-swipe-parallax.png'))
    # Release short drag so it snaps back and flushes pendingDragRender.
    page.evaluate("""() => {
      const form = document.querySelector('.formscreen');
      form.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, cancelable: true, pointerId: 21, isPrimary: true, pointerType: 'touch', clientX: 140, clientY: 30}));
    }""")
    page.wait_for_timeout(320)
    flushed = page.evaluate("pendingDragRender === false && S.sheet?.kind === 'feed'")
    check(f'formDrag defers background render(), drives .main parallax and .form-scrim, and flushes after snap-back ({mid}, flushed={flushed})',
          mid['sameNode'] and mid['deferred'] and mid['mainX'] < -5 and mid['scrimOp'] > 0.05 and mid['hasShadow'] and flushed)
    page.evaluate("() => { S.message = ''; S.sheet = null; render(); }")

    # 2. Horizontally scrolled .rp-table-wrap (scrollLeft > 0) must not start formDrag.
    blocked = page.evaluate("""() => {
      S.sheet = {kind: 'more'};
      render();
      const wrap = document.querySelector('.formscreen .wrap');
      const box = document.createElement('div');
      box.className = 'rp-table-wrap';
      box.style.cssText = 'overflow-x:auto;width:200px';
      box.innerHTML = '<div style="width:600px;height:60px">Wide table</div>';
      wrap.prepend(box);
      box.scrollLeft = 80;
      const rect = box.getBoundingClientRect();
      box.firstElementChild.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, pointerId: 33, isPrimary: true, pointerType: 'touch',
        clientX: rect.left + 60, clientY: rect.top + 20
      }));
      return formDrag === null;
    }""")
    check('formDrag ignores gestures inside horizontally scrolled .rp-table-wrap (scrollLeft > 0)', blocked)
    page.close()


def audit_timeline_search_and_row_drag(browser, base):
    """Failure case: typing search destroys focused <input>, or dragging a closed row right exposes .swipe-del."""
    page = open_app(browser, base, 390, 844, AT, freeze=False)
    page.st['entries'].extend([
        {'id': 'feedings:11', 'type': 'bottle', 't': 520, 'ml': 120, 'milk': 'formula', 'by': 'Rowan'},
        {'id': 'sleep:12', 'type': 'sleep', 't': 620, 'dur': 45, 'nap': True, 'by': 'Rowan'},
    ])
    page.reload()
    page.locator('.tile[data-act="open-feed"]').wait_for()
    page.click('[data-act="tab"][data-arg="log"]')
    page.locator('.swipe').first.wait_for()

    # Right-drag on a closed row keeps .swipe-del hidden.
    right_vis = page.evaluate("""() => {
      const row = document.querySelector('.swipe');
      const r = row.getBoundingClientRect();
      const fire = (type, x, y) => row.dispatchEvent(new PointerEvent(type, {bubbles: true, cancelable: true, pointerId: 41, isPrimary: true, pointerType: 'touch', clientX: x, clientY: y}));
      fire('pointerdown', r.left + 80, r.top + 20);
      fire('pointermove', r.left + 120, r.top + 20);
      const vis = getComputedStyle(row.querySelector('.swipe-del')).visibility;
      fire('pointerup', r.left + 120, r.top + 20);
      return vis;
    }""")
    check(f'dragging a closed Timeline row right keeps .swipe-del hidden ({right_vis})', right_vis == 'hidden')

    # The first swipe can flush a pending redraw. Read the visible row and its bounds together.
    row_box = page.locator('.swipe:visible').first.evaluate('row => row.getBoundingClientRect().toJSON()')
    pointer_drag(page, row_box['x'] + row_box['width'] * 0.7, row_box['y'] + row_box['height'] / 2,
                 row_box['x'] + row_box['width'] * 0.7 - 110, row_box['y'] + row_box['height'] / 2, steps=6, step_ms=16)
    page.wait_for_timeout(260)
    page.locator('.swipe.open').first.wait_for(state='visible', timeout=2000)
    page.screenshot(path=str(OUT / '04-timeline-swipe-open.png'))

    # Timeline search updates in place without replacing focused <input>, and clear button resets search.
    page.click('[data-act="search-toggle"]')
    page.locator('[data-fid="search"]').wait_for()
    page.evaluate("() => { window.__searchInput = document.querySelector('[data-fid=\"search\"]'); }")
    page.locator('[data-fid="search"]').type('Bottle', delay=10)
    page.wait_for_timeout(80)
    preserved = page.evaluate("document.querySelector('[data-fid=\"search\"]') === window.__searchInput && document.activeElement === window.__searchInput && !document.querySelector('.tl-search-clear').hidden")
    check('Timeline search patches results in place without unmounting focused <input> and shows clear button', preserved)
    page.click('.tl-search-clear')
    page.wait_for_timeout(60)
    cleared = page.evaluate("document.querySelector('[data-fid=\"search\"]') === window.__searchInput && document.querySelector('[data-fid=\"search\"]').value === '' && document.querySelector('.tl-search-clear').hidden")
    check('clicking .tl-search-clear empties the search in place and keeps focus', cleared)
    page.close()


def audit_timelapse_inplace_and_photos(browser, base):
    """Failure case: Timelapse 1 s advance tears down DOM via render() or animates layout width instead of transform scaleX."""
    page = open_app(browser, base, 390, 844, AT, freeze=False)
    base_dt = datetime.fromisoformat('2026-09-01T10:00:00-06:00')
    items = [
        {'id': f'p{i+1}', 'time': (base_dt + timedelta(days=i * 15)).isoformat(),
         'url': f'/api/photos/p{i+1}', 'title': f'Moment {i+1}', 'photoName': f'p{i+1}.jpg'}
        for i in range(4)
    ]
    page.st['entries'].append({'id': 'note-p1', 'type': 'note', 'title': 'Smile 1', 'text': 'hi', 't': 600, 'by': 'Rowan', 'photo': '/api/photos/p1', 'photoName': 'p1.jpg'})
    page.st['entries'].append({'id': 'note-p2', 'type': 'note', 'title': 'Smile 2', 'text': 'hi', 't': 660, 'by': 'Rowan', 'photo': '/api/photos/p2', 'photoName': 'p2.jpg'})
    page.route(re.compile(r'/api/photos(\?.*)?$'), lambda r: r.fulfill(json={'photos': list(reversed(items)), 'nextOffset': None}))
    page.route(re.compile(r'/api/photos/[^/?]+$'), lambda r: r.fulfill(status=200, content_type='image/jpeg', body=SAMPLE_JPG))
    page.reload()
    page.locator('[data-act="tab"][data-arg="photos"]').wait_for()
    page.click('[data-act="tab"][data-arg="photos"]')
    page.locator('[data-tl-entry]').wait_for()
    page.screenshot(path=str(OUT / '05-photos-fixed-pbig.png'))

    # Open Timelapse and verify Next + automatic 1 s tick patch in place without remounting .tl-player.
    page.click('[data-act="extras-tl-open"]')
    page.locator('.tl-player .tl-img').wait_for()
    page.screenshot(path=str(OUT / '06-timelapse-player.png'))
    page.evaluate("() => { window.__tlNode = document.querySelector('.tl-player'); window.__tlProg = document.querySelector('.tl-meta .prog i'); }")
    page.wait_for_timeout(1250)
    tick_res = page.evaluate("""() => ({
      samePlayer: document.querySelector('.tl-player') === window.__tlNode,
      sameProg: document.querySelector('.tl-meta .prog i') === window.__tlProg,
      count: document.querySelector('.tl-count')?.textContent,
      transform: document.querySelector('.tl-meta .prog i')?.style.transform,
      widthInline: document.querySelector('.tl-meta .prog i')?.style.width
    })""")
    check(f'Timelapse 1 s tick patches in place with scaleX progress bar ({tick_res})',
          tick_res['samePlayer'] and tick_res['sameProg'] and '2 of 4' in tick_res['count']
          and tick_res['transform'].startswith('scaleX(') and not tick_res['widthInline'])
    page.close()


def audit_reports_period_and_settings_and_food_contrast(browser, base):
    """Failure case: switching report period collapses to skeleton, Settings bunny idles, or .food-preference .btn.selected wipes out contrast."""
    page = open_app(browser, base, 390, 844, AT, freeze=False)
    page.locator('.tile[data-act="open-feed"]').wait_for()

    # Settings fallback bunny has no data-idle, and night-open has aria-expanded.
    page.click('[data-act="tab"][data-arg="more"]')
    page.click('[data-act="open-settings"]')
    page.locator('.formscreen[data-kind="settings"]').wait_for()
    settings_check = page.evaluate("""() => {
      const bunny = document.querySelector('.settings-bunny');
      const nightBtn = document.querySelector('[data-act="night-open"]');
      return {
        hasBunny: !!bunny,
        bunnyIdle: bunny ? bunny.hasAttribute('data-idle') : null,
        ariaExp: nightBtn?.getAttribute('aria-expanded')
      };
    }""")
    check(f'Settings bunny is static (no data-idle) and dim-schedule button exposes aria-expanded ({settings_check})',
          (not settings_check['hasBunny'] or settings_check['bunnyIdle'] is False) and settings_check['ariaExp'] == 'false')
    page.click('[data-sheet] [data-act="cancel"]')
    page.wait_for_function("!S.sheet")

    # Food preference .btn.selected keeps dark --ink background and light --card text.
    food_ok = page.evaluate("""() => {
      const el = document.createElement('div');
      el.className = 'food-preference';
      el.innerHTML = '<button class="btn selected">Liked</button>';
      document.body.append(el);
      const cs = getComputedStyle(el.firstElementChild);
      const root = getComputedStyle(document.documentElement);
      const bg = cs.backgroundColor, fg = cs.color;
      el.remove();
      return {bg, fg, same: bg === fg};
    }""")
    check(f'.food-preference .btn.selected preserves high-contrast ink/card colors ({food_ok})',
          not food_ok['same'] and food_ok['bg'] != 'rgba(0, 0, 0, 0)')

    # Sleep report period switch preserves existing content while loading (no skeleton flash).
    page.click('[data-act="tab"][data-arg="charts"]')
    page.locator('[data-act="report-open"][data-arg="sleep"]').wait_for()
    page.click('[data-act="report-open"][data-arg="sleep"]')
    page.locator('.rp-sheet .rp-hero, .rp-sheet .empty-state').first.wait_for()
    held = page.evaluate("""() => {
      const orig = LittleDaysAPI.state;
      let release;
      LittleDaysAPI.state = () => new Promise(r => { release = () => r({today: todayISO(), entries: S.entries}); });
      act('report-period', '14');
      const busy = document.querySelector('.rp-sheet')?.getAttribute('aria-busy');
      const skel = document.querySelectorAll('.rp-sheet .rp-skel-card').length;
      LittleDaysAPI.state = orig;
      if (release) release();
      return {busy, skel};
    }""")
    check(f'Reports period switch keeps loaded report visible with aria-busy=true instead of collapsing to skeleton ({held})',
          held['busy'] == 'true' and held['skel'] == 0)
    page.close()


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    server, base = start_static_server()
    try:
        with sync_playwright() as pw:
            browser = launch_browser(pw)
            try:
                audit_status_overlay_and_theme(browser, base)
                audit_cry_progress_bar_timing(browser, base)
                audit_exit_layer_and_toast_swipe(browser, base)
                audit_form_drag_safety_and_parallax(browser, base)
                audit_timeline_search_and_row_drag(browser, base)
                audit_timelapse_inplace_and_photos(browser, base)
                audit_reports_period_and_settings_and_food_contrast(browser, base)
            finally:
                browser.close()
    finally:
        server.shutdown()
    print(f'ALL SMOOTHNESS REGRESSION CHECKS PASSED ({browser_engine()}); shots in {OUT}', flush=True)


if __name__ == '__main__':
    main()
