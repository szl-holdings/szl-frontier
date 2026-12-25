import unittest
from importlib.metadata import PackageNotFoundError
from unittest.mock import patch

from szl_frontier.health import health_payload


class HealthTests(unittest.TestCase):
    @patch("szl_frontier.health.version", return_value="0.6.4")
    def test_health_payload_uses_installed_distribution(self, distribution_version):
        payload = health_payload()
        self.assertEqual(payload["status"], "ok")
        self.assertEqual(payload["service"], "szl-frontier")
        self.assertEqual(payload["contract"], "szl.wiring.v1")
        self.assertEqual(payload["version"], "0.6.4")
        distribution_version.assert_called_once_with("szl-frontier-control-plane")

    @patch("szl_frontier.health.version", side_effect=PackageNotFoundError)
    def test_missing_installed_distribution_has_explicit_source_version(self, distribution_version):
        self.assertEqual(health_payload()["version"], "0.0.0+source")
        distribution_version.assert_called_once_with("szl-frontier-control-plane")


if __name__ == "__main__":
    unittest.main()
