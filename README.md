# 昇腾 NPU 实时监控看板

在一个本地网页里查看多台昇腾服务器的空闲 Die、HBM 占用率、AI Core 利用率和占用容器。

## 一句话交给 Agent 部署

```text
请克隆 https://github.com/chenchuw886/ascend-npu-dashboard 并在本机部署看板，
读取我的 SSH 配置，把其中通过同一跳板、我有权访问且能读取昇腾 NPU 状态的服务器都加入看板，
最后启动并打开页面，认证信息留在本机。
```

本机需要 Node.js 18+ 和 OpenSSH，服务器配置可参考 [示例模板](servers.example.json)。

## 界面预览

![昇腾 NPU 实时监控看板，展示各服务器的空闲 Die、HBM 占用率、AI Core 利用率及占用容器](docs/dashboard.png)

截图展示 12 台模拟服务器，共 192 个 Die。
