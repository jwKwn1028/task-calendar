"""Exercise browser lifetime through real authenticated HTTP connections."""

import threading
import time
import unittest
from http.client import HTTPConnection
from unittest.mock import patch

import task_calendar as app


class BrowserLifecycleTests(unittest.TestCase):
    def setUp(self):
        class Handler(app.Handler):
            token = "lifetime-test"

        self.server = app.CalendarServer(("127.0.0.1", 0), Handler)
        self.server.close_grace = 0.15
        self.server.session_tick = 0.02
        self.port = self.server.server_address[1]
        Handler.hosts = (f"127.0.0.1:{self.port}",)
        Handler.allowed_origins = (f"http://127.0.0.1:{self.port}",)
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.01}
        )
        self.thread.start()
        self.addCleanup(self.stop)

    def stop(self):
        self.server.stopping.set()
        if self.thread.is_alive():
            self.server.shutdown()
        self.thread.join(timeout=2)
        self.server.server_close()

    def connect(self, **headers):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=2)
        self.addCleanup(connection.close)
        connection.request("GET", "/api/session", headers={
            "X-Task-Calendar-Token": "lifetime-test", **headers,
        })
        response = connection.getresponse()
        self.addCleanup(response.close)
        return connection, response

    def tab(self):
        connection, response = self.connect()
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        self.assertEqual(response.read(len(b": connected\n\n")), b": connected\n\n")
        return connection, response

    @staticmethod
    def close_tab(tab):
        connection, response = tab
        response.close()
        connection.close()

    def wait_for(self, predicate):
        deadline = time.monotonic() + 2
        while not predicate() and time.monotonic() < deadline:
            time.sleep(0.01)
        self.assertTrue(predicate())

    def test_waits_for_first_browser(self):
        time.sleep(self.server.close_grace * 2)
        self.assertTrue(self.thread.is_alive())

    def test_stops_after_last_connection_closes_without_unload_message(self):
        tab = self.tab()
        self.close_tab(tab)
        self.thread.join(timeout=2)
        self.assertFalse(self.thread.is_alive())

    def test_other_tabs_keep_server_running(self):
        first, second = self.tab(), self.tab()
        self.close_tab(first)
        self.wait_for(lambda: self.server.sessions == 1)
        time.sleep(self.server.close_grace * 2)
        self.assertTrue(self.thread.is_alive())
        self.close_tab(second)
        self.thread.join(timeout=2)
        self.assertFalse(self.thread.is_alive())

    def test_reload_cancels_pending_shutdown(self):
        first = self.tab()
        self.close_tab(first)
        self.wait_for(lambda: self.server.sessions == 0)
        replacement = self.tab()
        time.sleep(self.server.close_grace * 2)
        self.assertTrue(self.thread.is_alive())
        self.assertIsNone(self.server.idle_since)
        self.close_tab(replacement)

    def test_stay_open_disables_automatic_shutdown(self):
        self.server.stay_open = True
        self.close_tab(self.tab())
        self.wait_for(lambda: self.server.sessions == 0)
        time.sleep(self.server.close_grace * 2)
        self.assertTrue(self.thread.is_alive())

    def test_refused_connections_do_not_arm_shutdown(self):
        for headers in ({"X-Task-Calendar-Token": "wrong"},
                        {"Origin": "https://example.com"},
                        {"Host": "example.com"}):
            with self.subTest(headers=headers):
                _, response = self.connect(**headers)
                self.assertEqual(response.status, 403)
                response.read()
        self.assertEqual(self.server.sessions, 0)
        self.assertIsNone(self.server.idle_since)

    def test_a_stalled_request_body_is_refused(self):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=2)
        self.addCleanup(connection.close)
        with patch.object(self.server.RequestHandlerClass, "timeout", 0.1):
            connection.request("POST", "/api/tasks", "{", {
                "X-Task-Calendar-Token": "lifetime-test",
                "Content-Type": "application/json",
                "Content-Length": "50",
            })
            response = connection.getresponse()
            self.assertEqual(response.status, 400)
            self.assertIn(b"request body timed out", response.read())

    def test_closing_browser_waits_for_an_inflight_task_write(self):
        tab = self.tab()
        started, release = threading.Event(), threading.Event()
        result = []

        def write(calls, window, backlog_filter):
            started.set()
            release.wait(timeout=2)
            return {"saved": True}

        def request():
            connection = HTTPConnection("127.0.0.1", self.port, timeout=2)
            try:
                connection.request("POST", "/api/tasks", '{"description":"test"}', {
                    "X-Task-Calendar-Token": "lifetime-test",
                    "Content-Type": "application/json",
                    "Connection": "close",
                })
                response = connection.getresponse()
                result.append((response.status, response.read()))
            finally:
                connection.close()

        with patch.object(app, "change_task", side_effect=write):
            writer = threading.Thread(target=request)
            writer.start()
            try:
                self.assertTrue(started.wait(timeout=2))
                self.close_tab(tab)
                self.wait_for(lambda: self.server.sessions == 0)
                time.sleep(self.server.close_grace * 2)
                self.assertTrue(self.thread.is_alive())
            finally:
                release.set()
                writer.join(timeout=2)
        self.assertEqual(result, [(200, b'{"saved": true}')])
        self.thread.join(timeout=2)
        self.assertFalse(self.thread.is_alive())


if __name__ == "__main__":
    unittest.main()
