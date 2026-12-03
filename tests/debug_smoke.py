"""Exercise a local Debug executable through its WebView2. Requires Python Playwright."""

import argparse
import ctypes
import json
import os
import re
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from ctypes import wintypes
from pathlib import Path
from urllib.request import urlopen

from playwright.sync_api import Error as PlaywrightError, expect, sync_playwright


def free_port():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        return server.getsockname()[1]


@contextmanager
def start(playwright, exe, profile):
    port = free_port()
    args = f"--remote-debugging-port={port} --disable-background-networking --disable-component-update"
    environment = os.environ | {"WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS": args, "WEBVIEW2_USER_DATA_FOLDER": str(profile)}
    process = subprocess.Popen([str(exe)], cwd=exe.parent, env=environment, creationflags=subprocess.CREATE_NO_WINDOW)
    endpoint = f"http://127.0.0.1:{port}"
    browser = None
    try:
        until = time.monotonic() + 20
        while time.monotonic() < until:
            if process.poll() is not None:
                raise RuntimeError(f"KnowAtlas stopped with exit {process.returncode}")
            try:
                with urlopen(f"{endpoint}/json/version", timeout=0.5):
                    break
            except OSError:
                time.sleep(0.1)
        browser = playwright.chromium.connect_over_cdp(endpoint, timeout=10000)
        page = browser.contexts[0].pages[0]
        page.ka_test_process = process
        page.set_default_timeout(10000)
        page.wait_for_load_state("networkidle")
        expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
        yield page
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=12)
        if browser and browser.is_connected():
            browser.close()


def instrument(page):
    external, errors = [], []
    page.on("pageerror", lambda error: errors.append(str(error)))

    def audit(request):
        if request.url.startswith(("http:", "https:")) and not request.url.startswith(
            ("http://tauri.localhost", "http://ipc.localhost", "https://tauri.localhost", "https://ipc.localhost")
        ):
            external.append(request.url)

    page.on("request", audit)
    page.route(re.compile(r"^https?://(?!(?:tauri|ipc)\.localhost(?:[:/]|$))"), lambda route: route.abort())
    # File selections and explicit fault injection are substituted at the WebView edge.
    # Database, restore, backup and preferences use the unmodified Rust commands.
    page.evaluate("""() => {
        window.kaTest = { picks: [], nativePicks: [], fail: '', delay: 0, failPreferences: [], viewDelay: 0, completed: [], inflight: [] }
        const nativeFetch = window.fetch.bind(window)
        window.fetch = (url, options) => {
            const address = new URL(String(url), location.href)
            if (address.hostname === 'ipc.localhost') {
                const command = decodeURIComponent(address.pathname.slice(1))
                if (command === 'pick' && window.kaTest.picks.length) {
                    return Promise.resolve(new Response(JSON.stringify(window.kaTest.picks.shift()), {
                        headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' },
                    }))
                }
                if (command === 'save_content' && (window.kaTest.delay || window.kaTest.fail)) {
                    const delay = window.kaTest.delay
                    window.kaTest.delay = 0
                    const response = window.kaTest.fail ? Promise.resolve(new Response(window.kaTest.fail, {
                        headers: { 'Content-Type': 'text/plain', 'Tauri-Response': 'error' },
                    })) : nativeFetch(url, options)
                    return delay ? response.then(value => new Promise(done => setTimeout(() => done(value), delay))) : response
                }
                if (command === 'save_preferences') {
                    const { kind } = JSON.parse(options.body)
                    if (window.kaTest.failPreferences.includes(kind)) {
                        return Promise.resolve(new Response('测试配置写入失败', {
                            headers: { 'Content-Type': 'text/plain', 'Tauri-Response': 'error' },
                        }))
                    }
                    if (kind === 'view' && window.kaTest.viewDelay) {
                        const delay = window.kaTest.viewDelay
                        window.kaTest.viewDelay = 0
                        return nativeFetch(url, options).then(response => new Promise(done =>
                            setTimeout(() => done(response), delay)))
                    }
                }
            }
            if (address.hostname !== 'ipc.localhost') return nativeFetch(url, options)
            const name = decodeURIComponent(address.pathname.slice(1))
            const operation = { name, started: performance.now() }
            window.kaTest.inflight.push(operation)
            return nativeFetch(url, options).then(response => {
                if (name === 'pick' && response.headers.get('Tauri-Response') === 'ok') {
                    void response.clone().json().then(path => window.kaTest.nativePicks.push(path))
                }
                return response
            }).finally(() => {
                window.kaTest.inflight = window.kaTest.inflight.filter(entry => entry !== operation)
                window.kaTest.completed.push({ name, ms: Math.round(performance.now() - operation.started) })
            })
        }
    }""")
    return external, errors


