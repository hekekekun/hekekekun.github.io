#!/usr/bin/env python3
"""
HKK SFC WRITER Web ローカル HTTP サーバー（macOS / クロスプラットフォーム対応）
Windows 版 server.ps1 と同等の機能（二重起動防止・ポート自動選択・ブラウザ起動・自動終了）を提供。
"""

import os
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import fcntl
except ImportError:
    fcntl = None

PORTS = range(8088, 8099)
SHUTDOWN_GRACE_SECONDS = 2.5

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}


def acquire_single_instance_lock():
    """二重起動防止ロックを取得。すでに起動中なら None を返す。"""
    if fcntl is None:
        return None, True

    lock_path = os.path.join(tempfile.gettempdir(), "hkk_sfc_writer_web_server.lock")
    lock_file = open(lock_path, "w", encoding="utf-8")
    try:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        lock_file.write(f"{os.getpid()}\n")
        lock_file.flush()
        return lock_file, True
    except BlockingIOError:
        lock_file.close()
        return None, False


def notify_already_running():
    print("HKK SFC WRITER はすでに起動しています。")
    if sys.platform == "darwin":
        script = (
            'display dialog "HKK SFC WRITER はすでに起動しています。\\n\\n'
            '開いているブラウザ画面を確認してください。" '
            'with title "HKK SFC WRITER" '
            'buttons {"OK"} default button "OK" with icon note'
        )
        try:
            subprocess.run(["osascript", "-e", script], check=False)
            return
        except Exception:
            pass
    try:
        input("Enterキーを押して閉じてください...")
    except EOFError:
        pass


def open_browser(url):
    """macOS では Web Serial API 対応の Chrome / Edge を優先して開く。"""
    if sys.platform == "darwin":
        preferred_apps = [
            ("Google Chrome", "/Applications/Google Chrome.app"),
            ("Microsoft Edge", "/Applications/Microsoft Edge.app"),
        ]
        for app_name, app_path in preferred_apps:
            if os.path.exists(app_path):
                try:
                    subprocess.Popen(["open", "-a", app_name, url])
                    return
                except Exception:
                    pass
        try:
            subprocess.Popen(["open", url])
            return
        except Exception:
            pass
    webbrowser.open(url)


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    lock_file, acquired = acquire_single_instance_lock()
    if not acquired:
        notify_already_running()
        return 0

    root_dir = os.path.realpath(os.path.dirname(os.path.abspath(__file__)))
    state_lock = threading.Lock()
    active_clients = set()
    shutdown_deadline = [None]  # mutable container for closure

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            # アクセスログ出力を抑制（server.ps1 準拠）
            return

        def _handle_api(self):
            parsed = urllib.parse.urlsplit(self.path)
            req_path = urllib.parse.unquote(parsed.path)
            query = urllib.parse.parse_qs(parsed.query)
            client_id = query.get("id", [""])[0]

            if req_path == "/api/hello":
                with state_lock:
                    if client_id:
                        active_clients.add(client_id)
                    shutdown_deadline[0] = None
                self.send_response(204)
                self.end_headers()
                return True

            if req_path == "/api/bye":
                with state_lock:
                    if client_id:
                        active_clients.discard(client_id)
                    if len(active_clients) == 0:
                        shutdown_deadline[0] = time.monotonic() + SHUTDOWN_GRACE_SECONDS
                self.send_response(204)
                self.end_headers()
                return True

            return False

        def do_POST(self):
            if not self._handle_api():
                self.send_response(404)
                self.end_headers()

        def do_GET(self):
            if self._handle_api():
                return

            parsed = urllib.parse.urlsplit(self.path)
            req_path = urllib.parse.unquote(parsed.path)

            if req_path == "/":
                req_path = "/index.html"

            if req_path == "/index.html":
                with state_lock:
                    shutdown_deadline[0] = None

            relative = req_path.lstrip("/")
            target_path = os.path.realpath(os.path.join(root_dir, relative))

            try:
                common = os.path.commonpath([root_dir, target_path])
            except ValueError:
                common = ""

            if common != root_dir:
                self.send_response(403)
                self.end_headers()
                return

            if not os.path.isfile(target_path):
                self.send_response(404)
                self.end_headers()
                return

            ext = os.path.splitext(target_path)[1].lower()
            content_type = MIME_TYPES.get(ext, "application/octet-stream")

            with open(target_path, "rb") as f:
                body = f.read()

            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

    server = None
    url = None
    for port in PORTS:
        try:
            server = ReusableThreadingHTTPServer(("127.0.0.1", port), Handler)
            url = f"http://127.0.0.1:{port}/"
            break
        except OSError:
            continue

    if server is None:
        print("ローカルサーバーの起動に失敗しました（ポート 8088-8098 が使用中）。")
        if lock_file is not None:
            lock_file.close()
        return 1

    print(f"HKK SFC WRITER Web サーバーを起動しました: {url}")
    print("ブラウザでページを閉じると自動で終了します（手動終了: Ctrl+C）。")

    server_thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.25}, daemon=True)
    server_thread.start()

    open_browser(url)

    try:
        while True:
            time.sleep(0.25)
            with state_lock:
                deadline = shutdown_deadline[0]
            if deadline is not None and time.monotonic() >= deadline:
                print("ページが閉じられたためサーバーを終了します。")
                break
    except KeyboardInterrupt:
        print("\nサーバーを終了します。")
    finally:
        server.shutdown()
        server.server_close()
        server_thread.join(timeout=2.0)
        if lock_file is not None:
            try:
                if fcntl is not None:
                    fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)
            finally:
                lock_file.close()

    return 0


if __name__ == "__main__":
    sys.exit(main())
