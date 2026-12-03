"""Windows Debug regression checks for native dialogs and v0.1.3 failure boundaries."""

import argparse
import ctypes
import json
import shutil
import sqlite3
import tempfile
from contextlib import closing
from ctypes import wintypes
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from debug_smoke import heading_dialog, instrument, menu, name_form, node, packet, prepare_picks, start, wait_saved, write_json


def records(path):
    with closing(sqlite3.connect(path.joinpath("data", "knowledge.db").as_uri() + "?mode=ro", uri=True)) as db:
        revision = db.execute("SELECT value FROM meta WHERE key='revision'").fetchone()[0]
        return revision, [json.loads(body) for body, in db.execute("SELECT body FROM node")]


def content(path):
    revision, rows = records(path)
    return revision, {row["name"]: row for row in rows}


def seed(page, folder):
    folder.mkdir()
    source = folder.with_suffix(".json")
    branch = {"name": "分支", "description": "原说明 A", "tags": ["保留标签"], "children": [{"name": "后代"}]}
    tree = {"type": "tree", "value": {"root": {"name": "母树", "children": [branch, {"name": "同级"}]}}}
    other = {"type": "tree", "value": {"root": {"name": "第二棵树"}}}
    write_json(source, packet("workspace", {"name": "回归工作区", "items": [tree, other]}))
    prepare_picks(page, source, folder)
    page.get_by_role("button", name="从 JSON 创建工作区").click()
    modal = heading_dialog(page, "从 JSON 创建工作区")
    modal.get_by_role("button", name="选择目录并导入").click()
    expect(node(page, "母树")).to_be_visible()


def undo(page):
    page.get_by_role("button", name="撤销", exact=True).click()


def redo_button(page):
    return page.get_by_role("button", name="重做", exact=True)


def edit_branch(page, value):
    node(page, "分支").click()
    page.get_by_role("button", name="编辑", exact=True).click()
    area = page.get_by_role("textbox", name="说明")
    area.fill(value)
    return area


def delete_from_canvas(page):
    page.locator(".map-frame .canvas").focus()
    page.keyboard.press("Delete")


