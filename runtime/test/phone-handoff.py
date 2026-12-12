"""Real SQLite care app through two independent WebKit phone contexts. Synthetic data only."""
import argparse
from contextlib import contextmanager
from datetime import date, timedelta
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import secrets
from pathlib import Path
import shutil
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'web'))
from check_support import launch_browser

PASSCODE = secrets.token_urlsafe(24)
HANDOFF = 'Feed recorded before the handoff.'
ORIGINAL = 'Original synthetic care note.'
CORRECTED = 'Corrected synthetic care note.'
DRAFT = 'Second phone draft stays open.'


def free_port():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        return listener.getsockname()[1]


@contextmanager
def local_app():
    node, openssl = shutil.which('node'), shutil.which('openssl')
    if not node or not openssl:
        raise RuntimeError('Node and OpenSSL are required for this check.')
    with tempfile.TemporaryDirectory(prefix='little-days-phones-') as temporary:
        folder = Path(temporary)
        backend = free_port()

        class Proxy(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def forward(self):
                upstream = http.client.HTTPConnection('127.0.0.1', backend, timeout=35)
                try:
                    content = self.rfile.read(int(self.headers.get('content-length', '0')))
                    headers = {key: value for key, value in self.headers.items() if key.lower() not in {'connection', 'transfer-encoding'}}
                    upstream.request(self.command, self.path, body=content or None, headers=headers)
                    reply = upstream.getresponse()
                    body = reply.read()
                    self.send_response(reply.status)
                    for key, value in reply.getheaders():
                        if key.lower() not in {'connection', 'transfer-encoding', 'content-length'}:
                            self.send_header(key, value)
                    self.send_header('Content-Length', str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                except (BrokenPipeError, ConnectionResetError):
                    pass
                finally:
                    upstream.close()

            do_GET = do_POST = do_PATCH = do_DELETE = do_PUT = forward

        proxy = ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
        proxy.daemon_threads = True
        origin = 'https://127.0.0.1:' + str(proxy.server_port)
        env = {'LITTLE_DAYS_STORAGE': 'sqlite', 'LITTLE_DAYS_DB': str(folder / 'household.sqlite'),
               'LITTLE_DAYS_ORIGIN': origin, 'LITTLE_DAYS_AI_ENABLED': 'false',
               'HOST': '127.0.0.1', 'PORT': str(backend), 'TZ': 'America/Mexico_City'}
        process = None
        thread = None
        with (folder / 'server.log').open('w+') as log:
            try:
                household = json.dumps({'adults': [{'username': 'Rowan', 'role': 'owner'}, {'username': 'Sage', 'role': 'owner'}]})
                for mode in ('--dry-run', '--apply'):
                    subprocess.run([node, 'server/init-local.ts', mode], input=household, text=True, cwd=ROOT, env=env,
                                   stdout=log, stderr=log, check=True, timeout=15)
                subprocess.run([node, 'server/passcode.ts'], input=PASSCODE + '\n', text=True, cwd=ROOT, env=env,
                               stdout=log, stderr=log, check=True, timeout=15)
                subprocess.run([openssl, 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                                '-subj', '/CN=localhost', '-keyout', str(folder / 'key.pem'), '-out', str(folder / 'cert.pem')],
                               stdout=log, stderr=log, check=True, timeout=15)
                tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                tls.load_cert_chain(folder / 'cert.pem', folder / 'key.pem')
                proxy.socket = tls.wrap_socket(proxy.socket, server_side=True)
                process = subprocess.Popen([node, 'server/main.ts'], cwd=ROOT, env=env, stdout=log, stderr=log)
                until = time.monotonic() + 15
                while True:
                    if process.poll() is not None:
                        raise RuntimeError('The temporary local app exited before startup.')
                    try:
                        with socket.create_connection(('127.0.0.1', backend), timeout=0.2):
                            break
                    except OSError:
                        if time.monotonic() >= until:
                            raise RuntimeError('The temporary local app did not start.')
                        time.sleep(0.05)
                thread = threading.Thread(target=proxy.serve_forever, daemon=True)
                thread.start()
                yield origin, Path(env['LITTLE_DAYS_DB'])
            except Exception:
                log.seek(0)
                print(''.join(log.readlines()[-10:]).replace(PASSCODE, '[redacted]'), file=sys.stderr)
                raise
            finally:
                if thread:
                    proxy.shutdown()
                    thread.join(timeout=5)
                proxy.server_close()
                if process and process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)


def navigate(page, tab):
    page.locator(f'.tabbar [data-act="tab"][data-arg="{tab}"]').click()


def sign_in(page, origin, name):
    page.goto(origin)
    page.locator('#passcode-form input[name="passcode"]').fill(PASSCODE)
    page.locator('#passcode-form button[type="submit"]').click()
    page.locator('#login-form select[name="username"]').select_option(name)
    page.locator('#login-form button[type="submit"]').click()


def check_phones():
    with local_app() as (origin, database), sync_playwright() as pw:
        browser = launch_browser(pw, engine='webkit')
        try:
            device = {key: value for key, value in pw.devices['iPhone 13'].items() if key != 'default_browser_type'}
            contexts = [browser.new_context(**device, ignore_https_errors=True, locale='en-US', timezone_id='America/Mexico_City') for _ in range(2)]
            external, errors = [], []

            def local_only(route):
                if urlsplit(route.request.url).hostname != '127.0.0.1':
                    external.append('outside request')
                    route.abort()
                else:
                    route.continue_()

            for context in contexts:
                context.route('**/*', local_only)
            first, second = [context.new_page() for context in contexts]
            for page in (first, second):
                page.set_default_timeout(15000)
                page.on('pageerror', lambda error: errors.append(type(error).__name__))
            sign_in(first, origin, 'Rowan')
            first.locator('#child-form input[name="firstName"]').fill('Sample')
            first.locator('#child-form input[name="birthDate"]').fill((date.today() - timedelta(days=90)).isoformat())
            first.locator('#child-form button[type="submit"]').click()
            first.locator('.tabbar').wait_for()
            sign_in(second, origin, 'Sage')
            second.locator('.tabbar').wait_for()
            cookies = [context.cookies() for context in contexts]
            sessions = [[item['value'] for item in group if item['name'] == '__Host-little-days'] for group in cookies]
            assert sessions[0] and sessions[1] and sessions[0] != sessions[1], 'Each phone must have its own session.'

            navigate(first, 'more')
            first.locator('[data-act="open-settings"]').click()
            first.locator('[data-sheet] [data-act="duty"]').click()
            first.locator('[data-sheet] [data-act="dwho"][data-arg="Sage"]').click()
            first.locator('[data-sheet] [data-fid="eventNote"]').fill(HANDOFF)
            first.locator('[data-sheet] [data-act="save"]').click()
            first.locator('.settings-card').first.wait_for()
            first.locator('[data-sheet] [data-act="cancel"]').click()
            navigate(first, 'home')
            second.bring_to_front()
            expect(second.locator('[data-handoff="true"]')).to_contain_text(HANDOFF, timeout=25000)
            print('PASS independent WebKit phone sessions share a saved handoff note', flush=True)

            navigate(first, 'more')
            first.locator('[data-act="open-note"]').click()
            first.locator('[data-sheet] [data-fid="note"]').fill(ORIGINAL)
            first.locator('[data-sheet] [data-act="save"]').click()
            expect(first.locator('[data-sheet]')).to_have_count(0)
            for page in (first, second):
                navigate(page, 'log')
                expect(page.locator('.rowedit')).to_have_count(1, timeout=25000)
                page.locator('.rowedit').click()
                expect(page.locator('[data-sheet] [data-fid="editNote"]')).to_have_value(ORIGINAL)
            second.locator('[data-sheet] [data-fid="editNote"]').fill(DRAFT)
            first.locator('[data-sheet] [data-fid="editNote"]').fill(CORRECTED)
            first.locator('[data-sheet] [data-act="save"]').click()
            expect(first.locator('[data-sheet]')).to_have_count(0)
            second.locator('[data-sheet] [data-act="save"]').click()
            expect(second.locator('[data-sheet] [data-fid="editNote"]')).to_have_value(DRAFT)
            expect(second.locator('[data-sheet] [data-fid="editNote"]')).to_be_editable()
            expect(second.locator('[data-sheet]')).to_contain_text('draft', timeout=15000)
            second.locator('[data-sheet] [data-act="cancel"]').click()
            discard = second.locator('[data-act="discard"]')
            if discard.count():
                discard.click()
            expect(second.locator('[data-sheet]')).to_have_count(0)
            second.locator('.rowedit').click()
            expect(second.locator('[data-sheet] [data-fid="editNote"]')).to_have_value(CORRECTED)
            with sqlite3.connect(str(database)) as db:
                assert json.loads(db.execute("SELECT value_json FROM settings WHERE scope='app' AND key='duty'").fetchone()[0]) == 'Sage'
                notes = [json.loads(row[0]) for row in db.execute("SELECT body FROM local_records WHERE resource='notes'")]
                assert len(notes) == 1 and notes[0]['note'] == CORRECTED
            assert not errors, 'A phone reported a JavaScript error.'
            assert not external, 'The check attempted an external network request.'
            print('PASS correction reaches the second phone and a stale save preserves its draft', flush=True)
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    if args.dry_run:
        print('Preview two WebKit phone contexts against temporary loopback HTTPS and SQLite. Initialize, sign in, hand off, correct and check stale draft. No household or outside service access.')
        return 0
    check_phones()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
