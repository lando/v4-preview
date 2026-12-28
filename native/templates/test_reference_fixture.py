"""Exercise isolation without launching Lando or reading the host environment."""
import unittest
from unittest.mock import patch

from reference_fixture import Fixture, ROOTS, prepare


class IsolationTests(unittest.TestCase):
    def setUp(self):
        self.fixture = Fixture()
        self.addCleanup(self.fixture.cleanup)
        self.work = self.fixture.root / "shop"
        self.work.mkdir()

    def test_missing_setup_never_launches(self):
        with patch("reference_fixture.subprocess.run") as launch:
            for missing in (None, {}, *ROOTS, "LANDO_CONFIG__TELEMETRY__ENABLED"):
                def broken(base):
                    if not missing:
                        return missing
                    env = prepare(base)
                    del env[missing]
                    return env

                with self.subTest(missing=missing), patch("reference_fixture.prepare", broken):
                    with self.assertRaises(ValueError):
                        self.fixture.run("/fixture/cli", self.work, [])
            launch.assert_not_called()

    def test_redirected_setup_never_launches(self):
        def redirected(base):
            env = prepare(base)
            (base / "system").rmdir()
            (base / "system").symlink_to(self.work)
            return env

        with patch("reference_fixture.subprocess.run") as launch:
            with patch("reference_fixture.prepare", redirected), self.assertRaises(ValueError):
                self.fixture.run("/fixture/cli", self.work, [])
            with self.assertRaises(ValueError):
                self.fixture.run("/fixture/cli", self.fixture.root, [])
            launch.assert_not_called()

    def test_policy_override_never_launches(self):
        def enabled(base):
            return prepare(base) | {"LANDO_CONFIG__TELEMETRY__ENABLED": "true"}

        with patch("reference_fixture.subprocess.run") as launch:
            with patch("reference_fixture.prepare", enabled), self.assertRaises(ValueError):
                self.fixture.run("/fixture/cli", self.work, [])
            launch.assert_not_called()

    def test_fresh_isolated_launch(self):
        with patch("reference_fixture.subprocess.run") as launch:
            for _ in range(2):
                self.fixture.run("/fixture/cli", self.work, ["describe"])
            first, second = [call.kwargs["env"] for call in launch.call_args_list]
            self.assertEqual(first["LANDO_CONFIG__TELEMETRY__ENABLED"], "false")
            self.assertEqual(first.keys(), ROOTS.keys() | {"PATH", "LANDO_PROVIDER", "LANDO_CONFIG__TELEMETRY__ENABLED"})
            for key in ROOTS:
                self.assertNotEqual(first[key], second[key])
                self.assertTrue(first[key].startswith(str(self.fixture.root) + "/"))
