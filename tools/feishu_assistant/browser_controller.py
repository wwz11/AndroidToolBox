#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""单线程安全的 Playwright 浏览器自动化控制器。"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import tempfile
import time
from typing import Any, Callable, TypeVar

T = TypeVar("T")
MAX_TEXT_CHARS = 3500


def _truncate(text: str, limit: int = MAX_TEXT_CHARS) -> str:
    text = text.strip()
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n\n...（内容过长，已截断，共 {len(text)} 字符）"


class BrowserController:
    """使用单线程执行器保证 Playwright Sync API 线程安全。"""

    def __init__(self) -> None:
        self._executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="pw")
        self._playwright: Any = None
        self._browser: Any = None
        self._context: Any = None
        self._page: Any = None
        self._is_cdp: bool = False
        self._cdp_url: str = ""
        self._headless: bool = True
        self._channel: str = ""
        self._temp_visible: bool = False

    def configure(self, cdp_url: str = "", headless: bool = True, channel: str = "") -> None:
        self._cdp_url = cdp_url.strip()
        self._headless = bool(headless)
        self._channel = channel.strip()
        if headless:
            self._temp_visible = False

    @staticmethod
    def _needs_login_url(url: str) -> bool:
        low = (url or "").lower()
        return any(
            k in low
            for k in (
                "accounts.google.com",
                "login.",
                "signin",
                "/oauth",
                "auth.",
                "passport.",
            )
        )

    def _close_unlocked(self) -> None:
        if not self._is_cdp:
            if self._context is not None:
                try:
                    self._context.close()
                except Exception:
                    pass
            if self._browser is not None:
                try:
                    self._browser.close()
                except Exception:
                    pass
        self._browser = None
        self._context = None
        self._page = None

    def _run(self, fn: Callable[[], T]) -> T:
        return self._executor.submit(fn).result()

    def _launch_browser(self, pw: Any) -> Any:
        if self._cdp_url:
            self._is_cdp = True
            return pw.chromium.connect_over_cdp(self._cdp_url)

        self._is_cdp = False
        channels = [self._channel] if self._channel else ["msedge", "chrome", None]
        last_err: Exception | None = None
        for ch in channels:
            try:
                kwargs: dict[str, Any] = {"headless": self._headless}
                if ch:
                    kwargs["channel"] = ch
                return pw.chromium.launch(**kwargs)
            except Exception as exc:
                last_err = exc
        raise RuntimeError(f"无法启动浏览器，请检查 Edge/Chrome 或安装 playwright 浏览器: {last_err}")

    def _ensure_page(self) -> Any:
        from playwright.sync_api import sync_playwright

        if self._playwright is None:
            self._playwright = sync_playwright().start()

        ctx_alive = False
        if self._context is not None:
            try:
                _ = self._context.pages
                ctx_alive = True
            except Exception:
                ctx_alive = False

        if not ctx_alive:
            self._browser = None
            self._context = None
            self._page = None
            if self._cdp_url:
                self._is_cdp = True
                self._browser = self._playwright.chromium.connect_over_cdp(self._cdp_url)
                if self._browser.contexts:
                    self._context = self._browser.contexts[0]
                else:
                    self._context = self._browser.new_context()
            else:
                self._is_cdp = False
                profile_dir = Path.home() / ".android_tv_toolbox" / "browser_profile"
                profile_dir.mkdir(parents=True, exist_ok=True)
                channels = [self._channel] if self._channel else ["msedge", "chrome", None]
                last_err: Exception | None = None
                for ch in channels:
                    try:
                        effective_headless = self._headless and not self._temp_visible
                        kwargs: dict[str, Any] = {
                            "headless": effective_headless,
                            "viewport": {"width": 1440, "height": 900},
                        }
                        if ch:
                            kwargs["channel"] = ch
                        self._context = self._playwright.chromium.launch_persistent_context(
                            str(profile_dir), **kwargs
                        )
                        self._browser = getattr(self._context, "browser", None)
                        break
                    except Exception as exc:
                        last_err = exc
                if self._context is None:
                    raise RuntimeError(
                        f"无法启动浏览器，请检查 Edge/Chrome 或安装 playwright 浏览器: {last_err}"
                    )

        if self._page is None or self._page.is_closed():
            if self._context.pages:
                self._page = self._context.pages[-1]
            else:
                self._page = self._context.new_page()

        return self._page

    def open_url(self, url: str) -> str:
        def _task() -> str:
            target = url.strip()
            if not target.startswith(("http://", "https://", "file://", "data:")):
                target = "https://" + target

            def _goto_with_recover(tgt: str) -> Any:
                page = self._ensure_page()
                try:
                    page.goto(tgt, wait_until="domcontentloaded", timeout=30000)
                    return page
                except Exception as exc:
                    msg = str(exc)
                    if "ERR_ABORTED" in msg and page.url and page.url != "about:blank":
                        return page
                    self._close_unlocked()
                    time.sleep(0.5)
                    page = self._ensure_page()
                    page.goto(tgt, wait_until="domcontentloaded", timeout=30000)
                    return page

            page = _goto_with_recover(target)
            if (
                not self._is_cdp
                and self._headless
                and not self._temp_visible
                and self._needs_login_url(page.url)
            ):
                self._temp_visible = True
                self._close_unlocked()
                time.sleep(0.6)
                page = _goto_with_recover(target)
                title = page.title() or "（无标题）"
                return (
                    f"检测到需要登录/授权，已自动切换为可见窗口：{title}\n"
                    f"URL: {page.url}\n请在弹出的浏览器窗口中完成登录，完成后关闭或执行 /browser close 即可恢复后台静默模式。"
                )
            title = page.title() or "（无标题）"
            return f"已打开网页：{title}\nURL: {page.url}"

        return self._run(_task)

    def click(self, target: str) -> str:
        def _task() -> str:
            page = self._ensure_page()
            sel = target.strip()
            if sel.startswith("text="):
                page.locator(sel).first.click(timeout=10000)
            else:
                try:
                    page.locator(sel).first.click(timeout=5000)
                except Exception:
                    page.get_by_text(sel, exact=False).first.click(timeout=5000)
            page.wait_for_load_state("domcontentloaded", timeout=10000)
            return f"已点击: {sel}\n当前页面: {page.title()} ({page.url})"

        return self._run(_task)

    def type_text(self, selector: str, text: str) -> str:
        def _task() -> str:
            page = self._ensure_page()
            page.locator(selector.strip()).first.fill(text, timeout=10000)
            return f"已在 {selector} 中输入内容。"

        return self._run(_task)

    def upload_file(self, selector: str, file_path: str) -> str:
        def _task() -> str:
            fp = Path(file_path.strip().strip('"').strip("'"))
            if not fp.is_file():
                raise FileNotFoundError(f"待上传文件不存在: {fp}")
            page = self._ensure_page()
            sel = selector.strip() or 'input[type="file"]'
            page.locator(sel).first.set_input_files(str(fp), timeout=30000)
            return f"已向 {sel} 传入文件: {fp.name}"

        return self._run(_task)

    def get_text(self, selector: str | None = None) -> str:
        def _task() -> str:
            page = self._ensure_page()
            target_sel = selector.strip() if selector and selector.strip() else "body"
            content = page.locator(target_sel).first.inner_text(timeout=10000)
            return _truncate(content) or "（页面无可见文本）"

        return self._run(_task)

    def screenshot(self, full_page: bool = False, selector: str = "") -> Path:
        def _task() -> Path:
            page = self._ensure_page()
            tmp_dir = Path(tempfile.gettempdir()) / "feishu_pc_assistant"
            tmp_dir.mkdir(parents=True, exist_ok=True)
            ts = int(time.time() * 1000)
            img_path = tmp_dir / f"browser_shot_{ts}.png"
            sel = (selector or "").strip()
            if sel:
                loc = page.locator(sel).first
                loc.scroll_into_view_if_needed(timeout=5000)
                loc.screenshot(path=str(img_path))
            else:
                page.screenshot(path=str(img_path), full_page=full_page)
            try:
                old = sorted(
                    tmp_dir.glob("browser_shot_*.png"),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )
                for p in old[20:]:
                    p.unlink(missing_ok=True)
            except Exception:
                pass
            return img_path

        return self._run(_task)

    def eval_js(self, script: str) -> str:
        def _task() -> str:
            page = self._ensure_page()
            res = page.evaluate(script)
            if isinstance(res, (dict, list)):
                formatted = json.dumps(res, ensure_ascii=False, indent=2)
            else:
                formatted = str(res)
            return _truncate(formatted)

        return self._run(_task)

    def close(self) -> str:
        def _task() -> str:
            self._temp_visible = False
            self._close_unlocked()
            if self._playwright is not None:
                self._playwright.stop()
                self._playwright = None
            return "已关闭浏览器自动化会话（下次将默认后台静默运行）。"

        return self._run(_task)


browser_controller = BrowserController()
