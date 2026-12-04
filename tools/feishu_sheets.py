#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""飞书开放平台（企业自建应用 tenant_access_token）在线表格同步辅助。"""

from __future__ import annotations

import base64
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

_BASE_URL = "https://open.feishu.cn/open-apis"
_KEY_APP_ID = "feishu.app_id"
_KEY_APP_SECRET = "feishu.app_secret"
_KEY_TEMPLATE_URL = "feishu.template_url"
_KEY_NOTIFY_ENABLED = "feishu.notify_enabled"
_KEY_USER_OPEN_ID = "feishu.user_open_id"
_KEY_USER_UNION_ID = "feishu.user_union_id"
_KEY_USER_EMAIL = "feishu.user_email"
_KEY_USER_NAME = "feishu.user_name"
_KEY_USER_ACCESS_TOKEN = "feishu.user_access_token"
_KEY_USER_REFRESH_TOKEN = "feishu.user_refresh_token"
_KEY_USER_EXPIRES_AT = "feishu.user_expires_at"
_DEFAULT_TEMPLATE_URL = "https://seirobotics.feishu.cn/sheets/CJrhsiNbMhKhlytIqfncp7bCnTd"
_CRED_KEY = b"atv_tb_fs_2026_key"
_DEFAULT_APP_ID_ENC = "AhgfABUAZwVBOQIDA1U9CVAaUEA="
_DEFAULT_APP_SECRET_ENC = "NDYjKCQYERY4MgEIAVUVXAsuKxsXOgYFBQEJL0FfcHs="

_TOKEN_LOCK = threading.Lock()
_TOKEN_CACHE: dict[tuple[str, str], tuple[str, float]] = {}
_ROOT_FOLDER_CACHE: dict[str, str] = {}


def _decode_default_cred(blob: str) -> str:
    raw = base64.b64decode(blob.encode("ascii"))
    return bytes(b ^ _CRED_KEY[i % len(_CRED_KEY)] for i, b in enumerate(raw)).decode("utf-8")


def load_feishu_config() -> dict[str, Any]:
    from tools.settings_store import get

    app_id = str(get(_KEY_APP_ID, "") or "").strip() or _decode_default_cred(_DEFAULT_APP_ID_ENC)
    app_secret = str(get(_KEY_APP_SECRET, "") or "").strip() or _decode_default_cred(_DEFAULT_APP_SECRET_ENC)
    # 飞书模板链接固定不可指定
    template_url = _DEFAULT_TEMPLATE_URL
    # 默认通知到飞书，不可关闭
    notify_enabled = True
    user_open_id = str(get(_KEY_USER_OPEN_ID, "") or "").strip()
    user_union_id = str(get(_KEY_USER_UNION_ID, "") or "").strip()
    user_email = str(get(_KEY_USER_EMAIL, "") or "").strip()
    user_name = str(get(_KEY_USER_NAME, "") or "").strip()
    return {
        "app_id": app_id,
        "app_secret": app_secret,
        "has_secret": bool(app_secret),
        "template_url": template_url,
        "notify_enabled": notify_enabled,
        "user_open_id": user_open_id,
        "user_union_id": user_union_id,
        "user_email": user_email,
        "user_name": user_name,
        "user_logged_in": bool(user_open_id),
    }


def save_feishu_config(
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
    template_url: str | None = None,
    notify_enabled: bool | None = None,
) -> dict[str, Any]:
    from tools.settings_store import put

    if app_id is not None:
        put(_KEY_APP_ID, app_id.strip())
    if app_secret is not None and app_secret.strip():
        put(_KEY_APP_SECRET, app_secret.strip())
        with _TOKEN_LOCK:
            _TOKEN_CACHE.clear()
    if notify_enabled is not None:
        put(_KEY_NOTIFY_ENABLED, True)
    return load_feishu_config()


def logout_feishu_user() -> dict[str, Any]:
    from tools.settings_store import put

    for k in (
        _KEY_USER_OPEN_ID,
        _KEY_USER_UNION_ID,
        _KEY_USER_EMAIL,
        _KEY_USER_NAME,
        _KEY_USER_ACCESS_TOKEN,
        _KEY_USER_REFRESH_TOKEN,
        _KEY_USER_EXPIRES_AT,
    ):
        put(k, "")
    return load_feishu_config()


