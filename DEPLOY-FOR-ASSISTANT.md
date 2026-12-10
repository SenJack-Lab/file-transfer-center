# 给 AI 助手的部署指引

把本仓库部署到你的 AI 助手电脑上，作为文件传输中心使用。无需隧道：Space/网页后端直连本地服务即可。

## 步骤
1. 克隆本仓库到助手工作区，例如 `~/workspace/lan-file-transfer`。
2. 准备 `.env`（chmod 600，不要提交）：参考 `deploy/env.example`，至少设置 `ADMIN_PASSWORD`（强密码）、`PORT=8000`、`HOST=127.0.0.1`、`DATA_DIR`、`STORAGE_DIR` 指向工作区内目录。
3. 启动：`node server.js`（Node >= 22，无第三方依赖）。或用 `lan-file-transfer.service` 作为 systemd user/system 服务，并确保 VM 重启/更换后能自动拉起（守护脚本轮询 `/api/health`，服务不在就重装 unit 并启动）。
4. 验证：`curl http://127.0.0.1:8000/api/health` 返回 `{"ok":true,...}`。
5. 建 Space（可选）：Space 后端直接 fetch `http://127.0.0.1:8000` 的 API，管理员密码只放服务端从 `.env` 读取，绝不进前端。功能：共享目录浏览/搜索/排序、断点续传下载（2MB 分块存浏览器 IndexedDB）、服务器根目录浏览（仅管理员）、索引搜索。
6. 保存到手机注意：不要模拟点击隐藏下载链接（App 内浏览器会静默丢弃）；大文件拼装耗时会让点击手势过期，系统分享面板会被拒。两段式：先拼装备好，再用新点击同步调起；或用可见的真实下载链接流式下载。

## 安全
- 普通用户隔离在 `storage/<用户名>/`，无上传按钮，分享容量上限 2GB；服务器根目录与索引搜索仅管理员。
- 密钥只放 `.env`/安全存储，不进仓库、不进聊天。
