#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地电脑操作执行器。"""

from __future__ import annotations

import ctypes
import json
import os
import re
import shlex
import shutil
import subprocess
import tempfile
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Callable
from PIL import ImageGrab

MAX_OUTPUT_CHARS = 3500
_PROGRESS_LINE_RE = re.compile(
    r"^(?:[-*•]\s*)?(?:上传|下载|处理|校验|发布|执行)?进度[:：]\s*\d{1,3}%(?:\s*[（(].*[)）])?$"
)


def _is_progress_line(line: str) -> bool:
    """判断单行文本是否为实时百分比进度播报。"""
    s = (line or "").strip()
    if not s or len(s) > 120:
        return False
    return bool(_PROGRESS_LINE_RE.match(s) or re.search(r"(?:进度|progress)\s*[:：]?\s*\d{1,3}%", s, re.I))


def _compact_progress_lines(text: str) -> str:
    """最终回复中若包含多条刷屏百分比进度行，过滤中间过程行以保持卡片整洁。"""
    lines = text.splitlines()
    progress_indices = [i for i, ln in enumerate(lines) if _PROGRESS_LINE_RE.match(ln.strip())]
    if len(progress_indices) < 2:
        return text
    drop = set(progress_indices)
    cleaned = [ln for i, ln in enumerate(lines) if i not in drop]
    out = re.sub(r"\n{3,}", "\n\n", "\n".join(cleaned)).strip()
    return out or text


def _no_window_kwargs() -> dict[str, object]:
    """Windows 下隐藏子进程控制台窗口的 subprocess 参数。"""
    if os.name != "nt":
        return {}
    startupinfo = subprocess.STARTUPINFO()
    startupinfo.dwFlags |= getattr(subprocess, "STARTF_USESHOWWINDOW", 0x00000001)
    startupinfo.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
    return {
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        "startupinfo": startupinfo,
    }

APP_ALIASES: dict[str, str] = {
    "记事本": "notepad.exe",
    "notepad": "notepad.exe",
    "计算器": "calc.exe",
    "calc": "calc.exe",
    "画图": "mspaint.exe",
    "资源管理器": "explorer.exe",
    "explorer": "explorer.exe",
    "cmd": "cmd.exe",
    "powershell": "powershell.exe",
    "terminal": "wt.exe",
    "vscode": "code",
    "code": "code",
    "chrome": "chrome",
    "edge": "msedge",
    "微信": "WeChat",
    "wechat": "WeChat",
}

DANGEROUS_PATTERNS: tuple[str, ...] = (
    "remove-item",
    "rm ",
    "del ",
    "erase ",
    "rmdir",
    "format-",
    "shutdown",
    "restart-computer",
    "stop-computer",
    "taskkill",
    "stop-process",
    "reg delete",
    "clear-recyclebin",
)


def _truncate(text: str, limit: int = MAX_OUTPUT_CHARS) -> str:
    text = text.strip()
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n\n...（输出过长，已截断，共 {len(text)} 字符）"


def is_dangerous_command(command: str) -> bool:
    lowered = command.lower()
    return any(pattern in lowered for pattern in DANGEROUS_PATTERNS)