def native_picker(page, confirm):
    user32 = ctypes.windll.user32
    user32.GetWindowThreadProcessId.argtypes = (wintypes.HWND, ctypes.POINTER(wintypes.DWORD))
    user32.GetWindow.argtypes = (wintypes.HWND, wintypes.UINT)
    user32.GetWindow.restype = wintypes.HWND
    user32.GetClassNameW.argtypes = (wintypes.HWND, wintypes.LPWSTR, ctypes.c_int)
    user32.GetDlgItem.argtypes = (wintypes.HWND, ctypes.c_int)
    user32.GetDlgItem.restype = wintypes.HWND
    user32.PostMessageW.argtypes = (wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    uienum = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    picker = []

    def window_class(handle):
        chars = ctypes.create_unicode_buffer(80)
        user32.GetClassNameW(handle, chars, len(chars))
        return chars.value

    @uienum
    def find_picker(handle, _):
        owner = wintypes.DWORD()
        user32.GetWindowThreadProcessId(handle, ctypes.byref(owner))
        if owner.value == page.ka_test_process.pid and window_class(handle) == "#32770":
            picker.append(handle)
        return True

    for _ in range(60):
        user32.EnumWindows(find_picker, 0)
        if picker:
            break
        page.wait_for_timeout(70)
    assert len(picker) == 1, picker
    handle = picker[0]
    assert user32.GetWindow(handle, 4), "the native dialog has no owner"
    command = 1 if confirm else 2
    assert user32.PostMessageW(handle, 0x0111, command, user32.GetDlgItem(handle, command) or 0), "native selection failed"


def check_native(page, base):
    folder = base / "原生 目录"
    seed(page, folder)
    menu(page, "打开或切换工作区")
    native_picker(page, confirm=False)
    page.wait_for_function("() => window.kaTest.nativePicks.length === 1")
    assert page.evaluate("window.kaTest.nativePicks[0]") is None
    expect(node(page, "母树")).to_be_visible()

    # Observe the real picker result before invoking any command which writes a lock.
    page.evaluate("() => { void window.__TAURI_INTERNALS__.invoke('pick', {kind: 'directory'}) }")
    native_picker(page, confirm=True)
    page.wait_for_function("() => window.kaTest.nativePicks.length === 2")
    selected = page.evaluate("window.kaTest.nativePicks[1]")
    assert selected and Path(selected).resolve() == folder.resolve(), selected
    print("Native folder picker ownership, cancel and explicit path selection passed", flush=True)


def check_edits(page, base):
    folder = base / "drafts"
    seed(page, folder)
    original = content(folder)[1]
    edit_branch(page, "待删除说明 B")
    delete_from_canvas(page)
    deletion = heading_dialog(page, "删除「分支」？")
    expect(deletion).to_contain_text("2 个知识节点")
    deletion.get_by_role("button", name="删除", exact=True).click()
    expect(node(page, "分支")).to_have_count(0)
    undo(page)
    expect(node(page, "分支")).to_be_visible()
    restored = content(folder)[1]
    assert restored["分支"]["description"] == "待删除说明 B"
    assert restored["分支"]["id"] == original["分支"]["id"]
    assert restored["后代"]["id"] == original["后代"]["id"]
    undo(page)
    expect(redo_button(page)).to_be_enabled()
    assert content(folder)[1]["分支"]["description"] == "原说明 A"

    page.evaluate("window.kaTest.fail='保存失败回归用例'")
    area = edit_branch(page, "失败说明 C")
    delete_from_canvas(page)
    failed = heading_dialog(page, "无法保存编辑")
    failed.get_by_role("button", name="返回编辑").click()
    expect(area).to_have_value("失败说明 C")
    expect(node(page, "分支")).to_be_visible()
    assert content(folder)[1]["分支"]["description"] == "原说明 A"

    delete_from_canvas(page)
    heading_dialog(page, "无法保存编辑").get_by_role("button", name="放弃草稿").click()
    deletion = heading_dialog(page, "删除「分支」？")
    page.evaluate("window.kaTest.fail=''")
    deletion.get_by_role("button", name="删除", exact=True).click()
    expect(node(page, "分支")).to_have_count(0)
    undo(page)
    expect(node(page, "分支")).to_be_visible()
    assert content(folder)[1]["分支"]["description"] == "原说明 A"

    edit_branch(page, "前置说明 D")
    delete_from_canvas(page)
    deletion = heading_dialog(page, "删除「分支」？")
    page.evaluate("window.kaTest.fail='仅结构写入失败'")
    deletion.get_by_role("button", name="删除", exact=True).click()
    expect(deletion.get_by_role("alert")).to_have_text("仅结构写入失败")
    assert content(folder)[1]["分支"]["description"] == "前置说明 D"
    deletion.get_by_role("button", name="取消", exact=True).click()
    undo(page)
    expect(page.locator(".toast")).to_contain_text("仅结构写入失败")
    assert content(folder)[1]["分支"]["description"] == "前置说明 D"
    page.evaluate("window.kaTest.fail=''")
    undo(page)
    expect(redo_button(page)).to_be_enabled()
    assert content(folder)[1]["分支"]["description"] == "原说明 A"

    node(page, "分支").click()
    page.evaluate("window.kaTest.fail='标签写入失败'")
    tag = page.get_by_label("标签", exact=True)
    tag.fill("待重试标签")
    tag.press("Enter")
    expect(page.locator(".save-indicator")).to_have_text("保存失败")
    expect(page.get_by_role("button", name="移除标签 待重试标签")).to_be_visible()
    assert content(folder)[1]["分支"]["tags"] == ["保留标签"]
    node(page, "同级").click()
    failed = heading_dialog(page, "无法保存编辑")
    page.evaluate("window.kaTest.fail=''")
    failed.get_by_role("button", name="重试保存").click()
    wait_saved(page)
    assert content(folder)[1]["分支"]["tags"] == ["保留标签", "待重试标签"]
    expect(page.locator("#node-name")).to_have_text("同级")

    node(page, "分支").click()
    page.get_by_role("button", name="编辑", exact=True).click()
    area = page.get_by_role("textbox", name="说明")
    area.press("End")
    page.keyboard.insert_text("局部撤销")
    expect(area).to_have_value("原说明 A局部撤销")
    area.press("Control+z")
    expect(area).to_have_value("原说明 A")
    for i in range(1, 21):
        area.fill(f"第 {i} 次真实保存")
        area.press("Control+s")
        wait_saved(page)
    for i in range(19, 4, -1):
        undo(page)
        expect(area).to_have_value(f"第 {i} 次真实保存")
    expect(page.get_by_role("button", name="撤销", exact=True)).to_be_disabled()
    for i in range(6, 21):
        redo_button(page).click()
        expect(area).to_have_value(f"第 {i} 次真实保存")
    expect(redo_button(page)).to_be_disabled()
    assert content(folder)[1]["分支"]["description"] == "第 20 次真实保存"
    print("Draft failure choices, local text undo, command rollback and the 15-step history passed", flush=True)


def check_exchange(page, base):
    folder = base / "exchange"
    seed(page, folder)
    identity = folder.joinpath("workspace.json")
    original_identity = identity.read_bytes()
    prepare_picks(page, identity)
    menu(page, "导出整个知识库")
    expect(page.locator(".toast")).to_contain_text("受管文件受保护")
    assert identity.read_bytes() == original_identity

    undo(page)
    expect(redo_button(page)).to_be_enabled()
    redo_button(page).click()
    expect(page.locator(".directory-entry[title='母树']")).to_be_visible()
    page.locator(".directory-entry[title='母树']").click()
    edit_branch(page, "临时维护")
    page.get_by_role("button", name="预览", exact=True).click()
    wait_saved(page)
    undo(page)
    expect(redo_button(page)).to_be_enabled()
    original = content(folder)

    bad = base / "bad.json"
    valid = base / "valid.json"
    write_json(bad, packet("tree", {"root": {"name": "不合法", "description": None}}))
    write_json(valid, packet("workspace", {"name": "来源", "items": [
        {"type": "tree", "value": {"root": {"name": "可导入", "children": [{"name": "内部节点"}], "futureKey": 3}}},
    ]}))
    prepare_picks(page, bad)
    menu(page, "导入 JSON")
    expect(page.locator(".toast")).to_contain_text("payload.root.description")
    expect(redo_button(page)).to_be_enabled()
    assert content(folder) == original

    empty = base / "empty.json"
    write_json(empty, packet("workspace", {"name": "空工作区", "items": []}))
    protection = folder / "backups" / "manual"
    previous_backups = set(protection.glob("*/manifest.json"))
    prepare_picks(page, empty)
    menu(page, "导入 JSON")
    confirm = heading_dialog(page, "确认导入 JSON")
    confirm.get_by_role("button", name="导入", exact=True).click()
    expect(page.locator(".toast")).to_contain_text("内容无变更")
    assert content(folder) == original and set(protection.glob("*/manifest.json")) == previous_backups
    expect(redo_button(page)).to_be_enabled()

    collision = base / "skip.json"
    write_json(collision, packet("tree", {"root": {"name": "母树", "children": [{"name": "跳过的孩子"}]}}))
    prepare_picks(page, collision)
    menu(page, "导入 JSON")
    confirm = heading_dialog(page, "确认导入 JSON")
    confirm.get_by_role("checkbox", name="跳过").check()
    expect(confirm).to_contain_text("0 个内容实体 · 0 个新增标签")
    expect(confirm).to_contain_text("共 3 个内容实体")
    confirm.get_by_role("button", name="导入", exact=True).click()
    expect(page.locator(".toast")).to_contain_text("内容无变更")
    assert content(folder) == original
    expect(redo_button(page)).to_be_enabled()

    prepare_picks(page, valid)
    menu(page, "导入 JSON")
    confirm = heading_dialog(page, "确认导入 JSON")
    expect(confirm).to_contain_text("payload.items[0].value.root.futureKey")
    confirm.get_by_role("button", name="取消", exact=True).click()
    expect(redo_button(page)).to_be_enabled()
    assert content(folder) == original

    prepare_picks(page, valid)
    menu(page, "导入 JSON")
    confirm = heading_dialog(page, "确认导入 JSON")
    page.evaluate("window.kaTest.fail='导入事务失败'")
    confirm.get_by_role("button", name="导入", exact=True).click()
    expect(confirm.get_by_role("alert")).to_have_text("导入事务失败")
    expect(redo_button(page)).to_be_enabled()
    assert content(folder) == original
    assert any(folder.joinpath("backups", "manual").iterdir()), "the protective snapshot must survive"
    page.evaluate("window.kaTest.fail=''")
    confirm.get_by_role("button", name="导入", exact=True).click()
    expect(node(page, "内部节点")).to_be_visible()
    undo(page)
    expect(page.locator(".directory-entry[title='可导入']")).to_have_count(0)
    assert set(content(folder)[1]) == set(original[1])
    redo_button(page).click()
    expect(page.locator(".directory-entry[title='可导入']")).to_be_visible()
    assert identity.read_bytes() == original_identity

    menu(page, "立即备份")
    expect(page.locator(".toast")).to_contain_text("手动备份已完成")
    manual = next(path for path in folder.joinpath("backups", "manual").iterdir()
                  if json.loads(path.joinpath("manifest.json").read_text(encoding="utf-8"))["kind"] == "manual")
    external = base / "外部完整备份"
    shutil.copytree(manual, external)
    expected = content(folder)[1]
    undo(page)
    expect(page.locator(".directory-entry[title='可导入']")).to_have_count(0)
    prepare_picks(page, external)
    menu(page, "从外部备份还原…")
    heading_dialog(page, "恢复所选备份？").get_by_role("button", name="恢复工作区").click()
    expect(page.locator(".directory-entry[title='可导入']")).to_be_visible()
    expect(page.get_by_role("button", name="撤销", exact=True)).to_be_disabled()
    assert content(folder)[1] == expected
    assert external.joinpath("manifest.json").read_bytes() == manual.joinpath("manifest.json").read_bytes()
    print("Atomic startup import, export guards, failed import history and external restore passed", flush=True)


def check_display(page, base):
    folder = base / "display"
    cdp = page.context.new_cdp_session(page)
    # A native window taking foreground focus can end WebView composition independently
    # of the editor. Keep this CDP-driven test focused until its explicit commit.
    cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
    page.evaluate("""() => {
        const original = window.fetch.bind(window)
        const composing = new Promise(resolve => { window.kaTest.allowAuto = resolve })
        let started, finished
        window.kaTest.autoWaiting = new Promise(resolve => { started = resolve })
        window.kaTest.autoReturned = new Promise(resolve => { finished = resolve })
        window.kaTest.waitForAuto = phase => Promise.race([window.kaTest[phase],
            new Promise((_, reject) => setTimeout(() => reject(new Error(phase + ' timed out')), 16000))])
        window.fetch = (url, options) => {
            const address = new URL(String(url), location.href)
            if (address.hostname === 'ipc.localhost' && address.pathname === '/backups'
                && JSON.parse(options.body).kind === 'auto') {
                started()
                return composing.then(() => original(url, options)).then(response => {
                    finished()
                    return response
                })
            }
            return original(url, options)
        }
    }""")
    seed(page, folder)
    node(page, "分支").click()
    page.keyboard.press("Alt+3")
    expect(page.locator(".mastery-picker summary")).to_contain_text("L3")
    page.get_by_role("button", name="编辑", exact=True).click()
    area = page.get_by_role("textbox", name="说明")
    area.focus()
    area.press("End")
    # Hold a pre-edit past autosave without depending on the OS candidate window's
    # lifetime. The native WebView composition/commit is tested separately below.
    area.evaluate("""el => {
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
        el.dispatchEvent(new CompositionEvent('compositionstart', {bubbles: true}))
        set.call(el, el.value + 'z')
        el.dispatchEvent(new InputEvent('input', {bubbles: true, inputType:'insertCompositionText', data:'z', isComposing:true}))
    }""")
    expect(page.locator(".save-indicator")).to_have_text("待保存")
    page.wait_for_timeout(650)
    assert content(folder)[1]["分支"]["description"] == "原说明 A"
    area.evaluate("""el => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, '原说明 A')
        el.dispatchEvent(new InputEvent('input', {bubbles: true, inputType:'deleteCompositionText', isComposing:true}))
        el.dispatchEvent(new CompositionEvent('compositionend', {bubbles: true}))
    }""")
    wait_saved(page)
    area.evaluate("""field => {
        window.kaTest.composition = []
        for (const name of ['compositionstart', 'compositionend', 'blur']) {
            field.addEventListener(name, e => window.kaTest.composition.push([e.type, e.data || '']))
        }
    }""")
    page.evaluate("() => window.kaTest.waitForAuto('autoWaiting')")
    cdp.send("Input.imeSetComposition", {"text": "zhong", "selectionStart": 5, "selectionEnd": 5})
    expect(area).to_have_value("原说明 Azhong")
    assert content(folder)[1]["分支"]["description"] == "原说明 A"
    # The scheduler is already waiting. Take the real host snapshot inside this
    # composition, then commit the candidate as soon as the host returns.
    page.evaluate("() => { window.kaTest.allowAuto(); return window.kaTest.waitForAuto('autoReturned') }")
    lifecycle = page.evaluate("window.kaTest.composition")
    assert [e[0] for e in lifecycle] == ["compositionstart"], lifecycle
    assert page.evaluate("document.activeElement.id") == "node-description"
    cdp.send("Input.insertText", {"text": "中"})
    expect(area).to_have_value("原说明 A中")
    expect(page.locator(".backup-indicator")).to_contain_text("自动备份已完成", timeout=16000)
    auto = folder / "backups" / "auto"
    published = [entry.parent for entry in auto.glob("*/manifest.json")
                 if json.loads(entry.read_text(encoding="utf-8"))["snapshotId"] == entry.parent.name]
    assert len(published) == 1, (str(auto), [p.name for p in auto.iterdir()] if auto.exists() else [], published)
    backed_up = content(published[0])[1]["分支"]
    assert backed_up["description"] == "原说明 A", (backed_up, area.input_value(), content(folder)[1]["分支"]["description"])
    assert backed_up["mastery"] == 3
    wait_saved(page)
    assert content(folder)[1]["分支"]["description"] == "原说明 A中"
    cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": False})
    page.get_by_role("button", name="预览", exact=True).click()

    viewport = folder / "state" / "session.json"
    page.get_by_role("button", name="小地图", exact=True).click()
    for ratio in (1.0, 1.5, 2.0):
        cdp.send("Emulation.setDeviceMetricsOverride", {"width": 760, "height": 490, "deviceScaleFactor": ratio, "mobile": False})
        rendered_ratio = page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(devicePixelRatio))))")
        assert abs(rendered_ratio - ratio) < .01
        page.get_by_role("button", name="适应画布", exact=True).click()
        expect(page.get_by_role("button", name="折叠知识目录")).to_be_visible()
        expect(page.get_by_role("button", name="折叠节点属性")).to_be_visible()
        current = page.locator(".map-frame .canvas").bounding_box()
        tool = page.locator(".canvas-tools").bounding_box()
        minimap = page.locator(".minimap").bounding_box()
        assert tool["x"] >= current["x"] and tool["x"] + tool["width"] <= current["x"] + current["width"]
        assert current["y"] <= minimap["y"] < minimap["y"] + minimap["height"] <= tool["y"]
        assert current["x"] <= minimap["x"] and minimap["x"] + minimap["width"] <= current["x"] + current["width"]
        expect(node(page, "分支")).to_be_visible()
    cdp.send("Emulation.clearDeviceMetricsOverride")

    menu(page, "关闭工作区")
    expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
    viewport.write_text("{损坏", encoding="utf-8")
    prepare_picks(page, folder)
    page.get_by_role("button", name="打开工作区", exact=True).click()
    expect(page.locator(".status-error")).to_contain_text("无法读取浏览状态")
    assert content(folder)[1]["分支"]["description"] == "原说明 A中"
    print("WebView composition, desktop controls at 100/150/200% render scales and corrupt-view reopen passed", flush=True)