def prepare_picks(page, *paths):
    page.evaluate("(paths) => window.kaTest.picks.push(...paths)", [str(path) for path in paths])


def menu(page, name):
    page.locator(".workspace-switch").click()
    page.get_by_role("menuitem", name=name, exact=True).click()


def heading_dialog(page, title):
    dialog = page.get_by_role("dialog", name=title)
    expect(dialog).to_be_visible()
    return dialog


def name_form(page, title, text, action):
    panel = heading_dialog(page, title)
    panel.get_by_role("textbox", name="名称").fill(text)
    panel.get_by_role("button", name=action, exact=True).click()
    expect(panel).not_to_be_visible()


def node(page, title):
    return page.locator(".node-button").filter(has=page.locator("span.map-name", has_text=title))


def wait_saved(page):
    expect(page.locator(".save-indicator")).to_have_text("已保存")


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def packet(kind, payload):
    return {"format": "KnowAtlas", "formatVersion": 1, "kind": kind, "payload": payload}


def native_close(page):
    closing = page.ka_test_process
    user32 = ctypes.windll.user32
    user32.GetWindowTextW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
    user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user32.PostMessageW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    found = []
    enum_callback = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    @enum_callback
    def collect(handle, _):
        owner, title = wintypes.DWORD(), ctypes.create_unicode_buffer(256)
        user32.GetWindowThreadProcessId(handle, ctypes.byref(owner))
        user32.GetWindowTextW(handle, title, len(title))
        if owner.value == closing.pid and title.value == "KnowAtlas":
            found.append(handle)
        return True

    user32.EnumWindows(collect, 0)
    assert len(found) == 1, found
    assert user32.PostMessageW(found[0], 0x0010, 0, 0), "WM_CLOSE failed"
    # Keep Playwright's network event dispatcher active while the native
    # window drains its final WebView IPC calls.
    until = time.monotonic() + 10
    while closing.poll() is None and time.monotonic() < until:
        try:
            page.wait_for_timeout(100)
        except PlaywrightError:
            break
    try:
        assert closing.wait(timeout=2) == 0
    except subprocess.TimeoutExpired:
        try:
            detail = page.evaluate("""() => ({
                status: [...document.querySelectorAll('.save-indicator,.status-error,.toast,dialog[open]')].map(node => node.innerText),
                ipc: window.kaTest.completed.slice(-12), pending: window.kaTest.inflight
            })""")
            print(detail, flush=True)
        except Exception:
            pass
        raise


