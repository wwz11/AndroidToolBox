#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""飞书助手服务生命周期管理、配置持久化与消息调度。"""

from __future__ import annotations

import asyncio
from collections import OrderedDict, deque
from datetime import datetime
import json
from pathlib import Path
import re
import shlex
import tempfile
import threading
import time
from typing import Any, Callable

from tools import settings_store
from tools.feishu_assistant.ai_agent import chat_with_llm
from tools.feishu_assistant.browser_controller import browser_controller
from tools.feishu_assistant.executor import (
    find_files,
    is_dangerous_command,
    is_local_ai_cli_available,
    open_app,
    read_file_content,
    run_local_ai_cli,
    run_powershell,
    system_control,
    take_screenshot,
)

SETTINGS_KEY = "feishu_assistant"

DEFAULT_CONFIG: dict[str, Any] = {
    "app_id": "",
    "app_secret": "",
    "allowed_open_ids": "",
    "default_search_dir": "",
    "cmd_timeout": 600,
    "local_ai_cli_cmd": 'agy -p "{prompt}"',
    "local_ai_model": "gemini-4-hydrogen-medium",
    "browser_cdp_url": "",
    "browser_headless": True,
    "browser_channel": "",
    "llm_base_url": "https://api.deepseek.com/v1",
    "llm_api_key": "",
    "llm_model": "deepseek-chat",
    "custom_skills": [],
    "custom_mcp_servers": [],
    "auto_start": False,
}


