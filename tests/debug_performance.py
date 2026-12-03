"""Measure v0.1.3 scenarios against the local Debug WebView2 application."""

import argparse
import json
import statistics
import subprocess
import tempfile
import time
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from debug_smoke import heading_dialog, instrument, menu, node, prepare_picks, start


def settle(page):
    page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")


def timed(action):
    start_at = time.perf_counter()
    action()
    return round((time.perf_counter() - start_at) * 1000, 1)


def report(timings, visible=None, formulas=None):
    return {"ms": timings, "max": max(timings), "median": round(statistics.median(timings), 1),
        "visibleNodes": visible, "visibleNameFormulas": formulas}


def shrink_to_depth_two(page):
    page.get_by_role("button", name="画布菜单").click()
    page.get_by_role("menuitem", name="展开到指定层级…", exact=True).click()
    heading_dialog(page, "展开到指定层级").get_by_role("button", name="展开", exact=True).click()
    expect(page.locator(".map-frame .node-button")).to_have_count(301)


def create_sample(playwright, exe, base, result, mastery_filter):
    source, workspace = base / "large.json", base / "large"
    workspace.mkdir()
    generator = Path(__file__).resolve().parents[1] / "scripts" / "generate-fixture.mjs"
    subprocess.run(["node", str(generator), "large", str(source)], check=True, capture_output=True)
    with start(playwright, exe, base / "profile-seed") as page:
        instrument(page)
        prepare_picks(page, source, workspace)
        page.get_by_role("button", name="从 JSON 创建工作区").click()
        dialog = heading_dialog(page, "从 JSON 创建工作区")

        def seed():
            dialog.get_by_role("button", name="选择目录并导入").click()
            try:
                expect(page.get_by_role("heading", name="数学与逻辑")).to_be_visible(timeout=30000)
            except AssertionError:
                print(page.evaluate("() => ({ inflight: window.kaTest.inflight, completed: window.kaTest.completed.slice(-10) })"), flush=True)
                raise
            settle(page)
        result["largeImport"] = report([timed(seed)])
        page.locator('.directory-entry[title="性能样本 $f(x)$"]').click()
        expect(page.locator(".map-frame .node-button")).to_have_count(301)
        if mastery_filter:
            page.get_by_role("button", name="设置", exact=True).click()
            settings = heading_dialog(page, "外观与布局")
            settings.get_by_text("掌握程度展示", exact=True).click()
            settings.get_by_label("展示模式", exact=True).select_option("level")
            settings.get_by_role("button", name="应用设置", exact=True).click()
            expect(page.locator('.map-frame [data-mastery-display="level"]')).to_have_count(301)
        result["environment"] = page.evaluate("() => ({pixelRatio: devicePixelRatio, screen: [screen.width,screen.height], window: [innerWidth,innerHeight], agent: navigator.userAgent})")
        menu(page, "关闭工作区")
        expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
    return workspace