def run(playwright, exe, base, screenshot):
    workspace, restored = base / "work", base / "restored"
    workspace.mkdir()
    restored.mkdir()
    exported, theme_file, invalid_file, conflict_file = [base / (name + ".json") for name in ("export", "theme", "bad", "conflict")]
    write_json(invalid_file, {"format": "Wrong"})
    wide = "后代 $" + r"\frac{" + "+".join("x_" + str(i) for i in range(1, 12)) + "}{2}$"
    write_json(conflict_file, packet("subtree", {"name": "变量", "children": [{"name": wide}]}))
    write_json(theme_file, packet("theme", {"name": "极端浅色",
        "edge": {"type": "elbow"}, "layout": {"maxNodeWidth": 120, "paddingX": 48, "paddingY": 48, "siblingGap": 4, "layerGap": 16},
        "node": {"borderWidth": 8, "fontSize": 48}, "rootNode": {"borderWidth": 8, "fontSize": 48}}))

    with start(playwright, exe, base / "profile") as page:
        external, errors = instrument(page)
        prepare_picks(page, workspace)
        page.get_by_role("button", name="创建工作区", exact=True).click()
        name_form(page, "创建工作区", "Debug 验收", "创建")
        expect(page.get_by_role("heading", name="Debug 验收")).to_be_visible()
        page.get_by_role("button", name="新建文件夹", exact=True).click()
        name_form(page, "新建文件夹", "计算机", "创建")
        page.get_by_role("button", name="新建知识树", exact=True).click()
        name_form(page, "新建知识树", "Python", "创建")
        expect(node(page, "Python")).to_be_visible()
        node(page, "Python").click()
        page.keyboard.press("Tab")
        name_form(page, "添加子节点", "变量", "添加")
        node(page, "变量").click()
        page.keyboard.press("Enter")
        name_form(page, "添加同级节点", "函数", "添加")
        node(page, "函数").drag_to(node(page, "变量"))
        expect(page.get_by_role("button", name="折叠 变量", exact=True)).to_be_visible()
        page.get_by_role("button", name="撤销", exact=True).click()
        expect(page.get_by_role("button", name="折叠 变量", exact=True)).to_have_count(0)
        node(page, "变量").click()
        page.get_by_role("button", name="编辑", exact=True).click()
        raw = "值为 $x^2$。\n$$\\frac{1}{2}$$\n<b>HTML</b> 和 # 标题。\n$\\href{https://example.invalid}{x}$"
        page.get_by_role("textbox", name="说明").fill(raw)
        wait_saved(page)
        page.get_by_role("button", name="预览", exact=True).click()
        expect(page.locator("#description-preview .katex")).to_have_count(2)
        expect(page.locator("#description-preview b")).to_have_count(0)
        expect(page.locator("#description-preview a")).to_have_count(0)
        expect(page.locator("#description-preview")).to_contain_text("<b>HTML</b>")
        page.get_by_label("标签", exact=True).fill("基础")
        page.get_by_label("标签", exact=True).press("Enter")
        expect(page.locator(".tag").get_by_text("基础", exact=True)).to_be_visible()
        page.get_by_role("button", name="编辑", exact=True).click()
        description = page.get_by_role("textbox", name="说明")
        page.evaluate("window.kaTest.delay=950")
        description.fill("较早的说明")
        expect(page.locator(".save-indicator")).to_have_text("保存中")
        description.fill(raw)
        expect(description).to_have_value(raw)
        wait_saved(page)
        page.get_by_role("button", name="预览", exact=True).click()

        node(page, "Python").click(button="right")
        page.get_by_role("menuitem", name="折叠整个分支", exact=True).click()
        expect(page.locator(".map-frame .node-button")).to_have_count(1)
        page.keyboard.press("Control+f")
        search_box = heading_dialog(page, "搜索知识")
        search_box.get_by_role("textbox", name="搜索关键词").fill("值为")
        search_box.get_by_role("button").filter(has_text="变量").click()
        expect(node(page, "变量")).to_be_visible()
        expect(page.locator("#description-preview .katex")).to_have_count(2)

        # A failed draft must preserve the typed text and prevent selection.
        page.get_by_role("button", name="编辑", exact=True).click()
        page.evaluate("window.kaTest.fail='验收注入的写入失败'")
        page.get_by_role("textbox", name="说明").fill("失败草稿")
        expect(page.locator(".save-indicator")).to_have_text("保存失败")
        node(page, "Python").click()
        heading_dialog(page, "无法保存编辑").get_by_role("button", name="返回编辑").click()
        expect(page.get_by_role("textbox", name="说明")).to_have_value("失败草稿")
        page.evaluate("window.kaTest.fail=''")
        page.get_by_role("textbox", name="说明").fill(raw + "\n立即提交")
        prepare_picks(page, invalid_file)
        menu(page, "导入 JSON")
        expect(page.locator(".toast")).to_contain_text("format")
        wait_saved(page)
        page.get_by_role("button", name="撤销", exact=True).click()
        expect(page.get_by_role("textbox", name="说明")).to_have_value(raw)
        page.get_by_role("button", name="重做", exact=True).click()
        expect(page.get_by_role("textbox", name="说明")).to_have_value(raw + "\n立即提交")

        # Import a branch under the root, resolving a collision explicitly.
        node(page, "Python").click()
        prepare_picks(page, conflict_file)
        menu(page, "导入 JSON")
        conflict = heading_dialog(page, "确认导入 JSON")
        conflict.locator("input[name='rename-0']").fill("变量分支")
        conflict.get_by_role("button", name="导入", exact=True).click()
        expect(node(page, "变量分支")).to_be_visible()
        expect(node(page, "后代")).to_be_visible()

        prepare_picks(page, theme_file)
        menu(page, "导入 JSON")
        heading_dialog(page, "预览导入的主题").get_by_role("button", name="应用主题").click()
        expect(page.locator(".toast")).to_contain_text("主题已应用")
        for layout in ("right", "left", "both", "down"):
            page.get_by_role("combobox", name="布局方向").select_option(layout)
            page.get_by_role("button", name="适应画布", exact=True).click()
            expect(node(page, "后代")).to_be_visible()
            geometry = page.locator(".map-frame .map-name").evaluate_all("""(nodes) => nodes.map(node => {
                const box = node.getBoundingClientRect()
                return { width: node.offsetWidth, x: box.x, y: box.y, right: box.right, bottom: box.bottom }
            })""")
            assert max(b["width"] for b in geometry) == 232, (layout, geometry)
            for i, a in enumerate(geometry):
                for b in geometry[i + 1:]:
                    assert a["right"] <= b["x"] or b["right"] <= a["x"] or a["bottom"] <= b["y"] or b["bottom"] <= a["y"], (layout, a, b)
        if screenshot:
            page.screenshot(path=screenshot, animations="disabled")
        expect(node(page, "后代").locator(".formula-omitted")).to_be_visible()
        node(page, "后代").click()
        expect(page.locator("#node-name .katex")).to_be_visible()

        prepare_picks(page, exported)
        menu(page, "导出整个知识库")
        expect(page.locator(".toast")).to_contain_text("JSON 已导出")
        package = read_json(exported)
        payload = package["payload"]["items"][0]["value"]["items"][0]["value"]["root"]
        assert payload["children"][0]["description"] == raw + "\n立即提交"
        assert package["formatVersion"] == 1
        prepare_picks(page, exported)
        menu(page, "导出整个知识库")
        heading_dialog(page, "覆盖现有 JSON 文件？").get_by_role("button", name="取消", exact=True).click()
        assert read_json(exported) == package

        menu(page, "立即备份")
        expect(page.locator(".toast")).to_contain_text("手动备份已完成")
        backup_dirs = list((workspace / "backups" / "manual").iterdir())
        manual = next(path for path in backup_dirs if read_json(path / "manifest.json")["kind"] == "manual")
        node(page, "函数").click(button="right")
        page.get_by_role("menuitem", name="删除子树", exact=True).click()
        heading_dialog(page, "删除「函数」？").get_by_role("button", name="删除", exact=True).click()
        expect(node(page, "函数")).to_have_count(0)

        menu(page, "查看和恢复备份")
        backups = heading_dialog(page, "查看工作区备份")
        backups.get_by_text("手动备份", exact=True).click()
        backups.get_by_role("button", name="使用所选备份").click()
        heading_dialog(page, "恢复所选备份？").get_by_role("button", name="恢复工作区", exact=True).click()
        expect(node(page, "函数")).to_be_visible()
        expect(page.get_by_role("button", name="撤销", exact=True)).to_be_disabled()

        menu(page, "关闭工作区")
        expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
        prepare_picks(page, manual, restored)
        page.get_by_role("button", name="从完整备份恢复到新目录").click()
        heading_dialog(page, "从备份恢复到新目录").get_by_role("button", name="恢复并打开").click()
        expect(node(page, "函数")).to_be_visible()
        assert read_json(workspace / "workspace.json")["id"] == read_json(restored / "workspace.json")["id"]
        assert read_json(restored / "config" / "theme.json")["name"] == "极端浅色"
        expect(page.get_by_role("combobox", name="布局方向")).to_have_value("down")
        menu(page, "关闭工作区")
        expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
        assert not external, external
        assert not errors, errors

    with start(playwright, exe, base / "profile-reopen") as page:
        external, errors = instrument(page)
        prepare_picks(page, workspace)
        page.get_by_role("button", name="打开工作区", exact=True).click()
        expect(node(page, "函数")).to_be_visible()
        expect(page.get_by_role("button", name="撤销", exact=True)).to_be_disabled()
        expect(page.get_by_role("combobox", name="布局方向")).to_have_value("down")
        node(page, "函数").click()
        page.get_by_role("button", name="编辑", exact=True).click()
        page.get_by_role("textbox", name="说明").fill("正常关闭时必须提交")
        native_close(page)
        assert not external and not errors, (external, errors)
    with start(playwright, exe, base / "profile-close-check") as page:
        instrument(page)
        prepare_picks(page, workspace)
        page.get_by_role("button", name="打开工作区", exact=True).click()
        expect(node(page, "函数")).to_be_visible()
        node(page, "函数").click()
        expect(page.locator("#description-preview")).to_contain_text("正常关闭时必须提交")
    print("Windows Debug WebView2 smoke passed")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=Path("src-tauri/target/debug/knowatlas.exe"))
    parser.add_argument("--screenshot", type=Path, help="optional screenshot path")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="KnowAtlas-Debug-", ignore_cleanup_errors=True) as directory:
        with sync_playwright() as playwright:
            run(playwright, args.exe.resolve(strict=True), Path(directory), args.screenshot)