def _normalize_custom_mcp_servers(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    result: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        command = str(item.get("command") or "").strip()
        if not name or not command:
            continue
        key = name.lower()
        if key in seen:
            continue
        seen.add(key)
        args_raw = item.get("args")
        if isinstance(args_raw, list):
            args = [str(a) for a in args_raw if str(a).strip()]
        else:
            args = shlex.split(str(args_raw or ""), posix=False)
        env_raw = item.get("env")
        env_list: list[dict[str, str]] = []
        if isinstance(env_raw, dict):
            for ek, ev in env_raw.items():
                if str(ek).strip():
                    env_list.append({"name": str(ek).strip(), "value": str(ev)})
        elif isinstance(env_raw, list):
            for pair in env_raw:
                if isinstance(pair, dict) and str(pair.get("name") or "").strip():
                    env_list.append(
                        {"name": str(pair["name"]).strip(), "value": str(pair.get("value") or "")}
                    )
        result.append(
            {
                "name": name,
                "command": command,
                "args": args,
                "env": env_list,
                "enabled": bool(item.get("enabled", True)),
            }
        )
    return result


def _normalize_custom_skills(raw: Any) -> list[dict[str, str]]:
    if not isinstance(raw, list):
        return []
    result: list[dict[str, str]] = []
    seen_triggers: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        trigger = str(item.get("trigger") or "").strip()
        description = str(item.get("description") or "").strip()
        prompt = str(item.get("prompt") or "").strip()
        source_path = str(item.get("source_path") or "").strip()
        if trigger and not trigger.startswith("/"):
            trigger = "/" + trigger
        if not trigger or (not prompt and not source_path):
            continue
        key = trigger.lower()
        if key in seen_triggers:
            continue
        seen_triggers.add(key)
        result.append(
            {
                "name": name or trigger.lstrip("/"),
                "trigger": trigger,
                "description": description,
                "prompt": prompt,
                "source_path": source_path,
            }
        )
    return result


def _match_custom_skill(prompt: str, custom_skills: list[dict[str, str]]) -> dict[str, str] | None:
    """根据所有自定义 Skill 的名称、触发词与说明动态匹配最相关的 Skill，无需硬编码特定 Skill。"""
    p_low = (prompt or "").strip().lower()
    if not p_low or not custom_skills:
        return None
    stopwords = {
        "the", "and", "for", "with", "use", "when", "user", "wants", "this", "that",
        "from", "into", "via", "skill", "tool", "tools", "使用", "用于", "功能", "支持", "相关", "操作",
    }
    best_skill: dict[str, str] | None = None
    best_score = 0
    for sk in custom_skills:
        name = str(sk.get("name") or "").strip()
        trig = str(sk.get("trigger") or "").strip()
        desc = str(sk.get("description") or "").strip()
        score = 0

        trig_bare = trig.lstrip("/").lower()
        if trig_bare and len(trig_bare) >= 2 and trig_bare in p_low:
            score += 10
        name_low = name.lower()
        if name_low and len(name_low) >= 2 and name_low in p_low:
            score += 10

        for part in re.findall(r"[a-z0-9_-]{3,}|[\u4e00-\u9fff]{2,}", f"{name} {trig_bare} {desc}".lower()):
            if part in stopwords:
                continue
            if part in p_low:
                score += 3 if (part in name_low or part in trig_bare) else 2
            elif len(part) >= 4 and any(sub in p_low for sub in re.split(r"[-_]", part) if len(sub) >= 3 and sub not in stopwords):
                score += 2

        if score > best_score:
            best_score = score
            best_skill = {
                "name": name or trig or "custom-skill",
                "trigger": trig,
                "prompt": str(sk.get("prompt") or ""),
                "source_path": str(sk.get("source_path") or ""),
            }
    return best_skill if best_score >= 4 else None


def _resolve_skill_prompt(skill: dict[str, str] | None) -> str:
    """若 Skill 关联了本地 SKILL.md 路径，则每次执行时实时读取最新磁盘内容，改文件即生效。"""
    if not skill:
        return ""
    src = str(skill.get("source_path") or "").strip().strip('"')
    if src:
        try:
            p = Path(src)
            if p.is_file():
                raw = p.read_text(encoding="utf-8").strip()
                m = re.match(r"^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$", raw)
                return (m.group(1).strip() if m else raw) or str(skill.get("prompt") or "")
        except Exception:
            pass
    return str(skill.get("prompt") or "")


def _format_help_text(custom_skills: list[dict[str, str]] | None = None) -> str:
    skills = custom_skills or []
    lines = [
        "【飞书电脑助手】",
        "直接发送自然语言即可对话；快捷操作可使用：截图、查找文件 <关键词>、/new（新对话）。",
    ]
    if skills:
        lines.append("\n【自定义 Skill 命令】")
        for sk in skills:
            desc = sk.get("description") or sk.get("name") or ""
            lines.append(f"• {sk['trigger']}：{desc}")
    return "\n".join(lines)


def _btn(label: str, cmd: str, btn_type: str = "default") -> dict[str, Any]:
    return {
        "tag": "button",
        "text": {"tag": "plain_text", "content": label},
        "type": btn_type,
        "value": {"cmd": cmd},
    }


def _build_help_card(custom_skills: list[dict[str, str]] | None = None) -> dict[str, Any]:
    skills = custom_skills or []
    builtin_actions = [
        _btn("电脑截图", "/screenshot", "primary"),
        _btn("查找文件", "/find", "default"),
        _btn("新对话", "/new", "default"),
        _btn("网页截图", "/browser shot", "default"),
        _btn("锁屏", "/sys lock", "danger"),
    ]
    elements: list[dict[str, Any]] = [
        {"tag": "action", "actions": builtin_actions},
    ]
    if skills:
        md_lines = ["**自定义 Skill 命令**"]
        for sk in skills:
            desc = sk.get("description") or sk.get("name") or ""
            md_lines.append(f"• `{sk['trigger']}`：{desc}")
        elements.append({"tag": "hr"})
        for i in range(0, len(skills), 3):
            row_actions = [
                _btn(sk["name"][:16], sk["trigger"], "default")
                for sk in skills[i : i + 3]
            ]
            elements.append({"tag": "action", "actions": row_actions})
        elements.append(
            {
                "tag": "div",
                "text": {"tag": "lark_md", "content": "\n".join(md_lines)},
            }
        )
    return {
        "config": {"wide_screen_mode": True},
        "header": {
            "template": "indigo",
            "title": {"tag": "plain_text", "content": "飞书电脑助手 · 快捷控制台"},
        },
        "elements": elements,
    }


class FeishuAssistantManager:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._running = False
        self._stopping = False
        self._last_error = ""
        self._started_at: float | None = None
        self._thread: threading.Thread | None = None
        self._ws_client: Any = None
        self._ws_loop: asyncio.AbstractEventLoop | None = None
        self._logs: deque[str] = deque(maxlen=500)
        self._processed_messages: OrderedDict[str, float] = OrderedDict()
        self._pending_confirmations: dict[str, tuple[float, str, Callable[[], str]]] = {}
        self._task_lock = threading.Lock()
        self._active_tasks: dict[str, threading.Event] = {}
        self._active_skills: dict[str, dict[str, str]] = {}
        self._history_file = (
            Path(tempfile.gettempdir()) / "feishu_pc_assistant" / "chat_histories.json"
        )
        self._chat_histories: dict[str, deque[tuple[str, str]]] = self._load_histories()

    def _load_histories(self) -> dict[str, deque[tuple[str, str]]]:
        try:
            if not self._history_file.is_file():
                return {}
            raw = json.loads(self._history_file.read_text(encoding="utf-8"))
            if not isinstance(raw, dict):
                return {}
            out: dict[str, deque[tuple[str, str]]] = {}
            for oid, items in raw.items():
                if not isinstance(items, list):
                    continue
                buf: deque[tuple[str, str]] = deque(maxlen=8)
                for pair in items:
                    if isinstance(pair, (list, tuple)) and len(pair) == 2:
                        buf.append((str(pair[0]), str(pair[1])))
                if buf:
                    out[str(oid)] = buf
            return out
        except Exception:
            return {}

    def _save_histories(self) -> None:
        try:
            self._history_file.parent.mkdir(parents=True, exist_ok=True)
            data = {oid: list(buf) for oid, buf in self._chat_histories.items() if buf}
            self._history_file.write_text(
                json.dumps(data, ensure_ascii=False), encoding="utf-8"
            )
        except Exception:
            pass

    def _log(self, msg: str) -> None:
        ts = datetime.now().strftime("%H:%M:%S")
        self._logs.append(f"[{ts}] {msg}")

    def get_logs(self, limit: int = 200) -> list[str]:
        items = list(self._logs)
        return items[-limit:] if limit > 0 else items

    def clear_logs(self) -> None:
        self._logs.clear()

    def get_config(self) -> dict[str, Any]:
        stored = settings_store.get(SETTINGS_KEY, {})
        cfg = dict(DEFAULT_CONFIG)
        if isinstance(stored, dict):
            for k in DEFAULT_CONFIG:
                if k in stored:
                    if k == "custom_skills":
                        cfg[k] = _normalize_custom_skills(stored[k])
                    elif k == "custom_mcp_servers":
                        cfg[k] = _normalize_custom_mcp_servers(stored[k])
                    else:
                        cfg[k] = stored[k]
        return cfg

    def update_config(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            cfg = self.get_config()
            for k in DEFAULT_CONFIG:
                if k in patch:
                    if k == "cmd_timeout":
                        cfg[k] = max(10, min(7200, int(patch[k] or 600)))
                    elif k in ("browser_headless", "auto_start"):
                        cfg[k] = bool(patch[k])
                    elif k == "custom_skills":
                        cfg[k] = _normalize_custom_skills(patch[k])
                    elif k == "custom_mcp_servers":
                        cfg[k] = _normalize_custom_mcp_servers(patch[k])
                    else:
                        cfg[k] = str(patch[k] or "").strip()
            settings_store.put(SETTINGS_KEY, cfg)
            browser_controller.configure(
                cdp_url=cfg["browser_cdp_url"],
                headless=True,
                channel=cfg["browser_channel"],
            )
            self._log("配置已保存。")
            return cfg

    def get_status(self) -> dict[str, Any]:
        cfg = self.get_config()
        masked_secret = (
            (cfg["app_secret"][:4] + "****" + cfg["app_secret"][-4:])
            if len(cfg["app_secret"]) > 8
            else ("已配置" if cfg["app_secret"] else "")
        )
        return {
            "running": self._running,
            "last_error": self._last_error,
            "started_at": self._started_at,
            "has_credentials": bool(cfg["app_id"] and cfg["app_secret"]),
            "app_secret_masked": masked_secret,
            "config": cfg,
            "logs": self.get_logs(200),
        }

    def _is_duplicate(self, message_id: str) -> bool:
        with self._lock:
            if message_id in self._processed_messages:
                return True
            self._processed_messages[message_id] = time.time()
            while len(self._processed_messages) > 500:
                self._processed_messages.popitem(last=False)
            return False

    def _schedule_confirmation(
        self, open_id: str, description: str, action: Callable[[], str]
    ) -> str:
        with self._lock:
            self._pending_confirmations[open_id] = (time.time() + 60, description, action)
        return (
            f"⚠️ 检测到高危操作：{description}\n"
            "请在 60 秒内回复「确认」以继续执行，或回复「取消」放弃。"
        )

    def _handle_confirmation(self, open_id: str, text: str) -> str | None:
        normalized = text.strip().lower()
        if normalized not in ("确认", "confirm", "y", "yes", "取消", "cancel", "n", "no"):
            return None
        with self._lock:
            pending = self._pending_confirmations.get(open_id)
            if not pending:
                return None
            expires_at, description, action = pending
            self._pending_confirmations.pop(open_id, None)
        if time.time() > expires_at:
            return "确认已超时（超过 60 秒），操作已自动取消。"
        if normalized in ("取消", "cancel", "n", "no"):
            return f"已取消操作：{description}"
        return action()

    def _reply_text(self, client: Any, message_id: str, text: str) -> None:
        from lark_oapi.api.im.v1 import ReplyMessageRequest, ReplyMessageRequestBody

        content = json.dumps({"text": text}, ensure_ascii=False)
        req = (
            ReplyMessageRequest.builder()
            .message_id(message_id)
            .request_body(
                ReplyMessageRequestBody.builder()
                .content(content)
                .msg_type("text")
                .build()
            )
            .build()
        )
        resp = client.im.v1.message.reply(req)
        if not resp.success():
            self._log(f"回复文本失败: code={resp.code}, msg={resp.msg}")

    def _build_status_card(self, title: str, body: str, template: str = "blue") -> str:
        return json.dumps(
            {
                "config": {"wide_screen_mode": True},
                "header": {
                    "template": template,
                    "title": {"tag": "plain_text", "content": title},
                },
                "elements": [
                    {
                        "tag": "div",
                        "text": {"tag": "lark_md", "content": body},
                    }
                ],
            },
            ensure_ascii=False,
        )

    def _reply_card(self, client: Any, message_id: str, card_json: str) -> str:
        from lark_oapi.api.im.v1 import ReplyMessageRequest, ReplyMessageRequestBody

        req = (
            ReplyMessageRequest.builder()
            .message_id(message_id)
            .request_body(
                ReplyMessageRequestBody.builder()
                .content(card_json)
                .msg_type("interactive")
                .build()
            )
            .build()
        )
        resp = client.im.v1.message.reply(req)
        if not resp.success() or not resp.data:
            self._log(f"发送交互卡片失败: code={resp.code}, msg={resp.msg}")
            return ""
        return str(getattr(resp.data, "message_id", "") or "")

    def _patch_card(self, client: Any, card_message_id: str, card_json: str) -> bool:
        if not card_message_id:
            return False
        from lark_oapi.api.im.v1 import PatchMessageRequest, PatchMessageRequestBody

        req = (
            PatchMessageRequest.builder()
            .message_id(card_message_id)
            .request_body(PatchMessageRequestBody.builder().content(card_json).build())
            .build()
        )
        resp = client.im.v1.message.patch(req)
        if not resp.success():
            self._log(f"原地更新卡片失败: code={resp.code}, msg={resp.msg}")
            return False
        return True

    def _reply_file(self, client: Any, message_id: str, file_path: Path) -> None:
        from lark_oapi.api.im.v1 import (
            CreateFileRequest,
            CreateFileRequestBody,
            ReplyMessageRequest,
            ReplyMessageRequestBody,
        )

        with open(file_path, "rb") as fp:
            upload_req = (
                CreateFileRequest.builder()
                .request_body(
                    CreateFileRequestBody.builder()
                    .file_type("stream")
                    .file_name(file_path.name)
                    .file(fp)
                    .build()
                )
                .build()
            )
            upload_resp = client.im.v1.file.create(upload_req)

        if not upload_resp.success() or not upload_resp.data:
            self._reply_text(client, message_id, f"上传文件失败 ({file_path.name}): {upload_resp.msg}")
            return

        file_key = upload_resp.data.file_key
        content = json.dumps({"file_key": file_key}, ensure_ascii=False)
        reply_req = (
            ReplyMessageRequest.builder()
            .message_id(message_id)
            .request_body(
                ReplyMessageRequestBody.builder()
                .content(content)
                .msg_type("file")
                .build()
            )
            .build()
        )
        reply_resp = client.im.v1.message.reply(reply_req)
        if not reply_resp.success():
            self._log(f"回复文件失败: code={reply_resp.code}, msg={reply_resp.msg}")

    def _reply_help_card(
        self,
        client: Any,
        message_id: str,
        custom_skills: list[dict[str, str]] | None = None,
    ) -> None:
        from lark_oapi.api.im.v1 import ReplyMessageRequest, ReplyMessageRequestBody

        content = json.dumps(_build_help_card(custom_skills), ensure_ascii=False)
        req = (
            ReplyMessageRequest.builder()
            .message_id(message_id)
            .request_body(
                ReplyMessageRequestBody.builder()
                .content(content)
                .msg_type("interactive")
                .build()
            )
            .build()
        )
        resp = client.im.v1.message.reply(req)
        if not resp.success():
            self._log(f"回复帮助卡片失败，降级为文本: code={resp.code}, msg={resp.msg}")
            self._reply_text(client, message_id, _format_help_text(custom_skills))

    def _reply_image(self, client: Any, message_id: str, image_path: Any) -> None:
        from lark_oapi.api.im.v1 import (
            CreateImageRequest,
            CreateImageRequestBody,
            ReplyMessageRequest,
            ReplyMessageRequestBody,
        )

        with open(image_path, "rb") as img_file:
            upload_req = (
                CreateImageRequest.builder()
                .request_body(
                    CreateImageRequestBody.builder()
                    .image_type("message")
                    .image(img_file)
                    .build()
                )
                .build()
            )
            upload_resp = client.im.v1.image.create(upload_req)

        if not upload_resp.success() or not upload_resp.data:
            self._reply_text(client, message_id, f"上传截图失败: {upload_resp.msg}")
            return

        image_key = upload_resp.data.image_key
        content = json.dumps({"image_key": image_key}, ensure_ascii=False)
        reply_req = (
            ReplyMessageRequest.builder()
            .message_id(message_id)
            .request_body(
                ReplyMessageRequestBody.builder()
                .content(content)
                .msg_type("image")
                .build()
            )
            .build()
        )
        reply_resp = client.im.v1.message.reply(reply_req)
        if not reply_resp.success():
            self._log(f"回复图片失败: code={reply_resp.code}, msg={reply_resp.msg}")

    def _dispatch(
        self, client: Any, message_id: str, open_id: str, raw_text: str, cfg: dict[str, Any]
    ) -> None:
        text = raw_text.strip()
        if not text:
            return

        confirm_res = self._handle_confirmation(open_id, text)
        if confirm_res is not None:
            self._reply_text(client, message_id, confirm_res)
            return

        lower = text.lower()
        if lower in ("/stop", "stop", "停止", "停止任务", "取消任务"):
            with self._task_lock:
                active_ev = self._active_tasks.get(open_id)
            if active_ev is not None:
                active_ev.set()
                self._log(f"用户 [{open_id}] 主动中止当前 AI 任务")
                self._reply_text(client, message_id, "🛑 已发送停止指令，正在中止当前 AI 任务...")
            else:
                self._reply_text(client, message_id, "当前没有正在执行的 AI 任务。")
            return

        if lower in ("/help", "help", "帮助", "/start"):
            self._reply_help_card(client, message_id, cfg.get("custom_skills"))
            return

        if lower == "/whoami":
            self._reply_text(client, message_id, f"你的飞书 open_id 是：\n{open_id}")
            return

        is_shot_intent = lower in ("/screenshot", "screenshot", "截图", "截屏") or (
            len(text) <= 12
            and any(k in text for k in ("截图", "截屏", "截电脑图", "截个图", "截一下图", "截一下屏"))
            and not any(
                k in text
                for k in (
                    "网页",
                    "浏览器",
                    "打开",
                    "文件",
                    "目录",
                    "代码",
                    "查找",
                    "这几个",
                    "刚才",
                    "上面",
                    "结果",
                )
            )
        )
        if is_shot_intent:
            try:
                img_path = take_screenshot()
                self._reply_image(client, message_id, img_path)
            except Exception as exc:
                self._reply_text(client, message_id, f"截图失败: {exc}")
            return

        if lower.startswith("/open ") or text.startswith("打开 "):
            arg = text.split(None, 1)[1] if len(text.split(None, 1)) > 1 else ""
            self._reply_text(client, message_id, open_app(arg))
            return

        if (
            lower == "/find"
            or lower.startswith("/find ")
            or text in ("查找文件", "找文件")
            or text.startswith(("查找文件 ", "找文件 "))
        ):
            if lower == "/find" or text in ("查找文件", "找文件"):
                self._reply_text(
                    client,
                    message_id,
                    "请发送要查找的文件关键词，例如：`查找文件 测试报告` 或 `/find 测试报告 [搜索目录]`",
                )
                return
            if lower.startswith("/find "):
                rest = text[6:].strip()
            elif text.startswith("查找文件 "):
                rest = text[5:].strip()
            else:
                rest = text[4:].strip()
            try:
                parts = shlex.split(rest, posix=False)
            except ValueError:
                parts = rest.split()
            if not parts:
                self._reply_text(client, message_id, "用法: /find <关键词> [搜索目录]")
                return
            keyword = parts[0].strip('"')
            directory = parts[1].strip('"') if len(parts) > 1 else cfg["default_search_dir"]
            self._reply_text(client, message_id, find_files(keyword, directory))
            return

        if lower.startswith("/read "):
            path_arg = text[6:].strip().strip('"')
            self._reply_text(client, message_id, read_file_content(path_arg))
            return

        if lower.startswith("/cmd "):
            cmd = text[5:].strip()
            if not cmd:
                self._reply_text(client, message_id, "用法: /cmd <PowerShell命令>")
                return
            timeout = int(cfg.get("cmd_timeout") or 30)
            if is_dangerous_command(cmd):
                msg = self._schedule_confirmation(
                    open_id, f"执行命令 `{cmd}`", lambda c=cmd, t=timeout: run_powershell(c, t)
                )
                self._reply_text(client, message_id, msg)
                return
            self._reply_text(client, message_id, run_powershell(cmd, timeout))
            return

        if lower.startswith("/sys "):
            action = text[5:].strip()
            if action.lower() in ("shutdown", "关机", "sleep", "休眠"):
                msg = self._schedule_confirmation(
                    open_id, f"系统控制 `{action}`", lambda a=action: system_control(a)
                )
                self._reply_text(client, message_id, msg)
                return
            self._reply_text(client, message_id, system_control(action))
            return

        if lower.startswith("/web "):
            url = text[5:].strip()
            try:
                self._reply_text(client, message_id, browser_controller.open_url(url))
            except Exception as exc:
                self._reply_text(client, message_id, f"浏览器打开失败: {exc}")
            return

        if lower == "/browser" or lower.startswith("/browser "):
            sub = text[8:].strip()
            if not sub:
                self._reply_text(
                    client,
                    message_id,
                    "用法: /browser <open|click|type|text|shot|fullshot|eval|close> [参数]",
                )
                return
            parts = sub.split(None, 1)
            action = parts[0].lower()
            arg = parts[1].strip() if len(parts) > 1 else ""
            try:
                if action == "open" and arg:
                    self._reply_text(client, message_id, browser_controller.open_url(arg))
                elif action == "click" and arg:
                    self._reply_text(client, message_id, browser_controller.click(arg))
                elif action == "type" and arg:
                    try:
                        t_parts = shlex.split(arg, posix=False)
                    except ValueError:
                        t_parts = arg.split(None, 1)
                    if len(t_parts) < 2:
                        self._reply_text(client, message_id, "用法: /browser type <选择器> <文本>")
                        return
                    sel = t_parts[0].strip('"')
                    val = " ".join(t_parts[1:]).strip('"') if len(t_parts) > 2 else t_parts[1].strip('"')
                    self._reply_text(client, message_id, browser_controller.type_text(sel, val))
                elif action == "text":
                    self._reply_text(client, message_id, browser_controller.get_text(arg or None))
                elif action in ("shot", "screenshot", "fullshot"):
                    img_path = browser_controller.screenshot(full_page=(action == "fullshot"))
                    self._reply_image(client, message_id, img_path)
                elif action == "eval" and arg:
                    self._reply_text(client, message_id, browser_controller.eval_js(arg))
                elif action == "close":
                    self._reply_text(client, message_id, browser_controller.close())
                else:
                    self._reply_text(client, message_id, "浏览器指令格式有误。示例: /browser open https://example.com")
            except Exception as exc:
                self._reply_text(client, message_id, f"浏览器操作失败: {exc}")
            return

        if lower in ("/new", "/reset", "新对话", "开启新对话", "开始新对话", "重置对话"):
            self._chat_histories.pop(open_id, None)
            self._active_skills.pop(open_id, None)
            self._save_histories()
            self._reply_text(client, message_id, "已开启新对话，当前任务上下文已清空。")
            return

        if lower.startswith("/ai "):
            prompt = text[4:].strip()
            self._handle_ai_chat(client, message_id, open_id, prompt, cfg)
            return

        for skill in cfg.get("custom_skills") or []:
            trig = str(skill.get("trigger") or "").strip()
            sname = str(skill.get("name") or "").strip()
            matched_prefix = ""
            for cand in (trig, sname):
                if not cand:
                    continue
                cand_lower = cand.lower()
                if lower == cand_lower or lower.startswith(cand_lower + " "):
                    matched_prefix = cand
                    break
            if matched_prefix:
                args_text = text[len(matched_prefix) :].strip()
                skill_prompt = _resolve_skill_prompt(skill)
                self._active_skills[open_id] = {
                    "name": sname or matched_prefix,
                    "trigger": trig,
                    "prompt": skill_prompt,
                    "source_path": str(skill.get("source_path") or ""),
                }
                self._log(f"激活自定义 Skill [{matched_prefix}] -> {sname}")
                if not args_text:
                    desc_line = str(skill.get("description") or "").strip()
                    self._reply_text(
                        client,
                        message_id,
                        (
                            f"✅ 已激活 Skill：**{sname or matched_prefix}**"
                            + (f"\n{desc_line}" if desc_line else "")
                            + "\n请直接发送具体任务内容（如目标机型、版本号、设备 SN 或安装包路径），我将严格按该 Skill 规范执行。"
                            + "\n（发送 `/new` 可退出当前 Skill 并开启新对话）"
                        ),
                    )
                    return
                if "{args}" in skill_prompt:
                    user_msg = skill_prompt.replace("{args}", args_text)
                else:
                    user_msg = args_text
                self._handle_ai_chat(client, message_id, open_id, user_msg, cfg)
                return

        if not text.startswith("/"):
            self._handle_ai_chat(client, message_id, open_id, text, cfg)
            return

        self._reply_text(
            client,
            message_id,
            f"未识别的指令：{text}\n\n{_format_help_text(cfg.get('custom_skills'))}",
        )

    def _handle_ai_chat(
        self, client: Any, message_id: str, open_id: str, prompt: str, cfg: dict[str, Any]
    ) -> None:
        with self._task_lock:
            if open_id in self._active_tasks:
                self._log(f"拦截并发请求 [{open_id}]：已有任务正在运行")
                self._reply_text(
                    client,
                    message_id,
                    "⏳ 上一个 AI 任务仍在执行中，请等待完成；如需中止当前任务请发送 `/stop` 或「停止任务」。",
                )
                return
            cancel_ev = threading.Event()
            self._active_tasks[open_id] = cancel_ev

        try:
            progress_msg_id = self._reply_card(
                client,
                message_id,
                self._build_status_card(
                    "飞书 AI 助手 · 处理中",
                    "⏳ 正在思考并处理中，请稍候...\n（发送 `/stop` 可随时中止任务）",
                    template="blue",
                ),
            )
            if not progress_msg_id:
                self._reply_text(client, message_id, "⏳ 正在思考并处理中，请稍候...")

            def _on_progress(msg: str) -> None:
                if progress_msg_id:
                    updated = self._patch_card(
                        client,
                        progress_msg_id,
                        self._build_status_card(
                            "飞书 AI 助手 · 执行中",
                            f"{msg}\n（发送 `/stop` 可随时中止任务）",
                            template="blue",
                        ),
                    )
                    if updated:
                        return
                self._reply_text(client, message_id, msg)

            cli_cmd = (cfg.get("local_ai_cli_cmd") or "").strip()
            cli_model = (cfg.get("local_ai_model") or "").strip()
            history = list(self._chat_histories.get(open_id) or [])
            active_skill = self._active_skills.get(open_id)
            custom_skills = cfg.get("custom_skills") or []
            if active_skill is None and custom_skills:
                matched_sk = _match_custom_skill(prompt, custom_skills)
                if matched_sk is not None:
                    active_skill = matched_sk
                    self._active_skills[open_id] = active_skill
            timeout_sec = int(cfg.get("cmd_timeout") or 600)
            self._log(
                f"开始 AI 处理 [{open_id}]（上下文 {len(history)} 轮"
                + (f"，激活 Skill: {active_skill['name']}" if active_skill else "")
                + f"，无变化超时 {timeout_sec}s）"
            )
            prompt_parts: list[str] = []
            resolved_skill_prompt = _resolve_skill_prompt(active_skill)
            if active_skill and resolved_skill_prompt:
                prompt_parts.append(
                    f"【当前激活的 Skill 规范（{active_skill['name']}，全程必须严格遵守包括最终核查与截图步骤）】\n"
                    f"{resolved_skill_prompt}"
                )
            elif custom_skills:
                catalog_lines = ["【已配置的自定义 Skill 目录（若当前任务属于其中某项，请按对应 Skill 规范执行）】"]
                for sk in custom_skills:
                    catalog_lines.append(
                        f"- {sk.get('trigger', '')}（{sk.get('name', '')}）：{sk.get('description', '')}"
                    )
                prompt_parts.append("\n".join(catalog_lines))
            if history:
                ctx_lines = ["以下是同一任务的近期对话上下文，请结合上下文继续处理当前请求："]
                for idx, (u_msg, a_msg) in enumerate(history, start=1):
                    ctx_lines.append(f"[第{idx}轮 用户] {u_msg[:500]}")
                    ctx_lines.append(f"[第{idx}轮 助手] {a_msg[:800]}")
                prompt_parts.append("\n".join(ctx_lines))
            prompt_parts.append(f"[当前用户消息]\n{prompt}")
            full_prompt = "\n\n".join(prompt_parts)

            active_mcps = [
                {
                    "name": m["name"],
                    "command": m["command"],
                    "args": m.get("args") or [],
                    "env": m.get("env") or [],
                }
                for m in (cfg.get("custom_mcp_servers") or [])
                if m.get("enabled", True)
            ]

            reply = run_local_ai_cli(
                full_prompt,
                cli_cmd,
                timeout_sec,
                model=cli_model,
                log_cb=self._log,
                progress_cb=_on_progress,
                cancel_event=cancel_ev,
                mcp_servers=active_mcps,
            )
            img_paths: list[Path] = []
            file_paths: list[Path] = []
            seen_media: set[str] = set()

            def _add_media(raw_p: str, target_list: list[Path]) -> None:
                cleaned = raw_p.strip().strip('"').strip("'")
                if cleaned.lower().startswith("file:///"):
                    cleaned = cleaned[8:]
                elif cleaned.lower().startswith("file://"):
                    cleaned = cleaned[7:]
                candidate = Path(cleaned)
                key = str(candidate).lower()
                if key not in seen_media and candidate.is_file():
                    seen_media.add(key)
                    target_list.append(candidate)

            cleaned_lines: list[str] = []
            for line in (reply or "").splitlines():
                line_work = line
                for m_img in re.finditer(r"\[FEISHU_IMAGE:([^\]]+)\]", line_work):
                    _add_media(m_img.group(1), img_paths)
                line_work = re.sub(r"\[FEISHU_IMAGE:[^\]]+\]", "", line_work)

                for m_md in re.finditer(
                    r"!\[[^\]]*\]\(([^)]+\.(?:png|jpe?g|webp|bmp|gif))\)",
                    line_work,
                    flags=re.IGNORECASE,
                ):
                    _add_media(m_md.group(1), img_paths)

                for m_file in re.finditer(r"\[FEISHU_FILE:([^\]]+)\]", line_work):
                    _add_media(m_file.group(1), file_paths)
                line_work = re.sub(r"\[FEISHU_FILE:[^\]]+\]", "", line_work)

                if line_work.strip() or not (
                    "[FEISHU_IMAGE:" in line or "[FEISHU_FILE:" in line
                ):
                    cleaned_lines.append(line_work.rstrip())

            final_reply = "\n".join(cleaned_lines).strip() or (
                "已发送结果附件。" if (img_paths or file_paths) else reply
            )
            is_err_reply = (
                not final_reply
                or cancel_ev.is_set()
                or final_reply.startswith(
                    ("本机未检测到", "本地 AI CLI", "调用本地 AI CLI 失败", "任务已被用户中止")
                )
                or "failed to construct executor" in final_reply
                or "context deadline exceeded" in final_reply
            )
            if not is_err_reply:
                buf = self._chat_histories.setdefault(open_id, deque(maxlen=8))
                buf.append((prompt, final_reply))
                self._save_histories()

            card_title = (
                "飞书 AI 助手 · 已中止"
                if cancel_ev.is_set()
                else ("飞书 AI 助手 · 异常结束" if is_err_reply else "飞书 AI 助手 · 已完成")
            )
            card_tpl = "orange" if is_err_reply else "green"
            patched_final = False
            if progress_msg_id and len(final_reply) <= 3500:
                patched_final = self._patch_card(
                    client,
                    progress_msg_id,
                    self._build_status_card(card_title, final_reply, template=card_tpl),
                )
            if not patched_final:
                if progress_msg_id:
                    self._patch_card(
                        client,
                        progress_msg_id,
                        self._build_status_card(
                            card_title, "处理已完成，结果见下方消息。", template=card_tpl
                        ),
                    )
                self._reply_text(client, message_id, final_reply)

            for img_path in img_paths:
                try:
                    self._reply_image(client, message_id, img_path)
                except Exception as exc:
                    self._log(f"回传 CLI 生成图片失败: {exc}")
            for fp in file_paths:
                try:
                    self._reply_file(client, message_id, fp)
                except Exception as exc:
                    self._log(f"回传 CLI 生成文件失败: {exc}")
            self._log(
                f"已回复飞书 [{open_id}]：{len(final_reply)} 字"
                + (f"，附图 {len(img_paths)} 张" if img_paths else "")
                + (f"，附文件 {len(file_paths)} 个" if file_paths else "")
            )
        finally:
            with self._task_lock:
                if self._active_tasks.get(open_id) is cancel_ev:
                    self._active_tasks.pop(open_id, None)

    def _download_message_resource(
        self,
        client: Any,
        message_id: str,
        file_key: str,
        res_type: str,
        filename_hint: str,
    ) -> Path:
        from lark_oapi.api.im.v1 import GetMessageResourceRequest

        req = (
            GetMessageResourceRequest.builder()
            .message_id(message_id)
            .file_key(file_key)
            .type(res_type)
            .build()
        )
        resp = client.im.v1.message_resource.get(req)
        if not resp.success():
            raise RuntimeError(f"下载飞书附件失败: code={resp.code}, msg={resp.msg}")

        recv_dir = Path(tempfile.gettempdir()) / "feishu_pc_assistant" / "received"
        recv_dir.mkdir(parents=True, exist_ok=True)
        safe_name = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', "_", filename_hint or file_key).strip(" ._")
        if not safe_name:
            safe_name = file_key
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        target_path = recv_dir / f"{ts}_{safe_name}"
        raw_bytes = resp.file.read() if hasattr(resp.file, "read") else resp.file
        target_path.write_bytes(raw_bytes)
        try:
            old_files = sorted(recv_dir.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True)
            for stale in old_files[30:]:
                if stale.is_file():
                    stale.unlink(missing_ok=True)
        except OSError:
            pass
        return target_path

    def _dispatch_media(
        self,
        client: Any,
        message_id: str,
        open_id: str,
        msg_type: str,
        content_raw: str,
        cfg: dict[str, Any],
    ) -> None:
        try:
            payload = json.loads(content_raw or "{}")
            if msg_type == "image":
                file_key = str(payload.get("image_key") or "").strip()
                if not file_key:
                    return
                saved = self._download_message_resource(
                    client, message_id, file_key, "image", f"{file_key}.png"
                )
                self._log(f"已接收图片 [{open_id}]: {saved}")
                prompt = (
                    f"用户在飞书发送了一张图片，已下载到本地路径：{saved}\n"
                    "请查看并分析这张图片的内容，结合上下文回复用户。"
                )
            else:
                file_key = str(payload.get("file_key") or "").strip()
                file_name = str(payload.get("file_name") or f"{file_key}.bin").strip()
                if not file_key:
                    return
                saved = self._download_message_resource(
                    client, message_id, file_key, "file", file_name
                )
                self._log(f"已接收文件 [{open_id}]: {saved}")
                prompt = (
                    f"用户在飞书发送了一个文件「{file_name}」，已下载到本地路径：{saved}\n"
                    "请读取并分析该文件内容，结合上下文回复用户。"
                )
            self._handle_ai_chat(client, message_id, open_id, prompt, cfg)
        except Exception as exc:
            self._log(f"处理飞书媒体消息失败: {exc}")
            self._reply_text(client, message_id, f"接收附件失败: {exc}")

    def maybe_auto_start(self) -> None:
        """若启用了随软件自启且凭证完整，则自动启动飞书长连接。"""
        try:
            cfg = self.get_config()
            if cfg.get("auto_start") and cfg.get("app_id") and cfg.get("app_secret"):
                self.start()
        except Exception as exc:
            self._log(f"自动启动飞书助手失败: {exc}")

    def start(self) -> dict[str, Any]:
        with self._lock:
            if self._running:
                return self.get_status()
            cfg = self.get_config()
            if not cfg["app_id"] or not cfg["app_secret"]:
                raise ValueError("请先填写飞书 App ID 和 App Secret。")

            browser_controller.configure(
                cdp_url=cfg["browser_cdp_url"],
                headless=True,
                channel=cfg["browser_channel"],
            )
            self._last_error = ""
            self._running = True
            self._started_at = time.time()
            self._log("正在启动飞书长连接服务...")

            self._thread = threading.Thread(
                target=self._run_worker,
                args=(cfg,),
                name="feishu-assistant-ws",
                daemon=True,
            )
            self._thread.start()
            return self.get_status()

    def _run_worker(self, cfg: dict[str, Any]) -> None:
        try:
            import lark_oapi as lark
            import lark_oapi.ws.client as ws_mod
            from lark_oapi.api.im.v1 import P2ImMessageReceiveV1
            from lark_oapi.event.callback.model.p2_card_action_trigger import (
                CallBackToast,
                P2CardActionTrigger,
                P2CardActionTriggerResponse,
            )

            self._stopping = False
            self._last_error = ""
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            ws_mod.loop = loop
            self._ws_loop = loop

            api_client = (
                lark.Client.builder()
                .app_id(cfg["app_id"])
                .app_secret(cfg["app_secret"])
                .log_level(lark.LogLevel.WARNING)
                .build()
            )

            def on_message(data: P2ImMessageReceiveV1) -> None:
                event = data.event
                if not event or not event.message or not event.sender:
                    return
                message = event.message
                message_id = message.message_id or ""
                if not message_id or self._is_duplicate(message_id):
                    return
                msg_type = message.message_type or ""
                if msg_type not in ("text", "image", "file"):
                    return

                sender_id = event.sender.sender_id
                open_id = (sender_id.open_id if sender_id else "") or ""

                text = ""
                if msg_type == "text":
                    try:
                        text = json.loads(message.content or "{}").get("text", "")
                    except json.JSONDecodeError:
                        return
                    if message.mentions:
                        for mention in message.mentions:
                            if mention.key:
                                text = text.replace(mention.key, "").strip()

                live_cfg = self.get_config()
                allowed_raw = live_cfg.get("allowed_open_ids", "")
                allowed_ids = {x.strip() for x in allowed_raw.split(",") if x.strip()}

                if not allowed_ids:
                    self._log(f"未配置白名单，已向 {open_id} 返回其 open_id")
                    threading.Thread(
                        target=self._reply_text,
                        args=(
                            api_client,
                            message_id,
                            (
                                "安全提示：尚未配置允许的 open_id 白名单，已拒绝执行。\n"
                                f"你的 open_id 为：{open_id}\n"
                                "请将其填入 ToolBox「飞书助手」面板的白名单中。"
                            ),
                        ),
                        daemon=True,
                    ).start()
                    return

                if open_id not in allowed_ids:
                    self._log(f"拦截未授权用户消息: {open_id}")
                    threading.Thread(
                        target=self._reply_text,
                        args=(api_client, message_id, "无权限操作此电脑。"),
                        daemon=True,
                    ).start()
                    return

                if msg_type in ("image", "file"):
                    self._log(f"收到{('图片' if msg_type == 'image' else '文件')}消息 [{open_id}]")
                    threading.Thread(
                        target=self._dispatch_media,
                        args=(
                            api_client,
                            message_id,
                            open_id,
                            msg_type,
                            message.content or "{}",
                            live_cfg,
                        ),
                        daemon=True,
                    ).start()
                    return

                self._log(f"收到指令 [{open_id}]: {text}")
                threading.Thread(
                    target=self._dispatch,
                    args=(api_client, message_id, open_id, text, live_cfg),
                    daemon=True,
                ).start()

            def on_card_action(data: P2CardActionTrigger) -> P2CardActionTriggerResponse:
                event = data.event
                if not event or not event.action or not event.operator:
                    return P2CardActionTriggerResponse()
                open_id = event.operator.open_id or ""
                live_cfg = self.get_config()
                allowed_raw = live_cfg.get("allowed_open_ids", "")
                allowed_ids = {x.strip() for x in allowed_raw.split(",") if x.strip()}
                if not allowed_ids or open_id not in allowed_ids:
                    return P2CardActionTriggerResponse(
                        {"toast": {"type": "error", "content": "无权限操作此电脑"}}
                    )

                val = event.action.value or {}
                cmd = str(val.get("cmd") or "").strip() if isinstance(val, dict) else ""
                msg_id = (
                    (event.context.open_message_id if event.context else "") or ""
                )
                if not cmd or not msg_id:
                    return P2CardActionTriggerResponse()

                self._log(f"收到卡片按钮指令 [{open_id}]: {cmd}")
                threading.Thread(
                    target=self._dispatch,
                    args=(api_client, msg_id, open_id, cmd, live_cfg),
                    daemon=True,
                ).start()
                return P2CardActionTriggerResponse(
                    {"toast": {"type": "info", "content": f"正在执行：{cmd}"}}
                )

            event_handler = (
                lark.EventDispatcherHandler.builder("", "")
                .register_p2_im_message_receive_v1(on_message)
                .register_p2_card_action_trigger(on_card_action)
                .build()
            )
            ws_client = lark.ws.Client(
                cfg["app_id"],
                cfg["app_secret"],
                event_handler=event_handler,
                log_level=lark.LogLevel.WARNING,
            )
            self._ws_client = ws_client
            self._log("飞书长连接已就绪，等待飞书消息指令。")
            ws_client.start()
        except Exception as exc:
            if not self._stopping:
                self._last_error = str(exc)
                self._log(f"飞书长连接异常退出: {exc}")
        finally:
            self._running = False
            self._stopping = False
            self._started_at = None
            self._ws_client = None
            loop = self._ws_loop
            self._ws_loop = None
            if loop is not None and not loop.is_closed():
                try:
                    pending = asyncio.all_tasks(loop)
                    for task in pending:
                        task.cancel()
                    if pending:
                        loop.run_until_complete(
                            asyncio.gather(*pending, return_exceptions=True)
                        )
                    loop.close()
                except Exception:
                    pass

    def stop(self) -> dict[str, Any]:
        with self._lock:
            if not self._running:
                return self.get_status()
            self._log("正在停止飞书长连接服务...")
            self._stopping = True
            if self._ws_client is not None:
                self._ws_client._auto_reconnect = False
                if self._ws_loop is not None and self._ws_loop.is_running():
                    try:
                        fut = asyncio.run_coroutine_threadsafe(
                            self._ws_client._disconnect(), self._ws_loop
                        )
                        fut.result(timeout=2.0)
                    except Exception:
                        pass
                    if self._ws_loop.is_running():
                        self._ws_loop.call_soon_threadsafe(self._ws_loop.stop)
            self._running = False
            self._started_at = None
            self._last_error = ""
            self._log("飞书长连接服务已停止。")
            return self.get_status()


feishu_assistant_manager = FeishuAssistantManager()
