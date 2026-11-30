# 昇腾 NPU 实时监控看板

为共享的昇腾推理和开发环境提供一个本地看板。跑任务前，先找有空闲 Die 的机器。任务运行时，再看 HBM、AI Core、CPU、内存和占用容器，省去逐台登录查状态的步骤。

看板适用于本机需要通过 **SSH 跳板机**访问多台昇腾 Linux 服务器的环境。远端 NPU 状态来自 `npu-smi info`，CPU 和内存指标来自 Linux `/proc`，磁盘余量来自 `df`。单个看板实例使用同一个跳板机。若团队已经用 MCP 工程管理远端连接，Agent 可复用其中的主机清单。

## 一句话交给 Agent 部署

```text
请在本机部署 https://github.com/chenchuw886/ascend-npu-dashboard，
复用我已有的 SSH 跳板配置和 MCP 主机清单（如有），把同一跳板下我有权访问且能读取昇腾 NPU 状态的服务器加入看板，
安装依赖并启动后告诉我页面地址，认证信息留在本机。
```

Agent 可以根据已有配置准备 `servers.json`、运行 `npm ci` 和 `npm start`，并检查首轮采集结果。若已有多个跳板机，请在指令中注明本次要用的跳板机。

## 部署前准备

本机需要 Git、Node.js 18+（含 npm）和 OpenSSH。若跳板机依赖 VPN 或组织提供的 `ProxyCommand`，请先确认运行看板的本机进程可以使用这些设置。

| 配置 | 填写内容 |
| --- | --- |
| `~/.ssh/config` | 配好跳板机的 `Host` 别名、`HostName`、`User` 和组织要求的认证或代理。看板通过这个别名建立 SSH 转发。 |
| `servers.json` | 复制仓库中的 [示例模板](servers.example.json)。`jump` 填上面的 `Host` 别名。`servers` 填目标机的 `host`、`user` 和 `port`，其中 `host` 是跳板机能访问的地址。 |
| 目标机认证 | 可在主机条目中配置 `password`，也可在启动环境或看板目录的 `.env.local` 中设置 `REMOTE_SSH_PASSWORD`。没有密码配置时，看板尝试读取本机 `~/.ssh/` 下的 `id_ed25519`、`id_rsa` 或 `id_ecdsa`。 |
| SSH MCP 工程（可选） | 若团队使用 `mcp-remote-ssh`，请按团队说明在 Agent 客户端注册，并用 `list_servers` 核对工程 `servers.json` 中的主机。清单符合本仓的 `jump`、`servers` 格式时，可通过 `SERVERS_JSON` 指向该文件。 |

MCP 用于协助 Agent 发现和核对主机。看板启动后通过本机 OpenSSH 和 `ssh2` 自行采集。若 MCP 使用独立的 `.env.local` 提供目标机密码，请在看板的启动环境或看板目录下的 `.env.local` 配好目标机认证。看板目录的 `servers.json` 和 `.env.local` 已加入 `.gitignore`，用于保存本机配置。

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

打开 [本机看板](http://127.0.0.1:8787/)。首轮采集后，应看到主机卡片和每个 Die 的状态。若卡片显示连接异常，先核对跳板机别名、网络和目标机认证。若已连接但无法读取 NPU 状态，检查目标账号能否在宿主机或可访问的容器内执行 `npu-smi info`。

</details>

## 功能与用途

| 功能 | 能帮你做什么 |
| --- | --- |
| 多机资源总览 | 统计各主机的空闲 Die，筛选有可用 Die 的机器、隐藏 CI 机，或按可用度排序。找测试机器时可以先缩小范围。 |
| 逐 Die 指标 | 并排查看 HBM 占用率、AI Core 利用率和状态颜色，区分显存已占用与计算单元正在工作。看板按 Die 计数。 |
| 容器、进程与使用人 | 主机卡片显示占卡进程的 Linux 运行账号，悬停在 Die 或容器上可立即查看详情，也可以展开原始 `npu-smi info`。容器进程以 `root` 运行时会显示 `root`，账号无法识别时显示 `—`。 |
| 主机 CPU 与内存 | 卡片右下角的圆环展示两项使用率。CPU 从第二次采样开始显示，悬停在内存上可看已用量和总量。 |
| 磁盘余量 | 与 CPU 和内存同排显示指定路径所在文件系统的可用空间。悬停可看采集路径和总容量。 |
| 实时刷新 | 同一台机器的轮询串行执行，采集成功后默认等待 3 秒再采集。可调整间隔、暂停、刷新全部或单独刷新一台。 |
| 兼容宿主机和容器采集 | 宿主机读取 NPU 状态失败时，尝试从可访问的 Docker 容器采集。同一地址可配置多个账号，认证失败后切换到备选账号。 |

可在 `servers.json` 中用 `ciHosts` 标记 CI 主机的 IP 尾号，用 `preferredContainer` 标出团队常用容器，用 `preferredUser` 指定同一地址上的首选账号。

`diskPath` 用于指定要查看的服务器绝对路径，例如 `/home`，默认是 `/`。看板显示该路径所在文件系统的可用空间。路径无法读取时显示 `—`。

## 界面预览

![昇腾 NPU 实时监控看板，展示各服务器的空闲 Die、HBM、AI Core、占用容器和主机磁盘余量](docs/dashboard.png)

截图展示 12 台模拟服务器，共 192 个 Die。
