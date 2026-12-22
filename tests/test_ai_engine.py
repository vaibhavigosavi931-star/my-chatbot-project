import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))

import ai_engine  # noqa: E402


class TestPythonAiEngine(unittest.TestCase):
    def test_build_gemini_payload_with_attachments(self):
        payload = ai_engine.build_gemini_payload(
            [
                {
                    "role": "user",
                    "content": "Check this",
                    "attachments": [
                        {
                            "kind": "image",
                            "name": "img.png",
                            "dataUrl": "data:image/png;base64,QUJD",
                        },
                        {
                            "kind": "text",
                            "name": "code.py",
                            "textContent": "print(1)",
                        },
                    ],
                },
                {"role": "assistant", "content": "Looks good", "attachments": []},
            ],
            "Be concise.",
        )

        self.assertEqual(payload["systemInstruction"], {"parts": [{"text": "Be concise."}]})
        self.assertEqual(payload["contents"][0]["role"], "user")
        self.assertEqual(payload["contents"][1]["role"], "model")
        self.assertIn("print(1)", payload["contents"][0]["parts"][0]["text"])
        self.assertEqual(
            payload["contents"][0]["parts"][1],
            {"inlineData": {"mimeType": "image/png", "data": "QUJD"}},
        )

    def test_build_openai_and_ollama_messages(self):
        msgs = [
            {
                "role": "user",
                "content": "Analyze",
                "attachments": [
                    {"kind": "image", "dataUrl": "data:image/jpeg;base64,WFla"}
                ],
            }
        ]
        openai_msgs = ai_engine.build_openai_messages(msgs, "System")
        self.assertEqual(openai_msgs[0], {"role": "system", "content": "System"})
        self.assertEqual(openai_msgs[1]["content"][1]["image_url"]["url"], "data:image/jpeg;base64,WFla")

        ollama_msgs = ai_engine.build_ollama_messages(msgs, "System")
        self.assertEqual(ollama_msgs[1]["images"], ["WFla"])

    def test_fetch_available_models_returns_defaults_without_key(self):
        result = ai_engine.fetch_available_models({"provider": "gemini", "apiKey": ""})
        self.assertEqual(result["source"], "defaults")
        self.assertIn("gemini-3.1-flash-lite", result["models"])


if __name__ == "__main__":
    unittest.main()
