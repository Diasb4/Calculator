"""Optional local visual/interaction QA. Requires Python Playwright and Chrome.
All requests outside the local preview are blocked, including GA4 and Kaspi.
"""
import argparse
import json
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument('--base-url', default='http://127.0.0.1:4173')
parser.add_argument('--output-dir', default='docs')
args = parser.parse_args()
base = args.base_url.rstrip('/')
parsed = urlparse(base)
assert parsed.scheme == 'http' and parsed.hostname == '127.0.0.1' and parsed.port
assert not parsed.username and not parsed.password and not parsed.query and not parsed.fragment
out = Path(args.output_dir).resolve()
out.mkdir(parents=True, exist_ok=True)
config = {'enabled': False, 'provider': 'Kaspi Pay', 'paymentUrl': None, 'amountMode': 'manual'}
events = []
page_errors = []

def route_request(route):
    request = route.request
    if not request.url.startswith(base + '/'):
        route.abort()
    elif urlparse(request.url).path == '/api/support':
        route.fulfill(status=503 if config.get('error') else 200, content_type='application/json', body=json.dumps(config))
    elif urlparse(request.url).path == '/api/stats':
        events.append(request.post_data_json)
        route.fulfill(status=200, content_type='application/json', body='{"ok":true}')
    else:
        route.continue_()

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel='chrome', headless=True)
    checked = 0
    try:
        for language in ['ru', 'kk', 'en']:
            for theme in ['light', 'dark']:
                for width in [1440, 390, 320]:
                    context = browser.new_context(viewport={'width': width, 'height': 900}, service_workers='block')
                    context.route('**/*', route_request)
                    context.add_init_script("localStorage.setItem('language', %s); localStorage.setItem('theme', %s); window['ga-disable-G-4DVBKX599T']=true;" % (json.dumps(language), json.dumps(theme)))
                    page = context.new_page()
                    page.on('pageerror', lambda error: page_errors.append(str(error)))
                    page.goto(base + '/main/Support.html', wait_until='networkidle')
                    assert page.locator('html').get_attribute('lang') == language
                    assert page.locator('body').evaluate("el => el.classList.contains('dark-mode')") == (theme == 'dark')
                    assert page.locator('#support-pay').get_attribute('href') is None
                    assert page.locator('[data-amount="500"]').get_attribute('aria-pressed') == 'true'
                    assert page.evaluate('Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) <= innerWidth'), (language, theme, width)
                    panel = page.locator('.support-panel').bounding_box()
                    assert panel['x'] >= 0 and panel['x'] + panel['width'] <= width + 1
                    if (language, theme, width) == ('ru', 'light', 1440):
                        page.screenshot(path=str(out / 'support-desktop.png'), full_page=True)
                    if (language, theme, width) == ('kk', 'dark', 390):
                        page.screenshot(path=str(out / 'support-mobile-kk-dark.png'), full_page=True)
                    checked += 1
                    context.close()

        config.update(enabled=True, paymentUrl='https://pay.kaspi.kz/pay/browser-fixture', recipient='IP fixture')
        context = browser.new_context(viewport={'width': 390, 'height': 844}, service_workers='block')
        context.route('**/*', route_request)
        page = context.new_page()
        page.on('pageerror', lambda error: page_errors.append(str(error)))
        page.goto(base + '/index.html', wait_until='networkidle')
        page.locator('.site-support-link a').click()
        page.wait_for_url(base + '/main/Support.html', wait_until='networkidle')
        assert page.evaluate("window['ga-disable-G-4DVBKX599T'] === true")
        page.locator('[data-amount="200"]').click()
        page.locator('#support-custom').fill('321.25')
        page.locator('#support-custom').blur()
        assert page.locator('#support-pay').get_attribute('href') == config['paymentUrl']
        # Exercise telemetry without opening a payment page or making a payment.
        page.locator('#support-pay').evaluate("el => el.addEventListener('click', event => event.preventDefault())")
        page.locator('#support-pay').click()
        page.wait_for_timeout(200)
        assert any(event.get('type') == 'fin' and event.get('finAction') == 'tip_click' and event.get('amount') == 321.25 for event in events)
        page.locator('#support-custom').fill('0')
        assert page.locator('#support-pay').get_attribute('href') is None
        page.locator('#support-custom').fill('500')
        context.set_offline(True)
        page.wait_for_function("document.getElementById('support-pay').getAttribute('aria-disabled') === 'true'")
        assert page.locator('#support-pay').get_attribute('href') is None
        context.set_offline(False)
        config.update(error=True)
        page.reload(wait_until='networkidle')
        assert page.locator('#support-pay').get_attribute('href') is None
        assert page.locator('#support-status').get_attribute('data-translate') == 'support_unavailable'
        context.close()
        assert not page_errors, page_errors
        print(f'Browser QA passed: {checked} language/theme/viewport combinations, amount input, telemetry, inactive/active/error/offline states; all external requests blocked')
    finally:
        browser.close()
