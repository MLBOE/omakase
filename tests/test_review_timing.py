"""Per-attempt decision telemetry, verdict time reserve and transient retry timing.

Offline only. The hook's review loop runs in-process against the loopback review-model stand-in from
test_hook, in both wire protocols, with the hook's `clock` and `sleep` replaced by a fake clock that the
stand-in advances while "answering", so no test waits in wall-clock time. Transport failures are
injected at the opener boundary (exception classes as urllib raises them), or come from a real closed
loopback port. The stand-in's verdicts are scripted; nothing here shows how a real model decides.
"""

import importlib.util
import io
import json
import os
import socket
import ssl
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_hook import FAKE_HOME, HOOK, Stub, read, verdict  # noqa: E402

PROTOCOLS = ("genai", "openai")
# Private values that must never reach the decision log: a gateway path, its key and an extra header.
SECRETS = ("private-tenant-7f3a", "SECRET-KEY-91c2", "SECRET-HEADER-55d0")


def load_hook():
    spec = importlib.util.spec_from_file_location("hook_review_timing", HOOK)
    hook = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(hook)
    return hook


class FakeClock:
    """Monotonic seconds that move only when a test (or the stand-in, while answering) advances them."""

    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds

    sleep = advance


class ScriptedOpener:
    """Raises the scripted exceptions in order, one per opened request (None passes that request to the
    real opener), then passes every later request through."""

    def __init__(self, real, script):
        self.real, self.script = real, script

    def open(self, request, timeout):
        error = self.script.pop(0) if self.script else None
        if error is not None:
            raise error
        return self.real.open(request, timeout=timeout)