def check_mastery(page, base):
    folder = base / "mastery"
    seed(page, folder)
    picker = page.locator(".mastery-picker")
    summary = picker.locator("summary")
    expect(summary).to_contain_text("未评估")

    node(page, "母树").click(button="right")
    page.get_by_role("menuitem", name="掌握程度", exact=True).press("ArrowRight")
    page.get_by_role("menuitemradio", name="L4 · 熟练掌握", exact=True).click()
    expect(summary).to_contain_text("L4")
    node(page, "分支").click()
    expect(summary).to_contain_text("未评估")
    summary.click()
    picker.get_by_role("button", name="L2 · 基本理解").click()
    expect(summary).to_contain_text("L2")
    node(page, "后代").click()
    page.keyboard.press("Alt+3")
    expect(summary).to_contain_text("L3")
    undo(page)
    expect(summary).to_contain_text("未评估")
    redo_button(page).click()
    expect(summary).to_contain_text("L3")

    page.evaluate("window.kaTest.fail='等级写入测试失败'")
    node(page, "后代").focus()
    page.keyboard.press("Alt+4")
    failure = heading_dialog(page, "无法保存掌握程度")
    expect(failure).to_contain_text("等级写入测试失败")
    assert content(folder)[1]["后代"]["mastery"] == 3
    failure.get_by_role("button", name="取消", exact=True).click()
    page.evaluate("window.kaTest.fail=''")

    page.get_by_role("button", name="折叠 分支", exact=True).click()
    filter_button = page.get_by_role("button", name="掌握程度筛选", exact=True)
    filter_button.click()
    filters = page.get_by_role("group", name="筛选等级")
    filters.get_by_role("checkbox", name="L4 · 熟练掌握").check()
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 0 个知识节点")
    filter_button.click()
    page.get_by_role("button", name="清空筛选", exact=True).click()
    expect(filter_button).to_have_attribute("aria-description", "当前显示全部等级")
    filter_button.click()
    filters.get_by_role("button", name="全选", exact=True).click()
    expect(filter_button).to_have_attribute("aria-description", "当前显示全部等级")
    filters.get_by_role("button", name="清空", exact=True).click()
    filters.get_by_role("checkbox", name="L3 · 独立运用").check()
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 1 个知识节点")
    expect(page.get_by_role("button", name="展开 分支")).to_have_attribute("data-hidden-match", "true")
    filters.get_by_role("checkbox", name="L2 · 基本理解").check()
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 2 个知识节点")
    filter_button.click()
    expect(node(page, "同级")).to_be_visible()
    page.locator(".directory-entry[title='第二棵树']").click()
    expect(filter_button).to_have_attribute("aria-description", "当前显示全部等级")
    page.get_by_role("button", name="概览", exact=True).click()
    overview = heading_dialog(page, "知识概览")
    counts = overview.locator(".mastery-table tbody tr")
    expect(counts.nth(3).locator("td").first).to_have_text("1")
    overview.get_by_role("combobox", name="掌握程度统计范围").select_option("tree")
    expect(overview.get_by_text("暂无节点", exact=True)).to_be_visible()
    expect(counts.nth(3).locator("td").last).to_have_text("—")
    overview.get_by_role("button", name="关闭", exact=True).last.click()
    page.locator(".directory-entry[title='母树']").click()
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 2 个知识节点")

    page.get_by_role("button", name="概览", exact=True).click()
    overview = heading_dialog(page, "知识概览")
    overview.get_by_role("combobox", name="掌握程度统计范围").select_option("tree")
    counts = overview.locator(".mastery-table tbody tr")
    expect(counts.nth(3).locator("td").first).to_have_text("1")
    expect(counts.nth(4).locator("td").first).to_have_text("0")
    overview.get_by_role("combobox", name="掌握程度统计范围").select_option("branch")
    expect(counts.nth(2).locator("td").last).to_have_text("50.0%")
    expect(counts.nth(3).locator("td").last).to_have_text("50.0%")
    overview.get_by_role("button", name="关闭", exact=True).last.click()

    page.get_by_role("button", name="设置", exact=True).click()
    settings = heading_dialog(page, "外观与布局")
    settings.get_by_text("掌握程度展示", exact=True).click()
    settings.get_by_label("展示模式", exact=True).select_option("level")
    expect(settings.locator(".canvas-mastery")).to_have_count(5)
    settings.get_by_role("button", name="应用设置", exact=True).click()
    expect(node(page, "分支").locator(".canvas-mastery")).to_have_text("L2")

    output = base / "exported.json"
    prepare_picks(page, output)
    menu(page, "导出整个知识库")
    expect(page.locator(".toast")).to_contain_text("JSON 已导出")
    exported = json.loads(output.read_text(encoding="utf-8"))["payload"]["items"][0]["value"]["root"]
    assert exported["mastery"] == 4 and exported["children"][1]["mastery"] is None
    assert exported["children"][0]["children"][0]["mastery"] == 3

    menu(page, "立即备份")
    expect(page.locator(".toast")).to_contain_text("手动备份已完成")
    manual = next(path for path in folder.joinpath("backups", "manual").iterdir()
                  if json.loads(path.joinpath("manifest.json").read_text(encoding="utf-8"))["kind"] == "manual")
    snapshot = content(manual)
    snapshot_theme = manual.joinpath("config", "theme.json").read_bytes()
    node(page, "分支").click()
    node(page, "分支").press("Alt+0")
    expect(summary).to_contain_text("未评估")
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 1 个知识节点")
    prepare_picks(page, manual)
    menu(page, "从外部备份还原…")
    heading_dialog(page, "恢复所选备份？").get_by_role("button", name="恢复工作区").click()
    expect(node(page, "分支").locator(".canvas-mastery")).to_have_text("L2")
    assert content(folder) == snapshot

    menu(page, "关闭工作区")
    expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
    prepare_picks(page, folder)
    page.get_by_role("button", name="打开工作区", exact=True).click()
    expect(filter_button).to_have_attribute("aria-description", "当前显示全部等级")
    expect(node(page, "分支").locator(".canvas-mastery")).to_have_text("L2")
    assert content(folder)[1]["后代"]["mastery"] == 3
    menu(page, "关闭工作区")
    expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
    restored = base / "restored"
    restored.mkdir()
    prepare_picks(page, manual, restored)
    page.get_by_role("button", name="从完整备份恢复到新目录").click()
    heading_dialog(page, "从备份恢复到新目录").get_by_role("button", name="恢复并打开").click()
    expect(node(page, "分支").locator(".canvas-mastery")).to_have_text("L2")
    assert content(restored) == snapshot
    assert restored.joinpath("config", "theme.json").read_bytes() == snapshot_theme
    assert manual.joinpath("config", "theme.json").read_bytes() == snapshot_theme
    print("Mastery editors, filtering, statistics, exchange, reopen and both restore paths passed", flush=True)


