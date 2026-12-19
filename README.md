# 配网物料编辑器 · 旧版提速版（Electron 22）

旧版 Electron 程序的启动提速改造，Win7/Win10 通用。

## 改了什么

1. **INIT 外置**：原 `app.html` 内联约 496KB 的初始模板数据，抽到独立 `init.json`，由 preload 同步注入，HTML 从 1.39MB 降到 894KB，省去超长行解析。
2. **绿色安装版**：打包从 NSIS 自解压单文件改为 NSIS 安装版——首次安装解压到固定目录并建桌面快捷方式，之后双击快捷方式直接跑目录内 exe，不再每次自解压。

## 验证

- 健康回归：438/438 格一致。
- golden 对拍：仙通线/冯游线/况石线 3 份真实工程逐字节一致。

## 编译

Actions → 「编译旧版 Electron 提速版 EXE」→ Run workflow → 填版本号 → 下载 Artifact。版本由触发人决定，不自增。
