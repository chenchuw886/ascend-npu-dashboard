# 昇腾 NPU 实时监控看板

在本机查看多台昇腾服务器的 HBM 占用率、AI Core 利用率和占用容器。看板经已配置的 SSH 跳板机读取 `npu-smi info`，通过浏览器实时刷新。

## 安装

本机需要 Node.js 18 或以上版本与 OpenSSH 客户端。先在 `~/.ssh/config` 配好可访问目标网络的跳板机 `Host` 别名。

```bash
git clone https://github.com/chenchuw886/ascend-npu-dashboard.git
cd ascend-npu-dashboard
npm ci
cp servers.example.json servers.json
```

在 Windows 命令提示符中，用 `copy servers.example.json servers.json` 复制模板。

编辑 `servers.json`，将 `jump` 改为已有的跳板机别名，将 `servers` 中的示例地址、账号和 SSH 端口换成你有权访问的目标。可以用 `ciHosts` 标记 CI 主机的 IP 尾号，用 `preferredUser` 指定首选账号，用 `preferredContainer` 指定看板优先尝试并用蓝色标记的容器。

目标服务器可使用本机默认文件名的 SSH 私钥认证。使用密码时，在本地 `servers.json` 对应账号下设置 `password`，或通过环境变量 `REMOTE_SSH_PASSWORD` 配置共享密码。保管好本地配置和认证信息。

## 启动

执行 `npm start`，然后打开 [本机看板](http://127.0.0.1:8787/)。在 macOS 或 Linux 也可以运行 `./start.sh`，在 Windows 上也可以运行 `start.bat`。

每个格子对应一个 Die。顶部与机器卡片的总数、空闲数和占用数以 Die 为单位。指向格子可查看显存用量、温度、功耗及进程。

卡片连接异常时，先确认本机可经同一个跳板机登录目标。查看卡片底部的原始输出可核对 `npu-smi info`。宿主机采集失败时，看板会尝试从正在运行的 Docker 容器读取数据。