def check_mastery_commands(page, base):
    folder = base / "ordered"
    seed(page, folder)
    target = node(page, "分支")
    summary = page.locator(".mastery-picker summary")
    target.click()
    page.evaluate("window.kaTest.delay=750")
    target.press("Alt+2")
    expect(page.locator(".save-indicator")).to_have_text("保存中")
    target.press("Alt+4")
    expect(summary).to_contain_text("L4")
    assert content(folder)[1]["分支"]["mastery"] == 4
    undo(page)
    expect(summary).to_contain_text("L2")
    revision = content(folder)[0]
    target.press("Alt+2")
    expect(redo_button(page)).to_be_enabled()
    assert content(folder)[0] == revision

    target.click()
    page.get_by_role("button", name="编辑", exact=True).click()
    area = page.get_by_role("textbox", name="说明")
    area.press("Alt+3")
    expect(summary).to_contain_text("L2")
    page.evaluate("window.kaTest.fail='说明保存失败'")
    area.fill("评级前的待写说明")
    summary.click()
    page.get_by_role("button", name="L3 · 独立运用", exact=True).click()
    interrupted = heading_dialog(page, "无法保存编辑")
    interrupted.get_by_role("button", name="返回编辑").click()
    expect(area).to_have_value("评级前的待写说明")
    assert content(folder)[1]["分支"]["mastery"] == 2

    page.evaluate("window.kaTest.fail=''")
    summary.click()
    page.get_by_role("button", name="L3 · 独立运用", exact=True).click()
    expect(summary).to_contain_text("L3")
    assert content(folder)[1]["分支"]["description"] == "评级前的待写说明"
    undo(page)
    expect(summary).to_contain_text("L2")
    expect(area).to_have_value("评级前的待写说明")
    undo(page)
    expect(area).to_have_value("原说明 A")
    source = base / "invalid-mastery.json"
    write_json(source, packet("subtree", {"name": "不应导入", "children": [{"name": "非法等级", "mastery": 5}]}))
    area.fill("导入前的说明")
    prepare_picks(page, source)
    menu(page, "导入 JSON")
    expect(page.locator(".toast")).to_contain_text("payload.children[0].mastery")
    expect(redo_button(page)).to_be_disabled()
    after = content(folder)[1]
    assert after["分支"]["description"] == "导入前的说明" and after["分支"]["mastery"] == 2
    assert "不应导入" not in after and "非法等级" not in after
    undo(page)
    expect(area).to_have_value("原说明 A")
    print("Queued mastery edits, no-op history, text focus, and draft and import failure boundaries passed", flush=True)


def check_followup_edits(page, base):
    folder = base / "sequential"
    seed(page, folder)
    target = node(page, "分支")
    summary = page.locator(".mastery-picker summary")
    status = page.locator(".save-indicator")
    tag = page.get_by_label("标签", exact=True)
    target.click()
    tag.fill("待添加标签")

    page.evaluate("window.kaTest.delay=1200")
    target.press("Alt+2")
    expect(status).to_have_text("保存中")
    page.get_by_role("button", name="添加标签", exact=True).click()
    expect(page.locator(".toast")).to_contain_text("请稍后重试标签编辑")
    expect(tag).to_have_value("待添加标签")
    target.press("Control+z")
    expect(redo_button(page)).to_be_enabled()
    expect(summary).to_contain_text("未评估")
    assert content(folder)[1]["分支"]["mastery"] is None

    page.evaluate("window.kaTest.delay=750")
    redo_button(page).click()
    expect(status).to_have_text("保存中")
    target.press("F2")
    name_form(page, "重命名", "新名称", "保存")
    expect(node(page, "新名称")).to_be_visible()
    expect(summary).to_contain_text("L2")
    page.get_by_role("button", name="添加标签", exact=True).click()
    wait_saved(page)
    assert "待添加标签" in content(folder)[1]["新名称"]["tags"]

    target = node(page, "新名称")
    page.evaluate("window.kaTest.delay=750")
    undo(page)
    expect(status).to_have_text("保存中")
    target.press("Control+y")
    wait_saved(page)
    expect(redo_button(page)).to_be_disabled()
    assert "待添加标签" in content(folder)[1]["新名称"]["tags"]

    page.evaluate("window.kaTest.delay=750; window.kaTest.fail='模拟评级保存失败'")
    target.press("Alt+4")
    expect(status).to_have_text("保存中")
    undo(page)
    failure = heading_dialog(page, "无法保存掌握程度")
    page.evaluate("window.kaTest.fail=''")
    failure.get_by_role("button", name="取消", exact=True).click()
    expect(page.locator(".toast")).to_contain_text("后续编辑未执行")
    wait_saved(page)
    after = content(folder)[1]["新名称"]
    assert after["mastery"] == 2 and "待添加标签" in after["tags"]
    print("Queued undo, redo and rename, tag retry, and failed edit cancellation passed", flush=True)


def check_preferences_and_backup(page, base):
    folder = base / "preferences"
    seed(page, folder)
    theme_path = folder / "config" / "theme.json"
    settings_path = folder / "config" / "settings.json"
    original_theme, original_settings = theme_path.read_bytes(), settings_path.read_bytes()
    page.get_by_role("button", name="设置", exact=True).click()
    settings = heading_dialog(page, "外观与布局")
    settings.get_by_role("button", name="深色预设", exact=True).click()
    settings.get_by_label("默认布局").select_option("left")
    page.evaluate("window.kaTest.failPreferences = ['configuration', 'settings']")
    settings.get_by_role("button", name="应用设置", exact=True).click()
    expect(settings.get_by_role("alert")).to_contain_text("测试配置写入失败")
    assert theme_path.read_bytes() == original_theme and settings_path.read_bytes() == original_settings
    settings.get_by_role("button", name="取消", exact=True).click()
    expect(page.locator(".app.dark")).to_have_count(0)

    page.evaluate("window.kaTest.failPreferences = []")
    page.get_by_role("button", name="设置", exact=True).click()
    settings = heading_dialog(page, "外观与布局")
    expect(settings.get_by_label("默认布局")).to_have_value("right")
    settings.get_by_role("button", name="深色预设", exact=True).click()
    settings.get_by_label("默认布局").select_option("left")
    settings.get_by_role("button", name="应用设置", exact=True).click()
    expect(page.locator(".app.dark")).to_be_visible()
    menu(page, "关闭工作区")
    prepare_picks(page, folder)
    page.get_by_role("button", name="打开工作区", exact=True).click()
    expect(page.locator(".app.dark")).to_be_visible()
    page.get_by_role("button", name="设置", exact=True).click()
    settings = heading_dialog(page, "外观与布局")
    expect(settings.get_by_label("默认布局")).to_have_value("left")
    settings.get_by_role("button", name="取消", exact=True).click()

    snapshots = folder / "backups" / "manual"
    view_path = folder / "state" / "session.json"
    saved_view = view_path.read_bytes()
    page.evaluate("window.kaTest.failPreferences = ['view']")
    page.get_by_role("button", name="小地图", exact=True).click()
    menu(page, "立即备份")
    warning = heading_dialog(page, "无法保存浏览状态")
    warning.get_by_role("button", name="取消备份", exact=True).click()
    assert not list(snapshots.glob("*/manifest.json"))
    assert view_path.read_bytes() == saved_view
    menu(page, "立即备份")
    warning.get_by_role("button", name="使用已保存的状态", exact=True).click()
    expect(page.locator(".toast")).to_contain_text("使用了此前保存的浏览状态")
    previous, = snapshots.glob("*/manifest.json")
    assert (previous.parent / "state" / "session.json").read_bytes() == saved_view

    menu(page, "立即备份")
    expect(warning).to_be_visible()
    page.evaluate("window.kaTest.failPreferences = []")
    warning.get_by_role("button", name="重试保存", exact=True).click()
    expect(page.locator(".toast")).to_have_text("手动备份已完成")
    latest, = set(snapshots.glob("*/manifest.json")) - {previous}
    snapshot_view = latest.parent / "state" / "session.json"
    assert json.loads(snapshot_view.read_bytes())["showMinimap"] is True
    assert snapshot_view.read_bytes() == view_path.read_bytes()
    print("Atomic settings apply and reopen, manual backup cancel, saved view and retry passed", flush=True)