class ReviewTimingTest(unittest.TestCase):
    def setUp(self):
        self.stub = Stub()
        threading.Thread(target=self.stub.serve_forever, daemon=True).start()
        self.addCleanup(self.stub.server_close)
        self.addCleanup(self.stub.shutdown)
        self.tmp = Path(tempfile.mkdtemp())
        self.work = self.tmp / "work"
        self.work.mkdir()
        (self.work / "tool.py").write_text("print('synthetic')\n")
        self.log = self.tmp / "decisions.jsonl"
        self.base_url = f"http://127.0.0.1:{self.stub.server_port}"
        self.hook = load_hook()
        self.clock = FakeClock()
        for name, value in (("clock", self.clock), ("sleep", self.clock.sleep), ("STARTED", self.clock.now)):
            patcher = mock.patch.object(self.hook, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def env(self, protocol, url=None):
        return {"PATH": os.environ["PATH"], "HOME": str(FAKE_HOME), "AGY_APPROVE_LOG": str(self.log),
                "AGY_LLM_GATEWAY_URL": url or self.base_url, "AGY_LLM_GATEWAY_API_KEY": "test-key",
                "AGY_LLM_GATEWAY_WIRE_PROTOCOL": protocol}

    def review(self, protocol, script=None, url=None):
        """Run model_review for a sandbox-bypassing command; `script` injects opener exceptions."""
        self.stub.requests.clear()
        real_build, script = urllib.request.build_opener, list(script or [])  # shared across turns
        opener = mock.patch.object(urllib.request, "build_opener",
                                   lambda *handlers: ScriptedOpener(real_build(*handlers), script))
        with mock.patch.dict(os.environ, self.env(protocol, url), clear=True), opener:
            return self.hook.model_review({"cwd": str(self.work)}, "run_command",
                                          {"CommandLine": "python3 tool.py", "BypassSandbox": True}, "test")

    def offered(self, index):
        body = self.stub.requests[index]["body"]
        return [f["name"] for g in body.get("tools", []) for f in g.get("functionDeclarations", [])] or \
               [g["function"]["name"] for g in body.get("tools", []) if "function" in g]

    def advance_while_answering(self, **seconds_by_request):
        """Advance the fake clock while the stand-in answers request n (keys like r1, r2)."""
        self.stub.before_reply = {int(k[1:]): (lambda s=s: self.clock.advance(s)) for k, s in seconds_by_request.items()}

    # ------------------------------------------------------------------------------------------
    # Telemetry
    # ------------------------------------------------------------------------------------------

    def test_transient_status_retry_recovers_and_every_attempt_is_logged(self):
        for protocol in PROTOCOLS:
            with self.subTest(protocol=protocol):
                self.clock.now = self.hook.STARTED
                self.stub.statuses = [503, 200]
                self.stub.reply = verdict()
                self.advance_while_answering(r1=3)
                decision, _, fields = self.review(protocol)
                self.assertEqual(decision, "auto_approve")
                self.assertEqual(len(self.stub.requests), 2)
                self.assertEqual(fields["rounds"][0]["attempt_log"], [
                    {"attempt": 1, "status": 503, "seconds": 3.0, "remaining_s": 42.0, "outcome": "transient"},
                    {"attempt": 2, "status": 200, "seconds": 0.0, "remaining_s": 41.0, "outcome": "ok"}])
                self.assertEqual((fields["attempts"], fields["retries"], fields["retries_recovered"]), (2, 1, 1))
                self.assertNotIn("retry_not_started", fields["rounds"][0])  # the next attempt was started
                self.assertEqual(fields["rounds"][0]["remaining_s"], 45.0)
                self.assertNotIn("failure", fields)

    def test_non_transient_status_and_exhausted_retry_stop_with_a_reason(self):
        for protocol in PROTOCOLS:
            for statuses, outcomes in (([400], ["stop: status not transient"]),
                                       ([503, 502], ["transient", "stop: retry already used"])):
                with self.subTest(protocol=protocol, statuses=statuses):
                    self.clock.now = self.hook.STARTED
                    self.stub.statuses = list(statuses)
                    decision, reason, fields = self.review(protocol)
                    log = fields["rounds"][0]["attempt_log"]
                    self.assertEqual([a["status"] for a in log], statuses)
                    self.assertEqual([a["outcome"] for a in log], outcomes)
                    # Technical failure before inspection: fresh permission, never a policy verdict.
                    self.assertEqual((decision, fields["failure"]), ("force_ask", "HTTPError"))
                    self.assertNotIn("retries_recovered", fields)
                    self.assertNotIn("native_verdict", fields)
                    # Retries are derived from the attempts actually started in the round.
                    self.assertEqual((fields["attempts"], fields.get("retries")), (len(statuses), len(statuses) - 1 or None))
                    self.assertNotIn("retry_not_started", fields["rounds"][0])

    def test_transport_categories_are_coarse_and_never_carry_messages(self):
        hook = self.hook
        secret = "http://127.0.0.1/" + SECRETS[0]
        cases = [
            (urllib.error.URLError(TimeoutError("timed out " + secret)), "timeout"),
            (TimeoutError("read timed out " + secret), "timeout"),
            (socket.timeout("timed out"), "timeout"),
            (urllib.error.URLError(ConnectionRefusedError(111, "refused " + secret)), "refused"),
            (ConnectionResetError(104, "reset " + secret), "reset"),
            (urllib.error.URLError(BrokenPipeError(32, "pipe")), "reset"),
            (urllib.error.URLError(socket.gaierror(-2, "Name or service not known " + secret)), "dns"),
            (urllib.error.URLError(ssl.SSLCertVerificationError(1, "certificate verify failed " + secret)), "tls"),
            (ssl.SSLEOFError(8, "EOF"), "tls"),
            (urllib.error.URLError("unknown url type " + secret), None),
            (OSError("other " + secret), None),
            (urllib.error.HTTPError(secret, 503, "unavailable", {}, None), None),
        ]
        for error, expected in cases:
            with self.subTest(error=type(error).__name__, expected=expected):
                self.assertEqual(hook.transport_category(error), expected)

    def test_transport_failures_are_logged_by_category_without_private_values(self):
        """Through main() and the real decision log: categories, numeric statuses, timing and stop reasons
        appear; the gateway URL path, key, extra header and exception messages do not."""
        mention = "http://127.0.0.1/" + SECRETS[0]
        refused_port = socket.socket()
        refused_port.bind(("127.0.0.1", 0))
        closed = f"http://127.0.0.1:{refused_port.getsockname()[1]}/{SECRETS[0]}"
        refused_port.close()  # a real loopback port with no listener: connection refused
        cases = [
            ("reset then ok", None, [urllib.error.URLError(ConnectionResetError(104, "reset " + mention))],
             ["reset", None], ["transient", "ok"], "auto_approve"),
            ("timeout then ok", None, [TimeoutError("timed out " + mention)], ["timeout", None], ["transient", "ok"], "auto_approve"),
            ("dns twice", None, [urllib.error.URLError(socket.gaierror(-3, "Temporary failure " + mention))] * 2,
             ["dns", "dns"], ["transient", "stop: retry already used"], "force_ask"),
            ("tls twice", None, [urllib.error.URLError(ssl.SSLCertVerificationError(1, "verify failed " + mention))] * 2,
             ["tls", "tls"], ["transient", "stop: retry already used"], "force_ask"),
            ("real refused loopback", closed, [], ["refused", "refused"], ["transient", "stop: retry already used"], "force_ask"),
        ]
        for protocol in PROTOCOLS:
            for label, url, script, transports, outcomes, expected in cases:
                with self.subTest(protocol=protocol, case=label):
                    self.clock.now = self.hook.STARTED
                    self.stub.requests.clear()
                    self.stub.reply = verdict()
                    if self.log.exists():
                        self.log.unlink()
                    env = {**self.env(protocol, url or f"{self.base_url}/{SECRETS[0]}"),
                           "AGY_LLM_GATEWAY_API_KEY": SECRETS[1], "AGY_LLM_GATEWAY_HEADERS": "X-Tenant: " + SECRETS[2]}
                    event = {"hookEventName": "PreToolUse", "conversationId": "conv-telemetry", "cwd": str(self.work),
                             "workspacePaths": [str(self.work)],
                             "toolCall": {"name": "run_command", "id": "call_1",
                                          "args": {"CommandLine": "python3 tool.py", "BypassSandbox": True}}}
                    real_build = urllib.request.build_opener
                    stdout = io.StringIO()
                    with mock.patch.dict(os.environ, env, clear=True), \
                            mock.patch.object(urllib.request, "build_opener",
                                              lambda *h, s=list(script): ScriptedOpener(real_build(*h), s)), \
                            mock.patch("sys.stdin", io.StringIO(json.dumps(event))), mock.patch("sys.stdout", stdout):
                        self.hook.main()
                    self.assertEqual(json.loads(stdout.getvalue())["decision"], expected)
                    text = self.log.read_text()
                    row = json.loads(text)
                    log = row["rounds"][0]["attempt_log"]
                    self.assertEqual([a.get("transport") for a in log], transports)
                    self.assertEqual([a["outcome"] for a in log], outcomes)
                    self.assertTrue(all(set(a) <= {"attempt", "status", "transport", "seconds", "remaining_s", "outcome"} for a in log))
                    if expected == "auto_approve":
                        self.assertEqual((log[-1]["status"], row["retries_recovered"]), (200, 1))
                    else:
                        self.assertEqual(row["verdict"], None)
                        self.assertNotIn("technical_stop", row)  # no inspection began: fresh permission
                    for value in SECRETS + ("timed out", "Temporary failure", "verify failed", "reset http"):
                        self.assertNotIn(value, text)
                    self.assertNotIn(SECRETS[0], stdout.getvalue())

    def test_hard_deadline_inside_a_request_or_between_requests_is_recorded(self):
        for protocol in PROTOCOLS:
            with self.subTest(protocol=protocol, stage="request before inspection"):
                self.clock.now = self.hook.STARTED
                # The SIGALRM handler raises ReviewTimeout inside the blocked socket wait; simulated here.
                decision, _, fields = self.review(protocol, [self.hook.ReviewTimeout()])
                self.assertEqual(decision, "force_ask")
                self.assertEqual(fields["failure"], "deadline exhausted (45s)")
                self.assertEqual(fields["deadline_stage"], "backend request")
                self.assertEqual(fields["rounds"][0]["attempt_log"][0]["outcome"], "stop: hard deadline")
                self.assertNotIn("technical_stop", fields)
            with self.subTest(protocol=protocol, stage="request after inspection"):
                self.clock.now = self.hook.STARTED
                self.stub.replies = [[read("tool.py")]]
                decision, _, fields = self.review(protocol, [None, self.hook.ReviewTimeout()])
                self.assertEqual(decision, "deny")  # inspection began: host command technical stop
                self.assertTrue(fields["technical_stop"] and fields["retryable"])
                self.assertEqual(fields["deadline_stage"], "backend request")
                self.assertEqual(fields["rounds"][1]["attempt_log"][-1]["outcome"], "stop: hard deadline")
            with self.subTest(protocol=protocol, stage="late inspection reply past the deadline"):
                self.clock.now = self.hook.STARTED
                self.stub.replies = [[read("tool.py")]]
                self.advance_while_answering(r1=46)
                decision, _, fields = self.review(protocol)
                self.assertEqual(decision, "deny")
                self.assertEqual(fields["deadline_stage"], "between requests")
                self.assertEqual(len(self.stub.requests), 1)  # nothing is sent after the deadline
                self.assertEqual(fields["rounds"][0]["attempt_log"][0]["remaining_s"], -1.0)
                self.stub.before_reply = {}

    # ------------------------------------------------------------------------------------------
    # Verdict time reserve and retry timing
    # ------------------------------------------------------------------------------------------

    def test_time_reserve_rule(self):
        hook = self.hook
        self.assertEqual(hook.VERDICT_RESERVE_S, 10)
        self.assertTrue(hook.time_allows_inspection(20, 0))
        self.assertFalse(hook.time_allows_inspection(19.99, 0))
        self.assertTrue(hook.time_allows_inspection(30, 15))
        self.assertFalse(hook.time_allows_inspection(29.9, 15))
        rounds = [{"attempt_log": [{"outcome": "transient", "seconds": 40}, {"outcome": "ok", "seconds": 7.5}]},
                  {"attempt_log": [{"outcome": "ok", "seconds": 12.25}]}, {}]
        self.assertEqual(hook.slowest_attempt(rounds), 12.25)  # failed attempts do not estimate a turn
        self.assertEqual(hook.slowest_attempt([]), 0)

    def test_inspection_is_offered_only_with_time_for_a_following_verdict(self):
        """A slow or late inspection reply is answered with its results plus a verdict-only turn; a fast one
        keeps inspection available."""
        cases = (("fast reply", 2, ["view_file", "list_dir", "submit_verdict"], None),
                 ("slow turn estimate", 26, ["submit_verdict"], 2),   # 19 s left < 2 x 26 s
                 ("late reply inside reserve", 40, ["submit_verdict"], 2))  # 5 s left < 2 x reserve
        for protocol in PROTOCOLS:
            for label, seconds, second_offer, verdict_turn in cases:
                with self.subTest(protocol=protocol, case=label):
                    self.clock.now = self.hook.STARTED
                    self.stub.replies = [[read("tool.py")], verdict()]
                    self.advance_while_answering(r1=seconds)
                    decision, _, fields = self.review(protocol)
                    self.assertEqual(decision, "auto_approve")
                    self.assertEqual(self.offered(0), ["view_file", "list_dir", "submit_verdict"])
                    self.assertEqual(self.offered(1), second_offer)
                    self.assertEqual(fields.get("verdict_turn_for_time"), verdict_turn)
                    raw = self.stub.requests[1]["raw_text"]
                    self.assertIn("synthetic", raw)  # the late reply's read result is still delivered
                    self.assertEqual("final turn" in raw, verdict_turn is not None)
                    self.assertEqual(fields["rounds"][1]["remaining_s"], 45.0 - seconds)

    def test_a_retry_that_would_consume_the_verdict_reserve_is_sent_verdict_only(self):
        for protocol in PROTOCOLS:
            with self.subTest(protocol=protocol):
                self.clock.now = self.hook.STARTED
                self.stub.replies = [[read("tool.py")], verdict()]
                self.stub.statuses = [200, 503, 200]
                self.advance_while_answering(r2=26)  # 503 after 26 s: 19 s left, retry allowed (>= 15)
                decision, _, fields = self.review(protocol)
                self.assertEqual(decision, "auto_approve")
                self.assertEqual([self.offered(i) for i in range(3)],
                                 [["view_file", "list_dir", "submit_verdict"]] * 2 + [["submit_verdict"]])
                second = fields["rounds"][1]
                self.assertEqual(second["offered_on_retry"], ["submit_verdict"])
                self.assertEqual(fields["verdict_turn_for_time"], 2)
                self.assertEqual([a["outcome"] for a in second["attempt_log"]], ["transient", "ok"])
                self.assertEqual(second["attempt_log"][0]["remaining_s"], 19.0)
                self.assertEqual(second["attempt_log"][1]["remaining_s"], 18.0)  # after the 1 s pause

    def test_no_retry_without_retry_time_and_none_after_the_deadline(self):
        for protocol in PROTOCOLS:
            with self.subTest(protocol=protocol):
                self.clock.now = self.hook.STARTED
                self.stub.statuses = [503]
                self.advance_while_answering(r1=31)  # 14 s left
                decision, _, fields = self.review(protocol)
                self.assertEqual(decision, "force_ask")
                self.assertEqual(len(self.stub.requests), 1)
                self.assertEqual(fields["rounds"][0]["attempt_log"][0]["outcome"], "stop: under 15s remain")
                self.stub.before_reply = {}
                # post_review itself never starts an attempt once the deadline has passed.
                with self.assertRaises(self.hook.ReviewTimeout):
                    self.hook.post_review(self.base_url, {}, {"x": 1}, None, self.clock.now, {})
                self.assertEqual(len(self.stub.requests), 1)


    # ------------------------------------------------------------------------------------------
    # Request failure surfaces and retry accounting (review fixes)
    # ------------------------------------------------------------------------------------------

    def run_main(self, env, args=None):
        """Run the hook's main() in-process with `env`; return (stdout text, decision, log text)."""
        if self.log.exists():
            self.log.unlink()
        event = {"hookEventName": "PreToolUse", "conversationId": "conv-request", "cwd": str(self.work),
                 "workspacePaths": [str(self.work)],
                 "toolCall": {"name": "run_command", "id": "call_1",
                              "args": args or {"CommandLine": "python3 tool.py", "BypassSandbox": True}}}
        stdout = io.StringIO()
        with mock.patch.dict(os.environ, env, clear=True), \
                mock.patch("sys.stdin", io.StringIO(json.dumps(event))), mock.patch("sys.stdout", stdout):
            self.hook.main()
        return stdout.getvalue(), json.loads(stdout.getvalue())["decision"], self.log.read_text()

    def test_request_setup_failures_never_expose_headers_or_endpoints(self):
        """An invalid header value (synthetic carriage return), a scheme-less endpoint and a non-numeric port
        fail as RequestFailed naming only the exception class, in stdout and in the decision log."""
        cases = [
            ("header with CR", {"AGY_LLM_GATEWAY_HEADERS": "X-Tenant: " + SECRETS[2] + "\rX-Injected: 1"}, None, "ValueError"),
            ("scheme-less endpoint", {}, f"{SECRETS[0]}.invalid/{SECRETS[0]}", "ValueError"),
            ("non-numeric port", {}, f"http://127.0.0.1:{SECRETS[0]}/{SECRETS[0]}", "InvalidURL"),
        ]
        for protocol in PROTOCOLS:
            for label, extra, url, kind in cases:
                with self.subTest(protocol=protocol, case=label):
                    self.clock.now = self.hook.STARTED
                    self.stub.requests.clear()
                    env = {**self.env(protocol, url or f"{self.base_url}/{SECRETS[0]}"),
                           "AGY_LLM_GATEWAY_API_KEY": SECRETS[1], **extra}
                    stdout, decision, text = self.run_main(env)
                    row = json.loads(text)
                    self.assertEqual(decision, "force_ask")  # no inspection began
                    self.assertEqual(row["failure"], f"RequestFailed: review request could not be completed ({kind})")
                    self.assertEqual(row["rounds"][0]["attempt_log"][0]["outcome"], "stop: request failed")
                    self.assertEqual(self.stub.requests, [])
                    for secret in SECRETS:
                        self.assertNotIn(secret, text)
                        self.assertNotIn(secret, stdout)

    def test_a_retry_blocked_by_the_request_budget_is_not_counted_as_a_retry(self):
        """A timeout whose retry cannot be sent because the cumulative byte budget cannot carry it records that
        reason; nothing counts as a retry and only one attempt was sent (large synthetic CJK action)."""
        hook = self.hook
        body = {"contents": [{"role": "user", "parts": [{"text": "文" * 20000}]}]}
        size = len(hook.wire_bytes(body))
        record, usage = {}, {"request_bytes": 0}
        real_build = urllib.request.build_opener
        with mock.patch.object(hook, "MAX_TOTAL_REQUEST_BYTES", size + size // 2), \
                mock.patch.object(urllib.request, "build_opener",
                                  lambda *h: ScriptedOpener(real_build(*h), [TimeoutError("timed out")])):
            with self.assertRaises(hook.InspectionBudget):
                hook.post_review(self.base_url, {}, body, None, self.clock.now + 45, record, usage)
        self.assertEqual(record["attempt_log"], [{"attempt": 1, "transport": "timeout", "seconds": 0.0,
                                                  "remaining_s": 45.0, "outcome": "transient"}])
        self.assertEqual(record["retry_not_started"], "over request byte budget")  # no second entry: no retry
        self.assertEqual((record["attempts"], usage["request_bytes"]), (1, size))
        command = {"CommandLine": "echo " + "文" * 20000, "BypassSandbox": True}
        for protocol in PROTOCOLS:
            with self.subTest(protocol=protocol):
                self.clock.now = self.hook.STARTED
                self.stub.requests.clear()
                real_build, script = urllib.request.build_opener, [TimeoutError("timed out")]
                with mock.patch.dict(os.environ, self.env(protocol), clear=True), \
                        mock.patch.object(hook, "MAX_TOTAL_REQUEST_BYTES", 120 * 1024), \
                        mock.patch.object(urllib.request, "build_opener",
                                          lambda *h: ScriptedOpener(real_build(*h), script)):
                    decision, _, fields = hook.model_review({"cwd": str(self.work)}, "run_command", command, "test")
                self.assertEqual(decision, "force_ask")
                self.assertIn("serialized request budget exceeded", fields["failure"])
                log = fields["rounds"][0]["attempt_log"]
                self.assertEqual([a["outcome"] for a in log], ["transient"])
                self.assertEqual(fields["rounds"][0]["retry_not_started"], "over request byte budget")
                self.assertEqual(fields["attempts"], 1)
                self.assertNotIn("retries", fields)
                self.assertNotIn("retries_recovered", fields)
                self.assertEqual(self.stub.requests, [])  # the only attempt timed out before reaching the stub

    def test_a_deadline_before_or_during_retry_cleanup_is_recorded_and_never_swallowed(self):
        hook = self.hook
        for protocol in PROTOCOLS:
            with self.subTest(protocol=protocol, case="alarm during the retry pause"):
                self.clock.now = self.hook.STARTED
                self.stub.statuses = [503]

                def alarm(seconds):
                    raise hook.ReviewTimeout()
                with mock.patch.object(hook, "sleep", alarm):
                    decision, _, fields = self.review(protocol)
                self.assertEqual(decision, "force_ask")
                self.assertEqual([a["outcome"] for a in fields["rounds"][0]["attempt_log"]], ["transient"])
                self.assertEqual(fields["rounds"][0]["retry_not_started"], "hard deadline")
                self.assertEqual(fields["deadline_stage"], "between requests")
                self.assertEqual(fields["attempts"], 1)
                self.assertNotIn("retries", fields)
                self.assertEqual(len(self.stub.requests), 1)

            with self.subTest(protocol=protocol, case="deadline passed during the retry pause"):
                # No alarm: the pause itself ends past the deadline, so the retry is never started.
                self.clock.now = self.hook.STARTED
                self.stub.requests.clear()
                self.stub.statuses = [503]
                self.advance_while_answering(r1=29)  # 16 s left: the retry is eligible
                with mock.patch.object(hook, "sleep", lambda seconds: self.clock.advance(17)):
                    decision, _, fields = self.review(protocol)
                self.stub.before_reply = {}
                self.assertEqual(decision, "force_ask")
                self.assertEqual(fields["failure"], "deadline exhausted (45s)")
                self.assertEqual([a["outcome"] for a in fields["rounds"][0]["attempt_log"]], ["transient"])
                self.assertEqual(fields["rounds"][0]["retry_not_started"], "hard deadline")
                self.assertEqual((fields["attempts"], fields["deadline_stage"]), (1, "between requests"))
                self.assertNotIn("retries", fields)
                self.assertEqual(len(self.stub.requests), 1)

            with self.subTest(protocol=protocol, case="alarm while closing a transient HTTP error"):
                self.clock.now = self.hook.STARTED
                self.stub.requests.clear()

                class AlarmOnClose(urllib.error.HTTPError):
                    def close(self):
                        raise hook.ReviewTimeout()
                error = AlarmOnClose("http://127.0.0.1/", 503, "unavailable", {}, None)
                decision, _, fields = self.review(protocol, [error])
                self.assertEqual(decision, "force_ask")
                self.assertEqual(fields["failure"], "deadline exhausted (45s)")
                self.assertEqual(fields["rounds"][0]["attempt_log"][0]["outcome"], "stop: hard deadline")
                self.assertEqual(fields["deadline_stage"], "backend request")
                self.assertEqual(self.stub.requests, [])  # no retry was sent after the alarm

if __name__ == "__main__":
    unittest.main()
