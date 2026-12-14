#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""OpenAI 兼容大模型对话与本地工具调用引擎（支持 DeepSeek / 通义千问 / OpenAI / Ollama 等）。"""

from __future__ import annotations

from collections import defaultdict, deque
import json
from pathlib import Path
from typing import Any

import httpx

from tools.feishu_assistant.browser_controller import browser_controller
from tools.feishu_assistant.executor import (
    find_files,
    is_dangerous_command,
    open_app,
    read_file_content,
    run_powershell,
    take_screenshot,
)

SYSTEM_PROMPT = (
    "你是运行在用户 Windows 电脑上的飞书个人助手。"
    "你可以和用户自然对话，也可以在需要操作电脑或浏览器时调用工具完成任务。"
    "回答请简洁清晰；如果调用了危险的删除/关机类命令，必须拒绝并提醒用户手动使用 /cmd 确认。"
)

TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "take_screenshot",
            "description": "截取用户当前 Windows 电脑全屏并发送图片给用户。",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "open_app",
            "description": "在用户电脑上打开软件、文件或文件夹（如记事本、vscode、chrome或文件路径）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "target": {"type": "string", "description": "软件名称或路径"}
                },
                "required": ["target"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "find_files",
            "description": "在电脑目录中按关键词递归查找文件或文件夹。",
            "parameters": {
                "type": "object",
                "properties": {
                    "keyword": {"type": "string", "description": "文件名关键词"},
                    "directory": {"type": "string", "description": "可选搜索目录，默认桌面"},
                },
                "required": ["keyword"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "read_file_content",
            "description": "读取电脑上文本文件的内容。",
            "parameters": {
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "文件完整路径"}
                },
                "required": ["file_path"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_powershell",
            "description": "执行 Windows PowerShell 命令（只读或常规查询操作，禁止破坏性删除/关机）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "description": "要执行的 PowerShell 命令"}
                },
                "required": ["command"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_open",
            "description": "使用自动化浏览器打开指定网页 URL。",
            "parameters": {
                "type": "object",
                "properties": {"url": {"type": "string", "description": "网页地址"}},
                "required": ["url"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_click",
            "description": "点击当前网页上的按钮或链接（支持可见文本或 CSS 选择器）。",
            "parameters": {
                "type": "object",
                "properties": {"target": {"type": "string", "description": "文本或选择器"}},
                "required": ["target"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_type",
            "description": "向当前网页的输入框填入内容。",
            "parameters": {
                "type": "object",
                "properties": {
                    "selector": {"type": "string", "description": "输入框 CSS 选择器"},
                    "text": {"type": "string", "description": "要填入的文本"},
                },
                "required": ["selector", "text"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_get_text",
            "description": "提取当前网页的可见正文文本。",
            "parameters": {
                "type": "object",
                "properties": {
                    "selector": {"type": "string", "description": "可选 CSS 选择器，默认 body"}
                },
                "required": [],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "browser_screenshot",
            "description": "截取当前自动化浏览器的网页画面并发送图片给用户。",
            "parameters": {"type": "object", "properties": {}, "required": []},
        },
    },
]

_histories: dict[str, deque[dict[str, Any]]] = defaultdict(lambda: deque(maxlen=12))


def _execute_tool(
    name: str, args: dict[str, Any], cmd_timeout: int, images_out: list[Path]
) -> str:
    try:
        if name == "take_screenshot":
            img = take_screenshot()
            images_out.append(img)
            return "已截取电脑屏幕，图片将随回复发送给用户。"
        if name == "open_app":
            return open_app(str(args.get("target", "")))
        if name == "find_files":
            return find_files(str(args.get("keyword", "")), args.get("directory"))
        if name == "read_file_content":
            return read_file_content(str(args.get("file_path", "")))
        if name == "run_powershell":
            cmd = str(args.get("command", ""))
            if is_dangerous_command(cmd):
                return "安全拦截：AI 模式下禁止直接执行高危删除/关机命令，请让用户手动使用 /cmd 执行。"
            return run_powershell(cmd, timeout=cmd_timeout)
        if name == "browser_open":
            return browser_controller.open_url(str(args.get("url", "")))
        if name == "browser_click":
            return browser_controller.click(str(args.get("target", "")))
        if name == "browser_type":
            return browser_controller.type_text(
                str(args.get("selector", "")), str(args.get("text", ""))
            )
        if name == "browser_get_text":
            return browser_controller.get_text(args.get("selector"))
        if name == "browser_screenshot":
            img = browser_controller.screenshot(full_page=False)
            images_out.append(img)
            return "已截取网页画面，图片将随回复发送给用户。"
        return f"未知工具: {name}"
    except Exception as exc:
        return f"工具执行失败 ({name}): {exc}"


def chat_with_llm(
    open_id: str,
    user_text: str,
    base_url: str,
    api_key: str,
    model: str,
    cmd_timeout: int = 30,
) -> tuple[str, list[Path]]:
    """调用 OpenAI 兼容接口进行对话，并在需要时自动执行本地/浏览器工具。"""
    clean_base = (base_url or "https://api.deepseek.com/v1").strip().rstrip("/")
    if not clean_base.endswith("/chat/completions"):
        endpoint = f"{clean_base}/chat/completions"
    else:
        endpoint = clean_base

    history = _histories[open_id]
    messages: list[dict[str, Any]] = [
        {"role": "system", "content": SYSTEM_PROMPT},
        *list(history),
        {"role": "user", "content": user_text},
    ]

    headers = {
        "Authorization": f"Bearer {api_key.strip()}",
        "Content-Type": "application/json",
    }
    images_out: list[Path] = []
    final_reply = ""

    with httpx.Client(timeout=60.0) as client:
        for _ in range(6):
            payload = {
                "model": (model or "deepseek-chat").strip(),
                "messages": messages,
                "tools": TOOLS_SCHEMA,
                "tool_choice": "auto",
            }
            resp = client.post(endpoint, headers=headers, json=payload)
            if resp.status_code >= 400:
                raise RuntimeError(f"AI 接口返回 {resp.status_code}: {resp.text[:300]}")
            data = resp.json()
            choice = (data.get("choices") or [{}])[0]
            msg = choice.get("message") or {}
            tool_calls = msg.get("tool_calls") or []

            if not tool_calls:
                final_reply = (msg.get("content") or "").strip() or "（AI 无文本回复）"
                break

            messages.append(msg)
            for tc in tool_calls:
                fn = tc.get("function") or {}
                fn_name = fn.get("name", "")
                raw_args = fn.get("arguments") or "{}"
                try:
                    parsed_args = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
                except json.JSONDecodeError:
                    parsed_args = {}
                tool_result = _execute_tool(fn_name, parsed_args, cmd_timeout, images_out)
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": tc.get("id", ""),
                        "content": tool_result,
                    }
                )
        else:
            final_reply = "工具调用步数达到上限，请缩小指令范围后重试。"

    history.append({"role": "user", "content": user_text})
    history.append({"role": "assistant", "content": final_reply})
    return final_reply, images_out