def check_mastery_theme(page, base):
    folder = base / "mastery-colors"
    seed(page, folder)
    node(page, "后代").click()
    node(page, "后代").press("F2")
    name_form(page, "重命名", "后代 $\\frac{x^2+y^2+z^2}{a+b+c}$", "保存")
    node(page, "后代").press("Alt+3")
    expect(page.locator(".mastery-picker summary")).to_contain_text("L3")
    persisted = content(folder)
    theme_path = folder / "config" / "theme.json"
    path = base / "theme.json"
    palette = {"unassessed": "#8B95A3", "l3": "#ABCD82"}
    extreme = {"name": "掌握程度极端主题", "canvas": {"background": "#18221F"},
        "node": {"borderWidth": 0, "fontSize": 48, "fill": "#253731", "textColor": "#EDF7F0"},
        "rootNode": {"borderWidth": 0, "fontSize": 48},
        "layout": {"maxNodeWidth": 120, "paddingX": 48, "paddingY": 48, "layerGap": 16, "siblingGap": 4}}
    nodes = page.locator(".map-frame .node-button")
    marks = page.locator(".map-frame .canvas-mastery")

    def apply_theme(payload):
        write_json(path, packet("theme", payload))
        prepare_picks(page, path)
        menu(page, "导入 JSON")
        preview = heading_dialog(page, "预览导入的主题")
        preview.get_by_role("button", name="应用主题", exact=True).click()
        expect(preview).not_to_be_visible()

    cdp = page.context.new_cdp_session(page)
    cdp.send("Emulation.setDeviceMetricsOverride", {"width": 760, "height": 490, "deviceScaleFactor": 2, "mobile": False})
    for mode in ("dot", "none", "border", "level"):
        apply_theme({**extreme, "mastery": {"display": mode, "colors": palette}})
        expect(page.locator(f'.map-frame [data-mastery-display="{mode}"]')).to_have_count(4)
        expect(marks).to_have_count(4 if mode in ("dot", "level") else 0)
        if mode == "border":
            expect(nodes.locator("span.map-name").first).to_have_css("border-top-width", "0px")
            expect(node(page, "后代")).to_have_class("node-button selected mastery-border-halo")
        if mode in ("border", "level"):
            for orientation in ("right", "left", "both", "down"):
                page.get_by_role("combobox", name="布局方向").select_option(orientation)
                page.get_by_role("button", name="适应画布", exact=True).click()
                bounds = page.locator(".map-frame .map-node").evaluate_all("""elements => elements.map(element => {
                    const rect = element.getBoundingClientRect()
                    return [rect.left, rect.top, rect.right, rect.bottom]
                })""")
                for i, a in enumerate(bounds):
                    for b in bounds[i+1:]:
                        assert a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1], (mode, orientation, a, b)
                expect(node(page, "后代").locator(".katex")).to_have_count(1)
    cdp.send("Emulation.clearDeviceMetricsOverride")

    saved = theme_path.read_bytes()
    for invalid, field in [(None, "mastery"), ({"display": "unknown"}, "mastery.display"),
                           ({"colors": None}, "mastery.colors"), ({"colors": {"l3": "#XYZ"}}, "mastery.colors.l3")]:
        write_json(path, packet("theme", {"name": "无效主题", "mastery": invalid}))
        prepare_picks(page, path)
        menu(page, "导入 JSON")
        expect(page.locator(".toast")).to_contain_text("payload." + field)
        assert theme_path.read_bytes() == saved

    exported = base / "mas-theme-export.json"
    prepare_picks(page, exported)
    menu(page, "导出主题")
    expect(page.locator(".toast")).to_contain_text("JSON 已导出")
    payload = json.loads(exported.read_text(encoding="utf-8"))["payload"]
    assert payload["mastery"]["colors"]["l3"] == palette["l3"]
    apply_theme({"name": "只含基础字段"})
    expect(page.locator('.map-frame [data-mastery-display="dot"]')).to_have_count(4)
    assert json.loads(theme_path.read_bytes())["mastery"]["colors"]["l3"] == "#16A34A"
    apply_theme(payload)
    assert theme_path.read_bytes() == saved and content(folder) == persisted
    print("Mastery themes, zero-width outlines, four layouts at 200%, defaults and theme round-trip passed", flush=True)


def check_hierarchy(page, base):
    folder = base / "hierarchy"
    folder.mkdir()
    prepare_picks(page, folder)
    page.get_by_role("button", name="创建工作区", exact=True).click()
    name_form(page, "创建工作区", "层级复测", "创建")
    for name in ("算法", "专题"):
        page.get_by_role("button", name="新建文件夹", exact=True).click()
        name_form(page, "新建文件夹", name, "创建")
    page.get_by_role("button", name="新建知识树", exact=True).click()
    name_form(page, "新建知识树", "原知识树", "创建")
    summary = page.locator(".mastery-picker summary")
    selected = page.locator(".map-frame .node-button.selected")
    expect(selected).to_have_attribute("title", "原知识树")
    revision = content(folder)[0]
    selected.press("Tab")
    heading_dialog(page, "添加子节点").get_by_role("button", name="取消", exact=True).click()
    assert content(folder)[0] == revision
    selected.press("Alt+4")
    expect(summary).to_contain_text("L4")
    for depth in range(1, 12):
        title = f"第{depth:02}层"
        selected.press("Tab")
        name_form(page, "添加子节点", title, "添加")
        expect(selected).to_have_attribute("title", title)
        expect(summary).to_contain_text("未评估")
        if depth == 1:
            selected.press("Alt+2")
            expect(summary).to_contain_text("L2")
        elif depth == 11:
            selected.press("Alt+3")
            expect(summary).to_contain_text("L3")
    before = content(folder)[1]
    assert before["原知识树"]["mastery"] == 4
    assert before["第11层"]["parentId"] == before["第10层"]["id"]

    page.locator(".breadcrumbs").get_by_role("button", name="专题", exact=True).click()
    page.get_by_role("button", name="新建知识树", exact=True).click()
    name_form(page, "新建知识树", "目标知识树", "创建")
    filter_button = page.get_by_role("button", name="掌握程度筛选", exact=True)
    filter_button.click()
    page.get_by_role("checkbox", name="L3 · 独立运用").check()
    filter_button.click()
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 0 个知识节点")
    receiver = content(folder)[1]["目标知识树"]

    page.get_by_role("button", name="搜索知识").click()
    search = heading_dialog(page, "搜索知识").get_by_role("textbox", name="搜索关键词")
    search.fill("第01层")
    search.press("Enter")
    expect(selected).to_have_attribute("title", "第01层")
    expect(selected).to_be_focused()
    frame = page.locator(".map-frame .canvas").bounding_box()
    box = selected.locator("..").bounding_box()
    assert all(abs(frame[axis] + frame[size] / 2 - box[axis] - box[size] / 2) < 3
               for axis, size in [("x", "width"), ("y", "height")]), (frame, box)
    selected.click(button="right")
    page.get_by_role("menuitem", name="移动至…", exact=True).click()
    move_dialog = heading_dialog(page, "移动至")
    options = move_dialog.locator("select[name=destination]")
    expect(options.locator("option", has_text="第11层")).to_have_count(0)
    options.select_option(receiver["id"])
    move_dialog.get_by_role("button", name="移动", exact=True).click()
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 1 个知识节点")
    moved = content(folder)[1]
    for title in (f"第{depth:02}层" for depth in range(1, 12)):
        assert moved[title]["id"] == before[title]["id"]
        assert moved[title]["mastery"] == before[title]["mastery"]
        assert moved[title]["treeId"] == receiver["treeId"]
    undo(page)
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 0 个知识节点")
    redo_button(page).click()
    expect(filter_button).to_have_attribute("aria-description", "全树匹配 1 个知识节点")

    page.locator(".directory-entry[title='目标知识树']").click(button="right")
    page.get_by_role("menuitem", name="复制至…", exact=True).click()
    copy = heading_dialog(page, "复制至")
    copy.get_by_role("button", name="复制", exact=True).click()
    expect(page.locator(".directory-entry[title='目标知识树 副本']")).to_be_visible()
    _, data = records(folder)
    copy_id = next(row["treeId"] for row in data if row["name"] == "目标知识树 副本")
    copied = {row["name"]: row for row in data if row["treeId"] == copy_id and row["parentId"]}
    assert len(copied) == 11
    for title, row in copied.items():
        assert row["id"] != moved[title]["id"] and row["mastery"] == moved[title]["mastery"]
    page.locator(".breadcrumbs").get_by_role("button", name="算法", exact=True).click()
    page.locator(".folder-mastery summary").click()
    distribution = page.locator(".folder-mastery .mastery-table tbody tr")
    expect(distribution.nth(2).locator("td").first).to_have_text("2")
    expect(distribution.nth(3).locator("td").first).to_have_text("2")
    expect(distribution.nth(4).locator("td").first).to_have_text("0")
    page.locator(".directory-entry[title='算法']").click(button="right")
    page.get_by_role("menuitem", name="复制至…", exact=True).click()
    heading_dialog(page, "复制至").get_by_role("button", name="复制", exact=True).click()
    expect(page.get_by_role("heading", name="算法 副本")).to_be_visible()
    page.locator(".folder-mastery summary").click()
    expect(distribution.nth(2).locator("td").first).to_have_text("2")
    expect(distribution.nth(3).locator("td").first).to_have_text("2")
    print("Nested folders, 11 levels, cross-tree move and copy, ancestry guards and folder mastery totals passed", flush=True)