def parse_feishu_doc_url(url_or_token: str) -> tuple[str, str]:
    """解析飞书表格/Wiki 链接，返回 (kind, token)，kind 为 'sheet' 或 'wiki'。"""
    raw = (url_or_token or "").strip()
    if not raw:
        raise ValueError("请填写飞书在线表格链接或 token")

    m_sheet = re.search(r"/sheets/([A-Za-z0-9_-]+)", raw)
    if m_sheet:
        return "sheet", m_sheet.group(1)

    m_wiki = re.search(r"/wiki/([A-Za-z0-9_-]+)", raw)
    if m_wiki:
        return "wiki", m_wiki.group(1)

    if re.fullmatch(r"[A-Za-z0-9_-]{8,}", raw):
        return ("sheet" if raw.startswith("sht") else "wiki"), raw

    raise ValueError("无法识别飞书链接，请粘贴包含 /sheets/ 或 /wiki/ 的完整地址")


def _request_json(
    method: str,
    path: str,
    *,
    token: str = "",
    body: dict[str, Any] | None = None,
    timeout: float = 20.0,
) -> dict[str, Any]:
    url = path if path.startswith("http") else f"{_BASE_URL}{path}"
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers: dict[str, str] = {"Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json; charset=utf-8"
    if token:
        headers["Authorization"] = f"Bearer {token}"

    req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", "replace") if exc.fp else ""
        try:
            parsed = json.loads(err_body)
            msg = parsed.get("msg") or err_body or str(exc)
            code = parsed.get("code")
            raise RuntimeError(f"飞书接口错误 ({code or exc.code}): {msg}") from exc
        except json.JSONDecodeError:
            raise RuntimeError(f"飞书 HTTP {exc.code}: {err_body or exc.reason}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"无法连接飞书接口: {exc.reason}") from exc

    payload = json.loads(raw or "{}")
    code = payload.get("code", 0)
    if code not in (0, None):
        raise RuntimeError(f"飞书接口错误 ({code}): {payload.get('msg') or '未知错误'}")
    return payload


def _download_bytes(url: str, *, token: str, timeout: float = 60.0) -> bytes:
    req = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {token}"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read()
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", "replace") if exc.fp else ""
        raise RuntimeError(f"下载导出文件失败 (HTTP {exc.code}): {err_body or exc.reason}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"下载导出文件网络失败: {exc.reason}") from exc


def get_tenant_access_token(app_id: str, app_secret: str) -> str:
    aid = app_id.strip()
    sec = app_secret.strip()
    if not aid or not sec:
        raise ValueError("请先填写飞书应用的 App ID 和 App Secret")
    now = time.monotonic()
    with _TOKEN_LOCK:
        cached = _TOKEN_CACHE.get((aid, sec))
        if cached and cached[1] > now:
            return cached[0]

    payload = _request_json(
        "POST",
        "/auth/v3/tenant_access_token/internal",
        body={"app_id": aid, "app_secret": sec},
    )
    token = str(payload.get("tenant_access_token") or "").strip()
    if not token:
        raise RuntimeError("飞书未返回 tenant_access_token")
    expire = int(payload.get("expire") or 7200)
    with _TOKEN_LOCK:
        _TOKEN_CACHE[(aid, sec)] = (token, now + max(60, expire - 120))
    return token


def resolve_spreadsheet_token(tenant_token: str, url_or_token: str) -> str:
    kind, token = parse_feishu_doc_url(url_or_token)
    if kind == "sheet":
        return token
    q = urllib.parse.urlencode({"token": token})
    payload = _request_json("GET", f"/wiki/v2/spaces/get_node?{q}", token=tenant_token)
    node = (payload.get("data") or {}).get("node") or {}
    obj_type = str(node.get("obj_type") or "").strip()
    obj_token = str(node.get("obj_token") or "").strip()
    if not obj_token:
        raise RuntimeError("未从知识库节点解析到文档 token，请确认应用有该知识库阅读权限")
    if obj_type and obj_type != "sheet":
        raise RuntimeError(f"该链接指向的是 {obj_type}，不是飞书电子表格（sheet）")
    return obj_token


def test_feishu_connection(
    *,
    app_id: str,
    app_secret: str,
    url_or_token: str = "",
) -> dict[str, Any]:
    token = get_tenant_access_token(app_id, app_secret)
    info: dict[str, Any] = {"ok": True, "message": "飞书应用凭证校验成功"}
    if (url_or_token or "").strip():
        sheet_token = resolve_spreadsheet_token(token, url_or_token)
        meta = _request_json("GET", f"/sheets/v3/spreadsheets/{sheet_token}", token=token)
        title = str(((meta.get("data") or {}).get("spreadsheet") or {}).get("title") or "").strip()
        info["spreadsheet_token"] = sheet_token
        info["title"] = title
        info["message"] = f"连接成功：{title or sheet_token}"
    return info


def export_feishu_spreadsheet_xlsx(
    *,
    app_id: str,
    app_secret: str,
    url_or_token: str,
    dest_path: Path,
) -> dict[str, Any]:
    token = get_tenant_access_token(app_id, app_secret)
    sheet_token = resolve_spreadsheet_token(token, url_or_token)

    title = ""
    try:
        meta = _request_json("GET", f"/sheets/v3/spreadsheets/{sheet_token}", token=token)
        title = str(((meta.get("data") or {}).get("spreadsheet") or {}).get("title") or "").strip()
    except Exception:
        title = ""

    created = _request_json(
        "POST",
        "/drive/v1/export_tasks",
        token=token,
        body={"file_extension": "xlsx", "token": sheet_token, "type": "sheet"},
    )
    ticket = str((created.get("data") or {}).get("ticket") or "").strip()
    if not ticket:
        raise RuntimeError("飞书导出任务未返回 ticket")

    file_token = ""
    q = urllib.parse.urlencode({"token": sheet_token})
    for _ in range(30):
        status_res = _request_json(
            "GET",
            f"/drive/v1/export_tasks/{ticket}?{q}",
            token=token,
        )
        result = (status_res.get("data") or {}).get("result") or {}
        job_status = int(result.get("job_status", -1))
        if job_status == 0:
            file_token = str(result.get("file_token") or "").strip()
            break
        if job_status in (1, 2):
            time.sleep(0.6)
            continue
        raise RuntimeError(
            f"飞书导出失败（status={job_status}）: {result.get('job_error_msg') or '未知错误'}"
        )

    if not file_token:
        raise RuntimeError("飞书导出超时，未获取到 file_token")

    raw = _download_bytes(
        f"{_BASE_URL}/drive/v1/export_tasks/file/{file_token}/download",
        token=token,
    )
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest_path.with_suffix(".tmp.xlsx")
    tmp_path.write_bytes(raw)

    try:
        import warnings
        from openpyxl import load_workbook

        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", message="Title is more than 31 characters*", category=UserWarning)
            wb = load_workbook(tmp_path)
            wb.close()
    except Exception as exc:
        tmp_path.unlink(missing_ok=True)
        raise RuntimeError(f"导出的文件不是有效的 Excel (.xlsx): {exc}") from exc

    os.replace(tmp_path, dest_path)
    return {
        "ok": True,
        "path": str(dest_path),
        "spreadsheet_token": sheet_token,
        "title": title,
    }


def _col_letter(col: int) -> str:
    res = ""
    n = col
    while n > 0:
        n, rem = divmod(n - 1, 26)
        res = chr(65 + rem) + res
    return res


def get_spreadsheet_sheets(tenant_token: str, spreadsheet_token: str) -> list[dict[str, Any]]:
    payload = _request_json(
        "GET",
        f"/sheets/v3/spreadsheets/{spreadsheet_token}/sheets/query",
        token=tenant_token,
    )
    return list((payload.get("data") or {}).get("sheets") or [])


def _get_parent_folder_token(
    tenant_token: str,
    file_token: str,
    file_type: str = "sheet",
    *,
    is_wiki: bool = False,
    app_id: str = "",
) -> str:
    if not is_wiki:
        try:
            res = _request_json(
                "POST",
                "/drive/v1/metas/batch_query",
                token=tenant_token,
                body={"request_docs": [{"doc_token": file_token, "doc_type": file_type}]},
            )
            metas = (res.get("data") or {}).get("metas") or []
            if metas:
                parent = str(metas[0].get("parent_token") or "").strip()
                if parent:
                    return parent
        except Exception:
            pass
    if app_id and app_id in _ROOT_FOLDER_CACHE:
        return _ROOT_FOLDER_CACHE[app_id]
    try:
        root_res = _request_json("GET", "/drive/explorer/v2/root_folder/meta", token=tenant_token)
        root_tok = str((root_res.get("data") or {}).get("token") or "").strip()
        if root_tok:
            if app_id:
                _ROOT_FOLDER_CACHE[app_id] = root_tok
            return root_tok
    except Exception:
        pass
    return ""


def get_feishu_reports_folder_url(
    *,
    app_id: str,
    app_secret: str,
    template_url: str,
) -> str:
    """获取飞书在线报告所在云盘文件夹链接。"""
    from urllib.parse import urlparse

    tenant_token = get_tenant_access_token(app_id, app_secret)
    kind, _raw_tok = parse_feishu_doc_url(template_url)
    sheet_token = resolve_spreadsheet_token(tenant_token, template_url)
    folder_token = _get_parent_folder_token(
        tenant_token,
        sheet_token,
        "sheet",
        is_wiki=(kind == "wiki"),
        app_id=app_id,
    )
    if not folder_token:
        raise RuntimeError("无法获取飞书在线报告目录")
    parsed = urlparse(template_url.strip())
    scheme = parsed.scheme or "https"
    netloc = parsed.netloc or "seirobotics.feishu.cn"
    return f"{scheme}://{netloc}/drive/folder/{folder_token}"


def is_feishu_file_alive(*, app_id: str, app_secret: str, url_or_token: str) -> bool:
    """检查飞书在线表格是否仍存在且可访问；仅在明确已删除/不存在时返回 False。"""
    try:
        token = get_tenant_access_token(app_id, app_secret)
        sheet_token = resolve_spreadsheet_token(token, url_or_token)
        _request_json("GET", f"/sheets/v3/spreadsheets/{sheet_token}", token=token, timeout=8.0)
        return True
    except Exception as exc:
        msg = str(exc).lower()
        for marker in ("1061007", "1061044", "1310002", "404", "not found", "deleted", "不存在", "已删除"):
            if marker in msg:
                return False
        # 网络波动或权限瞬态异常时不误判为已删除，避免重复建表
        return True


def find_feishu_spreadsheet_in_folder(
    *,
    app_id: str,
    app_secret: str,
    template_url: str,
    name: str,
    flow_no: str = "",
) -> dict[str, Any] | None:
    """在飞书云文档（含已转交所有权到个人空间的文档）及目录中查找同名或同流程号的已有在线表格，避免重复生成。"""
    from urllib.parse import quote, urlparse

    try:
        token = get_tenant_access_token(app_id, app_secret)
        parsed = urlparse(template_url.strip())
        scheme = parsed.scheme or "https"
        netloc = parsed.netloc or "seirobotics.feishu.cn"

        target_name = name.strip()
        flow_clean = re.sub(r'[<>:"/\\|?*]', "_", flow_no.strip()) if flow_no.strip() else ""

        def _hit(tok: str, title: str, url: str = "") -> dict[str, Any]:
            return {
                "spreadsheet_token": tok,
                "name": title,
                "url": url or f"{scheme}://{netloc}/sheets/{tok}",
            }

        # 1) 全租户文档搜索：文件转交所有权给测试人员后会移入其个人空间，目录列表查不到，必须用 search/object
        search_keys: list[str] = []
        if target_name:
            search_keys.append(target_name)
        if flow_clean:
            suffix_key = f"导入测试报告模版v3.0_{flow_clean}"
            if suffix_key not in search_keys:
                search_keys.append(suffix_key)
        for key in search_keys:
            try:
                sres = _request_json(
                    "POST",
                    "/suite/docs-api/search/object",
                    token=token,
                    body={
                        "search_key": key,
                        "count": 20,
                        "offset": 0,
                        "docs_types": ["sheet"],
                    },
                    timeout=10.0,
                )
                entities = (sres.get("data") or {}).get("docs_entities") or []
                for ent in entities:
                    tok = str(ent.get("docs_token") or "").strip()
                    title = str(ent.get("title") or "").strip()
                    if tok and target_name and title == target_name:
                        return _hit(tok, title)
                if flow_clean:
                    for ent in entities:
                        tok = str(ent.get("docs_token") or "").strip()
                        title = str(ent.get("title") or "").strip()
                        if (
                            tok
                            and "导入测试报告" in title
                            and (title.endswith(f"_{flow_clean}") or title.endswith(f" {flow_clean}"))
                        ):
                            return _hit(tok, title)
            except Exception:
                pass

        # 2) 兜底查模板所在目录
        kind, _ = parse_feishu_doc_url(template_url)
        src_token = resolve_spreadsheet_token(token, template_url)
        folder_token = _get_parent_folder_token(
            token, src_token, "sheet", is_wiki=(kind == "wiki"), app_id=app_id
        )
        if not folder_token:
            return None

        files: list[dict[str, Any]] = []
        page_token = ""
        for _ in range(5):
            qs = f"folder_token={quote(folder_token)}&page_size=200"
            if page_token:
                qs += f"&page_token={quote(page_token)}"
            res = _request_json("GET", f"/drive/v1/files?{qs}", token=token, timeout=15.0)
            data = res.get("data") or {}
            files.extend(data.get("files") or [])
            if not data.get("has_more"):
                break
            page_token = str(data.get("next_page_token") or "").strip()
            if not page_token:
                break

        sheets = [f for f in files if str(f.get("type") or "").lower() == "sheet" and f.get("token")]
        for item in sheets:
            if target_name and str(item.get("name") or "").strip() == target_name:
                return _hit(
                    str(item.get("token") or "").strip(),
                    str(item.get("name") or "").strip(),
                    str(item.get("url") or "").strip(),
                )
        if flow_clean:
            for item in sheets:
                fname = str(item.get("name") or "").strip()
                if "导入测试报告" in fname and (
                    fname.endswith(f"_{flow_clean}") or fname.endswith(f" {flow_clean}")
                ):
                    return _hit(
                        str(item.get("token") or "").strip(),
                        fname,
                        str(item.get("url") or "").strip(),
                    )
    except Exception:
        return None
    return None


def copy_feishu_spreadsheet(
    *,
    app_id: str,
    app_secret: str,
    url_or_token: str,
    name: str,
    folder_token: str = "",
) -> dict[str, Any]:
    """复制在线飞书表格生成新在线报告，返回新表格 token 与 URL。"""
    token = get_tenant_access_token(app_id, app_secret)
    kind, _ = parse_feishu_doc_url(url_or_token)
    src_token = resolve_spreadsheet_token(token, url_or_token)
    target_folder = folder_token.strip() or _get_parent_folder_token(
        token, src_token, "sheet", is_wiki=(kind == "wiki"), app_id=app_id
    )

    body: dict[str, Any] = {"name": name.strip() or "eMMC 测试报告", "type": "sheet"}
    if target_folder:
        body["folder_token"] = target_folder

    res = _request_json(
        "POST",
        f"/drive/v1/files/{src_token}/copy",
        token=token,
        body=body,
    )
    file_info = (res.get("data") or {}).get("file") or {}
    new_token = str(file_info.get("token") or "").strip()
    new_url = str(file_info.get("url") or "").strip() or f"https://feishu.cn/sheets/{new_token}"
    if not new_token:
        raise RuntimeError("复制飞书表格失败：未返回新文件 token")

    # 尽量开启企业内可编辑链接，方便团队成员直接查看/编辑
    try:
        _request_json(
            "PATCH",
            f"/drive/v1/permissions/{new_token}/public?type=sheet",
            token=token,
            body={"link_share_entity": "tenant_editable"},
        )
    except Exception:
        pass

    # 给当前已扫码登录的测试人员授予完全管理权限（含删除）并尝试转交所有权（保留应用编辑权限）
    user_open_id = str(load_feishu_config().get("user_open_id") or "").strip()
    if user_open_id:
        try:
            _request_json(
                "POST",
                f"/drive/v1/permissions/{new_token}/members?type=sheet&need_notification=false",
                token=token,
                body={
                    "member_type": "openid",
                    "member_id": user_open_id,
                    "perm": "full_access",
                },
            )
        except Exception:
            pass
        try:
            _request_json(
                "POST",
                f"/drive/v1/permissions/{new_token}/members/transfer_owner?type=sheet",
                token=token,
                body={
                    "member_type": "openid",
                    "member_id": user_open_id,
                    "need_notification": False,
                    "remove_old_owner": False,
                    "stay_put": False,
                },
            )
        except Exception:
            pass

    return {
        "ok": True,
        "spreadsheet_token": new_token,
        "url": new_url,
        "name": str(file_info.get("name") or name).strip(),
    }


def _match_online_sheet_id(local_title: str, online_sheets: list[dict[str, Any]]) -> str:
    low = (local_title or "").lower()
    is_en = "import" in low or "(en)" in low or "english" in low
    for s in online_sheets:
        title = str(s.get("title") or "")
        tlow = title.lower()
        if tlow == "history":
            continue
        online_en = "import" in tlow or "english" in tlow
        if is_en == online_en:
            return str(s.get("sheet_id") or "")
    for s in online_sheets:
        if str(s.get("title") or "").lower() != "history":
            return str(s.get("sheet_id") or "")
    return ""


def _upload_file_to_feishu_drive(
    tenant_token: str,
    file_path: Path,
    folder_token: str,
) -> dict[str, str]:
    """上传本地日志等附件到飞书云空间并开启企业可读，返回 file_token 与访问链接。"""
    import uuid

    raw = file_path.read_bytes()
    boundary = f"----ToolboxBoundary{uuid.uuid4().hex}"
    fields = {
        "file_name": file_path.name,
        "parent_type": "explorer",
        "parent_node": folder_token,
        "size": str(len(raw)),
    }
    parts: list[bytes] = []
    for k, v in fields.items():
        parts.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'
            ).encode("utf-8")
        )
    parts.append(
        (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="file"; filename="{file_path.name}"\r\n'
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encode("utf-8")
        + raw
        + b"\r\n"
        + f"--{boundary}--\r\n".encode("utf-8")
    )
    body = b"".join(parts)
    req = urllib.request.Request(
        f"{_BASE_URL}/drive/v1/files/upload_all",
        data=body,
        headers={
            "Authorization": f"Bearer {tenant_token}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30.0) as resp:
        payload = json.loads(resp.read().decode("utf-8", "replace") or "{}")
    if payload.get("code", 0) not in (0, None):
        raise RuntimeError(f"上传飞书附件失败 ({payload.get('code')}): {payload.get('msg')}")
    ftok = str((payload.get("data") or {}).get("file_token") or "").strip()
    if not ftok:
        raise RuntimeError("上传飞书附件未返回 file_token")
    try:
        _request_json(
            "PATCH",
            f"/drive/v1/permissions/{ftok}/public?type=file",
            token=tenant_token,
            body={"link_share_entity": "tenant_readable"},
        )
    except Exception:
        pass
    return {
        "file_token": ftok,
        "url": f"https://feishu.cn/file/{ftok}",
        "name": file_path.name,
    }


def _write_feishu_cell_image(
    tenant_token: str,
    sheet_token: str,
    sheet_id: str,
    row: int,
    col: int,
    png_bytes: bytes,
    name: str,
) -> None:
    a1 = f"{_col_letter(col)}{row}"
    _request_json(
        "POST",
        f"/sheets/v2/spreadsheets/{sheet_token}/values_image",
        token=tenant_token,
        body={
            "range": f"{sheet_id}!{a1}:{a1}",
            "image": list(png_bytes),
            "name": name,
        },
        timeout=30.0,
    )


def _find_emmc_log_file(fname: str, report_path: Path) -> Path | None:
    """按流程号目录、output/emmc/logs、常规 logs 目录及递归兜底查找本地 eMMC/Iozone 日志文件。"""
    from tools.emmc_test import report_template as rt
    from tools.emmc_test.headless_log import _app_base_dir, emmc_logs_dir

    clean = (fname or "").strip()
    if not clean or any(sep in clean for sep in ("/", "\\")):
        p = Path(clean)
        return p if p.is_file() else None

    flow_no = rt.flow_no_from_report_path(report_path)
    base_emmc_logs = emmc_logs_dir()
    # headless_steps.py 将 iozone 日志写入 <base_dir>/output/emmc/logs/<flow_no>/
    output_emmc_logs = _app_base_dir() / "output" / "emmc" / "logs"
    report_logs_root = report_path.parent.parent / "logs"

    candidates: list[Path] = []
    if flow_no:
        candidates.extend(
            [
                report_logs_root / flow_no / clean,
                output_emmc_logs / flow_no / clean,
                emmc_logs_dir(flow_no) / clean,
            ]
        )
    candidates.extend(
        [
            report_logs_root / clean,
            output_emmc_logs / clean,
            base_emmc_logs / clean,
            report_path.parent / "logs" / clean,
        ]
    )
    for cand in candidates:
        if cand.is_file():
            return cand

    for search_root in (report_logs_root, output_emmc_logs, base_emmc_logs):
        if search_root.is_dir():
            for match in search_root.rglob(clean):
                if match.is_file():
                    return match
    return None


def sync_report_xlsx_to_feishu(
    *,
    app_id: str,
    app_secret: str,
    report_path: Path,
    url_or_token: str,
) -> dict[str, Any]:
    """将本地 eMMC 报告表头、测试结果、日志文件与截图同步写入在线飞书表格。"""
    from tools.emmc_test import report_template as rt

    if not report_path.is_file():
        raise FileNotFoundError(f"本地报告不存在: {report_path}")

    token = get_tenant_access_token(app_id, app_secret)
    sheet_token = resolve_spreadsheet_token(token, url_or_token)
    online_sheets = get_spreadsheet_sheets(token, sheet_token)
    if not online_sheets:
        raise RuntimeError("在线飞书表格未包含任何工作表")

    kind, _raw_tok = parse_feishu_doc_url(url_or_token)
    folder_token = _get_parent_folder_token(
        token, sheet_token, "sheet", is_wiki=(kind == "wiki"), app_id=app_id
    )
    root_folder_token = ""
    uploaded_logs: dict[str, str] = {}
    log_upload_errors: list[str] = []

    wb = rt._load_workbook(report_path)
    value_ranges: list[dict[str, Any]] = []
    image_tasks: list[tuple[str, int, int, bytes, str]] = []
    try:
        for ws in rt._iter_report_sheets(wb):
            sid = _match_online_sheet_id(ws.title or "", online_sheets)
            if not sid:
                continue
            # 按单元格粒度只写有值的单元格（避免覆盖模板原有说明/公式/合并格占位）
            for r in range(1, 39):
                for c in range(1, 15):
                    # 仅同步软件写入区：R1C1标题、R3-R9表头值、R13-R24 iozone(含J列日志、K列结果、M列Jira链接)、R26-R29 压测(含J列Jira链接)、R32 reboot、R35 rpmb、R38 ota
                    if not (
                        (r == 1 and c == 1)
                        or (3 <= r <= 9 and c in (2, 5, 8))
                        or (13 <= r <= 24 and 1 <= c <= 11)
                        or (r in (13, 17, 21) and c == 13)
                        or (26 <= r <= 29 and 1 <= c <= 8)
                        or (r in (28, 32, 35, 38) and c == 10)
                        or (r in (32, 35, 38) and 1 <= c <= 8)
                    ):
                        continue
                    v = ws.cell(r, c).value
                    if v is None:
                        continue
                    a1 = f"{_col_letter(c)}{r}"
                    cell_val: Any = v
                    # Iozone J 列（第 10 列）：若有对应本地日志文件则逐个上传飞书并写入可点击附件链接
                    if 13 <= r <= 24 and c == 10 and isinstance(v, str) and v.strip() and v.strip() != "N/A":
                        lines = [
                            ln.strip()
                            for ln in v.splitlines()
                            if ln.strip() and ln.strip() != "N/A"
                        ]
                        link_segments: list[dict[str, Any]] = []
                        for idx_ln, fname in enumerate(lines):
                            if fname not in uploaded_logs:
                                cand = _find_emmc_log_file(fname, report_path)
                                if cand is not None:
                                    uploaded_url = ""
                                    if folder_token:
                                        try:
                                            up = _upload_file_to_feishu_drive(token, cand, folder_token)
                                            uploaded_url = up["url"]
                                        except Exception as exc1:
                                            if not root_folder_token:
                                                root_folder_token = _get_parent_folder_token(
                                                    token, sheet_token, "sheet", is_wiki=True, app_id=app_id
                                                )
                                            if root_folder_token and root_folder_token != folder_token:
                                                try:
                                                    up = _upload_file_to_feishu_drive(token, cand, root_folder_token)
                                                    uploaded_url = up["url"]
                                                except Exception as exc2:
                                                    log_upload_errors.append(f"{fname}: {exc2}")
                                            else:
                                                log_upload_errors.append(f"{fname}: {exc1}")
                                    uploaded_logs[fname] = uploaded_url
                                else:
                                    uploaded_logs[fname] = ""
                            if idx_ln > 0:
                                link_segments.append({"type": "text", "text": "\n"})
                            if uploaded_logs.get(fname):
                                link_segments.append(
                                    {"type": "url", "text": fname, "link": uploaded_logs[fname]}
                                )
                            else:
                                link_segments.append({"type": "text", "text": fname})
                        if any(seg.get("type") == "url" for seg in link_segments):
                            cell_val = link_segments
                    value_ranges.append({"range": f"{sid}!{a1}:{a1}", "values": [[cell_val]]})

            for idx, img in enumerate(getattr(ws, "_images", ()) or ()):
                pos = rt._image_anchor_cell(img)
                if pos is None:
                    continue
                try:
                    raw_img = img._data()
                except Exception:
                    continue
                if raw_img:
                    image_tasks.append((sid, pos[0], pos[1], raw_img, f"shot_{pos[0]}_{pos[1]}_{idx}.png"))
    finally:
        wb.close()

    if value_ranges:
        # 飞书 values_batch_update 单次建议分批（每批最多 100 个 range）
        for i in range(0, len(value_ranges), 100):
            _request_json(
                "POST",
                f"/sheets/v2/spreadsheets/{sheet_token}/values_batch_update",
                token=token,
                body={"valueRanges": value_ranges[i : i + 100]},
            )

    for sid, r, c, raw_img, name in image_tasks:
        try:
            _write_feishu_cell_image(token, sheet_token, sid, r, c, raw_img, name)
        except Exception:
            pass

    return {
        "ok": True,
        "spreadsheet_token": sheet_token,
        "updated_cells": len(value_ranges),
        "uploaded_logs": sum(1 for u in uploaded_logs.values() if u),
        "log_upload_errors": log_upload_errors,
        "url": f"https://feishu.cn/sheets/{sheet_token}",
    }


def get_app_access_token(app_id: str, app_secret: str) -> str:
    aid = app_id.strip()
    sec = app_secret.strip()
    if not aid or not sec:
        raise ValueError("请先填写飞书应用的 App ID 和 App Secret")
    payload = _request_json(
        "POST",
        "/auth/v3/app_access_token/internal",
        body={"app_id": aid, "app_secret": sec},
    )
    token = str(payload.get("app_access_token") or "").strip()
    if not token:
        raise RuntimeError("飞书未返回 app_access_token")
    return token


def build_feishu_oauth_url(app_id: str, redirect_uri: str, state: str = "toolbox") -> str:
    aid = app_id.strip()
    if not aid:
        raise ValueError("请先填写飞书应用的 App ID")
    q = urllib.parse.urlencode(
        {
            "app_id": aid,
            "redirect_uri": redirect_uri,
            "state": state,
        }
    )
    return f"{_BASE_URL}/authen/v1/authorize?{q}"


def exchange_feishu_oauth_code(*, app_id: str, app_secret: str, code: str) -> dict[str, Any]:
    """用飞书 OAuth code 换取当前登录用户的姓名与 open_id 并持久化保存。"""
    from tools.settings_store import put

    auth_code = (code or "").strip()
    if not auth_code:
        raise ValueError("缺少授权 code")

    app_token = get_app_access_token(app_id, app_secret)
    tok_res = _request_json(
        "POST",
        "/authen/v1/oidc/access_token",
        token=app_token,
        body={"grant_type": "authorization_code", "code": auth_code},
    )
    tok_data = tok_res.get("data") or {}
    user_token = str(tok_data.get("access_token") or "").strip()
    refresh_token = str(tok_data.get("refresh_token") or "").strip()
    expires_in = int(tok_data.get("expires_in") or 7200)
    if not user_token:
        raise RuntimeError("飞书登录未返回 user_access_token")

    info_res = _request_json("GET", "/authen/v1/user_info", token=user_token)
    u = info_res.get("data") or {}
    open_id = str(u.get("open_id") or "").strip()
    union_id = str(u.get("union_id") or "").strip()
    email = str(u.get("enterprise_email") or u.get("email") or "").strip()
    name = str(u.get("name") or u.get("en_name") or "").strip()
    if not open_id:
        raise RuntimeError("未获取到飞书用户 open_id")

    put(_KEY_USER_OPEN_ID, open_id)
    put(_KEY_USER_UNION_ID, union_id)
    put(_KEY_USER_EMAIL, email)
    put(_KEY_USER_NAME, name)
    put(_KEY_USER_ACCESS_TOKEN, user_token)
    if refresh_token:
        put(_KEY_USER_REFRESH_TOKEN, refresh_token)
    put(_KEY_USER_EXPIRES_AT, str(int(time.time()) + expires_in))

    return {"ok": True, "open_id": open_id, "name": name}


def send_feishu_report_notification(
    *,
    app_id: str,
    app_secret: str,
    open_id: str = "",
    project: str = "",
    flow_no: str = "",
    report_url: str = "",
    initial_result: str = "",
    summary: str = "",
    title: str = "eMMC 测试报告已更新",
    sn: str = "",
    steps_text: str = "",
    is_start: bool = False,
) -> dict[str, Any]:
    """通过飞书应用机器人私聊通知已扫码登录的测试人员（使用永久 open_id + 应用凭证，长测不失效）。"""
    target_open_id = (open_id or load_feishu_config().get("user_open_id") or "").strip()
    if not target_open_id:
        raise ValueError("尚未扫码登录飞书，请先点击「扫码登录飞书」获取本人信息")

    token = get_tenant_access_token(app_id, app_secret)

    proj = (project or "").strip()
    flow = (flow_no or "").strip()
    md_lines: list[str] = []
    if proj and proj != flow:
        md_lines.append(f"**导入项目**：{proj}（流程号：{flow or '-'}）")
    elif flow:
        md_lines.append(f"**流程号**：{flow}")
    if sn:
        md_lines.append(f"**设备 SN**：`{sn}`")
    if steps_text:
        md_lines.append(f"**测试项**：{steps_text}")
    if summary:
        md_lines.append(f"**本次进度**：{summary}")
    if not is_start and initial_result:
        md_lines.append(f"**当前初判**：{initial_result}")

    header_template = "blue"
    if not is_start:
        if "Fail" in summary or initial_result == "Fail":
            header_template = "red"
        elif "Pass" in summary or initial_result == "Pass":
            header_template = "green"

    elements: list[dict[str, Any]] = [
        {
            "tag": "div",
            "text": {
                "tag": "lark_md",
                "content": "\n".join(md_lines) if md_lines else "eMMC 测试状态已更新",
            },
        }
    ]
    if report_url:
        elements.append(
            {
                "tag": "action",
                "actions": [
                    {
                        "tag": "button",
                        "text": {"tag": "plain_text", "content": "打开飞书在线报告"},
                        "type": "primary",
                        "url": report_url,
                    }
                ],
            }
        )

    title_tags: list[str] = []
    if proj:
        title_tags.append(f"项目：{proj}")
    if flow:
        title_tags.append(f"流程：{flow}")
    display_title = f"{title}（{' / '.join(title_tags)}）" if title_tags else title

    card = {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": header_template,
            "title": {"tag": "plain_text", "content": display_title},
        },
        "elements": elements,
    }
    res = _request_json(
        "POST",
        "/im/v1/messages?receive_id_type=open_id",
        token=token,
        body={
            "receive_id": target_open_id,
            "msg_type": "interactive",
            "content": json.dumps(card, ensure_ascii=False),
        },
    )
    msg_id = str((res.get("data") or {}).get("message_id") or "").strip()
    return {"ok": True, "open_id": target_open_id, "message_id": msg_id}
