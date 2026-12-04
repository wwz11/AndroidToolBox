from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools import feishu_sheets as fs
from tools.emmc_test import report_template as rt


class TestFeishuSheets(unittest.TestCase):
    def test_parse_feishu_doc_url(self) -> None:
        self.assertEqual(
            fs.parse_feishu_doc_url(
                "https://seirobotics.feishu.cn/sheets/shtcnYmpb0mKyOwYTFIHSqjBYic?from=1"
            ),
            ("sheet", "shtcnYmpb0mKyOwYTFIHSqjBYic"),
        )
        self.assertEqual(
            fs.parse_feishu_doc_url(
                "https://my.feishu.cn/wiki/Ychmw1Guvid8wPkmV6wcs00Gnzh?create_from=create_doc_to_wiki"
            ),
            ("wiki", "Ychmw1Guvid8wPkmV6wcs00Gnzh"),
        )

    def test_template_lookup_local_dir_then_feishu_download(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            expected = rt.emmc_templates_dir(base) / rt._TEMPLATE_NAME

            def fake_export(*, app_id: str, app_secret: str, url_or_token: str, dest_path: Path):
                self.assertEqual(
                    url_or_token,
                    "https://seirobotics.feishu.cn/sheets/CJrhsiNbMhKhlytIqfncp7bCnTd",
                )
                dest_path.parent.mkdir(parents=True, exist_ok=True)
                dest_path.write_bytes(b"downloaded-template")
                return {"path": str(dest_path)}

            with patch.object(fs, "export_feishu_spreadsheet_xlsx", side_effect=fake_export) as m_exp:
                got = rt.default_template_path(base)
                self.assertEqual(got, expected)
                self.assertEqual(m_exp.call_count, 1)

            # 第二次直接命中本地模板目录，不再下载
            with patch.object(fs, "export_feishu_spreadsheet_xlsx", side_effect=fake_export) as m_exp2:
                got2 = rt.default_template_path(base)
                self.assertEqual(got2, expected)
                self.assertEqual(m_exp2.call_count, 0)

    def test_resolve_wiki_to_sheet_token(self) -> None:
        with patch.object(
            fs,
            "_request_json",
            return_value={
                "code": 0,
                "data": {"node": {"obj_type": "sheet", "obj_token": "shtABC12345"}},
            },
        ):
            tok = fs.resolve_spreadsheet_token(
                "t-token",
                "https://my.feishu.cn/wiki/Ychmw1Guvid8wPkmV6wcs00Gnzh",
            )
            self.assertEqual(tok, "shtABC12345")

    def test_copy_feishu_spreadsheet_payload(self) -> None:
        calls: list[tuple[str, str]] = []

        def fake_req(method: str, path: str, **kwargs: object) -> dict:
            calls.append((method, path))
            if path.endswith("/copy"):
                return {
                    "code": 0,
                    "data": {
                        "file": {
                            "token": "shtNEW999",
                            "url": "https://feishu.cn/sheets/shtNEW999",
                            "name": "Report_Flow1",
                        }
                    },
                }
            if "metas/batch_query" in path:
                return {"code": 0, "data": {"metas": [{"parent_token": "fldPARENT"}]}}
            return {"code": 0, "data": {}}

        with (
            patch.object(fs, "get_tenant_access_token", return_value="t-tok"),
            patch.object(fs, "_request_json", side_effect=fake_req),
            patch.object(fs, "load_feishu_config", return_value={"user_open_id": "ou_tester_1"}),
        ):
            res = fs.copy_feishu_spreadsheet(
                app_id="aid",
                app_secret="sec",
                url_or_token="https://seirobotics.feishu.cn/sheets/shtSRC111",
                name="Report_Flow1",
            )
            self.assertEqual(res["spreadsheet_token"], "shtNEW999")
            self.assertEqual(res["url"], "https://feishu.cn/sheets/shtNEW999")
            self.assertTrue(any(p.endswith("/copy") for _, p in calls))
            self.assertTrue(any("/permissions/shtNEW999/members" in p for _, p in calls))

    def test_send_feishu_report_notification_by_open_id(self) -> None:
        calls: list[tuple[str, str]] = []

        def fake_req(method: str, path: str, **kwargs: object) -> dict:
            calls.append((method, path))
            if "/im/v1/messages" in path:
                return {"code": 0, "data": {"message_id": "om_msg_1"}}
            return {"code": 0, "data": {}}

        with (
            patch.object(fs, "get_tenant_access_token", return_value="t-tok"),
            patch.object(fs, "_request_json", side_effect=fake_req),
        ):
            res = fs.send_feishu_report_notification(
                app_id="aid",
                app_secret="sec",
                open_id="ou_tester_1",
                project="PROJ_X",
                flow_no="FLOW1",
                report_url="https://feishu.cn/sheets/shtNEW999",
                initial_result="Pass",
            )
            self.assertEqual(res["open_id"], "ou_tester_1")
            self.assertEqual(res["message_id"], "om_msg_1")
            self.assertTrue(any("/im/v1/messages" in p for _, p in calls))

    def test_oauth_url_and_code_exchange(self) -> None:
        url = fs.build_feishu_oauth_url("cli_123", "http://127.0.0.1:8000/emmc/feishu/oauth/callback")
        self.assertIn("app_id=cli_123", url)
        self.assertIn("authen/v1/authorize", url)

        def fake_req(method: str, path: str, **kwargs: object) -> dict:
            if "/authen/v1/oidc/access_token" in path:
                return {
                    "code": 0,
                    "data": {"access_token": "u-tok", "refresh_token": "r-tok", "expires_in": 7200},
                }
            if "/authen/v1/user_info" in path:
                return {"code": 0, "data": {"open_id": "ou_qr_1", "name": "李四"}}
            return {"code": 0, "data": {}}

        with (
            patch.object(fs, "get_app_access_token", return_value="a-tok"),
            patch.object(fs, "_request_json", side_effect=fake_req),
            patch("tools.settings_store.put") as m_put,
        ):
            res = fs.exchange_feishu_oauth_code(app_id="aid", app_secret="sec", code="code_1")
            self.assertEqual(res["open_id"], "ou_qr_1")
            self.assertEqual(res["name"], "李四")
            self.assertTrue(m_put.called)

    def test_default_credentials_and_template_url_fallback(self) -> None:
        with patch("tools.settings_store.get", return_value=""):
            cfg = fs.load_feishu_config()
            self.assertEqual(cfg["app_id"], "cli_ab8c2f031cbb5c14")
            self.assertTrue(cfg["has_secret"])
            self.assertEqual(
                cfg["template_url"],
                "https://seirobotics.feishu.cn/sheets/CJrhsiNbMhKhlytIqfncp7bCnTd",
            )

    def test_find_emmc_log_file_in_flow_subdir_and_sync_uploads_url(self) -> None:
        import openpyxl

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            # headless_steps.py 实际保存路径为 <base_dir>/output/emmc/logs/<flow_no>/
            flow_dir = base / "output" / "emmc" / "logs" / "FLOW99"
            flow_dir.mkdir(parents=True, exist_ok=True)
            log_file = flow_dir / "iozone_100M_run1_20261203.log"
            log_file.write_text("iozone ok\n", encoding="utf-8")

            report_dir = base / "output" / "emmc" / "reports"
            report_dir.mkdir(parents=True, exist_ok=True)
            report_path = report_dir / "eMMC_report.xlsx"
            wb = openpyxl.Workbook()
            ws = wb.active
            ws.title = "导入测试报告"
            ws.cell(13, 10, "iozone_100M_run1_20261203.log")
            wb.save(report_path)
            wb.close()

            with (
                patch("tools.emmc_test.headless_log._app_base_dir", return_value=base),
                patch.object(rt, "flow_no_from_report_path", return_value="FLOW99"),
            ):
                found = fs._find_emmc_log_file("iozone_100M_run1_20261203.log", report_path)
                self.assertEqual(found, log_file)

                captured_bodies: list[dict] = []

                def fake_req(method: str, path: str, **kwargs: object) -> dict:
                    if "values_batch_update" in path:
                        captured_bodies.append(kwargs.get("body") or {})
                    return {"code": 0, "data": {}}

                with (
                    patch.object(fs, "get_tenant_access_token", return_value="t-tok"),
                    patch.object(fs, "resolve_spreadsheet_token", return_value="shtXYZ"),
                    patch.object(fs, "get_spreadsheet_sheets", return_value=[{"sheet_id": "s1", "title": "导入测试报告"}]),
                    patch.object(fs, "_get_parent_folder_token", return_value="fldPARENT"),
                    patch.object(
                        fs,
                        "_upload_file_to_feishu_drive",
                        return_value={"file_token": "box123", "url": "https://feishu.cn/file/box123", "name": log_file.name},
                    ) as m_up,
                    patch.object(fs, "_request_json", side_effect=fake_req),
                ):
                    res = fs.sync_report_xlsx_to_feishu(
                        app_id="aid",
                        app_secret="sec",
                        report_path=report_path,
                        url_or_token="https://seirobotics.feishu.cn/sheets/shtXYZ",
                    )
                    self.assertEqual(res["uploaded_logs"], 1)
                    self.assertEqual(res["log_upload_errors"], [])
                    self.assertEqual(m_up.call_count, 1)
                    self.assertEqual(len(captured_bodies), 1)
                    vr = captured_bodies[0]["valueRanges"][0]
                    self.assertEqual(vr["range"], "s1!J13:J13")
                    self.assertEqual(
                        vr["values"][0][0],
                        [{"type": "url", "text": "iozone_100M_run1_20261203.log", "link": "https://feishu.cn/file/box123"}],
                    )


if __name__ == "__main__":
    unittest.main()
