# OrigRead Sync Server · 协议 v1

同一空间的设备可以在局域网直接交换，也可以在不同时间访问服务器。业务冲突、删除和已读状态始终由两端按同一组 Dot、版本与因果关系裁决。服务只保存原作者签名的日志、快照、授权和附件。服务器可读内容，连接必须使用 HTTPS 或受保护的本机隧道。首版不提供端到端加密。

## 初始化与请求

1. 在本地账户启用同步。第一台设备是 OWNER，保管好原设备和恢复材料。
2. 实例设置令牌只能用于 `PUT /v1/spaces/{space}/members/{owner}`，请求体为 `{root: SPACE_ROOT}`。服务先验签、核对空间和公钥，再原子写入；同一根可重试。添加和撤销成员只走签名的 `POST auth/ledger`。管理员不能用 PUT/DELETE 替代账本。
3. 客户端用 R10 设备私钥逐次签名方法、原始请求路径与查询、时间戳、随机数和正文摘要。会话协商不发行可转交的长期 bearer。服务每次复核当前授权；随机数在验签后按空间和设备持久化至签名过期，重启不会重置。健康检查仅返回协议与状态。
4. 通过 session 协商能力、state 交换向量、operations 按缺口拉取或推送。逐条检查 accepted、duplicate 和 rejected。撤销后保留已验证的终态拒绝，不能再转发超出切点的内容。OWNER 在 LAN 签发的稳定前缀只是授权证据，不是服务器已经拥有对应日志的证明。
5. 游标锚定副本、历史代次、空间、策略及最后的操作。历史回退或错用空间返回 409，清掉该端点游标并重新协商，保留本地库。GC 不接受外部直接指定的删除前缀。快照候选与接受状态同时落库，恢复快照另需当前 OWNER 的签名接受证明。

## 传输与存储

- 服务上限：每批 500 个操作，常规请求 16 MiB，初始化 1 MiB，v1 单包快照 64 MiB，附件分块 4 MiB。云端单包与 LAN 分页快照是不同协商能力。超限请求明确失败，不截断业务载荷。
- SQLite 本地单实例，WAL + FULL；schema 1，首次启动迁移旧库。附件按空间分目录，分块写入同卷 .part，最终校验长度和 SHA-256，文件落盘、原子改名、Linux 目录同步后才提交完整回执。恢复时未提交的尾部不算有效前缀。Windows 测试覆盖重启，不代表断电测试。
- 不把已收到、已应用、已保留、快照覆盖和可回收前缀合并成一个进度。首版在缺乏安全回收证据时保留日志。同步失败时，客户端继续本地写入。

## 选择依据

[Syncthing Relay](https://docs.syncthing.net/users/relaying.html) 转发在线流量，不能替代设备错峰交换时需要的持久存储。沿用 [Joplin 的同步目标分层](https://joplinapp.org/help/dev/spec/sync/)，不让服务数据库成为客户端业务模型。有限批次的 HTTP 请求直接支持重试与范围续传，常驻 WebSocket 不能代替持久化证据。单实例用 [SQLite FULL](https://www.sqlite.org/pragma.html#pragma_synchronous) 减少部署依赖；多写节点不是此版本的目标。参考 [Vaultwarden](https://github.com/dani-garcia/vaultwarden/wiki/Backing-up-your-vault) 与 [Immich](https://docs.immich.app/administration/backup-and-restore/)，备份须覆盖同一时点的数据库与所有引用文件。[Docker 挂载](https://docs.docker.com/engine/storage/bind-mounts/) 不能替代备份。