def take_screenshot() -> Path:
    """截取当前屏幕并保存为带时间戳的临时 PNG 文件，自动清理旧截图。"""
    tmp_dir = Path(tempfile.gettempdir()) / "feishu_pc_assistant"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%d_%H%M%S_%f")[:-3]
    img_path = tmp_dir / f"screenshot_{ts}.png"
    try:
        image = ImageGrab.grab(all_screens=True)
    except OSError:
        image = ImageGrab.grab()
    image.save(img_path, format="PNG")
    try:
        old_files = sorted(
            tmp_dir.glob("screenshot_*.png"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        for stale in old_files[20:]:
            stale.unlink(missing_ok=True)
    except OSError:
        pass
    return img_path


def find_files(keyword: str, directory: str | None = None, limit: int = 20) -> str:
    """在指定目录（默认桌面）递归搜索包含关键词的文件或文件夹。"""
    if directory and directory.strip():
        root = Path(directory.strip()).expanduser()
    else:
        desktop = Path.home() / "Desktop"
        root = desktop if desktop.exists() else Path.home()

    if not root.exists():
        return f"目录不存在: {root}"

    keyword_lower = keyword.lower()
    matches: list[str] = []
    try:
        for item in root.rglob("*"):
            if keyword_lower in item.name.lower():
                prefix = "[目录]" if item.is_dir() else "[文件]"
                matches.append(f"{prefix} {item}")
                if len(matches) >= limit:
                    break
    except PermissionError:
        pass

    if not matches:
        return f"在 {root} 下未找到包含「{keyword}」的文件。"
    header = f"在 {root} 下找到 {len(matches)} 个结果（最多显示 {limit} 条）：\n"
    return header + "\n".join(matches)


def read_file_content(file_path: str, max_chars: int = MAX_OUTPUT_CHARS) -> str:
    """读取文本文件内容。"""
    path = Path(file_path).expanduser()
    if not path.exists():
        return f"文件不存在: {path}"
    if path.is_dir():
        return f"目标是目录而非文件: {path}"

    for encoding in ("utf-8", "gbk", "utf-16"):
        try:
            content = path.read_text(encoding=encoding)
            return _truncate(content, max_chars) or "（文件为空）"
        except UnicodeDecodeError:
            continue
        except Exception as exc:
            return f"读取文件失败: {exc}"

    return "无法解码该文件（可能不是纯文本文件）。"


def open_app(target: str) -> str:
    """打开应用程序、文件或文件夹。"""
    cleaned = target.strip().strip('"').strip("'")
    if not cleaned:
        return "请提供要打开的应用名称或路径。"

    resolved = APP_ALIASES.get(cleaned.lower(), cleaned)
    try:
        os.startfile(resolved)  # type: ignore[attr-defined]
        return f"已启动: {resolved}"
    except OSError:
        try:
            subprocess.Popen(
                resolved,
                shell=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return f"已尝试启动: {resolved}"
        except Exception as exc:
            return f"启动失败 ({resolved}): {exc}"


def run_powershell(command: str, timeout: int = 30) -> str:
    """执行本地 PowerShell 命令并返回标准输出与错误。"""
    wrapped = (
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; "
        "$OutputEncoding = [System.Text.Encoding]::UTF8; "
        f"{command}"
    )
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", wrapped],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            **_no_window_kwargs(),
        )
        stdout = result.stdout.strip()
        stderr = result.stderr.strip()
        parts: list[str] = []
        if stdout:
            parts.append(stdout)
        if stderr:
            parts.append(f"[stderr]\n{stderr}")
        if not parts:
            parts.append(f"命令执行完成（退出码: {result.returncode}，无输出）。")
        return _truncate("\n\n".join(parts))
    except subprocess.TimeoutExpired:
        return f"命令执行超时（超过 {timeout} 秒已终止）。"
    except Exception as exc:
        return f"执行命令异常: {exc}"


def _press_virtual_key(vk_code: int, times: int = 1) -> None:
    keyeventf_keyup = 0x0002
    for _ in range(times):
        ctypes.windll.user32.keybd_event(vk_code, 0, 0, 0)
        ctypes.windll.user32.keybd_event(vk_code, 0, keyeventf_keyup, 0)


def system_control(action: str) -> str:
    """执行 Windows 系统控制动作。"""
    act = action.strip().lower()
    if act in ("lock", "锁屏"):
        ctypes.windll.user32.LockWorkStation()
        return "已锁定电脑屏幕。"
    if act in ("sleep", "休眠"):
        subprocess.Popen(
            ["rundll32.exe", "powrprof.dll,SetSuspendState", "0,1,0"],
            **_no_window_kwargs(),
        )
        return "电脑正在进入休眠状态。"
    if act in ("shutdown", "关机"):
        subprocess.run(["shutdown", "/s", "/t", "60"], check=False, **_no_window_kwargs())
        return "已安排 60 秒后关机。如需取消请发送: /sys cancel"
    if act in ("cancel", "cancel_shutdown", "取消关机"):
        subprocess.run(["shutdown", "/a"], check=False, **_no_window_kwargs())
        return "已尝试取消定时关机。"
    if act in ("volume_up", "音量加"):
        _press_virtual_key(0xAF, times=5)
        return "已调高系统音量。"
    if act in ("volume_down", "音量减"):
        _press_virtual_key(0xAE, times=5)
        return "已降低系统音量。"
    if act in ("mute", "静音"):
        _press_virtual_key(0xAD, times=1)
        return "已切换系统静音状态。"

    return (
        f"不支持的系统指令: {action}\n"
        "可用指令: lock(锁屏), sleep(休眠), shutdown(关机), cancel(取消关机), "
        "volume_up(音量加), volume_down(音量减), mute(静音)"
    )


def _find_cli_executable(exe: str) -> str:
    """解析 CLI 可执行文件路径（支持 PATH 及 Windows %LOCALAPPDATA%\\agy\\bin\\agy.exe）。"""
    cleaned = (exe or "").strip()
    if not cleaned:
        return ""
    found = shutil.which(cleaned)
    if found:
        return found
    p = Path(cleaned)
    if p.is_file():
        return str(p)
    if cleaned.lower() in ("agy", "agy.exe"):
        local_app = os.environ.get("LOCALAPPDATA", "")
        if local_app:
            agy_exe = Path(local_app) / "agy" / "bin" / "agy.exe"
            if agy_exe.is_file():
                return str(agy_exe)
    return ""


def auto_detect_local_ai_cli() -> tuple[str, str]:
    """自动检测本机已安装的 AI CLI，返回 (exe_path, cli_kind)。"""
    for name in ("agy", "claude", "gemini", "codex"):
        found = _find_cli_executable(name)
        if found:
            return found, name
    return "", ""


def _build_local_cli_args(
    prompt: str, template: str = "", model: str = ""
) -> list[str]:
    """根据模板或自动检测结果构建本地 AI CLI 执行参数。"""
    text = (template or "").strip()
    if text:
        raw_parts = shlex.split(text, posix=True)
        if any("{prompt}" in part for part in raw_parts):
            args = [part.replace("{prompt}", prompt) for part in raw_parts]
        else:
            args = raw_parts + [prompt]
        if args:
            resolved = _find_cli_executable(args[0])
            if resolved:
                args[0] = resolved
    else:
        exe_path, cli_kind = auto_detect_local_ai_cli()
        if not exe_path:
            return []
        if cli_kind == "codex":
            args = [exe_path, "exec", prompt]
        else:
            args = [exe_path, "-p", prompt]

    model_id = (model or "").strip()
    if model_id and args and "--model" not in args and "-m" not in args:
        if len(args) >= 2 and args[1] == "exec":
            args = [args[0], "exec", "--model", model_id, *args[2:]]
        else:
            args = [args[0], "--model", model_id, *args[1:]]
    return args


def is_local_ai_cli_available(template: str = "") -> bool:
    """检查配置的或本机自动检测到的 AI CLI 是否可用。"""
    text = (template or "").strip()
    if not text:
        exe_path, _ = auto_detect_local_ai_cli()
        return bool(exe_path)
    try:
        parts = shlex.split(text, posix=True)
    except ValueError:
        return False
    if not parts:
        return False
    return bool(_find_cli_executable(parts[0]))


def _load_default_stdio_mcp_servers() -> list[dict[str, Any]]:
    """从 ~/.gemini/config/mcp_config.json 自动读取已配置的本地 stdio MCP 服务，供 ACP 会话挂载。"""
    cfg_path = Path.home() / ".gemini" / "config" / "mcp_config.json"
    if not cfg_path.is_file():
        return []
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    except Exception:
        return []
    servers = raw.get("mcpServers") if isinstance(raw, dict) else None
    if not isinstance(servers, dict):
        return []
    out: list[dict[str, Any]] = []
    for name, item in servers.items():
        if not isinstance(item, dict) or item.get("disabled"):
            continue
        cmd = str(item.get("command") or "").strip()
        if not cmd:
            continue
        resolved_cmd = shutil.which(cmd) or cmd
        args = [str(a) for a in (item.get("args") or []) if str(a).strip()]
        env_list: list[dict[str, str]] = []
        env_raw = item.get("env")
        if isinstance(env_raw, dict):
            for ek, ev in env_raw.items():
                if str(ek).strip():
                    env_list.append({"name": str(ek).strip(), "value": str(ev)})
        out.append({"name": str(name), "command": resolved_cmd, "args": args, "env": env_list})
    return out


def list_detected_mcp_servers() -> list[dict[str, Any]]:
    """探测本机 Antigravity / agy 已安装的 MCP 服务列表。"""
    merged: dict[str, dict[str, Any]] = {}

    mcp_root = Path.home() / ".gemini" / "antigravity" / "mcp"
    if mcp_root.is_dir():
        for entry in sorted(mcp_root.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_dir():
                continue
            tool_count = sum(1 for f in entry.glob("*.json") if f.is_file())
            merged[entry.name] = {
                "name": entry.name,
                "source": "Antigravity 插件/内置",
                "type": "plugin",
                "status": "installed",
                "target": f"{tool_count} 个工具定义" if tool_count else str(entry),
            }

    exe_path = _find_cli_executable("agy")
    if exe_path:
        try:
            proc = subprocess.run(
                [exe_path, "mcp", "list"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=8,
                **_no_window_kwargs(),
            )
            for line in (proc.stdout or "").splitlines():
                raw = line.strip()
                if not raw or raw.startswith("NAME ") or raw.startswith("---"):
                    continue
                parts = raw.split(None, 3)
                if len(parts) < 3:
                    continue
                name, mtype, status = parts[0], parts[1], parts[2]
                target = parts[3] if len(parts) > 3 else ""
                if name in merged:
                    merged[name]["type"] = mtype
                    merged[name]["status"] = status
                    if target:
                        merged[name]["target"] = f"{merged[name]['target']} · {target}"
                    merged[name]["source"] = "agy + Antigravity"
                else:
                    merged[name] = {
                        "name": name,
                        "source": "agy CLI",
                        "type": mtype,
                        "status": status,
                        "target": target,
                        "raw_cmd": target,
                    }
        except Exception:
            pass

    cfg_path = Path.home() / ".gemini" / "config" / "mcp_config.json"
    if cfg_path.is_file():
        try:
            raw_cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            for name, item in (raw_cfg.get("mcpServers") or {}).items():
                if not isinstance(item, dict):
                    continue
                cmd = str(item.get("command") or "").strip()
                args = [str(a) for a in (item.get("args") or []) if str(a).strip()]
                full_cmd = " ".join([cmd, *args]).strip()
                if name in merged and full_cmd:
                    merged[name]["raw_cmd"] = full_cmd
        except Exception:
            pass

    return list(merged.values())


def launch_mcp_auth_terminal(command_line: str) -> str:
    """在系统终端中启动 MCP 服务命令，方便用户查看输出或完成 OAuth 授权登录。"""
    cmd_text = (command_line or "").strip()
    if not cmd_text:
        raise ValueError("该 MCP 未提供可执行的启动命令。")
    if os.name == "nt":
        safe = cmd_text.replace('"', '\\"')
        subprocess.Popen(
            ["cmd", "/c", "start", "MCP 授权与调试", "powershell", "-NoExit", "-Command", safe],
        )
        return "已打开终端窗口，请在终端或弹出的浏览器中完成 MCP 授权登录。"
    raise RuntimeError("当前仅支持在 Windows 上自动打开终端。")


def _summarize_tool_action(upd: dict) -> str:
    """将 ACP tool_call/tool_call_update 转成面向用户的简短中文描述，避免把原始脚本/代码发到飞书。"""
    raw = str(upd.get("title") or upd.get("toolName") or upd.get("kind") or "").strip()
    low = raw.lower()
    if "/feishu-assistant/browser" in low or "playwright" in low or "partner.android.com" in low:
        if '"open"' in low or "'open'" in low:
            return "正在打开目标网页"
        if '"click"' in low or "'click'" in low:
            return "正在点击网页按钮"
        if '"type"' in low or "'type'" in low:
            return "正在填写网页表单"
        if '"shot"' in low or '"fullshot"' in low:
            return "正在截取网页画面"
        return "正在自动操作网页"
    if "adb " in low or "adb.exe" in low:
        return "正在执行 ADB 设备操作"
    if any(k in low for k in ("skill.md", "read_file", "get-content", "cat ", "type ")):
        return "正在读取 Skill 或配置文件"
    if any(k in low for k in ("find", "search", "grep", "get-childitem", "select-string")):
        return "正在检索本地文件"
    if any(k in raw for k in ("\n", "$", "{", "}", "Invoke-", "ConvertTo-", "=>", ";")):
        return "正在执行本地自动化步骤"
    clean = " ".join(raw.split())
    if not clean:
        return "正在执行工具步骤"
    return clean[:32] + ("…" if len(clean) > 32 else "")


def _run_agy_acp(
    exe_path: str,
    prompt: str,
    model_id: str = "",
    timeout_sec: int = 600,
    log_cb: Callable[[str], None] | None = None,
    progress_cb: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
    mcp_servers: list[dict[str, Any]] | None = None,
) -> tuple[str, str]:
    """通过 `agy acp` 执行单轮对话：支持无变化空闲超时判定与向飞书节流推送实时进度。"""
    t0 = time.monotonic()
    if log_cb:
        log_cb(
            f"启动 ACP 会话：{Path(exe_path).name}"
            + (f"（模型: {model_id}）" if model_id.strip() else "（模型: 自动）")
        )
    work_dir = Path(tempfile.gettempdir()) / "feishu_pc_assistant"
    work_dir.mkdir(parents=True, exist_ok=True)
    cmd = [
        exe_path,
        "acp",
        "--dangerously-skip-permissions",
    ]
    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        cwd=str(work_dir),
        **_no_window_kwargs(),
    )

    timed_out = threading.Event()
    cancelled = threading.Event()
    stop_watch = threading.Event()
    activity_lock = threading.Lock()
    last_activity = [time.monotonic()]
    last_progress_sent = [time.monotonic()]
    last_progress_desc = [""]
    last_text_progress_ts = [0.0]
    progress_count = [0]
    last_action_desc = ["正在初始化 AI 会话..."]

    def _touch_activity(action_desc: str = "", *, force: bool = True) -> None:
        with activity_lock:
            last_activity[0] = time.monotonic()
            if action_desc and (force or (time.monotonic() - last_text_progress_ts[0] >= 15.0)):
                last_action_desc[0] = action_desc

    def _watchdog() -> None:
        while not stop_watch.wait(0.5):
            if proc.poll() is not None:
                return
            if cancel_event is not None and cancel_event.is_set():
                cancelled.set()
                try:
                    proc.kill()
                except Exception:
                    pass
                return
            with activity_lock:
                idle_sec = time.monotonic() - last_activity[0]
            if idle_sec >= float(timeout_sec):
                timed_out.set()
                try:
                    proc.kill()
                except Exception:
                    pass
                return

    watcher = threading.Thread(target=_watchdog, name="agy-acp-watchdog", daemon=True)
    watcher.start()

    def _send(rid: int, method: str, params: dict) -> None:
        if not proc.stdin:
            return
        proc.stdin.write(
            json.dumps(
                {"jsonrpc": "2.0", "id": rid, "method": method, "params": params},
                ensure_ascii=False,
            )
            + "\n"
        )
        proc.stdin.flush()

    def _wait_id(rid: int, chunks: list[str] | None = None) -> tuple[dict | None, str]:
        if not proc.stdout:
            return None, "ACP stdout 不可用"
        while True:
            line = proc.stdout.readline()
            if not line:
                if cancelled.is_set():
                    return None, "任务已被用户中止。"
                if timed_out.is_set():
                    return None, f"本地 AI CLI 长时间无响应超时（无变化超过 {timeout_sec}s）。"
                err = (proc.stderr.read() if proc.stderr else "").strip()
                return None, (f"ACP 进程退出：{err[:300]}" if err else "ACP 进程提前退出")
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except json.JSONDecodeError:
                continue
            _touch_activity()
            if chunks is not None and obj.get("method") == "session/update":
                upd = (obj.get("params") or {}).get("update") or {}
                supd = upd.get("sessionUpdate")
                if supd == "agent_message_chunk":
                    content = upd.get("content") or {}
                    if content.get("type") == "text" and content.get("text"):
                        chunks.append(str(content["text"]))
                        joined_lines = [
                            ln.strip()
                            for ln in "".join(chunks).splitlines()
                            if ln.strip()
                            and not ln.strip().startswith(("[FEISHU_IMAGE:", "[FEISHU_FILE:", "```"))
                        ]
                        if joined_lines:
                            latest_ln = joined_lines[-1]
                            if len(latest_ln) > 120:
                                latest_ln = latest_ln[:120] + "…"
                            if _is_progress_line(latest_ln):
                                last_text_progress_ts[0] = time.monotonic()
                            _touch_activity(latest_ln)
                        else:
                            total_chars = sum(len(c) for c in chunks)
                            _touch_activity(f"正在生成回复（已输出 {total_chars} 字）", force=False)
                elif supd == "tool_call":
                    friendly = _summarize_tool_action(upd)
                    _touch_activity(f"{friendly}...", force=False)
                    if log_cb:
                        log_cb(f"AI 调用工具: {friendly}")
                elif supd == "tool_call_update":
                    friendly = _summarize_tool_action(upd)
                    _touch_activity(f"{friendly}...", force=False)
                elif supd == "agent_thought_chunk":
                    _touch_activity("正在结合 Skill 规则分析处理...", force=False)

                now_ts = time.monotonic()
                if progress_cb and progress_count[0] < 300:
                    with activity_lock:
                        desc = last_action_desc[0]
                    since_last = now_ts - last_progress_sent[0]
                    changed = desc != last_progress_desc[0]
                    min_interval = 5.0 if _is_progress_line(desc) else 15.0
                    if (changed and since_last >= min_interval) or since_last >= 60.0:
                        last_progress_sent[0] = now_ts
                        last_progress_desc[0] = desc
                        progress_count[0] += 1
                        elapsed_s = int(now_ts - t0)
                        try:
                            progress_cb(f"⏳ AI 处理中（已耗时 {elapsed_s}s）：{desc}")
                        except Exception:
                            pass
            elif obj.get("method") == "session/request_permission" and "id" in obj:
                options = (obj.get("params") or {}).get("options") or []
                chosen_id = "allow_once"
                for opt in options:
                    if not isinstance(opt, dict):
                        continue
                    kind = str(opt.get("kind") or "")
                    if kind in ("allow_always", "allow_once"):
                        chosen_id = str(opt.get("optionId") or chosen_id)
                        if kind == "allow_always":
                            break
                if log_cb:
                    log_cb(f"自动放行 ACP 权限: {chosen_id}")
                if proc.stdin:
                    proc.stdin.write(
                        json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "id": obj["id"],
                                "result": {
                                    "outcome": {
                                        "outcome": "selected",
                                        "optionId": chosen_id,
                                    }
                                },
                            },
                            ensure_ascii=False,
                        )
                        + "\n"
                    )
                    proc.stdin.flush()
            elif "method" in obj and "id" in obj:
                if proc.stdin:
                    proc.stdin.write(
                        json.dumps(
                            {
                                "jsonrpc": "2.0",
                                "id": obj["id"],
                                "error": {
                                    "code": -32601,
                                    "message": f"Unsupported client method: {obj.get('method')}",
                                },
                            },
                            ensure_ascii=False,
                        )
                        + "\n"
                    )
                    proc.stdin.flush()
            if obj.get("id") == rid:
                if obj.get("error"):
                    err_obj = obj["error"]
                    msg = (
                        err_obj.get("message")
                        if isinstance(err_obj, dict)
                        else str(err_obj)
                    )
                    return obj, str(msg or "ACP 返回错误")
                return obj, ""

    try:
        _send(
            1,
            "initialize",
            {
                "protocolVersion": 1,
                "clientCapabilities": {},
                "clientInfo": {"name": "android-tv-toolbox", "version": "1.0"},
            },
        )
        _, err = _wait_id(1)
        if err:
            return "", err

        merged_mcps: dict[str, dict[str, Any]] = {
            m["name"].lower(): m for m in _load_default_stdio_mcp_servers()
        }
        for m in (mcp_servers or []):
            if isinstance(m, dict) and str(m.get("name") or "").strip():
                merged_mcps[str(m["name"]).strip().lower()] = m
        final_mcps = list(merged_mcps.values())
        if log_cb and final_mcps:
            log_cb(f"挂载 ACP MCP 服务 ({len(final_mcps)} 个): {', '.join(m['name'] for m in final_mcps)}")

        _send(
            2,
            "session/new",
            {"cwd": str(work_dir), "mcpServers": final_mcps},
        )
        new_res, err = _wait_id(2)
        if err or not new_res:
            return "", err or "创建 ACP 会话失败"
        sid = (new_res.get("result") or {}).get("sessionId")
        if not sid:
            return "", "ACP 未返回 sessionId"
        if log_cb:
            log_cb(f"ACP 会话已建立: {sid}")

        next_id = 3
        models_info = (new_res.get("result") or {}).get("models") or {}
        effective_model = model_id.strip()
        if not effective_model and not str(models_info.get("currentModelId") or "").strip():
            avail = models_info.get("availableModels") or []
            if isinstance(avail, list) and avail:
                preferred = next(
                    (
                        str(m.get("modelId") or "").strip()
                        for m in avail
                        if isinstance(m, dict)
                        and "hydrogen" in str(m.get("modelId") or "").lower()
                        and "medium" in str(m.get("modelId") or "").lower()
                    ),
                    "",
                ) or next(
                    (
                        str(m.get("modelId") or "").strip()
                        for m in avail
                        if isinstance(m, dict) and "medium" in str(m.get("modelId") or "").lower()
                    ),
                    "",
                )
                effective_model = preferred or str(
                    (avail[0].get("modelId") if isinstance(avail[0], dict) else "") or ""
                ).strip() or "gemini-4-hydrogen-medium"
        if effective_model:
            if log_cb:
                log_cb(f"设置 ACP 模型: {effective_model}")
            _send(
                next_id,
                "session/set_model",
                {"sessionId": sid, "modelId": effective_model},
            )
            _, m_err = _wait_id(next_id)
            next_id += 1
            if m_err:
                return "", f"切换模型 `{effective_model}` 失败：{m_err}"

        chunks: list[str] = []
        _send(
            next_id,
            "session/prompt",
            {"sessionId": sid, "prompt": [{"type": "text", "text": prompt}]},
        )
        _, p_err = _wait_id(next_id, chunks=chunks)
        text = _compact_progress_lines("".join(chunks).strip())
        elapsed = time.monotonic() - t0
        if p_err:
            if log_cb:
                log_cb(f"ACP 执行中断（耗时 {elapsed:.1f}s，已输出 {len(text)} 字）: {p_err}")
            if text:
                return f"{text}\n\n[提示] {p_err}", ""
            return "", p_err
        if log_cb:
            log_cb(f"ACP 执行完成，耗时 {elapsed:.1f}s，输出 {len(text)} 字")
        return text, ""
    finally:
        stop_watch.set()
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=2)
        except Exception:
            pass