def run(playwright, exe, base, mastery_filter):
    display = "level" if mastery_filter else "dot"
    result = {"build": "Debug", "samples": 10000,
              "mastery": {"display": display, "filter": [2, 3] if mastery_filter else []}}
    workspace = create_sample(playwright, exe, base, result, mastery_filter)
    cold = []
    for attempt in range(5):
        with start(playwright, exe, base / f"profile-cold-{attempt}") as page:
            instrument(page)
            prepare_picks(page, workspace)

            def reopen():
                page.get_by_role("button", name="打开工作区").click()
                expect(page.locator(f'.map-frame [data-mastery-display="{display}"]')).to_have_count(301)
                settle(page)
            cold.append(timed(reopen))
            menu(page, "关闭工作区")
            expect(page.get_by_role("heading", name="知识工作区")).to_be_visible()
    result["open"] = report(cold, 301, 1)

    with start(playwright, exe, base / "profile-measure") as page:
        requests, errors = instrument(page)
        prepare_picks(page, workspace)
        page.get_by_role("button", name="打开工作区").click()
        nodes = page.locator(".map-frame .node-button")
        expect(nodes).to_have_count(301)
        if mastery_filter:
            filter_button = page.get_by_role("button", name="掌握程度筛选", exact=True)
            filter_button.click()
            filters = page.get_by_role("group", name="筛选等级")
            filters.get_by_role("checkbox", name="L2 · 基本理解").check()
            filters.get_by_role("checkbox", name="L3 · 独立运用").check()
            expect(filter_button).to_have_attribute("aria-description", "全树匹配 800 个知识节点")
            filter_button.click()
            expect(page.locator(".map-frame [data-filter=match]")).not_to_have_count(0)
        search, branch, full = [], [], []
        formulas = page.locator(".map-frame .map-name .katex")

        for attempt in range(10):
            dialog_trigger = page.get_by_role("button", name="搜索知识")
            dialog_trigger.click()
            dialog = heading_dialog(page, "搜索知识")

            def find():
                dialog.get_by_role("textbox", name="搜索关键词").fill("性能检索标记")
                expect(dialog.locator(".results-count")).to_have_text("2000 条结果")
                expect(dialog.locator(".result")).to_have_count(50)
                settle(page)
            search.append(timed(find))
            dialog.get_by_role("button", name="关闭", exact=True).last.click()

            def expand_branch():
                page.get_by_role("button", name="展开 500 节点性能分支").dispatch_event("click")
                expect(nodes).to_have_count(801)
                settle(page)
            branch.append(timed(expand_branch))
            formulas_branch = formulas.count()
            page.get_by_role("button", name="折叠 500 节点性能分支").dispatch_event("click")
            expect(nodes).to_have_count(301)

            node(page, "性能样本").dispatch_event("contextmenu", {"clientX": 590, "clientY": 230})
            command = page.get_by_role("menuitem", name="展开整个分支", exact=True)
            expect(command).to_be_visible()
            def expand_all():
                command.click()
                expect(nodes).to_have_count(2000)
                settle(page)
            full.append(timed(expand_all))
            formulas_full = formulas.count()
            if attempt == 9:
                toggle = page.get_by_role("button", name="小地图", exact=True)
                surface = page.get_by_role("button", name="小地图导航")

                def open_minimap():
                    toggle.click()
                    expect(surface).to_be_visible()
                    expect(page.locator(".minimap header span")).to_have_text("2000 / 2000")
                    settle(page)
                result["minimap2000"] = report([timed(open_minimap)], 2000, formulas_full)
                before = page.locator(".canvas-world").get_attribute("style")
                surface.press("ArrowDown")
                settle(page)
                assert page.locator(".canvas-world").get_attribute("style") != before
                surface.press("Home")
                toggle.click()
            shrink_to_depth_two(page)

        result["search"] = report(search, 301, 1)
        result["expand500"] = report(branch, 801, formulas_branch)
        result["expand2000"] = report(full, 2000, formulas_full)

        def zoom():
            page.get_by_role("button", name="放大", exact=True).click()
            expect(page.locator(".zoom")).to_have_text("120%")
            settle(page)
        result["zoom"] = report([timed(zoom)], 301, 1)

        def pan():
            start = page.locator(".canvas-world").get_attribute("style")
            bounds = page.locator(".canvas").bounding_box()
            x, y = bounds["x"] + 30, bounds["y"] + 30
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(x + 44, y + 28, steps=4)
            page.mouse.up()
            settle(page)
            assert page.locator(".canvas-world").get_attribute("style") != start
        result["pan"] = report([timed(pan)], 301, 1)

        page.get_by_role("button", name="编辑", exact=True).click()
        def save():
            page.get_by_role("textbox", name="说明").fill("性能测试的单次持久化写入。")
            page.keyboard.press("Control+s")
            expect(page.locator(".save-indicator")).to_have_text("已保存")
            settle(page)
        result["save"] = report([timed(save)], 301, 1)

        def backup():
            menu(page, "立即备份")
            expect(page.locator(".toast")).to_contain_text("手动备份已完成")
        result["backup"] = report([timed(backup)], 301, 1)

        outline = page.get_by_role("tree", name="大纲节点")
        cursor = outline.locator(".outline-row.cursor")
        def browse_outline():
            page.get_by_role("button", name="当前树大纲", exact=True).click()
            outline.press("End")
            expect(cursor).to_be_in_viewport()
            title = cursor.get_attribute("title")
            assert title.startswith("条目 "), title
            outline.press("Enter")
            expect(page.locator(".map-frame .node-button.selected")).to_have_attribute("title", title)
        outline_time = timed(browse_outline)
        rendered_rows = outline.get_by_role("treeitem").count()
        assert rendered_rows < 100
        result["outline2000"] = {"ms": outline_time, "renderedRows": rendered_rows}
        assert not requests and not errors, (requests, errors)
    print(json.dumps(result, ensure_ascii=False, indent=2), flush=True)
    limits = {"open": 3000, "search": 1000, "expand500": 1500, "expand2000": 4000}
    failed = [f"{name} trial {n}: {ms} ms > {limit} ms"
              for name, limit in limits.items()
              for n, ms in enumerate(result[name]["ms"], 1) if ms > limit]
    if failed:
        raise SystemExit("Debug performance thresholds exceeded\n" + "\n".join(failed))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", type=Path, default=Path("src-tauri/target/debug/knowatlas.exe"))
    parser.add_argument("--mastery-filter", action="store_true", help="show level badges and filter for L2 or L3")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="KnowAtlas-Perf-", ignore_cleanup_errors=True) as directory:
        with sync_playwright() as playwright:
            run(playwright, args.exe.resolve(strict=True), Path(directory), args.mastery_filter)