def check_breadcrumb_formula(page, base):
    folder = base / "formula-path"
    folder.mkdir()
    source = folder.with_suffix(".json")
    name = "性能样本 $f(x)$"
    write_json(source, packet("workspace", {"name": "路径栏复测", "items": [
        {"type": "folder", "value": {"name": "数学与逻辑", "items": [
            {"type": "tree", "value": {"root": {"name": name}}}
        ]}}
    ]}))
    prepare_picks(page, source, folder)
    page.get_by_role("button", name="从 JSON 创建工作区").click()
    heading_dialog(page, "从 JSON 创建工作区").get_by_role("button", name="选择目录并导入").click()
    directory = page.locator(f'.directory-entry[title="{name}"]')
    directory.click()
    path = page.locator(f'.breadcrumbs button[title="{name}"]')
    header = page.locator(".breadcrumb-bar")

    def check_inline(element):
        glyphs = element.locator(".katex-html .mathnormal, .katex-html .mopen, .katex-html .mclose")
        expect(glyphs).to_have_count(4)
        boxes = glyphs.evaluate_all("""elements => elements.map(element => {
            const box = element.getBoundingClientRect()
            return { x: box.left, y: box.top, bottom: box.bottom, display: getComputedStyle(element).display }
        })""")
        for first, second in zip(boxes, boxes[1:]):
            assert first["x"] < second["x"] and abs(first["y"] - second["y"]) < 4, boxes
        assert all(box["display"] != "flex" for box in boxes), boxes
        return boxes

    cdp = page.context.new_cdp_session(page)
    for ratio in (None, 1, 2):
        if ratio is not None:
            cdp.send("Emulation.setDeviceMetricsOverride", {"width": 760, "height": 490, "deviceScaleFactor": ratio, "mobile": False})
        page.evaluate("() => document.fonts.ready")
        frame = header.bounding_box()
        check_inline(directory)
        for box in check_inline(path):
            assert frame["y"] <= box["y"] < box["bottom"] <= frame["y"] + frame["height"], (frame, box)
    cdp.send("Emulation.clearDeviceMetricsOverride")
    print("Directory and breadcrumb f(x) stay inline in the Debug window and at narrow 100/200% render scales", flush=True)


def navigation_fixture(page, folder):
    folder.mkdir()
    tree = {"name": "图论", "children": [
        {"name": "图的表示", "children": [{"name": "邻接矩阵"}, {"name": "邻接表"}]},
        {"name": "图的遍历", "children": [
            {"name": "广度优先搜索", "description": "用队列逐层访问节点。无权图中，首次到达一个顶点时得到从起点到它的最短距离。",
             "tags": ["图算法", "搜索"], "children": [{"name": "队列", "children": [{"name": "入队时标记"}]}]},
            {"name": "深度优先搜索"}]},
        {"name": "最短路径", "children": [{"name": "松弛操作 $d(v)$"}, {"name": "Dijkstra 算法"}]},
        {"name": "最小生成树", "children": [{"name": "Prim 算法"}, {"name": "Kruskal 算法"}]}]}
    index_tree = {"name": "索引样本", "children": [{"name": f"检索示例 {i:02}"} for i in range(60)]}
    source = folder.with_suffix(".json")
    write_json(source, packet("workspace", {"name": "算法笔记", "items": [
        {"type": "tree", "value": {"root": tree}}, {"type": "tree", "value": {"root": index_tree}}]}))
    prepare_picks(page, source, folder)
    page.get_by_role("button", name="从 JSON 创建工作区").click()
    heading_dialog(page, "从 JSON 创建工作区").get_by_role("button", name="选择目录并导入").click()
    expect(node(page, "图论")).to_be_visible()


def check_navigation(page, base):
    folder = base / "canvas"
    navigation_fixture(page, folder)
    original = content(folder)
    toggle = page.get_by_role("button", name="小地图", exact=True)
    expect(toggle).to_have_attribute("aria-pressed", "false")
    expect(node(page, "入队时标记")).to_have_count(0)

    def search():
        page.keyboard.press("Control+f")
        return heading_dialog(page, "搜索知识").get_by_role("textbox", name="搜索关键词")

    field = search()
    field.fill("没有这个词")
    field.press("Enter")
    expect(page.locator(".results-count")).to_have_text("0 条结果")
    field.fill("入队时标记")
    field.press("Enter")
    selected = node(page, "入队时标记")
    expect(selected).to_be_focused()
    expect(selected).to_have_attribute("aria-pressed", "true")
    assert page.locator(".selection-trail").get_attribute("d").count("M") == 4
    toggle.click()
    surface = page.get_by_role("button", name="小地图导航")
    canvas = page.locator(".map-frame .canvas")
    world = page.locator(".map-frame .canvas-world")
    page.get_by_role("button", name="适应画布").click()
    expect(surface.locator(".minimap-trail")).to_have_attribute("d", page.locator(".selection-trail").get_attribute("d"))
    page.get_by_role("button", name="折叠 广度优先搜索").click()
    expect(page.locator(".minimap header span")).to_have_text("13 / 15")
    expect(selected).to_have_count(0)
    page.get_by_role("button", name="展开 广度优先搜索").click()
    expect(page.locator(".minimap header span")).to_have_text("15 / 15")
    field = search()
    field.fill("入队时标记")
    field.press("Enter")
    expect(selected).to_be_focused()

    def camera():
        return world.evaluate("el => {const m = new DOMMatrix(getComputedStyle(el).transform); return [m.e, m.f, m.a]}")

    def is_centered(target):
        frame, box = canvas.bounding_box(), target.locator("..").bounding_box()
        for axis, size in [("x", "width"), ("y", "height")]:
            assert abs(frame[axis] + frame[size] / 2 - box[axis] - box[size] / 2) < 3, (frame, box)

    # Ctrl+wheel keeps the world point under the pointer at the same screen position.
    frame = canvas.bounding_box()
    anchor = (41, 49)
    before = camera()
    zoom_text = page.locator(".canvas-tools .zoom").inner_text()
    page.mouse.move(frame["x"] + anchor[0], frame["y"] + anchor[1])
    page.keyboard.down("Control")
    try:
        page.mouse.wheel(0, -150)
    finally:
        page.keyboard.up("Control")
    expect(page.locator(".canvas-tools .zoom")).not_to_have_text(zoom_text)
    after = camera()
    assert after[2] > before[2]
    for i in (0, 1):
        assert abs((anchor[i] - before[i]) / before[2] - (anchor[i] - after[i]) / after[2]) < .1, (before, after)
    page.get_by_role("button", name="适应画布").click()

    # A canceled background pan rolls back its transient camera and preserves selection.
    frame = canvas.bounding_box()
    x, y = frame["x"] + 6, frame["y"] + 6
    initial = camera()
    canvas.evaluate("el => el.addEventListener('pointerdown', e => el.dataset.testPointer = e.pointerId, {once:true})")
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 30, y + 20, steps=3)
    assert camera() != initial
    canvas.dispatch_event("pointercancel", {"pointerId": int(canvas.get_attribute("data-test-pointer"))})
    page.mouse.up()
    assert camera() == initial
    expect(selected).to_have_attribute("aria-pressed", "true")

    # Each orientation, including left of the root, uses the same map-to-world conversion.
    for direction in ("left", "both", "down", "right"):
        page.get_by_role("combobox", name="布局方向").select_option(direction)
        surface.press("Home")
        is_centered(node(page, "图论"))
        canvas_zoom = camera()[2]
        point = surface.locator(".minimap-selection").bounding_box()
        page.mouse.click(point["x"] + point["width"] / 2, point["y"] + point["height"] / 2)
        # Mouse coordinates are rounded to client pixels, then projected to world units.
        frame, box = canvas.bounding_box(), selected.locator("..").bounding_box()
        assert abs(frame["x"] + frame["width"] / 2 - box["x"] - box["width"] / 2) < 10
        assert abs(frame["y"] + frame["height"] / 2 - box["y"] - box["height"] / 2) < 10
        assert camera()[2] == canvas_zoom

    # Grabbing inside the viewport moves the camera relative to the grab point.
    surface.press("Home")
    root_mark = surface.locator(".minimap-root").bounding_box()
    x, y = root_mark["x"] + root_mark["width"] / 2, root_mark["y"] + root_mark["height"] / 2
    initial = camera()
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 13, y + 7, steps=4)
    page.mouse.up()
    after = camera()
    assert after[0] < initial[0] and after[1] < initial[1] and after[2] == initial[2]
    expect(selected).to_have_attribute("aria-pressed", "true")
    surface.press("Enter")
    is_centered(selected)

    # Moving well off the tree must still allow keyboard navigation back into view.
    for _ in range(7):
        surface.press("ArrowRight")
    canvas.focus()
    page.keyboard.press("ArrowLeft")
    current = canvas.locator(".node-button.selected")
    expect(current).to_be_focused()
    assert current.get_attribute("title") != "入队时标记"
    frame, box = canvas.bounding_box(), current.bounding_box()
    for axis, size in [("x", "width"), ("y", "height")]:
        assert frame[axis] <= box[axis] and box[axis] + box[size] <= frame[axis] + frame[size], (frame, box)
    page.keyboard.press("Escape")
    expect(current).to_have_count(0)
    page.keyboard.press("ArrowRight")
    expect(node(page, "图论")).to_be_focused()

    field = search()
    field.fill("检索示例")
    field.press("ArrowDown")
    results = page.locator(".result")
    expect(results.first).to_be_focused()
    results.first.press("ArrowUp")
    expect(field).to_be_focused()
    expect(results).to_have_count(50)
    results.nth(49).press("ArrowDown")
    expect(results).to_have_count(60)
    expect(results.nth(50)).to_be_focused()
    results.nth(50).press("Enter")
    expect(node(page, "检索示例 50")).to_be_focused()
    expect(surface).to_be_visible()
    assert content(folder) == original
    menu(page, "关闭工作区")
    expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
    prepare_picks(page, folder)
    page.get_by_role("button", name="打开工作区", exact=True).click()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    expect(node(page, "检索示例 50")).to_have_attribute("aria-pressed", "true")
    toggle.click()
    expect(surface).to_have_count(0)
    expect(page.get_by_role("button", name="撤销", exact=True)).to_be_disabled()
    print("Minimap click/drag, all layouts, saved preference, ancestry path, keyboard reveal and search pagination passed", flush=True)


