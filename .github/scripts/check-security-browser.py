"""Local-only CSP and interaction regression checks; never sends a real payment or feedback."""
import argparse
import json
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser()
parser.add_argument('--base-url', default='http://127.0.0.1:4173')
args = parser.parse_args()
base = args.base_url.rstrip('/')
url = urlparse(base)
assert url.scheme == 'http' and url.hostname == '127.0.0.1' and url.port
assert not url.username and not url.password and not url.query and not url.fragment

with sync_playwright() as p:
    browser = p.chromium.launch(channel='chrome', headless=True)
    context = browser.new_context(viewport={'width': 1280, 'height': 900}, service_workers='block')
    errors = []
    def route_request(route):
        request = route.request
        if not request.url.startswith(base + '/'):
            route.abort()
        elif urlparse(request.url).path in ['/api/stats', '/api/telegram']:
            route.fulfill(status=200, content_type='application/json', body='{"ok":true,"success":true,"message_id":123}')
        else:
            route.continue_()
    context.route('**/*', route_request)
    context.add_init_script("""
        localStorage.setItem('language', 'ru');
        window.__cspViolations = [];
        document.addEventListener('securitypolicyviolation', event => {
            window.__cspViolations.push(event.effectiveDirective);
        });
    """)
    page = context.new_page()
    page.on('pageerror', lambda error: errors.append(str(error)))
    def visit(path):
        response = page.goto(base + path, wait_until='networkidle')
        assert response.status == 200
        csp = response.headers['content-security-policy']
        assert "'unsafe-inline'" not in csp.split('script-src ')[1].split(';')[0]
        assert "script-src-attr 'none'" in csp and "base-uri 'none'" in csp
        assert not page.evaluate('window.__cspViolations'), (path, page.evaluate('window.__cspViolations'))

    try:
        visit('/index.html')
        assert page.locator('[data-page]').count() == 6
        page.locator('[data-page="main/TotalCalculator.html"]').click()
        page.wait_for_url(base + '/main/TotalCalculator.html', wait_until='networkidle')
        page.locator('#regmid').fill('80'); page.locator('#regend').fill('80'); page.locator('#final').fill('80')
        page.locator('#calculate-btn').click()
        assert '80.00' in page.locator('#result').inner_text()

        visit('/main/AttendanceCalculator.html')
        page.locator('#lessonsPerWeek').fill('3'); page.locator('#alreadyMissed').fill('2')
        page.locator('#calculate-attendance').click()
        assert '9' in page.locator('#result').inner_text()

        visit('/main/templated_calculator.html')
        initial = page.locator('#assignmentsList .component-item').count()
        page.locator('[data-add-component="assignmentsList"]').click()
        assert page.locator('#assignmentsList .component-item').count() == initial + 1
        page.locator('#assignmentsList .remove-btn').first.click()
        assert page.locator('#assignmentsList .component-item').count() == initial
        page.locator('#assignmentsList .component-grade').first.fill('80')
        page.locator('#calculate-all-btn').click()
        assert page.locator('#result').inner_text().strip()

        for path in ['/main/CalculatorGPA.html', '/main/CumulativeGPA.html', '/main/ScholarshipTracker.html', '/main/Feedback.html', '/main/Support.html']:
            visit(path)
            page.locator('#language-toggle').select_option('kk')
            assert page.locator('html').get_attribute('lang') == 'kk'
            page.locator('#language-toggle').select_option('ru')

        assert page.locator('#support-pay').get_attribute('href') == 'https://pay.kaspi.kz/pay/iewwbnmx'
        page.keyboard.press('Shift+?')
        page.locator('[data-action="close-modal"]').wait_for()
        page.locator('[data-action="close-modal"]').click()
        assert page.locator('.gm-modal-overlay').count() == 0
        assert not errors, errors
        assert not page.evaluate('window.__cspViolations')

        # Benign attack markers must not execute, even when inserted into the DOM.
        page.evaluate("""() => {
            const script = document.createElement('script');
            script.textContent = 'window.__injectedScriptRan = true';
            document.body.appendChild(script);
            const button = document.createElement('button');
            button.setAttribute('onclick', 'window.__injectedHandlerRan = true');
            document.body.appendChild(button);
            button.click();
            const base = document.createElement('base');
            base.href = 'https://attacker.invalid/';
            document.head.appendChild(base);
        }""")
        page.wait_for_function('window.__cspViolations.length >= 3')
        assert not page.evaluate('Boolean(window.__injectedScriptRan || window.__injectedHandlerRan)')
        assert page.evaluate('document.baseURI').startswith(base + '/')
        assert {'script-src-elem', 'script-src-attr', 'base-uri'} <= set(page.evaluate('window.__cspViolations'))
        print('Browser security QA passed: navigation, calculators, template controls, RU/KK, modal, active Kaspi link, blocked inline scripts/handlers/base injection; external requests and real feedback/payments blocked')
    finally:
        browser.close()
