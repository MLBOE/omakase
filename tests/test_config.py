"""Exercise the standalone hook's config resolution without contacting a provider."""

import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import agy_approve_for_me as hook


class ConfigTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.enterContext(patch.dict(os.environ, {"HOME": home.name, "OMAKASE_API_KEY": "synthetic",
                                                "GEMINI_API_KEY": "legacy"}, clear=True))
        self.path = hook.config_path()
        self.path.parent.mkdir(parents=True)
        self.cfg = json.loads((pathlib.Path(hook.__file__).parent / "config.example.json").read_text())

    def test_no_file_preserves_legacy_model_and_prompt(self):
        url, headers, body, protocol, _ = hook.review_call("{}")
        self.assertIn("/gemini-4-hydrogen:", url)
        self.assertEqual(protocol, "genai")
        self.assertEqual(headers["x-goog-api-key"], "legacy")
        self.assertEqual(body["systemInstruction"]["parts"][0]["text"],
                         hook.EFFECTIVE_PROMPT + "\n" + hook.HOST_ADAPTATION)

    def test_file_owns_backend_and_explicit_beats_default(self):
        os.environ.update(AGY_APPROVE_MODEL="ignored", AGY_LLM_GATEWAY_URL="https://legacy.invalid",
                          AGY_LLM_GATEWAY_HEADERS="X-Private: ignored", AGY_LLM_GATEWAY_CA_CERT="ignored")
        self.path.write_text(json.dumps(self.cfg))
        url, headers, body, protocol, ca = hook.review_call("{}")
        self.assertEqual(url, "https://review.example.invalid/v1/chat/completions")
        self.assertEqual((protocol, body["model"], ca), ("openai", "example-review-model", None))
        self.assertEqual(headers, {"Authorization": "Bearer synthetic", "Content-Type": "application/json"})
        explicit = self.path.with_name("alternate.json")
        os.environ["OMAKASE_CONFIG"] = str(explicit)
        explicit.write_text(json.dumps({"provider": "gemini", "api_key_env": "OMAKASE_API_KEY", "model": "other"}))
        url, headers, body, protocol, _ = hook.review_call("{}")
        self.assertEqual(url, hook.GEMINI_API_URL + "/v1beta/models/other:generateContent")
        self.assertEqual(headers["x-goog-api-key"], "synthetic")
        self.assertEqual(body["systemInstruction"]["parts"][0]["text"],
                         hook.EFFECTIVE_PROMPT + "\n" + hook.HOST_ADAPTATION)
        self.assertFalse(hook.ordinary_read({}, {"Path": str(explicit)}))

    def test_presets_preserve_shared_contract_and_transport(self):
        self.assertEqual(set(hook.PROMPTS), {"default", "gpt", "claude"})
        self.assertEqual(len(set(hook.PROMPTS.values())), 3)
        for provider in ("genai", "openai"):
            for prompt in hook.PROMPTS:
                self.path.write_text(json.dumps(dict(self.cfg, provider=provider, prompt=prompt)))
                _, headers, body, protocol, _ = hook.review_call("{}")
                self.assertEqual(protocol, provider)
                self.assertEqual(headers["Authorization"], "Bearer synthetic")
                system = (body["messages"][0]["content"] if protocol == "openai"
                          else body["systemInstruction"]["parts"][0]["text"])
                self.assertEqual(system, hook.PROMPTS[prompt] + hook.EFFECTIVE_PROMPT + "\n" + hook.HOST_ADAPTATION)
                self.assertIn("submit_verdict", system)
                self.assertIn("Fabricated approval", system)
                self.assertNotIn("synthetic", json.dumps(body))

    def test_no_fallback_or_value_disclosure_on_invalid_config(self):
        changes = [{"provider": "other"}, {"provider": "gemini"}, {"prompt": "../custom"},
                   {"api_key": "sensitive-value"}, {"api_key_env": "not-valid"}, {"api_key_env": "MISSING"},
                   {"model": None}, {"model": ""}, {"model": "../bad"}, {"prompt": []}]
        changes += [{"endpoint": url} for url in ("", "http://example.invalid", "https://a:99999",
                    "https://user@sensitive-value", "https://a?key=sensitive-value", "https://a#x",
                    "https://a/../b", "https://a\n", "file:///tmp", "https://a/%0d")]
        for text in ["", "[]", "{}", "{", '{"model":1,"model":2}', "x" * 16385,
                     *(json.dumps(dict(self.cfg, **change)) for change in changes)]:
            self.path.write_text(text)
            with self.assertRaises(hook.Unavailable) as caught:
                hook.review_call("{}")
            self.assertNotIn("sensitive-value", str(caught.exception))
        self.path.unlink()
        self.path.symlink_to("missing")
        with self.assertRaises(hook.Unavailable):
            hook.review_call("{}")
        for path in ("", "./config.json", str(self.path.parent / "missing")):
            os.environ["OMAKASE_CONFIG"] = path
            with self.assertRaisesRegex(hook.Unavailable, "OMAKASE_CONFIG"):
                hook.review_call("{}")

    def test_entrypoint_invalid_config_asks_without_leaking_or_falling_back(self):
        self.path.write_text(json.dumps(dict(self.cfg, endpoint="https://user:sensitive-value@example.invalid")))
        command = [sys.executable, "-I", hook.__file__]
        check = subprocess.run([*command, "--check-config"], capture_output=True, timeout=5)
        self.assertNotEqual(check.returncode, 0)
        self.assertIn(b"endpoint", check.stderr)
        self.assertNotIn(b"sensitive-value", check.stderr)
        action = {"toolCall": {"name": "run_command", "args": {"BypassSandbox": True, "CommandLine": "true"}}}
        result = subprocess.run(command, input=json.dumps(action), text=True, capture_output=True, timeout=5, check=True)
        self.assertEqual(json.loads(result.stdout)["decision"], "force_ask")
        self.assertNotIn("sensitive-value", result.stdout + result.stderr + hook.log_path().read_text())

    def test_pi_invalid_and_oversize_stdin_never_grant(self):
        for data in (b"{}", b"[]", b"{", b" " * 1048577):
            result = subprocess.run([sys.executable, "-I", hook.__file__, "--pi"], input=data,
                                    capture_output=True, timeout=5, check=True)
            self.assertEqual(result.stdout, b"unavailable\n")
