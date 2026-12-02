# KnowAtlas

KnowAtlas 是 Windows 上的离线知识记录工具。用文件夹归类知识树，在画布上浏览和编辑节点。项目按 v0.1.3 设计文档实现，验收期间使用 Debug 版本。

## 启动 Debug 版

准备 Node.js、Rust MSVC 工具链、Visual Studio C++ Build Tools、Windows SDK 和 WebView2 Runtime。Windows 上从 **x64 Native Tools Command Prompt** 或已加载相同工具链的终端运行。

```powershell
npm ci
npm run build:debug
.\src-tauri\target\debug\knowatlas.exe
```

改代码时可用 `npm run dev` 热重载。如果 npm 找不到 Cargo，将 `%USERPROFILE%\.cargo\bin` 加入当前终端的 PATH。

如果本机的 Build Tools 同时装有多个 MSVC 版本，且默认环境找不到 `link.exe`，可在 CMD 中调用对应安装目录下的 `VC\Auxiliary\Build\vcvars64.bat -vcvars_ver=14.44`。本机的 Debug 测试使用 MSVC 14.44 与 Windows SDK 10.0.26100.0。

## 开始使用

- 首次启动时，选择一个空目录创建工作区，或打开包含 `workspace.json` 的目录。
- 在知识目录中创建文件夹和知识树。画布选中节点后，按 **Tab** 添加子节点，按 **Enter** 添加同级节点，按 **F2** 重命名。说明和标签在右侧编辑。
- 节点默认「未评估」。在右侧属性或节点右键菜单选择掌握程度，也可在画布按 **Alt + 0–4**，其中 **Alt + 0** 清除评估。画布工具栏的筛选按钮可组合多个等级，「概览」可查看当前树或选中子树的分布。
- 拖动画布空白处平移，用 **Ctrl + 滚轮** 缩放。选中节点后，从根到该节点的连线会高亮。按方向键可选中相邻节点，画布会把移出视野的目标带回屏幕。
- 画布右下角的地图按钮可以打开小地图。单击图中任意位置跳转，拖动视口框平移。小地图取得焦点后，方向键平移，**Home** 定位根节点，**Enter** 定位当前节点。右上角数字显示展开节点数与全树节点数，均含根节点。工作区会记住小地图的开关。
- 按 **Ctrl + F** 搜索名称、说明或标签。输入后按 **Enter** 可打开首项，也可按 **↓** 进入结果列表，用 **↑ / ↓** 选择结果，再按 **Enter** 打开。按 **Ctrl + Z** 与 **Ctrl + Y** 可撤销和重做当前会话中的知识编辑。
- 说明是纯文本。用 `$x^2$` 写行内公式，用 `$$x_{k+1}=x_k-\alpha\nabla f(x_k)$$` 写独立公式。写 `\$` 显示美元符号。
- 工作区菜单可导出 JSON 和创建备份。JSON 导入会创建新对象，目标同名时可重命名、跳过或取消。从 JSON 创建工作区时，应用在整批内容写入成功后开放新目录。
- 迁移时可先关闭工作区再复制完整目录，也可通过启动页从完整备份恢复。两种方式都保留对象 ID、主题和浏览状态。同一工作区的异地备份可通过工作区菜单的「从外部备份还原」恢复。
- 工作区文件默认未加密。内置备份与工作区同盘，可将完整备份复制到其他存储设备。

## 验证

```powershell
npm run typecheck
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

掌握程度简测可运行 `python tests/debug_regression.py --case mastery`。

[生成日常与大型验收样本和运行 Debug 实测](docs/debug-acceptance.md) · [v0.1.3 设计总览](docs/v0.1.3/00_设计总览.md)
