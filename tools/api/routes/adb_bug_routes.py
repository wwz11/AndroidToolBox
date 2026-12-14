#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""通用 Android 设备提 Bug 到飞书项目路由（通过本地 Agent CLI 执行 report-android-bug Skill）。"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from tools.api.routes.emmc_api import (
    DEFAULT_FEISHU_PROJECT_KEY,
    DEFAULT_N8N_BUG_WEBHOOK,
    _encode_multipart_form,
    _read_device_system_version,
)
from tools.feishu_sheets import load_feishu_config

router = APIRouter()

DEFAULT_N8N_PROJECT_SEARCH_WEBHOOK = "https://n8n.seirobotics.net/webhook/toolbox-feishu-project-search"
DEFAULT_N8N_TESTCASE_SEARCH_WEBHOOK = "https://n8n.seirobotics.net/webhook/toolbox-feishu-testcase-search"
DEFAULT_N8N_TESTPLAN_SEARCH_WEBHOOK = "https://n8n.seirobotics.net/webhook/toolbox-feishu-test-plan-search"
DEFAULT_N8N_AI_ANALYZE_WEBHOOK = "https://n8n.seirobotics.net/webhook/toolbox-ai-bug-analyze"
DEFAULT_N8N_UPLOAD_ATTACHMENT_WEBHOOK = "https://n8n.seirobotics.net/webhook/toolbox-feishu-upload-attachment"
DEFAULT_FEISHU_TESTCASE_TYPE_KEY = "63fc6356a3568b3fd3800e88"
DEFAULT_FEISHU_EXEC_TESTCASE_TYPE_KEY = "63fc81008b7f897a30b36663"
DEFAULT_FEISHU_ISSUE_TESTCASE_FIELD_KEY = "field_e4142d"
DEFAULT_FEISHU_ISSUE_EXEC_TESTCASE_FIELD_KEY = "field_5lzq1y"

_BUGREPORT_LOCK = threading.Lock()
_BUGREPORT_JOBS: dict[str, dict] = {}


def _no_window_kwargs() -> dict:
    """在 Windows 下隐藏后台子进程的控制台黑窗。"""
    if os.name != "nt":
        return {}
    kwargs: dict = {}
    if hasattr(subprocess, "CREATE_NO_WINDOW"):
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
    if hasattr(subprocess, "STARTUPINFO"):
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = subprocess.SW_HIDE
        kwargs["startupinfo"] = si
    return kwargs


def _strip_local_paths(text: str, out_dir: Path | None = None) -> str:
    """去除 AI 正文中带入的本机临时目录路径，仅保留文件名或改为工单附件说明。"""
    if not text:
        return ""
    res = text
    if out_dir is not None:
        dir_str = str(out_dir).rstrip("\\/")
        res = res.replace(dir_str + "\\", "").replace(dir_str + "/", "").replace(dir_str, "")
    res = re.sub(r"[A-Za-z]:\\[^\s\"'`<>]*?adb_bug_capture_[^\\/\s\"'`<>]+[\\/]", "", res)
    res = re.sub(r"[A-Za-z]:\\Users\\[^\s\"'`<>]+[\\/]", "", res)
    res = re.sub(r"^(\s*[-*•]?\s*)附件路径\s*[:：]\s*", r"\1工单附件：", res, flags=re.MULTILINE)
    return res.strip()


def _start_bugreport_async(device_id: str, out_dir: Path) -> None:
    """在后台线程立即启动 adb bugreport 抓取，与 AI 分析并行执行。"""
    key = str(out_dir)
    ts_str = time.strftime("%Y%m%d_%H%M%S")
    zip_path = out_dir / f"bugreport_{ts_str}.zip"
    with _BUGREPORT_LOCK:
        _BUGREPORT_JOBS[key] = {
            "status": "running",
            "path": str(zip_path),
            "size_bytes": 0,
            "error": "",
        }

    def _worker() -> None:
        adb_exe = "adb"
        try:
            from tools.adb_runtime import find_adb
            found = find_adb()
            if found:
                adb_exe = str(found)
        except Exception:
            pass
        try:
            proc = subprocess.run(
                [adb_exe, "-s", device_id, "bugreport", str(zip_path)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=240,
                **_no_window_kwargs(),
            )
            if zip_path.is_file() and zip_path.stat().st_size > 0:
                with _BUGREPORT_LOCK:
                    _BUGREPORT_JOBS[key] = {
                        "status": "done",
                        "path": str(zip_path),
                        "size_bytes": zip_path.stat().st_size,
                        "error": "",
                    }
            else:
                err = (proc.stderr or proc.stdout or f"exit={proc.returncode}").strip()[:300]
                with _BUGREPORT_LOCK:
                    _BUGREPORT_JOBS[key] = {
                        "status": "failed",
                        "path": "",
                        "size_bytes": 0,
                        "error": err or "未生成 bugreport.zip",
                    }
        except Exception as exc:
            with _BUGREPORT_LOCK:
                _BUGREPORT_JOBS[key] = {
                    "status": "failed",
                    "path": "",
                    "size_bytes": 0,
                    "error": str(exc),
                }

    t = threading.Thread(target=_worker, daemon=True)
    t.start()

BUG_JSON_SCHEMA = {
    "type": "object",
    "properties": {
        "title": {"type": "string"},
        "priority": {"type": "string", "enum": ["P0", "P1", "P2", "P3"]},
        "priority_reason": {"type": "string"},
        "reproducibility": {
            "type": "string",
            "enum": [
                "始终复现 (Always Reproducible) 100%",
                "大概率复现 (Frequently) >50%",
                "偶现 (Occasionally) <50%",
                "仅一次 / 难以复现 (Rarely)",
            ],
        },
        "reproducibility_reason": {"type": "string"},
        "severity": {"type": "string"},
        "module": {"type": "string"},
        "package_name": {"type": "string"},
        "sw_version": {"type": "string"},
        "expected_result": {"type": "string"},
        "actual_result": {"type": "string"},
        "description": {"type": "string"},
        "summary": {"type": "string"},
        "recommended_files": {"type": "array", "items": {"type": "string"}},
    },
    "required": [
        "title",
        "priority",
        "reproducibility",
        "expected_result",
        "actual_result",
        "description",
    ],
}


def _resolve_skill_path(skill_path: str = "") -> Path:
    custom = (skill_path or "").strip()
    if custom:
        return Path(custom)
    home = Path.home()
    candidates = [
        home / ".gemini" / "antigravity" / "scratch" / "report-android-bug" / "SKILL.md",
        home / ".gemini" / "antigravity" / "skills" / "report-android-bug" / "SKILL.md",
    ]
    for p in candidates:
        if p.is_file():
            return p
    return candidates[0]


def _resolve_cli_command(cli_cmd: str = "") -> tuple[str, str]:
    """返回 (可执行路径, cli_kind)。未找到则返回 ("", "")。"""
    custom = (cli_cmd or "").strip()
    if custom:
        found = shutil.which(custom)
        if found:
            name = Path(found).stem.lower()
            return found, name
        p = Path(custom)
        if p.is_file():
            return str(p), p.stem.lower()
        return "", ""

    for name in ("agy", "claude", "gemini", "codex"):
        found = shutil.which(name)
        if found:
            return found, name

    local_app = os.environ.get("LOCALAPPDATA", "")
    if local_app:
        agy_exe = Path(local_app) / "agy" / "bin" / "agy.exe"
        if agy_exe.is_file():
            return str(agy_exe), "agy"

    return "", ""


def _extract_json_object(raw: str) -> dict | None:
    """从 CLI 的 stdout（可能是 JSON 包装、纯 JSON 或 Markdown 代码块）中提取 Bug 草稿字典。"""
    text = (raw or "").strip()
    if not text:
        return None

    def _unwrap(obj: object) -> dict | None:
        if not isinstance(obj, dict):
            return None
        if "structured_output" in obj and isinstance(obj["structured_output"], dict):
            return obj["structured_output"]
        if "title" in obj and "description" in obj:
            return obj
        for key in ("result", "response", "text", "output", "message", "content"):
            val = obj.get(key)
            if isinstance(val, dict):
                inner = _unwrap(val)
                if inner:
                    return inner
            elif isinstance(val, str) and val.strip():
                inner = _extract_json_object(val)
                if inner:
                    return inner
        return None

    try:
        parsed = json.loads(text)
        res = _unwrap(parsed)
        if res:
            return res
    except json.JSONDecodeError:
        pass

    fenced = re.findall(r"```(?:json)?\s*(\{[\s\S]*?\})\s*```", text, flags=re.IGNORECASE)
    for block in reversed(fenced):
        try:
            parsed = json.loads(block)
            res = _unwrap(parsed)
            if res:
                return res
        except json.JSONDecodeError:
            continue

    first_brace = text.find("{")
    last_brace = text.rfind("}")
    if first_brace != -1 and last_brace > first_brace:
        candidate = text[first_brace : last_brace + 1]
        try:
            parsed = json.loads(candidate)
            res = _unwrap(parsed)
            if res:
                return res
        except json.JSONDecodeError:
            pass

    return None


def _run_agy_acp(
    *,
    exe_path: str,
    skill_dir: Path,
    out_dir: Path,
    prompt: str,
    model_id: str = "",
    screenshot_file: Path | None = None,
    timeout_sec: int = 90,
) -> tuple[str, str]:
    """通过 `agy acp` (Agent Client Protocol) 执行单轮分析，避免 `--print` 的 MCP 初始化阻塞。

    返回 (assistant_text, error_message)。
    """
    cmd = [
        exe_path,
        "acp",
        "--dangerously-skip-permissions",
        "--include-default-customizations=false",
        "--add-dir",
        str(skill_dir),
        "--add-dir",
        str(out_dir),
    ]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        cwd=str(skill_dir),
        **_no_window_kwargs(),
    )

    timed_out = threading.Event()

    def _on_timeout():
        timed_out.set()
        try:
            proc.kill()
        except Exception:
            pass

    timer = threading.Timer(float(timeout_sec), _on_timeout)
    timer.start()

    def _send(rid: int, method: str, params: dict) -> None:
        if not proc.stdin:
            return
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}, ensure_ascii=False) + "\n")
        proc.stdin.flush()

    def _wait_id(rid: int, chunks: list[str] | None = None) -> tuple[dict | None, str]:
        if not proc.stdout:
            return None, "ACP stdout 不可用"
        while True:
            line = proc.stdout.readline()
            if not line:
                if timed_out.is_set():
                    return None, f"ACP 执行超时（>{timeout_sec}s）"
                err = (proc.stderr.read() if proc.stderr else "").strip()
                return None, f"ACP 进程提前退出：{err[:300]}" if err else "ACP 进程提前退出"
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except json.JSONDecodeError:
                continue
            if chunks is not None and obj.get("method") == "session/update":
                upd = (obj.get("params") or {}).get("update") or {}
                if upd.get("sessionUpdate") == "agent_message_chunk":
                    content = upd.get("content") or {}
                    if content.get("type") == "text" and content.get("text"):
                        chunks.append(str(content["text"]))
            if obj.get("id") == rid:
                if "error" in obj and obj["error"]:
                    err_obj = obj["error"]
                    msg = err_obj.get("message") if isinstance(err_obj, dict) else str(err_obj)
                    return obj, str(msg or "ACP 返回错误")
                return obj, ""

    try:
        _, err = _wait_id_after_send(
            _send,
            _wait_id,
            1,
            "initialize",
            {
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {"name": "android-tv-toolbox", "version": "1.0"},
            },
        )
        if err:
            return "", err

        new_res, err = _wait_id_after_send(
            _send,
            _wait_id,
            2,
            "session/new",
            {"cwd": str(skill_dir), "mcpServers": []},
        )
        if err or not new_res:
            return "", err or "创建 ACP 会话失败"
        sid = (new_res.get("result") or {}).get("sessionId")
        if not sid:
            return "", "ACP 未返回 sessionId"

        next_id = 3
        if model_id.strip():
            _, m_err = _wait_id_after_send(
                _send,
                _wait_id,
                next_id,
                "session/set_model",
                {"sessionId": sid, "modelId": model_id.strip()},
            )
            next_id += 1
            if m_err:
                return "", f"切换模型 `{model_id}` 失败：{m_err}"

        prompt_blocks: list[dict] = [{"type": "text", "text": prompt}]
        if screenshot_file is not None and screenshot_file.is_file():
            try:
                raw_png = screenshot_file.read_bytes()
                if 0 < len(raw_png) <= 5 * 1024 * 1024:
                    prompt_blocks.append(
                        {
                            "type": "image",
                            "data": base64.b64encode(raw_png).decode("ascii"),
                            "mimeType": "image/png",
                        }
                    )
            except Exception:
                pass

        chunks: list[str] = []
        _send(next_id, "session/prompt", {"sessionId": sid, "prompt": prompt_blocks})
        _, p_err = _wait_id(next_id, chunks=chunks)
        text = "".join(chunks).strip()
        if p_err and not text:
            return "", p_err
        return text, ""
    finally:
        timer.cancel()
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=2)
        except Exception:
            pass


