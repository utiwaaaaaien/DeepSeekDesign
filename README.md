<p align="center"><img src="deepseek-design-plugin/icon.png" alt="" width="84" height="84"></p>

# DeepSeekDesign

[English](README.en.md) · [社区介绍与讨论](https://github.com/deepseek-ai/deepseek-harness/discussions/14093) · [下载 v1.1.0](https://github.com/utiwaaaaaien/DeepSeekDesign/releases/tag/v1.1.0)

DeepSeekDesign 是一个为 DeepSeek Harness 制作的代码动画工作台。你可以在原生会话中描述想要的动画，把生成的视频和自己的素材拖上时间线，剪辑后导出成片。

这是一个由社区独立开发和维护的非官方插件。

![DeepSeekDesign 工作台，展示粒子动画预览、视频轨、音频波形和当前会话](https://github.com/user-attachments/assets/71a9fe05-3e89-4803-b535-e94d335177bc)

## v1.1.0 更新

- **跟随 Harness 外观**。工作台支持浅色、深色和跟随系统，切换即时生效。
- **从会话编辑时间线**。打开工作台后，可以请模型查看时间线，移动、修剪、拆分、复制、删除或选中片段。一次批量编辑可以一步撤销。
- **修复素材和项目问题**。改善备份恢复、会话素材下载重试、长文件名处理和导出资源释放。

## 安装

1. 下载插件安装包 [`deepseek-design-1.1.0.tgz`](https://github.com/utiwaaaaaien/DeepSeekDesign/releases/download/v1.1.0/deepseek-design-1.1.0.tgz)，保留原文件，无需解压。发布页另有源码 ZIP 和用于核对安装包的 `SHA256SUMS.txt`。
2. 在 Harness 的「插件 → 添加插件」中选择安装第三方插件，输入该文件的绝对路径并完成安装。
3. 启用插件后，在侧栏或会话标题栏点击 **DeepSeek Design** 打开工作台。

CLI 用户也可以安装到 Web profile：

```sh
dsh plugin --profile web add /绝对路径/deepseek-design-1.1.0.tgz
dsh web
```

## 工作方式

- **生成动画**。在 Harness 会话里描述画面和节奏。模型可用 JavaScript 绘制 Canvas 动画，渲染后的结果进入素材库。
- **编辑时间线**。导入音视频，把素材拖到轨道上，移动、修剪或拆分片段。成片可按浏览器支持的格式导出为 MP4 或 WebM。
- **管理项目**。每个 Harness 工作区可以保存多个项目。项目会自动保存，并支持导入、导出和恢复近期的本地备份。

## 试用示例

> 做一段 5 秒、16:9 的代码动画。深蓝网格背景上，三个亮点沿不同的椭圆轨道移动。请用 JavaScript 绘制 Canvas 动画，再用 DeepSeekDesign 渲染成视频并放进素材库。

打开包含片段的项目，也可以试试「查看当前时间线，把第一个视频片段在 2 秒处分割」。

## 兼容性

已在 macOS（Apple Silicon）上的 DeepSeek Harness 0.2.2-rc.5 Web 界面与 Chrome 实测。视频渲染依赖浏览器对 OffscreenCanvas、ImageBitmap、MediaRecorder 和 Canvas 捕获的支持。插件直接渲染的 Canvas 动画为静音，可在时间线加入音频。插件包含会话媒体读取功能，适用于本机单用户环境。

## 反馈

如果遇到安装、导入或导出问题，请在 [Issues](https://github.com/utiwaaaaaien/DeepSeekDesign/issues) 说明 Harness 版本、系统、浏览器和复现步骤。也可以在 [社区帖子](https://github.com/deepseek-ai/deepseek-harness/discussions/14093) 反馈使用体验。

## 开发

插件源码位于 [deepseek-design-plugin](deepseek-design-plugin/)，包括 Host、Web Client 和动画 Worker。运行测试需 Node.js 22 或更新版本。

```sh
node --test tests/*.test.mjs
```

更多技术细节见 [插件文档](deepseek-design-plugin/README.md)，版本记录见 [CHANGELOG](deepseek-design-plugin/CHANGELOG.md)。项目使用 [MIT 许可证](LICENSE)。
