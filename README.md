# 昇腾 NPU 集群实时监控看板

按可用度快速找到空闲昇腾服务器，并在一个页面实时查看 NPU 型号、HBM 占用率、计算利用率和占用容器。

## 一句话交给 Agent 部署

> [!IMPORTANT]
> **先配置 SSH MCP。** 如果 Agent 客户端还没配置，先按 [SSH MCP 部署说明](https://github.com/chenchuw886/ssh-mcp#readme) 安装和注册，验证目标 SSH 别名连通后再部署看板。已有配置可以直接复用。

```text
请在本机部署 https://github.com/chenchuw886/ascend-npu-dashboard，
先检查 SSH MCP 是否已配置。如果没有，先按 https://github.com/chenchuw886/ssh-mcp 的说明安装并注册。
用 list_hosts 核对我指定的 SSH 别名，再用 check_connection 验证连接。验证通过后，
把同一跳板下我有权访问且能读取昇腾 NPU 状态的服务器加入看板，启动后告诉我页面地址，认证信息留在本机。
```

## 界面预览

[<kbd>🔍 放大查看原图</kbd>][dashboard-full]

[![15 台模拟昇腾服务器按可用度排序，空闲机器排在前面](docs/dashboard.png)][dashboard-full]

截图使用 15 台模拟 A3 和 A5 服务器，已开启「按可用度排序」，全空闲服务器排在最前面。

[dashboard-full]: https://raw.githubusercontent.com/chenchuw886/ascend-npu-dashboard/main/docs/dashboard.png

## 部署前准备

看板适用于本机需要通过 **SSH 跳板机**访问多台昇腾 Linux 服务器的环境。远端 NPU 状态来自 `npu-smi info`，CPU 和内存指标来自 Linux `/proc`，磁盘余量来自 `df`。单个看板实例使用同一个跳板机。若已有多个跳板机，请在部署指令中注明本次要用的跳板机。

本机需要 Git、Node.js 18+（含 npm）和 OpenSSH。若跳板机依赖 VPN 或组织提供的 `ProxyCommand`，请先确认运行看板的本机进程可以使用这些设置。

| 配置 | 填写内容 |
| --- | --- |
| `~/.ssh/config` | 配好跳板机的 `Host` 别名、`HostName`、`User` 和组织要求的认证或代理。看板通过这个别名建立 SSH 转发。 |
| `servers.json` | 复制仓库中的 [示例模板](servers.example.json)。`jump` 填上面的 `Host` 别名。`servers` 填目标机的 `host`、`user` 和 `port`，其中 `host` 是跳板机能访问的地址。 |
| 目标机认证 | 可在主机条目中配置 `password`，也可在启动环境或看板目录的 `.env.local` 中设置 `REMOTE_SSH_PASSWORD`。没有密码配置时，看板尝试读取本机 `~/.ssh/` 下的 `id_ed25519`、`id_rsa` 或 `id_ecdsa`。 |
| SSH MCP（Agent 部署前置） | 在 Agent 客户端注册后，用 `list_hosts` 核对 SSH 别名，用 `check_connection` 验证目标连接。 [SSH MCP 部署说明](https://github.com/chenchuw886/ssh-mcp#readme) |

SSH MCP 的 `hosts.json` 保存 SSH 别名，供 Agent 核对主机。部署看板时，Agent 根据核对后的目标填写看板的 `servers.json`。已有符合 `jump`、`servers` 格式的清单时，可用 `SERVERS_JSON` 指定它。看板通过本机 OpenSSH 和 `ssh2` 自行采集，`servers.json` 和 `.env.local` 已加入 `.gitignore`。

<details>
<summary>手动部署与验证</summary>

例如在 `~/.ssh/config` 中配置一个跳板机别名。请把示例域名和用户换成你所在环境的值。

```sshconfig
Host npu-jump
    HostName jump.example.com
    User jump_user
```

克隆仓库、安装依赖并复制配置模板。

```bash
git clone https://github.com/chenchuw886/ascend-npu-dashboard.git
cd ascend-npu-dashboard
npm ci
cp servers.example.json servers.json
```

编辑 `servers.json`，填好跳板机别名、目标地址、账号和端口，再运行 `npm start`。在 Windows 命令提示符中，可用 `copy servers.example.json servers.json` 复制模板。已有兼容主机清单时，可在启动前将 `SERVERS_JSON` 设为该文件的完整路径。

打开 [本机看板](http://127.0.0.1:8787/)。首轮采集后，应看到主机卡片和设备状态。若卡片显示连接异常，先核对跳板机别名、网络和目标机认证。若已连接但无法读取 NPU 状态，检查目标账号能否在宿主机或可访问的容器内执行 `npu-smi info`。

</details>

## 功能与用途

| 功能 | 能帮你做什么 |
| --- | --- |
| 多机资源总览 | 分别统计 Die 和 NPU，可筛选有可用设备的机器、隐藏 CI 机，或按可用度排序。 |
| NPU 型号与利用率 | 卡片标题显示 `npu-smi info` 上报的型号。A3 按 Die 查看 HBM 和 AI Core 利用率，A5 按 NPU ID 查看 HBM 和 NPU Util。 |
| 容器与进程 | 根据占卡 PID 关联容器。悬停在容器上可查看进程名和显存用量（GB），悬停在设备格子上可看占用进程详情。 |
| 主机 CPU 与内存 | 卡片右下角的圆环展示两项使用率。CPU 从第二次采样开始显示，悬停在内存上可看已用量和总量。 |
| 磁盘余量 | 与 CPU 和内存同排显示指定路径所在文件系统的可用空间。悬停可看采集路径和总容量。 |
| 实时刷新 | 卡片显示每台机器的最近采集时间，悬停可看耗时。采集成功后默认等待 3 秒再采集，可调整间隔、暂停或手动刷新。 |
| 兼容宿主机和容器采集 | 宿主机读取 NPU 状态失败时，尝试从可访问的 Docker 容器采集。同一地址可配置多个账号，认证失败后切换到备选账号。 |

可在 `servers.json` 中用 `ciHosts` 标记 CI 主机的 IP 尾号，用 `preferredContainer` 指定优先尝试采集的容器，用 `preferredUser` 指定同一地址上的首选账号。

`diskPath` 用于指定要查看的服务器绝对路径，例如 `/home`，默认是 `/`。看板显示该路径所在文件系统的可用空间。路径无法读取时显示 `—`。