def _wait_id_after_send(send_fn, wait_fn, rid: int, method: str, params: dict) -> tuple[dict | None, str]:
    send_fn(rid, method, params)
    return wait_fn(rid)


class AdbBugAnalyzeBody(BaseModel):
    device_id: str = Field(..., min_length=1)
    user_desc: str = ""
    package_name: str = ""
    skip_bugreport: bool = False
    cli_cmd: str = ""
    model: str = ""
    skill_path: str = ""
    mode: str = "cli"
    test_case_id: str = ""
    test_case_name: str = ""
    test_case_kind: str = "test_cases"
    serial_mode: str = ""
    serial_port: str = ""
    serial_baud: int = 115200
    test_plan_id: str = ""
    test_plan_name: str = ""


class AdbBugSubmitBody(BaseModel):
    device_id: str = ""
    title: str = Field(..., min_length=1)
    description: str = ""
    expected_result: str = ""
    actual_result: str = ""
    import_project: str = ""
    sw_version: str = ""
    sw_version_id: str = ""
    assignee: str = ""
    assignee_user_key: str = ""
    reporter_name: str = ""
    reporter_user_key: str = ""
    priority: str = "P1"
    priority_value: str = "option_2"
    reproducibility: str = ""
    project_key: str = DEFAULT_FEISHU_PROJECT_KEY
    test_case_id: str = ""
    test_case_name: str = ""
    test_case_kind: str = "test_cases"
    serial_mode: str = ""
    serial_port: str = ""
    serial_baud: int = 115200
    test_plan_id: str = ""
    test_plan_name: str = ""
    attachment_path: str = ""
    logcat_path: str = ""
    screenshot_path: str = ""
    extra_attachments: list[str] = Field(default_factory=list)
    webhook_url: str = ""


@router.get("/bug/cli-status")
def get_adb_bug_cli_status(cli_cmd: str = "", skill_path: str = "") -> dict:
    """检查本地 Agent CLI 与 report-android-bug Skill 是否可用。"""
    exe_path, cli_kind = _resolve_cli_command(cli_cmd)
    sp = _resolve_skill_path(skill_path)

    return {
        "ok": True,
        "cli_available": bool(exe_path),
        "cli_path": exe_path,
        "cli_kind": cli_kind,
        "skill_path": str(sp),
        "skill_exists": sp.is_file(),
    }


@router.post("/bug/cli-install")
def post_adb_bug_cli_install() -> dict:
    """在 Windows 上一键执行官方 PowerShell 脚本安装 Antigravity CLI (agy)。"""
    try:
        proc = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                "irm https://antigravity.google/cli/install.ps1 | iex",
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
            **_no_window_kwargs(),
        )
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(status_code=504, detail="安装 agy CLI 超时，请检查网络后重试。") from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"启动安装脚本失败: {exc}") from exc

    exe_path, cli_kind = _resolve_cli_command()
    out_text = (proc.stdout or proc.stderr or "").strip()
    if proc.returncode != 0 and not exe_path:
        raise HTTPException(
            status_code=502,
            detail=f"安装 agy CLI 失败（exit={proc.returncode}）：{out_text[:400]}",
        )

    return {
        "ok": True,
        "cli_available": bool(exe_path),
        "cli_path": exe_path,
        "cli_kind": cli_kind,
        "output": out_text[-800:],
    }


@router.post("/bug/cli-login")
def post_adb_bug_cli_login(cli_cmd: str = "") -> dict:
    """打开系统终端窗口运行 agy，方便用户完成交互式登录认证。"""
    exe_path, _ = _resolve_cli_command(cli_cmd)
    if not exe_path:
        raise HTTPException(status_code=400, detail="未检测到本地 CLI，请先点击「一键安装 agy CLI」。")
    try:
        safe_exe = exe_path.replace("'", "''")
        subprocess.Popen(
            ["cmd", "/c", "start", "Antigravity CLI 登录", "powershell", "-NoExit", "-Command", f"& '{safe_exe}'"],
            shell=False,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"打开终端失败: {exc}") from exc
    return {"ok": True, "cli_path": exe_path}