def check_ranked_search_and_fallback(page, base):
    folder = base / "search"
    folder.mkdir()
    source = folder.with_suffix(".json")
    root = {"name": "专题", "description": "专题根节点说明", "tags": ["根标签"]}
    matches = {"name": "小专题总览", "children": [
        {"name": "备注", "description": "按专题整理"}, {"name": "专题入门"}]}
    nested = {"type": "folder", "value": {"name": "算法", "items": [
        {"type": "folder", "value": {"name": "练习", "items": [{"type": "tree", "value": {"root": root}}]}}]}}
    write_json(source, packet("workspace", {"name": "目录导航", "items": [
        {"type": "tree", "value": {"root": matches}}, nested,
        {"type": "folder", "value": {"name": "专题", "items": []}}]}))
    prepare_picks(page, source, folder)
    page.get_by_role("button", name="从 JSON 创建工作区").click()
    heading_dialog(page, "从 JSON 创建工作区").get_by_role("button", name="选择目录并导入").click()
    expect(node(page, "小专题总览")).to_be_visible()

    def search():
        page.keyboard.press("Control+f")
        return heading_dialog(page, "搜索知识")

    dialog = search()
    keyword = dialog.get_by_role("textbox", name="搜索关键词")
    results = dialog.locator(".result")
    keyword.fill("专题")
    expect(results.locator(".result-name")).to_have_text(["专题", "专题", "专题入门", "小专题总览", "备注"])
    assert set(results.locator(".result-kind").all_text_contents()[:2]) == {"知识树", "文件夹"}
    exact_tree = results.filter(has=page.locator(".result-snippet", has_text="专题根节点说明"))
    expect(exact_tree.locator(".result-kind")).to_have_text("知识树")
    dialog.get_by_role("combobox", name="标签").select_option("根标签")
    expect(results.locator(".result-kind")).to_have_text(["节点"])
    dialog.get_by_role("combobox", name="标签").select_option("")
    keyword.fill("根节点说明")
    expect(results.locator(".result-kind")).to_have_text(["节点"])
    keyword.press("Enter")
    expect(node(page, "专题")).to_be_focused()

    def delete_directory(title):
        page.locator(f'.directory-entry[title="{title}"]').click(button="right")
        page.get_by_role("menuitem", name="删除", exact=True).click()
        heading_dialog(page, f"删除「{title}」？").get_by_role("button", name="删除", exact=True).click()
        expect(page.locator(".folder-page h1")).to_have_text("算法")
        expect(page.locator('.directory-entry[title="算法"]')).to_have_attribute("aria-current", "page")

    delete_directory("练习")
    undo(page)
    exercise = page.locator('.directory-entry[title="练习"]')
    exercise.click()
    expect(page.locator(".folder-page h1")).to_have_text("练习")
    delete_directory("练习")
    print("Ranked search, root-title deduplication, and nearest surviving directory passed", flush=True)


def check_persistence(page, base):
    folder = base / "persistent"
    seed(page, folder)
    page.get_by_role("combobox", name="布局方向").select_option("left")
    page.get_by_role("button", name="折叠 分支", exact=True).click()
    page.get_by_role("button", name="放大", exact=True).click()
    expect(node(page, "后代")).to_have_count(0)
    page.locator(".directory-entry[title='第二棵树']").click()
    expect(node(page, "第二棵树")).to_be_visible()
    page.get_by_role("combobox", name="布局方向").select_option("down")
    page.evaluate("window.kaTest.viewDelay=500")
    page.locator(".directory-entry[title='母树']").click()
    page.locator(".directory-entry[title='第二棵树']").click()
    # Let the deliberately delayed prior view write finish before checking the last click.
    page.wait_for_timeout(700)
    expect(node(page, "第二棵树")).to_be_visible()
    expect(page.get_by_role("combobox", name="布局方向")).to_have_value("down")
    page.locator(".directory-entry[title='母树']").click()
    expect(page.get_by_role("combobox", name="布局方向")).to_have_value("left")
    expect(page.locator(".canvas-tools .zoom")).to_have_text("120%")
    expect(node(page, "后代")).to_have_count(0)

    menu(page, "立即备份")
    expect(page.locator(".toast")).to_contain_text("手动备份已完成")
    tap = folder / "backups" / "manual"
    original_snapshot = next(path for path in tap.iterdir() if path.joinpath("manifest.json").is_file())
    detached_backup = base / "detached"
    shutil.copytree(original_snapshot, detached_backup)
    manifest = detached_backup.joinpath("manifest.json").read_bytes()
    menu(page, "关闭工作区")
    expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()

    copy = base / "migrated"
    shutil.copytree(folder, copy)
    assert content(copy) == content(folder)
    held = base / "original-unavailable"
    assert held.resolve().is_relative_to(base.resolve()) and folder.resolve().is_relative_to(base.resolve())
    folder.rename(held)
    prepare_picks(page, copy)
    page.get_by_role("button", name="打开工作区", exact=True).click()
    expect(node(page, "母树")).to_be_visible()
    expect(page.get_by_role("combobox", name="布局方向")).to_have_value("left")
    expect(node(page, "后代")).to_have_count(0)
    page.locator(".directory-entry[title='第二棵树']").click()
    expect(page.get_by_role("combobox", name="布局方向")).to_have_value("down")

    menu(page, "关闭工作区")
    expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
    target = base / "independent-recovery"
    target.mkdir()
    prepare_picks(page, detached_backup, target)
    page.get_by_role("button", name="从完整备份恢复到新目录").click()
    heading_dialog(page, "从备份恢复到新目录").get_by_role("button", name="恢复并打开").click()
    expect(node(page, "母树")).to_be_visible()
    expect(page.get_by_role("combobox", name="布局方向")).to_have_value("left")
    assert content(target) == content(held) == content(detached_backup)
    assert detached_backup.joinpath("manifest.json").read_bytes() == manifest
    assert not folder.exists()
    print("Per-tree state, closed directory migration and independent restore without the original path passed", flush=True)


def check_scoped_mastery_search(page, base):
    folder = base / "review"
    folder.mkdir()
    source = base / "review.json"

    def tree(root):
        return {"type": "tree", "value": {"root": root}}

    course = {"type": "folder", "value": {"name": "课程", "items": [
        tree({"name": "矩阵专题", "mastery": 2, "children": [
            {"name": "矩阵", "mastery": 2, "children": [
                {"name": "消元法", "description": "高斯消元", "tags": ["核心"], "mastery": 2},
                {"name": "例题"}]}]}),
        tree({"name": "数值分析", "children": [{"name": "迭代法", "mastery": 2}]})]}}
    write_json(source, packet("workspace", {"name": "等级检索", "items": [
        course, tree({"name": "课外", "children": [{"name": "另一种方法", "mastery": 2}]})]}))
    prepare_picks(page, source, folder)
    page.get_by_role("button", name="从 JSON 创建工作区").click()
    heading_dialog(page, "从 JSON 创建工作区").get_by_role("button", name="选择目录并导入").click()
    page.locator(".folder-mastery summary").click()
    page.get_by_role("button", name="查找L2 基本理解的节点").click()
    search = heading_dialog(page, "搜索知识")
    scope = search.get_by_label("范围")
    level = search.get_by_label("掌握程度")
    results = search.locator(".result")
    expect(scope).to_have_value("folder")
    expect(level).to_have_value("l2")
    expect(results).to_have_count(3)
    assert set(results.locator(".result-name").all_text_contents()) == {"矩阵", "消元法", "迭代法"}
    scope.select_option("workspace")
    expect(results).to_have_count(4)
    search.get_by_label("标签").select_option("核心")
    field = search.get_by_role("textbox", name="搜索关键词")
    field.fill("高斯")
    expect(results.locator(".result-snippet")).to_have_text("高斯消元")
    field.press("Enter")
    expect(node(page, "消元法")).to_be_focused()
    page.locator('.node-button[title="矩阵"]').click()
    page.get_by_role("button", name="概览", exact=True).click()
    overview = heading_dialog(page, "知识概览")
    overview.get_by_label("掌握程度统计范围").select_option("branch")
    overview.get_by_role("button", name="查找未评估的节点").click()
    expect(search).to_be_visible()
    expect(scope).to_have_value("branch")
    expect(level).to_have_value("unassessed")
    expect(results.locator(".result-name")).to_have_text(["例题"])
    scope.select_option("tree")
    level.select_option("l2")
    expect(results).to_have_count(2)
    scope.select_option("workspace")
    results.filter(has_text="另一种方法").click()
    expect(node(page, "另一种方法")).to_be_focused()
    print("Mastery drill-down, combined filters, root exclusion and cross-tree location passed", flush=True)


