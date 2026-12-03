# -*- coding: utf-8 -*-
"""Unit tests for adb_is_rooted and /adb/device/root-status."""

from __future__ import annotations

import os
import subprocess
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from tools.adb_tools.core import adb_is_rooted
from tools.api.app import create_app


def _completed(returncode: int = 0, stdout: str = "", stderr: str = "") -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess(
        args=["adb"],
        returncode=returncode,
        stdout=stdout,
        stderr=stderr,
    )


class TestAdbRootStatus(unittest.TestCase):
    @patch("tools.adb_tools.core.adb_available", return_value=True)
    @patch("tools.adb_tools.core.run_adb")
    def test_adb_is_rooted_uid0(self, mock_run, _mock_avail) -> None:
        mock_run.return_value = _completed(0, "uid=0(root) gid=0(root) groups=0(root)\n")
        self.assertTrue(adb_is_rooted("SER123"))

    @patch("tools.adb_tools.core.adb_available", return_value=True)
    @patch("tools.adb_tools.core.run_adb")
    def test_adb_is_rooted_shell_user(self, mock_run, _mock_avail) -> None:
        mock_run.return_value = _completed(0, "uid=2000(shell) gid=2000(shell)\n")
        self.assertFalse(adb_is_rooted("SER123"))

    @patch("tools.adb_tools.core.adb_available", return_value=True)
    @patch("tools.adb_tools.core.run_adb")
    def test_adb_is_rooted_numeric_zero(self, mock_run, _mock_avail) -> None:
        mock_run.return_value = _completed(0, "0\n")
        self.assertTrue(adb_is_rooted("SER123"))

    @patch("tools.adb_tools.core.adb_available", return_value=True)
    @patch("tools.adb_tools.core.run_adb")
    def test_adb_is_rooted_empty_falls_back_to_getprop(self, mock_run, _mock_avail) -> None:
        mock_run.side_effect = [
            _completed(0, ""),
            _completed(0, "1\n"),
        ]
        self.assertTrue(adb_is_rooted("SER123"))
        self.assertEqual(mock_run.call_count, 2)

    @patch("tools.adb_tools.core.adb_available", return_value=True)
    @patch("tools.adb_tools.core.run_adb")
    def test_adb_is_rooted_raises_on_nonzero(self, mock_run, _mock_avail) -> None:
        mock_run.return_value = _completed(1, "", "error: device offline\n")
        with self.assertRaises(RuntimeError):
            adb_is_rooted("SER123")

    @patch("tools.api.routes.adb_ops.adb_is_rooted")
    def test_root_status_endpoint(self, mock_is_rooted) -> None:
        os.environ.pop("TOOLBOX_API_TOKEN", None)
        app = create_app()
        client = TestClient(app)

        mock_is_rooted.return_value = True
        r_ok = client.get("/adb/device/root-status", params={"device": "SER123"})
        self.assertEqual(r_ok.status_code, 200)
        self.assertEqual(r_ok.json(), {"device": "SER123", "ok": True, "rooted": True})

        mock_is_rooted.return_value = False
        r_non_root = client.get("/adb/device/root-status", params={"device": "SER123"})
        self.assertEqual(r_non_root.status_code, 200)
        self.assertEqual(r_non_root.json(), {"device": "SER123", "ok": True, "rooted": False})

        mock_is_rooted.side_effect = RuntimeError("device offline")
        r_err = client.get("/adb/device/root-status", params={"device": "SER123"})
        self.assertEqual(r_err.status_code, 502)


if __name__ == "__main__":
    unittest.main()
