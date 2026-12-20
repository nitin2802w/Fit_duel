import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import stack
from verify import TestStack


class ConfigTests(unittest.TestCase):
    def test_credential_generation_and_idempotence(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            sample = (stack.ROOT / ".env.example").read_bytes()
            (root / ".env.example").write_bytes(sample)
            with patch.object(stack, "ROOT", root):
                values = stack.initialize()
                self.assertEqual(stack.initialize(), values)
                self.assertEqual(len({values[k] for k in stack.KEYS}), len(stack.KEYS))
                other = stack.validate(stack.template())
                self.assertTrue(all(values[k] != other[k] for k in stack.KEYS))

    def test_template_alone_cannot_start_services(self):
        with self.assertRaises(ValueError):
            stack.validate((stack.ROOT / ".env.example").read_text())

    def test_invalid_existing_config_never_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / ".env"
            path.write_text("APP_ENV=production")
            with patch.object(stack, "ROOT", root), self.assertRaises(ValueError):
                stack.initialize()
            self.assertEqual(path.read_text(), "APP_ENV=production")

    def test_reject_invalid_web_port_reused_secret_and_unreleased_mode(self):
        source = stack.template()
        values = stack.validate(source)
        for variant in [source.replace("8081", "0"), source.replace("8081", "65536"),
                        source.replace(values["SESSION_KEY"], values["ROOM_HMAC_KEY"]),
                        source.replace("ENABLE_PRIVATE=false", "ENABLE_PRIVATE=true")]:
            with self.subTest(), self.assertRaises(ValueError):
                stack.validate(variant)

    def test_no_reset_on_local_project_or_modified_configuration(self):
        with tempfile.TemporaryDirectory() as folder:
            test = TestStack(Path(folder) / "test.env")
            name = test.name
            with patch.object(test, "compose") as command:
                test.name = "fitduel-local"
                with self.assertRaises(RuntimeError):
                    test.reset()
                test.name = name
                test.env_file.write_text(stack.template())
                with self.assertRaises(ValueError):
                    test.reset()
                test.env_file.write_text(stack.template(test_port=12345))
                with self.assertRaises(RuntimeError):
                    test.reset()
                command.assert_not_called()