def check_outline_workflow(page, base):
    folder = base / "outlines"
    seed(page, folder)
    toggle = page.get_by_role("button", name="当前树大纲", exact=True)
    expect(toggle).to_have_attribute("aria-expanded", "false")
    page.get_by_role("button", name="折叠 分支", exact=True).click()
    toggle.click()
    outline = page.get_by_role("tree", name="大纲节点")
    leaf = outline.get_by_role("treeitem", name="后代", exact=True)
    leaf.click()
    expect(node(page, "后代")).to_be_focused()
    expect(leaf).to_have_attribute("aria-selected", "true")
    outline.focus()
    outline.press("Delete")
    expect(page.get_by_role("dialog")).to_have_count(0)
    outline.press("End")
    outline.press("Enter")
    expect(node(page, "同级")).to_be_focused()
    outline.get_by_role("button", name="折叠大纲分支 分支", exact=True).click()
    expect(leaf).to_have_count(0)
    expect(node(page, "后代")).to_be_visible()
    node(page, "分支").click()
    node(page, "后代").click()
    expect(leaf).to_have_attribute("aria-selected", "true")

    parent = node(page, "分支")
    parent.click()
    parent.press("Alt+3")
    expect(page.locator(".mastery-picker summary")).to_contain_text("L3")
    page.get_by_role("button", name="编辑", exact=True).click()
    desc = "行内 $\\alpha_n$ 和独立公式\n$$\nf(x) = x^2\n$$"
    page.get_by_role("textbox", name="说明").fill(desc)
    page.get_by_role("button", name="预览", exact=True).click()
    wait_saved(page)
    before = content(folder)[1]
    parent.click(button="right")
    page.get_by_role("menuitem", name="粘贴缩进大纲", exact=True).click()
    paste = heading_dialog(page, "粘贴缩进大纲")
    field = paste.get_by_role("textbox")
    field.fill("新节点\n后代")
    expect(paste.get_by_role("alert")).to_contain_text("第 2 行")
    paste.get_by_role("button", name="添加节点").click()
    expect(paste).to_be_visible()
    assert content(folder)[1] == before
    field.fill("- 积分 $I$\n  - 定理\n    - 例题\n  - 练习\n- 复习")
    expect(paste.locator(".paste-preview li")).to_have_count(5)
    page.evaluate("window.kaTest.fail='大纲保存失败'")
    paste.get_by_role("button", name="添加节点").click()
    expect(paste.get_by_role("alert")).to_contain_text("大纲保存失败")
    assert content(folder)[1] == before
    page.evaluate("window.kaTest.fail=''")
    paste.get_by_role("button", name="添加节点").click()
    expect(paste).not_to_be_visible()
    inserted = content(folder)[1]
    assert inserted["例题"]["parentId"] == inserted["定理"]["id"]
    assert inserted["练习"]["parentId"] == inserted["积分 $I$"]["id"]
    assert inserted["复习"]["parentId"] == before["分支"]["id"]
    assert all(inserted[name]["mastery"] is None for name in inserted.keys() - before.keys())
    undo(page)
    wait_saved(page)
    assert content(folder)[1] == before
    redo_button(page).click()
    wait_saved(page)
    assert content(folder)[1] == inserted
    page.get_by_role("button", name="折叠 分支", exact=True).click()
    expect(node(page, "例题")).to_have_count(0)

    output = base / "分支.md"
    prepare_picks(page, output)
    parent.click(button="right")
    page.get_by_role("menuitem", name="导出 Markdown 大纲", exact=True).click()
    expect(page.locator(".toast")).to_contain_text("Markdown 已导出")
    md = output.read_text(encoding="utf-8")
    assert md.startswith("# 分支\n") and "L3 · 独立运用" in md and "标签：保留标签" in md
    assert "$\\alpha_n$" in md and "> $$\n> f(x) = x^2\n> $$" in md
    assert "- 积分 $I$\n" in md and "\n    - 例题\n" in md and "同级" not in md
    prepare_picks(page, output)
    page.locator('.directory-entry[title="母树"]').click(button="right")
    page.get_by_role("menuitem", name="导出 Markdown 大纲", exact=True).click()
    heading_dialog(page, "覆盖现有 Markdown 文件？").get_by_role("button", name="取消", exact=True).click()
    assert output.read_text(encoding="utf-8") == md
    prepare_picks(page, output)
    page.locator('.directory-entry[title="母树"]').click(button="right")
    page.get_by_role("menuitem", name="导出 Markdown 大纲", exact=True).click()
    heading_dialog(page, "覆盖现有 Markdown 文件？").get_by_role("button", name="覆盖", exact=True).click()
    expect(page.get_by_role("dialog")).to_have_count(0)
    expect(page.locator(".operation-indicator")).not_to_be_visible()
    whole = output.read_text(encoding="utf-8")
    assert whole.startswith("# 母树\n") and "- 同级\n" in whole and "第二棵树" not in whole, whole
    menu(page, "关闭工作区")
    prepare_picks(page, folder)
    page.get_by_role("button", name="打开工作区", exact=True).click()
    expect(toggle).to_have_attribute("aria-expanded", "true")
    expect(outline.get_by_role("treeitem", name="例题")).to_be_visible()
    print("Outline navigation, paste preview and rollback, one-step undo, and Markdown exports passed", flush=True)


def check_backup_copy(page, base):
    folder = base / "original"
    seed(page, folder)
    expect(page.locator(".backup-indicator")).to_contain_text("自动备份已完成", timeout=16000)
    menu(page, "立即备份")
    expect(page.locator(".toast")).to_contain_text("手动备份已完成")
    manifests = folder / "backups" / "manual"
    original, = manifests.glob("*/manifest.json")
    original_bytes = original.read_bytes()
    old_content = content(folder)
    node(page, "分支").click()
    node(page, "分支").press("Alt+3")
    expect(page.locator(".backup-summary")).to_contain_text("此后有内容变更")
    menu(page, "立即备份")
    expect(page.locator(".backup-summary")).to_contain_text("内容已备份")
    disk = base / "external"
    disk.mkdir()
    menu(page, "查看和恢复备份")
    backups = heading_dialog(page, "查看工作区备份")
    expect(backups.locator(".backup-summary-detail")).to_contain_text("当前内容已备份")
    backups.locator(f'input[name=backup][value$="{original.parent.name}"]').check()
    prepare_picks(page, disk)
    backups.get_by_role("button", name="另存所选备份").click()
    expect(backups.get_by_role("status")).to_contain_text("副本已校验")
    copy, = disk.iterdir()
    assert copy.joinpath("manifest.json").read_bytes() == original_bytes == original.read_bytes()
    for name in json.loads(original_bytes)["files"]:
        assert copy.joinpath(name).read_bytes() == original.parent.joinpath(name).read_bytes()
    backups.get_by_role("button", name="关闭", exact=True).last.click()
    menu(page, "关闭工作区")
    restore = base / "independent"
    restore.mkdir()
    prepare_picks(page, copy, restore)
    page.get_by_role("button", name="从完整备份恢复到新目录").click()
    heading_dialog(page, "从备份恢复到新目录").get_by_role("button", name="恢复并打开").click()
    expect(node(page, "母树")).to_be_visible()
    assert content(restore) == old_content and content(folder) != old_content
    print("Backup revision status, verified copy of an older selection and independent restore passed", flush=True)


CASES = {
    "native": check_native, "edits": check_edits, "exchange": check_exchange,
    "display": check_display, "persistence": check_persistence, "navigation": check_navigation, "mastery": check_mastery,
    "mastery-commands": check_mastery_commands, "mastery-theme": check_mastery_theme,
    "hierarchy": check_hierarchy, "breadcrumb-formula": check_breadcrumb_formula,
    "followup-edits": check_followup_edits, "preferences-and-backup": check_preferences_and_backup,
    "ranked-search-and-fallback": check_ranked_search_and_fallback,
    "scoped-mastery-search": check_scoped_mastery_search, "outline-workflow": check_outline_workflow,
    "backup-copy": check_backup_copy,
}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=Path("src-tauri/target/debug/knowatlas.exe"))
    parser.add_argument("--case", action="append", choices=CASES)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="KnowAtlas-Regression-", ignore_cleanup_errors=True) as directory, sync_playwright() as playwright:
        base = Path(directory)
        for name in args.case or CASES:
            case = base / name
            case.mkdir()
            with start(playwright, args.exe.resolve(strict=True), case / "profile") as page:
                external, errors = instrument(page)
                CASES[name](page, case)
                assert not external and not errors, (external, errors)
