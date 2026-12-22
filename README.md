# dsh-link-plugin

DeepSeek Harness（DSH）的配套插件，用于安全连接原生 iOS 应用 **DSH Link**。

## 方式一：通过 GitHub 地址安装（推荐）

在 **DeepSeek Harness** 桌面端：

1. 打开 **插件 → 添加插件**
2. 粘贴仓库地址：
   ```text
   https://github.com/zzw1996/dsh-link-plugin
   ```
3. 点击 **安装**，等待完成后重启 DSH。

## 方式二：通过本地目录安装（离线 / 无需访问 GitHub）

1. 在本仓库点击 **Code → Download ZIP** 下载并解压（确保解压后的文件夹里直接能看到 `package.json`、`index.js`、`client.js`）。
2. 在 **DeepSeek Harness** 桌面端打开 **插件 → 添加插件**。
3. 粘贴解压后的本地文件夹路径，点击 **安装** 并重启 DSH：
   - **macOS 示例**：`/Users/你的用户名/Downloads/dsh-link-plugin`
   - **Windows 示例**：`C:\Users\你的用户名\Downloads\dsh-link-plugin`

## 使用方法

1. 点击 DSH 左下角「设置」上方的 **DSH Link**。
2. 等待远程连接显示「在线」后，用 iPhone 上的 **DSH Link** App 扫描二维码即可配对使用。

## 特性

- 扫码一次性配对，每台设备独立 Token
- 跨网自动中转 + 同 Wi-Fi 静默直连
- 实时流式对话、工具调用轨迹、模型与权限切换
- 自动读取 DSH 中的 DeepSeek API Key 查询余额（Key 仅保留在电脑端，不下发到手机）
- 支持新建项目/对话、重命名、分叉、归档、删除会话
- 多设备管理与一键断开

## License

MIT