@router.get("/bug/models")
def get_adb_bug_models(cli_cmd: str = "") -> dict:
    """获取当前 Agent CLI 支持的可用模型列表。"""
    exe_path, cli_kind = _resolve_cli_command(cli_cmd)
    if not exe_path:
        return {"ok": False, "models": [], "error": "未找到可用的 Agent CLI"}
    if cli_kind != "agy":
        return {"ok": True, "models": []}
    try:
        proc = subprocess.run(
            [exe_path, "models"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            **_no_window_kwargs(),
        )
    except Exception as exc:
        return {"ok": False, "models": [], "error": str(exc)}

    models: list[dict[str, str]] = []
    for line in (proc.stdout or "").splitlines():
        raw = line.strip()
        if not raw or raw.startswith("Fetching "):
            continue
        if "\t" in raw:
            mid, label = raw.split("\t", 1)
        else:
            parts = raw.split(None, 1)
            mid = parts[0]
            label = parts[1] if len(parts) > 1 else parts[0]
        mid = mid.strip()
        label = label.strip() or mid
        if mid:
            models.append({"id": mid, "name": label})
    return {"ok": True, "models": models}


@router.get("/bug/screenshot")
def get_adb_bug_screenshot(path: str):
    """安全返回本次采集目录中的 screenshot*.png，用于前端确认页预览。"""
    p = Path((path or "").strip()).resolve()
    tmp_root = Path(tempfile.gettempdir()).resolve()
    if (
        not p.name.startswith("screenshot")
        or p.suffix.lower() != ".png"
        or not p.is_file()
        or tmp_root not in p.parents
        or not p.parent.name.startswith("adb_bug_capture_")
    ):
        raise HTTPException(status_code=404, detail="截图文件不存在或路径无效")
    return FileResponse(str(p), media_type="image/png")


@router.get("/bug/bugreport-status")
def get_adb_bugreport_status(out_dir: str = "") -> dict:
    """查询后台正在抓取的 adb bugreport 状态。"""
    key = (out_dir or "").strip()
    if not key:
        return {"ok": True, "status": "skipped", "attachment_path": "", "size_bytes": 0, "error": ""}
    with _BUGREPORT_LOCK:
        job = dict(_BUGREPORT_JOBS.get(key) or {})
    if job:
        path = job.get("path", "") if job.get("status") == "done" else ""
        return {
            "ok": True,
            "status": job.get("status", "skipped"),
            "attachment_path": path,
            "size_bytes": job.get("size_bytes", 0),
            "error": job.get("error", ""),
        }
    zips = sorted(
        (p for p in Path(key).glob("bugreport*.zip") if p.is_file() and p.stat().st_size > 0),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    if zips:
        zip_path = zips[0]
        return {
            "ok": True,
            "status": "done",
            "attachment_path": str(zip_path),
            "size_bytes": zip_path.stat().st_size,
            "error": "",
        }
    return {"ok": True, "status": "skipped", "attachment_path": "", "size_bytes": 0, "error": ""}


@router.post("/bug/open-dir")
def post_adb_bug_open_dir(out_dir: str = "") -> dict:
    """安全打开本次采集目录（仅限临时目录下的 adb_bug_capture_*）。"""
    p = Path((out_dir or "").strip()).resolve()
    tmp_root = Path(tempfile.gettempdir()).resolve()
    if not p.is_dir() or tmp_root not in p.parents or not p.name.startswith("adb_bug_capture_"):
        raise HTTPException(status_code=400, detail="采集目录不存在或路径无效")
    try:
        if os.name == "nt":
            os.startfile(str(p))  # type: ignore[attr-defined]
        else:
            subprocess.Popen(["xdg-open", str(p)])
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"打开目录失败: {exc}") from exc
    return {"ok": True, "path": str(p)}


def _parse_collect_summary(summary: str) -> dict[str, str]:
    """从 collect_adb_info.ps1 输出提取关键字段。"""
    meta: dict[str, str] = {}
    for line in (summary or "").splitlines():
        if ":" not in line or line.startswith("==="):
            continue
        k, v = line.split(":", 1)
        key = k.strip().lower()
        val = v.strip()
        if key in ("device", "android", "rom", "network", "package", "version", "topactivity") and val:
            meta[key] = val
    return meta


def _extract_section_lines(summary: str, header: str, limit: int = 20) -> list[str]:
    """提取 collect_adb_info.ps1 指定 === HEADER === 下的内容行。"""
    lines = (summary or "").splitlines()
    in_sec = False
    out: list[str] = []
    for line in lines:
        s = line.strip()
        if s.startswith("===") and s.endswith("==="):
            if in_sec:
                break
            if header in s:
                in_sec = True
            continue
        if in_sec and s:
            out.append(line.rstrip())
    return out[:limit] if limit > 0 else out


def _build_logcat_trace_digest(logcat_path: Path) -> str:
    """从 logcat_full.txt 提取系统级页面跳转、按键交互轨迹与错误堆栈，供 AI 真实还原操作路径。"""
    if not logcat_path.is_file():
        return ""
    try:
        raw_lines = logcat_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except Exception:
        return ""

    nav_re = re.compile(
        r"START u0|Displayed |ActivityTaskManager|wm_on_resume|wm_set_resumed|"
        r"InputDispatcher|KeyEvent|onClick|onKey|FragmentManager|NavController|"
        r"ResumedActivity|mFocusedWindow",
        re.IGNORECASE,
    )
    err_re = re.compile(
        r"^\d{2}-\d{2}\s+[\d:.]+\s+\d+\s+\d+\s+[EF]\s+|FATAL EXCEPTION|ANR in|"
        r"Unhandled|Exception|Timeout|crash",
        re.IGNORECASE,
    )

    nav_lines = [l.strip() for l in raw_lines if nav_re.search(l)][-60:]
    err_lines = [l.strip() for l in raw_lines if err_re.search(l)][-50:]

    parts: list[str] = []
    if nav_lines:
        parts.append("=== ACTIVITY / INPUT NAVIGATION TRACE (from logcat_full.txt, last 60) ===")
        parts.extend(nav_lines)
    if err_lines:
        parts.append("\n=== FULL LOGCAT ERRORS / CRASHES (from logcat_full.txt, last 50) ===")
        parts.extend(err_lines)
    return "\n".join(parts)


def _build_draft_from_collect_summary(
    *,
    device_id: str,
    user_desc: str,
    package_name: str,
    collect_summary: str,
    sw_version_fallback: str,
) -> dict:
    """基于 collect_adb_info.ps1 采集现场与用户简述生成标准 Bug 草稿。"""
    meta = _parse_collect_summary(collect_summary)
    pkg = package_name.strip() or meta.get("package", "")
    top_act = meta.get("topactivity", "")
    app_ver = meta.get("version", "")
    device_model = meta.get("device", "")
    android_ver = meta.get("android", "")
    rom_ver = meta.get("rom", "") or sw_version_fallback
    net_info = meta.get("network", "")

    ui_texts = _extract_section_lines(collect_summary, "CURRENT UI TEXTS", limit=15)
    crash_lines = _extract_section_lines(collect_summary, "CRASH BUFFER", limit=25)
    app_logs = _extract_section_lines(collect_summary, "TARGET APP RECENT LOGS", limit=30)

    has_crash = any(
        x and x != "(empty)" and ("FATAL" in x or "Exception" in x or "crash" in x.lower())
        for x in crash_lines
    )
    desc_lower = user_desc.lower()
    if has_crash or "闪退" in user_desc or "crash" in desc_lower or "死机" in user_desc:
        priority = "P0" if "启动" in user_desc else "P1"
        severity = "致命" if "启动" in user_desc else "严重"
    elif "anr" in desc_lower or "卡死" in user_desc or "无响应" in user_desc:
        priority = "P1"
        severity = "严重"
    else:
        priority = "P2"
        severity = "一般"

    module_name = pkg.split(".")[-1] if pkg else "Android"
    short_desc = user_desc.strip().splitlines()[0][:48]
    title = f"[{module_name}] {short_desc}"

    key_logs = [x for x in crash_lines if x != "(empty)"]
    if not key_logs:
        err_app = [x for x in app_logs if re.search(r"\b(E|F)\b|error|exception|fail|timeout", x, re.I)]
        key_logs = err_app[-15:] if err_app else [x for x in app_logs[-15:] if not x.startswith("(no ")]

    step_2 = f"2. 进入页面 `{top_act}`" if top_act else "2. 进入对应功能页面"
    ui_hint = f"（当前页面可见元素：{', '.join(ui_texts[:5])}）" if ui_texts and ui_texts[0] != "(none extracted)" else ""

    desc_parts = [
        "【前置条件】",
        f"- 设备：{device_model or device_id}（SN: {device_id}），系统：Android {android_ver or '未知'}",
        f"- 应用：{pkg or '待补充'} {app_ver}".strip(),
        "",
        "【复现步骤】",
        f"1. 打开应用 {pkg or '待测应用'}",
        f"{step_2}{ui_hint}",
        f"3. 复现操作：{user_desc.strip()}",
        "",
        "【实际结果】",
        f"- {user_desc.strip()}",
        "",
        "【预期结果】",
        "- 操作后页面应正常跳转并流畅响应，不出现卡死、报错或闪退。",
        "",
        "【环境与关键日志】",
        f"- ROM 版本：{rom_ver or '未知'}",
        f"- 网络状态：{net_info or '未知'}",
        *(["- 关键日志摘录：", "```text", *key_logs[:20], "```"] if key_logs else ["- 完整日志请查看附件 `logcat_full.txt`"]),
    ]

    return {
        "title": title,
        "priority": priority,
        "priority_reason": f"结合报错特征与影响范围，建议设为 {priority}（{severity}）",
        "reproducibility": _normalize_reproducibility("始终复现" if "必现" in user_desc or "每次" in user_desc else ("偶现" if "偶现" in user_desc or "偶尔" in user_desc else "频繁复现"))[0],
        "reproducibility_reason": "按问题描述里的复现情况初步判断，提交前可再核对一下",
        "severity": severity,
        "module": module_name,
        "package_name": pkg,
        "sw_version": rom_ver,
        "expected_result": "操作后页面应正常响应，画面和交互符合预期，无报错或闪退。",
        "actual_result": user_desc.strip(),
        "description": "\n".join(desc_parts),
        "summary": short_desc,
    }


def _read_device_proj_props(device_id: str) -> tuple[str, str, str, str]:
    """读取设备 display_id, incremental, product_model, product_name。"""
    display_id, incremental = _read_device_system_version(device_id)
    model = ""
    name = ""
    sn = (device_id or "").strip()
    if sn:
        try:
            from tools.adb_runtime import run_adb
            r1 = run_adb(["shell", "getprop", "ro.product.model"], sn, timeout=3.0)
            if r1.returncode == 0:
                model = (r1.stdout or "").strip()
            r2 = run_adb(["shell", "getprop", "ro.product.name"], sn, timeout=3.0)
            if r2.returncode == 0:
                name = (r2.stdout or "").strip()
        except Exception:
            pass
    return display_id, incremental, model, name


def _extract_build_number(display_id: str, incremental: str) -> str:
    """从 ro.build.display.id / ro.build.version.incremental 提取 4~6 位构建号（如 11562）。"""
    inc = (incremental or "").strip()
    disp = (display_id or "").strip()
    if re.fullmatch(r"\d{4,6}", inc):
        return inc
    m_disp = re.search(r"(?:\.|\b)(\d{4,6})(?:\s+release-keys)?\s*$", disp)
    if m_disp:
        return m_disp.group(1)
    m_inc = re.search(r"(?:\.|\b)(\d{4,6})(?=[-_.]|$)", inc)
    if m_inc:
        return m_inc.group(1)
    return inc


REPRODUCIBILITY_OPTIONS_META: list[tuple[str, str]] = [
    ("100% - 始终复现 (Always Reproducible)", "zu3e6ao_p"),
    ("80%-99% - 频繁复现 (Frequently Reproducible)", "7zn431sx3"),
    ("30%-80% - 间歇性复现 (Intermittent Reproducible)", "xyv47g4ox"),
    ("低于 30% - 偶尔复现 (Rarely Reproducible)", "_ha1n3n1x"),
    ("仅一次（Once）", "bxefpy56x"),
    ("不稳定复现 (Unreliable)", "aj94pt2qf"),
    ("待进一步确认 (Unable to Reproduce)", "3kd721tt_"),
    ("无法复现 (Not Reproducible)", "4cmmsrxv1"),
]


def _normalize_reproducibility(raw: str) -> tuple[str, str]:
    """将复现概率文本映射到飞书项目 field_e2ce29 的标准 (option_name, option_id)。"""
    text = (raw or "").strip()
    low = text.lower()
    for label, opt_id in REPRODUCIBILITY_OPTIONS_META:
        if text == label or text == opt_id:
            return label, opt_id
    if any(k in low for k in ("100%", "始终", "必现", "always")):
        return REPRODUCIBILITY_OPTIONS_META[0]
    if any(k in low for k in ("80%", "99%", "频繁", "大概率", "frequent")):
        return REPRODUCIBILITY_OPTIONS_META[1]
    if any(k in low for k in ("30%", "间歇", "intermittent", "50%", "occasional", "偶现", "偶尔")):
        return REPRODUCIBILITY_OPTIONS_META[2]
    if any(k in low for k in ("低于", "rare")):
        return REPRODUCIBILITY_OPTIONS_META[3]
    if any(k in low for k in ("仅一次", "once")):
        return REPRODUCIBILITY_OPTIONS_META[4]
    if any(k in low for k in ("不稳定", "unreliable")):
        return REPRODUCIBILITY_OPTIONS_META[5]
    if any(k in low for k in ("无法复现", "not reproducible")):
        return REPRODUCIBILITY_OPTIONS_META[7]
    if any(k in low for k in ("待进一步", "unable")):
        return REPRODUCIBILITY_OPTIONS_META[6]
    return REPRODUCIBILITY_OPTIONS_META[0]


def _extract_project_code(text: str) -> str:
    """从软件版本名或搜索词中提取标准化项目编号（如 C-SBG-STB-26087 或 STB-26087）。"""
    s = (text or "").strip()
    if not s:
        return ""
    m = re.match(r"^([A-Za-z0-9]+(?:-[A-Za-z0-9]+){1,4}-\d{3,6})(?:[_.\s]|$)", s)
    if m:
        return m.group(1)
    m2 = re.search(r"\b([A-Za-z]{2,8})[-_]?(\d{4,6})\b", s)
    if m2:
        return f"{m2.group(1).upper()}-{m2.group(2)}"
    return ""


def _score_project_candidate(name: str, query: str, proj_code: str) -> int:
    """为候选项目名打分，优先精确匹配项目代号和编号数字。"""
    cname = (name or "").strip().lower()
    if not cname:
        return -1
    q_low = (query or "").strip().lower()
    c_norm = re.sub(r"[-_\s]+", "", cname)
    q_norm = re.sub(r"[-_\s]+", "", q_low)
    code_low = (proj_code or "").strip().lower()
    code_norm = re.sub(r"[-_\s]+", "", code_low)

    score = 0
    if q_low and cname == q_low:
        score += 1000
    if code_low and code_low in cname:
        score += 500
    if q_norm and q_norm in c_norm:
        score += 400
    if code_norm and code_norm in c_norm:
        score += 350
    num_m = re.search(r"(\d{4,6})", code_low or q_low)
    if num_m:
        num = num_m.group(1)
        if re.search(rf"(?:^|[-_]){re.escape(num)}(?:$|[-_])", cname):
            score += 300
        elif num in cname:
            score += 150
    return score


def _lookup_project_and_engineer(
    *,
    device_id: str = "",
    sw_version: str = "",
    q: str = "",
    project_key: str = DEFAULT_FEISHU_PROJECT_KEY,
) -> dict:
    """通过 n8n 查询设备关联项目及 Full Stack Engineer - Firmware Development。"""
    display_id, incremental, model, name = _read_device_proj_props(device_id)
    sw_ver = (sw_version or "").strip() or display_id
    build_num = _extract_build_number(sw_ver, incremental)
    q_raw = (q or "").strip()
    proj_code = _extract_project_code(q_raw or sw_ver)
    effective_q = proj_code or q_raw

    payload = {
        "project_key": project_key.strip() or DEFAULT_FEISHU_PROJECT_KEY,
        "sw_version": sw_ver,
        "sw_incremental": build_num or name,
        "product_model": model,
        "product_name": name,
        "q": effective_q,
    }
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        DEFAULT_N8N_PROJECT_SEARCH_WEBHOOK,
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    parsed = json.loads(raw) if raw.strip() else {}
    if not isinstance(parsed, dict):
        return {}

    projects_list = parsed.get("projects") if isinstance(parsed.get("projects"), list) else []
    if (proj_code or q_raw) and projects_list:
        scored = sorted(
            [p for p in projects_list if isinstance(p, dict)],
            key=lambda p: _score_project_candidate(str(p.get("name") or ""), q_raw, proj_code),
            reverse=True,
        )
        parsed["projects"] = scored
        best = scored[0] if scored else None
        if best is not None and _score_project_candidate(str(best.get("name") or ""), q_raw, proj_code) > 0:
            parsed["project"] = {"id": best.get("id", ""), "name": best.get("name", "")}
            if isinstance(best.get("software_engineer"), dict):
                parsed["software_engineer"] = best["software_engineer"]
    return parsed


@router.get("/bug/projects")
def get_adb_bug_projects(
    q: str = "",
    device: str = "",
    sw_version: str = "",
    project_key: str = DEFAULT_FEISHU_PROJECT_KEY,
) -> dict:
    """按关键词或连接设备查询飞书项目及对应软件工程师（Full Stack Engineer - Firmware Development）。"""
    if not (q or "").strip() and not (device or "").strip() and not (sw_version or "").strip():
        return {"ok": True, "projects": [], "project": None, "software_engineer": None, "version": None}
    try:
        parsed = _lookup_project_and_engineer(
            device_id=device,
            sw_version=sw_version,
            q=q,
            project_key=project_key,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"查询飞书关联项目失败: {exc}") from exc
    return {
        "ok": bool(parsed.get("ok", True)),
        "project": parsed.get("project"),
        "software_engineer": parsed.get("software_engineer"),
        "version": parsed.get("version"),
        "projects": parsed.get("projects") if isinstance(parsed.get("projects"), list) else [],
    }


@router.get("/bug/test-cases")
def get_adb_bug_test_cases(
    q: str = "",
    project_key: str = DEFAULT_FEISHU_PROJECT_KEY,
    work_item_type: str = "",
) -> dict:
    """按关键词或 ID 查询飞书项目测试用例 / 执行用例。"""
    keyword = (q or "").strip()
    if not keyword:
        return {"ok": True, "test_cases": []}
    wt_key = (
        DEFAULT_FEISHU_EXEC_TESTCASE_TYPE_KEY
        if (work_item_type or "").strip() == "using_test_case"
        else DEFAULT_FEISHU_TESTCASE_TYPE_KEY
    )
    data = json.dumps(
        {
            "q": keyword,
            "project_key": project_key.strip() or DEFAULT_FEISHU_PROJECT_KEY,
            "work_item_type": wt_key,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        DEFAULT_N8N_TESTCASE_SEARCH_WEBHOOK,
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
        parsed = json.loads(raw) if raw.strip() else {}
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"查询飞书测试用例失败: {exc}") from exc
    items = parsed.get("test_cases") if isinstance(parsed, dict) else []
    return {"ok": True, "test_cases": items if isinstance(items, list) else []}


def _extract_sw_incremental(sw_version: str) -> str:
    s = (sw_version or "").strip()
    if not s:
        return ""
    m = re.search(r"\b(\d{4,6})\b(?:\s+release-keys)?\s*$", s)
    if m:
        return m.group(1)
    m2 = re.search(r"[vV]\d+(?:\.\d+){1,3}\.(\d{3,6})", s)
    return m2.group(1) if m2 else ""


def _lookup_test_plans(
    *,
    q: str = "",
    import_project: str = "",
    sw_version: str = "",
    sw_incremental: str = "",
    project_key: str = DEFAULT_FEISHU_PROJECT_KEY,
) -> dict:
    inc = sw_incremental.strip() or _extract_sw_incremental(sw_version)
    data = json.dumps(
        {
            "q": q.strip(),
            "import_project": import_project.strip(),
            "sw_version": sw_version.strip(),
            "sw_incremental": inc,
            "project_key": project_key.strip() or DEFAULT_FEISHU_PROJECT_KEY,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        DEFAULT_N8N_TESTPLAN_SEARCH_WEBHOOK,
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    parsed = json.loads(raw) if raw.strip() else {}
    if not isinstance(parsed, dict):
        return {"ok": True, "best_match": None, "test_plans": []}
    items = parsed.get("test_plans") if isinstance(parsed.get("test_plans"), list) else []
    best = parsed.get("best_match") if isinstance(parsed.get("best_match"), dict) else (items[0] if items else None)
    return {"ok": bool(parsed.get("ok", True)), "best_match": best, "test_plans": items}


@router.get("/bug/test-plans")
def get_adb_bug_test_plans(
    q: str = "",
    import_project: str = "",
    sw_version: str = "",
    sw_incremental: str = "",
    project_key: str = DEFAULT_FEISHU_PROJECT_KEY,
) -> dict:
    """按关键词或项目/软件版本查询并自动匹配飞书项目测试计划。"""
    if not any(v.strip() for v in (q, import_project, sw_version, sw_incremental)):
        return {"ok": True, "best_match": None, "test_plans": []}
    try:
        return _lookup_test_plans(
            q=q,
            import_project=import_project,
            sw_version=sw_version,
            sw_incremental=sw_incremental,
            project_key=project_key,
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"查询飞书测试计划失败: {exc}") from exc


def _resolve_collect_script(skill_file: Path | None = None) -> Path:
    """优先使用 Skill 目录下的采集脚本，若用户未安装 Skill 则回退使用内置副本。"""
    if skill_file is not None:
        candidate = skill_file.parent / "scripts" / "collect_adb_info.ps1"
        if candidate.is_file():
            return candidate
    bundled = Path(__file__).resolve().parents[2] / "adb_tools" / "collect_adb_info.ps1"
    if bundled.is_file():
        return bundled
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        mp = Path(meipass) / "tools" / "adb_tools" / "collect_adb_info.ps1"
        if mp.is_file():
            return mp
    return bundled


def _call_n8n_ai_analyze(
    *,
    device_id: str,
    user_desc: str,
    collect_summary: str,
    trace_digest: str,
) -> tuple[dict | None, str]:
    """当本机未安装 Agent CLI 或 CLI 失败时，调用 n8n 云端 AI 网关生成结构化 Bug 草稿。"""
    payload = {
        "device_id": device_id,
        "user_desc": user_desc,
        "collect_summary": collect_summary,
        "trace_digest": trace_digest,
    }
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        DEFAULT_N8N_AI_ANALYZE_WEBHOOK,
        data=data,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
        parsed = json.loads(raw) if raw.strip() else {}
        if isinstance(parsed, dict) and parsed.get("ok") and isinstance(parsed.get("draft"), dict):
            return parsed["draft"], ""
        err = parsed.get("error") if isinstance(parsed, dict) else "云端 AI 未返回有效草稿"
        return None, str(err or "云端 AI 分析失败")
    except Exception as exc:
        return None, f"调用云端 AI 失败: {exc}"


_READONLY_SHELL_BINS = {
    "getprop",
    "dumpsys",
    "settings",
    "pm",
    "cat",
    "ls",
    "df",
    "uname",
    "wm",
    "id",
    "whoami",
    "ip",
    "ifconfig",
    "netcfg",
    "logcat",
}
_SHELL_META_RE = re.compile(r"[;&|`$><\r\n]")
_ADB_CMD_RE = re.compile(r"(?i)\badb(?:\s+-s\s+\S+)?\s+shell\s+([^\r\n`\"';&<>]+)")
_STANDALONE_CMD_RE = re.compile(
    r"(?im)^\s*(?:#|\$)?\s*((?:getprop|dumpsys|settings\s+get|pm\s+(?:list|path|dump)|cat\s+/(?:proc|sys|vendor|system|data/local/tmp)/|wm\s+(?:size|density)|uname|df|ls)\b[^\r\n`\"';&<>]*)"
)


def _is_safe_readonly_shell_tokens(tokens: list[str]) -> bool:
    if not tokens:
        return False
    cmd = tokens[0].lower()
    if cmd not in _READONLY_SHELL_BINS:
        return False
    if cmd == "settings":
        return len(tokens) >= 3 and tokens[1].lower() == "get"
    if cmd == "pm":
        return len(tokens) >= 2 and tokens[1].lower() in ("list", "path", "dump")
    if cmd == "cat":
        return len(tokens) >= 2 and any(
            tokens[1].startswith(p) for p in ("/proc/", "/sys/", "/vendor/", "/system/", "/data/local/tmp/")
        )
    if cmd == "logcat":
        return "-d" in tokens
    return True


def _split_optional_grep(snippet: str) -> tuple[str, str]:
    """拆分安全的 `| grep <kw>`，返回 (主命令, grep 过滤词)。含其他管道/元字符则返回 ('', '')。"""
    if "|" not in snippet:
        return snippet, ""
    parts = snippet.split("|", 1)
    main_part = parts[0].strip()
    pipe_part = parts[1].strip()
    m = re.match(r"^(?:grep|findstr)(?:\s+-[ie]+)*\s+([^\s;|&<>`$]+)$", pipe_part, re.IGNORECASE)
    if not m or _SHELL_META_RE.search(main_part):
        return "", ""
    return main_part, m.group(1).strip("\"'")


def _extract_readonly_adb_commands(*texts: str) -> list[tuple[list[str], str]]:
    """从用例/描述文本中提取安全的只读 adb shell 命令及可选 grep 过滤词（最多 5 条）。"""
    import shlex

    seen: set[str] = set()
    cmds: list[tuple[list[str], str]] = []
    for raw in texts:
        if not raw:
            continue
        candidates: list[str] = [m.group(1) for m in _ADB_CMD_RE.finditer(raw)]
        candidates.extend(m.group(1) for m in _STANDALONE_CMD_RE.finditer(raw))
        for cand in candidates:
            snippet = cand.strip().rstrip(".,。；;")
            main_part, grep_kw = _split_optional_grep(snippet)
            if not main_part or _SHELL_META_RE.search(main_part):
                continue
            try:
                tokens = shlex.split(main_part)
            except ValueError:
                continue
            if not _is_safe_readonly_shell_tokens(tokens):
                continue
            key = f"{' '.join(tokens)}|{grep_kw}"
            if key in seen:
                continue
            seen.add(key)
            cmds.append((tokens, grep_kw))
            if len(cmds) >= 5:
                return cmds
    return cmds


def _run_readonly_testcase_probes(device_id: str, *texts: str) -> str:
    """在白名单内执行用例中的只读 adb shell 命令，返回格式化实测输出。"""
    cmds = _extract_readonly_adb_commands(*texts)
    if not cmds or not (device_id or "").strip():
        return ""
    try:
        from tools.adb_runtime import run_adb
    except Exception:
        return ""
    blocks: list[str] = []
    for tokens, grep_kw in cmds:
        cmd_str = "adb shell " + " ".join(tokens) + (f" | grep {grep_kw}" if grep_kw else "")
        try:
            r = run_adb(["shell", *tokens], device_id.strip(), timeout=5.0)
            out = (r.stdout or "").strip()
            if grep_kw and out:
                kw_low = grep_kw.lower()
                matched_lines = [ln for ln in out.splitlines() if kw_low in ln.lower()]
                out = "\n".join(matched_lines) if matched_lines else f"(未匹配到 {grep_kw})"
            err = (r.stderr or "").strip()
            body_text = out or err or f"(exit={r.returncode}, 无输出)"
            if len(body_text) > 1500:
                body_text = body_text[:1500] + "\n... (已截断)"
            blocks.append(f"$ {cmd_str}\n{body_text}")
        except Exception as exc:
            blocks.append(f"$ {cmd_str}\n(执行异常: {exc})")
    return "\n\n".join(blocks)


def _latest_serial_log_file() -> Path | None:
    try:
        from tools.bundled_paths import logs_dir

        sdir = logs_dir("serial")
        if not sdir.is_dir():
            return None
        logs = sorted(
            (p for p in sdir.glob("serial_*.log") if p.is_file() and p.stat().st_size > 0),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        return logs[0] if logs else None
    except Exception:
        return None


@router.get("/bug/serial-latest")
def get_adb_bug_serial_latest() -> dict:
    """获取最近的串口日志文件及可用 COM 口列表，供 AI 提 Bug 可选附带。"""
    latest = _latest_serial_log_file()
    ports: list[str] = []
    try:
        from tools.serial_terminal.core import list_port_choices, pyserial_available

        if pyserial_available():
            ports = list_port_choices()
    except Exception:
        pass
    return {
        "ok": True,
        "latest": {
            "name": latest.name,
            "path": str(latest),
            "size_bytes": latest.stat().st_size,
            "mtime": time.strftime("%m-%d %H:%M:%S", time.localtime(latest.stat().st_mtime)),
        }
        if latest
        else None,
        "ports": ports,
    }


def _run_scene_adb_probes(device_id: str, *texts: str) -> str:
    """按问题描述/用例关键词智能预拉取专项只读状态日志。"""
    sn = (device_id or "").strip()
    if not sn:
        return ""
    merged = "\n".join(t for t in texts if t).lower()
    if not merged:
        return ""
    cmds: list[list[str]] = []
    if any(k in merged for k in ("hdmi", "音频", "声音", "无声", "杜比", "dolby", "atmos", "hdr", "黑屏", "花屏", "播放", "netflix", "youtube")):
        cmds.extend([["dumpsys", "audio"], ["dumpsys", "hdmi_control"], ["dumpsys", "media.player"]])
    if any(k in merged for k in ("蓝牙", "bluetooth", "bt", "配对", "遥控器")):
        cmds.append(["dumpsys", "bluetooth_manager"])
    if any(k in merged for k in ("wifi", "wi-fi", "网络", "断网", "弱网", "超时", "联网", "ethernet")):
        cmds.extend([["dumpsys", "wifi"], ["dumpsys", "connectivity"]])
    if any(k in merged for k in ("卡死", "anr", "无响应", "卡顿", "内存", "oom", "闪退", "crash")):
        cmds.extend([["dumpsys", "meminfo"], ["ls", "-la", "/data/anr"]])
    if any(k in merged for k in ("drm", "widevine", "oem", "key", "认证", "api_level")):
        cmds.append(["dumpsys", "drm.drmManager"])
    if not cmds:
        return ""
    try:
        from tools.adb_runtime import run_adb
    except Exception:
        return ""
    seen: set[str] = set()
    blocks: list[str] = []
    for tokens in cmds:
        key = " ".join(tokens)
        if key in seen:
            continue
        seen.add(key)
        if len(blocks) >= 4:
            break
        try:
            r = run_adb(["shell", *tokens], sn, timeout=5.0)
            out = (r.stdout or "").strip()
            if not out:
                continue
            if len(out) > 2500:
                out = out[:2500] + "\n... (已截断)"
            blocks.append(f"$ adb shell {key}\n{out}")
        except Exception:
            pass
    return "\n\n".join(blocks)


def _collect_serial_for_bug(
    out_dir: Path,
    ts_str: str,
    serial_mode: str,
    serial_port: str,
    serial_baud: int,
) -> str:
    """读取最近串口日志或临时抓取指定 COM 口 3 秒，保存文件并返回尾部摘要供 AI 分析。"""
    mode = (serial_mode or "").strip().lower()
    if mode not in ("latest", "capture"):
        return ""
    dest: Path | None = None
    if mode == "capture" and (serial_port or "").strip():
        try:
            import serial  # type: ignore
            from tools.serial_terminal.core import port_from_choice

            dev_port = port_from_choice(serial_port)
            baud = int(serial_baud or 115200)
            chunks: list[str] = []
            with serial.Serial(dev_port, baudrate=baud, timeout=0.25) as ser:
                try:
                    ser.write(b"\r\n")
                except Exception:
                    pass
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    raw = ser.read(4096)
                    if raw:
                        chunks.append(raw.decode("utf-8", errors="replace"))
            text = "".join(chunks).strip()
            if text:
                safe_p = re.sub(r"[^A-Za-z0-9_-]", "", dev_port) or "COM"
                dest = out_dir / f"serial_{safe_p}_{ts_str}.log"
                dest.write_text(text, encoding="utf-8", errors="replace")
        except Exception:
            dest = None
    if dest is None:
        latest = _latest_serial_log_file()
        if latest and latest.is_file():
            try:
                raw_bytes = latest.read_bytes()
                if len(raw_bytes) > 5 * 1024 * 1024:
                    raw_bytes = raw_bytes[-5 * 1024 * 1024 :]
                dest = out_dir / f"serial_latest_{ts_str}.log"
                dest.write_bytes(raw_bytes)
            except Exception:
                dest = None
    if dest and dest.is_file():
        try:
            txt = dest.read_text(encoding="utf-8", errors="replace").strip()
            return txt[-5000:] if len(txt) > 5000 else txt
        except Exception:
            pass
    return ""


def _latest_matching_file(directory: Path, pattern: str) -> Path | None:
    """在采集目录中按修改时间查找最新匹配的文件。"""
    matches = sorted(
        (p for p in directory.glob(pattern) if p.is_file()),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    return matches[0] if matches else None


@router.post("/bug/analyze")
def post_adb_bug_analyze(body: AdbBugAnalyzeBody) -> dict:
    """采集设备现场并通过 Agent CLI（未安装 CLI 时自动使用云端 AI）生成结构化 Bug 草稿。"""
    if (
        not body.user_desc.strip()
        and not body.test_case_id.strip()
        and not body.test_case_name.strip()
    ):
        raise HTTPException(
            status_code=400,
            detail="请填写问题简要描述，或先关联一条测试用例",
        )
    mode = (body.mode or "auto").strip().lower()
    if mode not in ("auto", "cli", "cloud", "builtin"):
        mode = "auto"

    exe_path, cli_kind = _resolve_cli_command(body.cli_cmd)
    skill_file = _resolve_skill_path(body.skill_path)
    skill_dir = skill_file.parent if skill_file.is_file() else Path(__file__).resolve().parents[2] / "adb_tools"
    collect_script = _resolve_collect_script(skill_file if skill_file.is_file() else None)
    if not collect_script.is_file():
        raise HTTPException(
            status_code=500,
            detail=f"未找到现场采集脚本：{collect_script}",
        )
    safe_sn = re.sub(r"[^A-Za-z0-9._-]+", "_", body.device_id.strip()) or "device"
    out_dir = Path(tempfile.gettempdir()) / f"adb_bug_capture_{safe_sn}_{int(time.time())}"
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1) 若未跳过 bugreport，点击分析时立即在后台启动 adb bugreport 抓取，与快速采集和 AI 分析完全并行
    if not body.skip_bugreport:
        _start_bugreport_async(body.device_id.strip(), out_dir)

    # 2) 先由后端直接执行 collect_adb_info.ps1 快速采集现场（始终带 -SkipBugreport）
    ps_cmd = [
        "powershell",
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        str(collect_script),
        "-DeviceId",
        body.device_id.strip(),
        "-OutDir",
        str(out_dir),
        "-SkipBugreport",
    ]
    if body.package_name.strip():
        ps_cmd.extend(["-PackageName", body.package_name.strip()])

    collect_env = os.environ.copy()
    try:
        from tools.adb_runtime import find_adb
        adb_bin = find_adb()
        if adb_bin:
            adb_dir = str(Path(adb_bin).parent)
            collect_env["PATH"] = f"{adb_dir}{os.pathsep}{collect_env.get('PATH', '')}"
    except Exception:
        pass

    collect_summary = ""
    try:
        c_proc = subprocess.run(
            ps_cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=90,
            env=collect_env,
            **_no_window_kwargs(),
        )
        collect_summary = (c_proc.stdout or "").strip()
        if not collect_summary and c_proc.stderr:
            collect_summary = c_proc.stderr.strip()
    except Exception as exc:
        collect_summary = f"(预采集脚本执行异常: {exc})"

    ts_str = time.strftime("%Y%m%d_%H%M%S")
    if collect_summary:
        try:
            (out_dir / f"collect_summary_{ts_str}.txt").write_text(collect_summary, encoding="utf-8")
        except Exception:
            pass
    if len(collect_summary) > 16000:
        collect_summary = collect_summary[-16000:]

    logcat_file_for_trace = _latest_matching_file(out_dir, "logcat_full*.txt") or (out_dir / "logcat_full.txt")
    trace_digest = _build_logcat_trace_digest(logcat_file_for_trace)
    if trace_digest:
        try:
            (out_dir / f"logcat_digest_{ts_str}.txt").write_text(trace_digest, encoding="utf-8")
        except Exception:
            pass
    if len(trace_digest) > 10000:
        trace_digest = trace_digest[-10000:]

    screenshot_for_prompt = _latest_matching_file(out_dir, "screenshot*.png") or (out_dir / "screenshot.png")
    xml_for_prompt = _latest_matching_file(out_dir, "window_dump*.xml") or (out_dir / "window_dump.xml")

    tc_id = body.test_case_id.strip()
    tc_name = body.test_case_name.strip()
    tc_kind = body.test_case_kind.strip() or "test_cases"
    tc_detail = ""
    if tc_id:
        try:
            tc_res = get_adb_bug_test_cases(q=tc_id, work_item_type=tc_kind)
            hit = (tc_res.get("test_cases") or [None])[0]
            if isinstance(hit, dict):
                tc_name = str(hit.get("name") or tc_name).strip()
                tc_detail = str(hit.get("detail") or "").strip()
        except Exception:
            pass
    tc_block = ""
    if tc_id or tc_name:
        tc_lines = [f"- 用例名称：{tc_name or '(未知)'}" + (f"（#{tc_id}）" if tc_id else "")]
        if tc_detail:
            tc_lines.append(f"- 用例详情：\n{tc_detail}")
        tc_block = "【关联测试用例参考】\n" + "\n".join(tc_lines) + "\n\n"
    tc_probe_out = _run_readonly_testcase_probes(
        body.device_id.strip(),
        tc_name,
        tc_detail,
        body.user_desc.strip(),
    )
    tc_probe_block = ""
    if tc_probe_out:
        try:
            (out_dir / f"testcase_cmd_probe_{ts_str}.txt").write_text(tc_probe_out, encoding="utf-8")
        except Exception:
            pass
        tc_probe_block = f"【用例关联只读命令实测结果】\n{tc_probe_out}\n\n"
    scene_probe_out = _run_scene_adb_probes(
        body.device_id.strip(),
        body.user_desc.strip(),
        tc_name,
        tc_detail,
    )
    scene_probe_block = ""
    if scene_probe_out:
        try:
            (out_dir / f"extra_probe_{ts_str}.txt").write_text(scene_probe_out, encoding="utf-8")
        except Exception:
            pass
        scene_probe_block = f"【按场景智能补充状态日志】\n{scene_probe_out[:4000]}\n\n"
    serial_digest = _collect_serial_for_bug(
        out_dir,
        ts_str,
        body.serial_mode,
        body.serial_port,
        body.serial_baud,
    )
    serial_block = f"【串口日志摘要】\n{serial_digest}\n\n" if serial_digest else ""
    effective_user_desc = (
        body.user_desc.strip()
        or f"测试「{tc_name or tc_id}」未通过，请结合设备现场日志与截图定位问题"
    )

    prompt = (
        f"请你站在资深 Android TV 测试工程师的角度，参考 `{skill_file}` 的规范（标题 `[模块] 简明现象描述`，严重程度/优先级参考 `references/severity_guide.md`），"
        f"结合下面采集到的设备现场与日志，帮我写一份自然、地道、方便开发直接定位的 Bug 报告 JSON。\n"
        f"写作要求：\n"
        f"- **像真人测试同事手写的提单一样自然精炼**，不要有“根据以上信息综合分析”、“功能正常响应，界面展示与交互符合预期”这类生硬模板腔或机翻味；\n"
        f"- **严禁凭空编造复现步骤！** 请对照【页面跳转与交互轨迹】、【当前 UI 文本】、设备截图与【日志错误摘录】，还原真实经过的页面（Activity/包名）、遥控器操作路径和具体报错。\n"
        f"- **多次复现现象不同必须全量写入！** 若用户描述或日志中存在多次复现出现不同异常表现（例如有时闪退、有时卡死/黑屏、有时弹出不同报错），务必在 `actual_result` 与 `description` 的【实际结果】中分条写明**每一种不同现象及对应差异/频次**，不要只挑一种概括。\n"
        f"- 若提供了【关联测试用例参考】，请结合该用例的测试目标、前置条件与预期标准，优化缺陷标题、复现步骤描述和 `expected_result`（但不得违背实际日志事实）。\n"
        f"- 若存在【用例关联只读命令实测结果】、【按场景智能补充状态日志】或【串口日志摘要】，请直接引用其中的真实输出填写 `actual_result` 与正文证据。\n"
        f"- 若现有日志仍不足以定位问题，你可以**主动执行只读 `adb -s {body.device_id.strip()} shell ...` 命令**（如 `dumpsys ...`、`getprop`、`logcat -d -b all`、`ls /data/anr` 等）或读取 `{out_dir}` 下完整日志补充取证，但严禁执行 `reboot`/`rm`/`pm clear` 等写操作。\n"
        f"- **严禁出现“手机”、“触屏”、“滑屏”等字样**，本产品为 Android TV / 机顶盒，统一用“设备”、“机顶盒”或“遥控器操作”。\n"
        f"- 日志与截图里看不出来的细节，如实说明或标注“待补充”，不要臆测菜单名。\n"
        f"- **严禁在标题、步骤或描述中写入本机文件路径**（如 `C:\\Users\\...`、`AppData\\Local\\Temp\\...` 等），附件会随工单自动上传，正文中只需写“见工单附件”或仅保留文件名（如 `logcat_full_xxx.txt`）。\n"
        f"- 现场基础脚本已执行完毕，无需再重复运行 `collect_adb_info.ps1`；需要看更多上下文可直接读取 `{logcat_file_for_trace}` 或 `{xml_for_prompt}`。\n\n"
        f"【目标设备 SN】{body.device_id.strip()}\n"
        f"【用户现象简述】{effective_user_desc}\n\n"
        f"{tc_block}"
        f"{tc_probe_block}"
        f"{scene_probe_block}"
        f"{serial_block}"
        f"【已采集现场摘要（设备信息 / 焦点 UI 文本 / Activity 任务栈 / logcat -b events / dumpsys input / usagestats / dropbox / Crash 与近期应用日志）】\n"
        f"{collect_summary or '(无摘要输出)'}\n\n"
        f"【全量日志中的页面跳转、按键交互轨迹与错误摘录】\n"
        f"{trace_digest or '(未提取到跳转轨迹)'}\n\n"
        f"请仅输出一个符合 JSON Schema 的 JSON 对象：\n"
        f"- title: `[模块] 简明现象描述`（一眼看懂问题）\n"
        f"- priority: `P0` / `P1` / `P2` / `P3`\n"
        f"- priority_reason: 用一句大白话说清为什么定这个优先级（例如影响哪些核心使用场景、日志报错有多严重）\n"
        f"- reproducibility: 必须从以下 8 项中选其一：`100% - 始终复现 (Always Reproducible)`、`80%-99% - 频繁复现 (Frequently Reproducible)`、`30%-80% - 间歇性复现 (Intermittent Reproducible)`、`低于 30% - 偶尔复现 (Rarely Reproducible)`、`仅一次（Once）`、`不稳定复现 (Unreliable)`、`待进一步确认 (Unable to Reproduce)`、`无法复现 (Not Reproducible)`\n"
        f"- reproducibility_reason: 用一句大白话说明判断依据（结合日志重复度或用户描述）\n"
        f"- severity: `致命` / `严重` / `一般` / `建议`\n"
        f"- module: 所属模块名称\n"
        f"- package_name: 识别到的应用包名\n"
        f"- sw_version: 设备系统构建版本（如 ro.build.display.id）\n"
        f"- expected_result: 贴合当前操作场景的具体预期表现（不要写空泛套话）\n"
        f"- actual_result: 结合真实操作和日志报错写清实际发生了什么\n"
        f"- description: 包含【前置条件】【复现步骤】【实际结果】【预期结果】【环境与关键日志（注意脱敏）】的完整正文，条理清晰、语言自然\n"
        f"- summary: 一句话概括核心问题\n"
        f"- recommended_files: 从采集文件中选出最有助于开发定位的 2~4 个关键文件名或前缀（如 `logcat_full`、`screenshot`、`testcase_cmd_probe`、`logcat_crash`、`window_dump`）"
    )

    draft: dict | None = None
    fallback_reason = ""
    cli_used = ""

    if mode == "builtin":
        sw_fb, _ = _read_device_system_version(body.device_id)
        draft = _build_draft_from_collect_summary(
            device_id=body.device_id.strip(),
            user_desc=effective_user_desc,
            package_name=body.package_name.strip(),
            collect_summary=collect_summary,
            sw_version_fallback=sw_fb,
        )
    elif mode == "cloud" or not exe_path:
        # 手动选择云端网关，或本机未安装任何 Agent CLI：直接使用云端 AI 分析
        cloud_user_desc = "\n\n".join(
            p
            for p in (
                effective_user_desc,
                tc_block.strip(),
                tc_probe_block.strip(),
                scene_probe_block.strip(),
                serial_block.strip(),
            )
            if p
        )
        n8n_draft, n8n_err = _call_n8n_ai_analyze(
            device_id=body.device_id.strip(),
            user_desc=cloud_user_desc,
            collect_summary=collect_summary,
            trace_digest=trace_digest,
        )
        if n8n_draft:
            draft = n8n_draft
            cli_used = "cloud-ai"
        elif mode == "cloud":
            raise HTTPException(status_code=502, detail=n8n_err or "云端 AI 分析失败")
        else:
            fallback_reason = f"本机未安装 Agent CLI 且 {n8n_err}，已使用本地采集摘要生成草稿"
            sw_fb, _ = _read_device_system_version(body.device_id)
            draft = _build_draft_from_collect_summary(
                device_id=body.device_id.strip(),
                user_desc=effective_user_desc,
                package_name=body.package_name.strip(),
                collect_summary=collect_summary,
                sw_version_fallback=sw_fb,
            )
    else:
        schema_json = json.dumps(BUG_JSON_SCHEMA, ensure_ascii=False)
        timeout_sec = 90 if mode == "auto" else (150 if body.skip_bugreport else 240)
        model_arg = body.model.strip()
        cli_err_detail = ""
        cli_err_code = 502

        if cli_kind == "agy":
            acp_text, acp_err = _run_agy_acp(
                exe_path=exe_path,
                skill_dir=skill_dir,
                out_dir=out_dir,
                prompt=prompt,
                model_id=model_arg,
                screenshot_file=screenshot_for_prompt,
                timeout_sec=timeout_sec,
            )
            if acp_text:
                draft = _extract_json_object(acp_text)
                if draft:
                    cli_used = exe_path
                else:
                    cli_err_detail = f"agy ACP 未返回有效 JSON：{acp_text[:300]}"
            else:
                if acp_err and "not logged into Antigravity" in acp_err:
                    cli_err_code = 401
                    cli_err_detail = "Antigravity CLI（agy）尚未登录，请先在终端运行 `agy` 完成登录"
                else:
                    cli_err_detail = acp_err or "agy ACP 未返回内容"
        else:
            if cli_kind == "claude":
                cmd = [
                    exe_path,
                    "-p",
                    prompt,
                    "--dangerously-skip-permissions",
                    "--output-format",
                    "json",
                    "--json-schema",
                    schema_json,
                    "--add-dir",
                    str(skill_dir),
                    "--add-dir",
                    str(out_dir),
                    *(["--model", model_arg] if model_arg else []),
                ]
            elif cli_kind == "gemini":
                cmd = [
                    exe_path,
                    "-p",
                    prompt,
                    "--output-format",
                    "json",
                    *(["-m", model_arg] if model_arg else []),
                ]
            else:
                cmd = [exe_path, prompt]

            try:
                proc = subprocess.run(
                    cmd,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=timeout_sec,
                    cwd=str(skill_dir),
                    **_no_window_kwargs(),
                )
                combined_err = f"{proc.stderr or ''}\n{proc.stdout or ''}"
                draft = _extract_json_object(proc.stdout or "")
                if draft:
                    cli_used = exe_path
                elif proc.returncode != 0:
                    cli_err_detail = f"CLI 执行失败（exit={proc.returncode}）：{(proc.stderr or proc.stdout or '').strip()[:300]}"
                else:
                    cli_err_detail = "CLI 未返回有效的结构化 Bug JSON"
            except subprocess.TimeoutExpired:
                cli_err_code = 504
                cli_err_detail = f"CLI 执行超时（>{timeout_sec}s）"
            except Exception as exc:
                cli_err_code = 500
                cli_err_detail = f"启动 CLI 失败: {exc}"

        if not draft:
            if mode == "cli":
                raise HTTPException(status_code=cli_err_code, detail=cli_err_detail)
            # auto 模式：先降级到 n8n 云端 AI，再降级到本地采集摘要
            cloud_user_desc = "\n\n".join(
                p
                for p in (
                    effective_user_desc,
                    tc_block.strip(),
                    tc_probe_block.strip(),
                    scene_probe_block.strip(),
                    serial_block.strip(),
                )
                if p
            )
            n8n_draft, n8n_err = _call_n8n_ai_analyze(
                device_id=body.device_id.strip(),
                user_desc=cloud_user_desc,
                collect_summary=collect_summary,
                trace_digest=trace_digest,
            )
            if n8n_draft:
                draft = n8n_draft
                cli_used = "cloud-ai"
                if cli_err_detail:
                    fallback_reason = f"{cli_err_detail}，已自动切换至云端 AI 生成草稿"
            else:
                fallback_reason = f"{cli_err_detail or n8n_err}，已自动使用本地采集摘要生成草稿"
                sw_fb, _ = _read_device_system_version(body.device_id)
                draft = _build_draft_from_collect_summary(
                    device_id=body.device_id.strip(),
                    user_desc=effective_user_desc,
                    package_name=body.package_name.strip(),
                    collect_summary=collect_summary,
                    sw_version_fallback=sw_fb,
                )

    sw_version = str(draft.get("sw_version") or "").strip()
    if not sw_version:
        sw_version, _ = _read_device_system_version(body.device_id)

    matched_project = None
    matched_engineer = None
    matched_version = None
    matched_test_plan = None
    try:
        proj_res = _lookup_project_and_engineer(
            device_id=body.device_id,
            sw_version=sw_version,
        )
        if proj_res.get("ok"):
            matched_project = proj_res.get("project")
            matched_engineer = proj_res.get("software_engineer")
            matched_version = proj_res.get("version")
    except Exception:
        pass
    try:
        proj_name = str((matched_project or {}).get("name") or "").strip()
        ver_name = str((matched_version or {}).get("name") or sw_version).strip()
        if proj_name or ver_name:
            tp_res = _lookup_test_plans(
                import_project=proj_name,
                sw_version=ver_name,
            )
            if tp_res.get("ok") and tp_res.get("best_match"):
                matched_test_plan = tp_res.get("best_match")
    except Exception:
        pass

    logcat_file = _latest_matching_file(out_dir, "logcat_full*.txt") or (out_dir / "logcat_full.txt")
    events_log_file = _latest_matching_file(out_dir, "logcat_events*.txt") or (out_dir / "logcat_events.txt")
    bugreport_file = _latest_matching_file(out_dir, "bugreport*.zip") or (out_dir / "bugreport.zip")
    screenshot_file = _latest_matching_file(out_dir, "screenshot*.png") or (out_dir / "screenshot.png")
    xml_file = _latest_matching_file(out_dir, "window_dump*.xml") or (out_dir / "window_dump.xml")

    bugreport_status = "skipped"
    if not body.skip_bugreport:
        with _BUGREPORT_LOCK:
            job = _BUGREPORT_JOBS.get(str(out_dir)) or {}
        bugreport_status = str(job.get("status") or "running")

    attachment_path = ""
    if bugreport_file.is_file() and 0 < bugreport_file.stat().st_size <= 50 * 1024 * 1024:
        attachment_path = str(bugreport_file)
    elif logcat_file.is_file() and logcat_file.stat().st_size > 0:
        attachment_path = str(logcat_file)

    raw_prio = str(draft.get("priority") or "P1").strip().upper()
    prio_alias = {
        "URGENT": "P0",
        "BLOCKER": "P0",
        "致命": "P0",
        "HIGH": "P1",
        "CRITICAL": "P1",
        "严重": "P1",
        "MEDIUM": "P2",
        "NORMAL": "P2",
        "一般": "P2",
        "LOW": "P3",
        "MINOR": "P3",
        "建议": "P3",
    }
    prio = prio_alias.get(raw_prio, raw_prio)
    if prio not in ("P0", "P1", "P2", "P3"):
        prio = "P1"

    raw_repro = str(draft.get("reproducibility") or "").strip()
    repro_val, _ = _normalize_reproducibility(raw_repro)

    ai_rec_raw = draft.get("recommended_files")
    ai_rec_tokens = [
        str(x).strip().lower()
        for x in (ai_rec_raw if isinstance(ai_rec_raw, list) else [])
        if str(x).strip()
    ]

    dir_files: list[dict] = []
    try:
        for fp in sorted(out_dir.iterdir(), key=lambda p: p.name.lower()):
            if not fp.is_file():
                continue
            try:
                sz = fp.stat().st_size
            except OSError:
                continue
            if sz <= 0 or sz > 50 * 1024 * 1024:
                continue
            nl = fp.name.lower()
            if nl.startswith("logcat_digest_") or nl.startswith("collect_summary_"):
                continue
            rec = False
            reason = ""
            if nl.startswith("testcase_cmd_probe"):
                rec, reason = True, "AI 推荐 · 用例命令实测"
            elif nl.startswith("extra_probe"):
                rec, reason = True, "AI 推荐 · 专项状态日志"
            elif nl.startswith("serial_"):
                rec, reason = True, "AI 推荐 · 串口日志"
            elif nl.startswith("logcat_full"):
                rec, reason = True, "AI 推荐 · 核心全量日志"
            elif nl.startswith("screenshot"):
                rec, reason = True, "AI 推荐 · 现场截图"
            elif nl.startswith("logcat_crash") and sz > 32:
                rec, reason = True, "AI 推荐 · Crash 日志"
            elif nl.startswith("bugreport"):
                rec, reason = True, "完整系统报告"
            elif any(tok in nl for tok in ai_rec_tokens):
                rec, reason = True, "AI 推荐"
            dir_files.append({
                "name": fp.name,
                "path": str(fp),
                "size_bytes": sz,
                "recommended": rec,
                "reason": reason,
            })
        dir_files.sort(key=lambda item: (0 if item["recommended"] else 1, item["name"].lower()))
    except Exception:
        pass

    return {
        "ok": True,
        "cli_used": cli_used,
        "fallback_reason": fallback_reason,
        "out_dir": str(out_dir),
        "bugreport_status": bugreport_status,
        "attachment_path": attachment_path,
        "matched_project": matched_project,
        "matched_engineer": matched_engineer,
        "matched_version": matched_version,
        "matched_test_plan": matched_test_plan,
        "test_case_id": tc_id,
        "test_case_name": tc_name,
        "test_case_kind": tc_kind,
        "dir_files": dir_files,
        "files": {
            "logcat": str(logcat_file) if logcat_file.is_file() else "",
            "events_log": str(events_log_file) if events_log_file.is_file() else "",
            "bugreport": str(bugreport_file) if bugreport_file.is_file() else "",
            "screenshot": str(screenshot_file) if screenshot_file.is_file() else "",
            "window_dump": str(xml_file) if xml_file.is_file() else "",
        },
        "draft": {
            "title": str(draft.get("title") or "").strip(),
            "priority": prio,
            "priority_reason": str(draft.get("priority_reason") or "").strip(),
            "reproducibility": repro_val,
            "reproducibility_reason": str(draft.get("reproducibility_reason") or "").strip(),
            "severity": str(draft.get("severity") or "").strip(),
            "module": str(draft.get("module") or "").strip(),
            "package_name": str(draft.get("package_name") or body.package_name).strip(),
            "sw_version": sw_version,
            "expected_result": str(draft.get("expected_result") or "").strip(),
            "actual_result": _strip_local_paths(str(draft.get("actual_result") or "").strip(), out_dir),
            "description": _strip_local_paths(str(draft.get("description") or "").strip(), out_dir),
            "summary": str(draft.get("summary") or "").strip(),
        },
    }


@router.post("/bug/submit")
def post_adb_bug_submit(body: AdbBugSubmitBody) -> dict:
    """将 Skill CLI 生成并确认后的 Bug 草稿通过 n8n Webhook 提交到飞书项目。"""
    url = (body.webhook_url or "").strip() or DEFAULT_N8N_BUG_WEBHOOK
    feishu_cfg = load_feishu_config()
    device_sw, device_inc = _read_device_system_version(body.device_id)
    sw_version = body.sw_version.strip() or device_sw
    if not device_inc and sw_version:
        m_inc = re.search(r"\b(\d{4,6})\b(?:\s+release-keys)?\s*$", sw_version)
        if m_inc:
            device_inc = m_inc.group(1)

    env_parts = [
        f"设备 SN: {body.device_id.strip()}" if body.device_id.strip() else "",
        f"导入项目: {body.import_project.strip()}" if body.import_project.strip() else "",
        f"软件版本: {sw_version}" if sw_version else "",
    ]
    env_info = "\n".join(p for p in env_parts if p)
    repro_label, repro_opt_id = _normalize_reproducibility(body.reproducibility.strip())

    payload = {
        "title": body.title.strip(),
        "step": "adb_skill",
        "description": body.description.strip(),
        "device_id": body.device_id.strip(),
        "flow_no": "",
        "internal_model": "",
        "import_project": body.import_project.strip(),
        "sw_version": sw_version,
        "sw_version_id": body.sw_version_id.strip(),
        "sw_incremental": device_inc,
        "expected_result": body.expected_result.strip(),
        "actual_result": body.actual_result.strip(),
        "env_info": env_info,
        "reporter_name": body.reporter_name.strip() or str(feishu_cfg.get("user_name") or "").strip(),
        "reporter_union_id": "" if body.reporter_user_key.strip() else str(feishu_cfg.get("user_union_id") or "").strip(),
        "reporter_email": "" if body.reporter_user_key.strip() else str(feishu_cfg.get("user_email") or "").strip(),
        "reporter_user_key": body.reporter_user_key.strip(),
        "assignee": body.assignee.strip(),
        "assignee_user_key": body.assignee_user_key.strip(),
        "priority": body.priority.strip() or "P1",
        "priority_value": body.priority_value.strip() or "option_2",
        "reproducibility": repro_label,
        "reproducibility_value": repro_opt_id,
        "reproducibility_field_key": "field_e2ce29",
        "project_key": body.project_key.strip() or DEFAULT_FEISHU_PROJECT_KEY,
        "test_case_id": body.test_case_id.strip(),
        "test_case_name": body.test_case_name.strip(),
        "test_case_field_key": (
            DEFAULT_FEISHU_ISSUE_EXEC_TESTCASE_FIELD_KEY
            if (body.test_case_kind or "").strip() == "using_test_case"
            else DEFAULT_FEISHU_ISSUE_TESTCASE_FIELD_KEY
        ),
        "test_plan_id": body.test_plan_id.strip(),
        "test_plan_name": body.test_plan_name.strip(),
        "defer_reporter": True,
    }

    att_path = Path(body.attachment_path.strip()) if body.attachment_path.strip() else None
    has_att = bool(att_path and att_path.is_file() and att_path.stat().st_size > 0)
    if has_att:
        data, content_type = _encode_multipart_form(payload, "file", att_path)
    else:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        content_type = "application/json; charset=utf-8"

    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": content_type},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
        raise HTTPException(
            status_code=502,
            detail=f"提单服务返回 HTTP {exc.code}: {err_body or exc.reason}",
        ) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"调用提单服务失败: {exc}") from exc

    try:
        parsed = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        parsed = {"raw": raw}

    if isinstance(parsed, dict) and parsed.get("ok") is False:
        raise HTTPException(
            status_code=502,
            detail=str(parsed.get("error") or "飞书项目创建缺陷失败"),
        )

    work_item_id = parsed.get("work_item_id") if isinstance(parsed, dict) else None
    if not work_item_id:
        raise HTTPException(
            status_code=502,
            detail="飞书项目未返回有效缺陷 ID，请检查提单服务执行日志",
        )

    issue_url = f"https://project.feishu.cn/project_management_new/issue01/detail/{work_item_id}"

    attachment_errors: list[str] = []

    def _upload_extra_file(fpath_str: str) -> bool:
        fp = Path((fpath_str or "").strip())
        if not fp.is_file() or not (0 < fp.stat().st_size <= 50 * 1024 * 1024):
            return False
        try:
            s_data, s_ctype = _encode_multipart_form(
                {
                    "project_key": body.project_key.strip() or DEFAULT_FEISHU_PROJECT_KEY,
                    "work_item_id": str(work_item_id),
                    "field_key": "field_470b75",
                },
                "file",
                fp,
            )
            s_req = urllib.request.Request(
                DEFAULT_N8N_UPLOAD_ATTACHMENT_WEBHOOK,
                data=s_data,
                headers={"Content-Type": s_ctype},
                method="POST",
            )
            with urllib.request.urlopen(s_req, timeout=30) as s_resp:
                s_parsed = json.loads(s_resp.read().decode("utf-8", errors="replace") or "{}")
                if isinstance(s_parsed, dict) and s_parsed.get("ok"):
                    return True
                attachment_errors.append(f"{fp.name}: {s_parsed.get('error') or '上传失败'}")
                return False
        except urllib.error.HTTPError as exc:
            err_txt = exc.read().decode("utf-8", errors="replace") if exc.fp else str(exc)
            attachment_errors.append(f"{fp.name}: {err_txt[:160]}")
            return False
        except Exception as exc:
            attachment_errors.append(f"{fp.name}: {exc}")
            return False

    logcat_uploaded = False
    if body.logcat_path.strip() and body.logcat_path.strip() != body.attachment_path.strip():
        logcat_uploaded = _upload_extra_file(body.logcat_path)
    elif has_att and att_path and att_path.name == "logcat_full.txt":
        logcat_uploaded = True

    screenshot_uploaded = _upload_extra_file(body.screenshot_path) if body.screenshot_path.strip() else False

    extra_uploaded = []
    for extra_p in body.extra_attachments:
        if extra_p.strip() and _upload_extra_file(extra_p):
            extra_uploaded.append(Path(extra_p.strip()).name)

    intended_reporter_key = str(
        (parsed.get("reporter_user_key") if isinstance(parsed, dict) else "")
        or body.reporter_user_key
        or ""
    ).strip()
    if intended_reporter_key and intended_reporter_key != "7407903548668674051":
        try:
            rep_data = json.dumps(
                {
                    "action": "set_reporter",
                    "project_key": body.project_key.strip() or DEFAULT_FEISHU_PROJECT_KEY,
                    "work_item_id": str(work_item_id),
                    "reporter_user_key": intended_reporter_key,
                },
                ensure_ascii=False,
            ).encode("utf-8")
            rep_req = urllib.request.Request(
                DEFAULT_N8N_UPLOAD_ATTACHMENT_WEBHOOK,
                data=rep_data,
                headers={"Content-Type": "application/json; charset=utf-8"},
                method="POST",
            )
            with urllib.request.urlopen(rep_req, timeout=15):
                pass
        except Exception:
            pass

    return {
        "ok": True,
        "work_item_id": work_item_id,
        "issue_url": issue_url,
        "attachment_uploaded": has_att,
        "logcat_uploaded": logcat_uploaded,
        "screenshot_uploaded": screenshot_uploaded,
        "extra_uploaded": extra_uploaded,
        "attachment_errors": attachment_errors,
    }
