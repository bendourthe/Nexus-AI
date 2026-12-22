"""Synthetic browser harness. No Nexus process, screen recording or model."""

import tempfile
import unittest
from pathlib import Path

from desktop import Studio


class Samples:
    def __init__(self):
        self.record = {"issues": [], "screens": []}

    def frame(self, image, label=None, **metrics):
        if label:
            self.record["screens"].append(label)


class BrowserChecks(unittest.TestCase):
    def test_session_rejects_reordered_history_and_model_drift(self):
        from playwright.sync_api import sync_playwright
        with tempfile.TemporaryDirectory() as folder, sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                page = browser.new_page()
                page.set_content("""
                <select data-testid="chat-model-select"><option>first</option><option>other</option></select>
                <div data-testid="message-row-a" data-role="user">Remember X</div>
                <div data-testid="message-row-b" data-role="user">Recall X</div>
                """)
                studio = Studio(page, Path(folder), {})
                studio.rec = Samples()
                studio.prompts = ["Remember X", "Recall X"]
                studio.verify_transcript()
                self.assertEqual(studio.rec.record["restored_prompts"], 2)
                studio.verify_model("chat", "first")
                page.locator("select").select_option("other")
                with self.assertRaisesRegex(ValueError, "observed other"):
                    studio.verify_model("chat", "first")
                page.evaluate("document.body.append(document.querySelector('div'))")
                with self.assertRaisesRegex(ValueError, "reordered"):
                    studio.verify_transcript()
            finally:
                browser.close()

    def test_driver_never_clicks_a_tool_decision(self):
        from playwright.sync_api import sync_playwright
        with tempfile.TemporaryDirectory() as folder, sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                page = browser.new_page()
                page.set_content("""
                <div data-testid="coding-tool-approval">
                    <button onclick="window.clicked=true">Approve once</button>
                    <button onclick="window.clicked=true">Reject</button>
                </div>
                <script>setTimeout(() => document.querySelector('div').remove(), 1100)</script>
                """)
                studio = Studio(page, Path(folder), {})
                studio.rec = Samples()
                studio.wait_for_operator()
                self.assertEqual(studio.rec.record["screens"], ["permission", "permission-closed"])
                self.assertFalse(page.evaluate("!!window.clicked"))
                self.assertFalse(page.get_by_test_id("coding-tool-approval").count())
            finally:
                browser.close()

    def test_driver_waits_for_new_response_and_rejects_wrong_answer(self):
        from playwright.sync_api import sync_playwright
        with tempfile.TemporaryDirectory() as folder, sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            try:
                page = browser.new_page()
                page.set_content("""
                <a href="/chatbot" onclick="return false">Chat</a>
                <select data-testid="chat-model-select"><option value="local">Local</option></select>
                <button data-testid="folder-tree-new-chat">New</button>
                <div data-role="assistant" data-testid="message-row-stale">OLD</div>
                <textarea data-testid="media-composer-textarea"></textarea>
                <button data-testid="media-composer-submit" onclick="send()">Submit</button>
                <script>
                  let n=0;
                  function send(){
                    const row=document.createElement('div');
                    row.dataset.role='assistant';
                    row.dataset.testid='message-row-'+(++n);
                    row.innerHTML='<div data-testid="message-pending-'+n+'">Loading</div>';
                    document.body.append(row);
                    setTimeout(()=>row.innerHTML='<div data-testid="message-bubble-'+n+'">699</div>',650);
                  }
                </script>
                """)
                studio = Studio(page, Path(folder), {})
                case = dict(kind="chat", action="math", model="local", prompt="37*19-4", expect="699")
                rec = Samples()
                studio.run(case, rec)
                self.assertEqual(rec.record["answer"], "699")
                self.assertTrue(rec.record["busy_seen"])
                self.assertIn("result", rec.record["screens"])
                with self.assertRaisesRegex(ValueError, "Incorrect response"):
                    studio.run({**case, "expect": "OLD"}, Samples())
            finally:
                browser.close()
