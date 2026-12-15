#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""飞书电脑助手 REST API 路由。"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from tools.feishu_assistant.browser_controller import browser_controller
from tools.feishu_assistant.executor import (
    launch_mcp_auth_terminal,
    list_detected_mcp_servers,
)
from tools.feishu_assistant.manager import feishu_assistant_manager

router = APIRouter(tags=["feishu-assistant"])


class FeishuAssistantConfigBody(BaseModel):
    app_id: str | None = None
    app_secret: str | None = None
    allowed_open_ids: str | None = None
    default_search_dir: str | None = None
    cmd_timeout: int | None = None
    local_ai_cli_cmd: str | None = None
    local_ai_model: str | None = None
    browser_cdp_url: str | None = None
    browser_headless: bool | None = None
    browser_channel: str | None = None
    llm_base_url: str | None = None
    llm_api_key: str | None = None
    llm_model: str | None = None
    custom_skills: list[dict[str, Any]] | None = None
    custom_mcp_servers: list[dict[str, Any]] | None = None
    auto_start: bool | None = None


@router.get("/mcp")
def get_mcp_servers() -> dict[str, Any]:
    return {"ok": True, "detected": list_detected_mcp_servers()}


class McpAuthBody(BaseModel):
    command: str = ""


@router.post("/mcp/auth")
def post_mcp_auth(body: McpAuthBody) -> dict[str, Any]:
    try:
        msg = launch_mcp_auth_terminal(body.command)
        return {"ok": True, "message": msg}
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.get("/status")
def get_status() -> dict[str, Any]:
    return feishu_assistant_manager.get_status()


@router.put("/config")
def update_config(body: FeishuAssistantConfigBody) -> dict[str, Any]:
    patch = body.model_dump(exclude_none=True)
    feishu_assistant_manager.update_config(patch)
    return feishu_assistant_manager.get_status()


@router.post("/start")
def start_assistant() -> dict[str, Any]:
    try:
        return feishu_assistant_manager.start()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


class BrowserActionBody(BaseModel):
    action: str
    arg1: str = ""
    arg2: str = ""
    headless: bool | None = None


@router.post("/browser")
def run_browser_action(body: BrowserActionBody) -> dict[str, Any]:
    act = body.action.strip().lower()
    feishu_assistant_manager._log(
        f"调用内置浏览器: {act}" + (f" {body.arg1[:120]}" if body.arg1 else "")
    )
    try:
        if body.headless is not None:
            browser_controller.configure(headless=body.headless)
            if act == "configure":
                return {"ok": True, "result": f"已设置 headless={body.headless}"}
        if act == "open":
            return {"ok": True, "result": browser_controller.open_url(body.arg1)}
        if act == "click":
            return {"ok": True, "result": browser_controller.click(body.arg1)}
        if act == "type":
            return {"ok": True, "result": browser_controller.type_text(body.arg1, body.arg2)}
        if act == "upload":
            return {"ok": True, "result": browser_controller.upload_file(body.arg1, body.arg2)}
        if act == "text":
            return {"ok": True, "result": browser_controller.get_text(body.arg1 or None)}
        if act in ("shot", "fullshot"):
            img = browser_controller.screenshot(
                full_page=(act == "fullshot"),
                selector=body.arg1,
            )
            return {"ok": True, "result": f"已截图：{img}", "image_path": str(img)}
        if act == "eval":
            return {"ok": True, "result": browser_controller.eval_js(body.arg1)}
        if act == "close":
            return {"ok": True, "result": browser_controller.close()}
        raise HTTPException(status_code=400, detail=f"不支持的浏览器动作: {body.action}")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.post("/stop")
def stop_assistant() -> dict[str, Any]:
    return feishu_assistant_manager.stop()


@router.post("/logs/clear")
def clear_logs() -> dict[str, Any]:
    feishu_assistant_manager.clear_logs()
    return feishu_assistant_manager.get_status()