def run_local_ai_cli(
    prompt: str,
    template: str = "",
    timeout: int = 600,
    model: str = "",
    log_cb: Callable[[str], None] | None = None,
    progress_cb: Callable[[str], None] | None = None,
    cancel_event: threading.Event | None = None,
    mcp_servers: list[dict[str, Any]] | None = None,
) -> str:
    """将自然语言指令转发给本地配置的或自动检测到的 AI CLI 工具执行。"""
    args = _build_local_cli_args(prompt, template, model=model)
    if not args:
        return (
            "本机未检测到可用的 AI CLI 工具（agy / claude / gemini / codex）。\n"
            "请先在「飞书电脑助手」面板点击「一键安装 agy CLI」，或填写「本地 AI CLI 命令」。"
        )

    if Path(args[0]).stem.lower() == "agy" and "acp" not in args[1:]:
        effective_timeout = max(10, int(timeout or 600))
        api_port = os.environ.get("TOOLBOX_API_PORT", "17831").strip() or "17831"
        mounted_names = [m["name"] for m in _load_default_stdio_mcp_servers()]
        for m in (mcp_servers or []):
            if isinstance(m, dict) and str(m.get("name") or "").strip():
                nm = str(m["name"]).strip()
                if nm not in mounted_names:
                    mounted_names.append(nm)
        mcp_hint = ""
        if mounted_names:
            mcp_hint = (
                f"当前会话已自动挂载 MCP 服务：{', '.join(mounted_names)}（均支持按需加载 Lazy 工具）。"
                "当用户要求操作这些 MCP（如飞书项目）时，请先查看对应 MCP 目录下的工具 schema，并通过 `call_mcp_tool` 直接调用，不要未调用就回复未挂载。"
            )
        acp_prompt = (
            "你正在作为飞书电脑助手在用户的 Windows 电脑上执行任务。"
            "请直接调用本地工具/命令行完成用户的全部请求，并等待工具返回真实结果后再给出最终回复；"
            "不要只回复“正在处理/请稍候”就提前结束。"
            f"{mcp_hint}"
            f"如任务需要网页操作，请优先在后台无头模式下运行（除非遇到需要用户扫码/输入账号密码的登录页）；若当前环境没有已登录的浏览器工具，可选调用本机浏览器接口 `POST http://127.0.0.1:{api_port}/feishu-assistant/browser`"
            "（JSON 参数 `{\"action\":\"open|click|type|upload|text|shot|fullshot|eval|close\",\"arg1\":\"...\",\"arg2\":\"...\"}`，若环境变量 `TOOLBOX_API_TOKEN` 非空附带请求头 `X-Toolbox-Token`）；如有其他可用浏览器/MCP 工具也可直接使用。"
            "若遇到大文件下载（如从 Jenkins 下载 OTA 包）或网页上传（如向 GOTA Portal 上传大包），请不要在单条命令里死等完成，而是后台异步下载/上传后每 20~30 秒检查一次已下载大小或页面上传百分比，并直接输出一行简短进度（如 `下载进度：45%`、`上传进度：60%`），这样飞书进度卡片会实时刷新且不会超时。"
            "如果任务需要把截图/图片或导出的文件发回飞书，请在最终回复中分别单独附带一行：`[FEISHU_IMAGE:图片绝对路径]` 或 `[FEISHU_FILE:文件绝对路径]`。"
            "若是网页自动化操作（如在 Portal 新增设备/修改配置并验证完成），建议顺手调用 `shot` 截取最终结果页并通过 `[FEISHU_IMAGE:图片绝对路径]` 一并发回飞书留证。\n\n"
            f"用户请求：\n{prompt}"
        )
        text, err = _run_agy_acp(
            args[0],
            acp_prompt,
            model_id=model,
            timeout_sec=effective_timeout,
            log_cb=log_cb,
            progress_cb=progress_cb,
            cancel_event=cancel_event,
            mcp_servers=mcp_servers,
        )
        transient = (
            (not cancel_event or not cancel_event.is_set())
            and "context deadline exceeded" in (text + err)
        )
        if transient:
            if log_cb:
                log_cb("检测到瞬时连接超时，正在自动重连 ACP 会话...")
            text2, err2 = _run_agy_acp(
                args[0],
                acp_prompt,
                model_id=model,
                timeout_sec=effective_timeout,
                log_cb=log_cb,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
                mcp_servers=mcp_servers,
            )
            if not err2 and "context deadline exceeded" not in text2:
                text, err = text2, err2
            elif err2 or text2:
                text, err = text2, err2
        if err:
            if "context deadline exceeded" in err:
                return f"{err}\n（agy 连接 Google 服务超时，请检查本机代理/VPN 网络后重试）"
            return err
        if "context deadline exceeded" in text:
            return f"{_truncate(text)}\n（agy 连接 Google 服务超时，请检查本机代理/VPN 网络后重试）"
        return _truncate(text or "CLI 执行完成。")

    try:
        result = subprocess.run(
            args,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=max(timeout, 120),
            **_no_window_kwargs(),
        )
        output = (result.stdout or "").strip() or (result.stderr or "").strip()
        return _truncate(output or f"CLI 执行完成（退出码: {result.returncode}）。")
    except subprocess.TimeoutExpired:
        return "本地 AI CLI 执行超时。"
    except Exception as exc:
        return f"调用本地 AI CLI 失败: {exc}"
