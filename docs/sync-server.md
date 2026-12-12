# OrigRead Sync Server · 协议 v1

同一空间的设备可以在局域网直接交换，也可以在不同时间访问服务器。业务冲突、删除和已读状态始终由两端按同一组 Dot、版本与因果关系裁决。服务只保存原作者签名的日志、快照、授权和附件。自建 NAS 可以直接填写 `http://IP:端口`，公网推荐 HTTPS。服务器可读内容，首版不提供端到端加密。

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

## 部署（Docker Compose）

在桌面仓库根目录运行 `npm ci` 和 `npm run build:sync-server`。镜像只复制 cli.mjs，不包含 Electron、用户资料和设置令牌。Compose 文件为 `deploy/sync/compose.yaml`，构建目标 `origread-sync:1.0.0`，基于 `node:24.24.0-bookworm-slim`。部署到本机或 NAS 本地文件系统，不要把 SQLite 数据库放到网络共享上。

在部署环境配置三个变量：

- `SYNC_SERVER_DATA`：独立的空目录，必须已经存在，容器内 node 用户可写（UID 1000）。程序、备份和凭据都不能放在此目录。
- `SYNC_SERVER_INSTANCE`：唯一且稳定的实例名。配置与卷内标记不符时服务拒绝启动。
- `SYNC_SERVER_SETUP_FILE`：由部署者保管的随机设置令牌文件，只授予服务读取权限。不要提交到仓库。

```sh
docker compose -f deploy/sync/compose.yaml build sync
# 只在空卷首次部署时执行一次
docker compose -f deploy/sync/compose.yaml run --rm --no-deps sync init
docker compose -f deploy/sync/compose.yaml up -d --wait
curl -fsS http://127.0.0.1:18787/healthz
```

容器以非 root 用户运行，程序目录只读。未设置监听地址时，宿主机仅开放回环 18787，适合在同机反代。直接运行 Node 的部署示例为 `deploy/sync/origread-sync.service`。

### NAS、家用服务器或 VPS 直接连接

在 Compose 的环境文件中填入宿主机实际网卡地址和可用端口，例如：

```dotenv
SYNC_HTTP_BIND=192.168.1.10
SYNC_HTTP_PORT=18787
```

执行 `docker compose -f deploy/sync/compose.yaml up -d --wait`。在另一台设备打开 `http://192.168.1.10:18787/healthz`，看到 `ok: true` 后，两端都填 **`http://192.168.1.10:18787`**。要监听所有 IPv4 接口可将绑定地址设为 `0.0.0.0`；客户端填写实际可达的 IP 或域名。直接运行 Node 时在服务环境中设置 `SYNC_SERVER_HOST` 与 `SYNC_SERVER_PORT`。公网直连还需要对应的入站端口可达。

HTTP 不加密文章、附件和代理令牌。非回环 HTTP 初始化时，桌面端使用随机设置令牌对本次签名根的原始请求体生成 HMAC-SHA256 证明，不传递原令牌；该方式须使用支持 `OrigRead-Setup` 的服务端。已有 HTTPS、回环隧道保留 Bearer 初始化方式。两种方式都要求 OWNER 的签名根，后续同步使用设备签名。

## 启用 HTTPS（独立域名）

为同步服务单独准备域名、受信任的完整证书链和 PEM 私钥。将 `SYNC_HTTPS_CHAIN`、`SYNC_HTTPS_KEY` 设为宿主机绝对路径，两项只读挂载；容器 UID 101 必须可读，不能把私钥设为所有人可读。证书不得放入项目或数据卷。

```sh
docker compose -f deploy/sync/compose.yaml -f deploy/sync/compose.https.yaml up -d --wait
```

HTTPS 默认监听宿主机回环的 18443。对外部署时将 `SYNC_HTTPS_BIND` 指向本机预留的服务地址，`SYNC_HTTPS_PORT` 设为专用 TLS 端口。已有 443 服务时不要占用同一地址与端口。DNS 和安全组必须由部署者指向该入口。独立域名使用 `https://域名:端口`。不要在地址中附加查询参数或凭据。证书轮换后使用同一组 Compose 文件重建 https 容器。不要把明文后端 8787 直接发布给外部设备。

使用已有网关时可参考 [nginx.conf](../deploy/sync/nginx.conf)。设备签名包含原始请求目标，按照 [Nginx 的 proxy_pass 规则](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_pass) 不附加 URI，避免改变转义、路径或参数顺序。示例在容器内部通过服务名转发；宿主机网关应改用已绑定的回环地址。不要把设置令牌写入代理配置。

已有 HTTPS 网站时也可共用域名。把 [子路径配置](../deploy/sync/origread-sync.location.conf) 放在宿主机 Nginx 的独立片段目录，在目标 `server` 内 `include` 这个文件。先确认 `/origread-sync/` 未被使用，运行 `nginx -t` 后平滑重载。客户端填 `https://域名/origread-sync`，自检路径为 `/origread-sync/healthz`。只去掉该外层前缀，保留签名覆盖的原始路径、参数、请求头与 Range。网关和 CDN 不应缓存或重定向业务请求。

## 连接设备

在桌面本地账户的「设置 → 多端同步」创建同步空间。已有空间先与创建者配对，不要重复创建。创建者在「云同步」输入服务器地址和初始化令牌，点「连接并同步」。其他已配对设备只填写地址。Android 的可选代理令牌不是服务器初始化令牌。省略协议时按 HTTPS 连接；HTTP 地址应写全协议。手机的 localhost 不指向电脑。

桌面应用运行期间按已有维护时钟检查空闲的云端点，也可点「立即同步」。Android 在前台恢复、重要变更与周期补偿时使用 WorkManager，按系统网络和省电策略运行，不保证后台实时。关闭 LAN 保留已配对设备，云同步独立可用。移除连接不等于撤销设备；撤销须由 OWNER 签名。

## 一致备份、恢复与升级

停写并停止服务。以下命令在同版本 Node 24.24.0 环境运行，目录均为绝对路径，恢复目录需预先创建且为空。Compose 用户须在宿主机上使用有权读写数据卷的账户，或为维护容器额外挂载备份路径。切勿直接复制活跃的 SQLite 文件。

```sh
export SYNC_SERVER_ROOT=/srv/origread/live
export SYNC_SERVER_INSTANCE=reader-example
node out/sync-server/cli.mjs backup /backup/origread/cut-001
export SYNC_SERVER_ROOT=/srv/origread/recovered
node out/sync-server/cli.mjs restore /backup/origread/cut-001
# 至此禁止启动，只有核实原实例最新授权库仍可信时才执行：
node out/sync-server/cli.mjs reconcile /srv/origread/live/sync-server.db
```

- 备份通过 SQLite 固定 cut，校验数据库、快照、受托管引用和文件内容，最后写 manifest.json。清单记录备份编号、schema、运行时、实例、历史代次、AUTH 序列、快照根和所有完整附件。部分上传需要重传。备份完成后将完整目录另存到独立介质，设备恢复秘密不要放在服务卷内。
- 恢复先进入 RESTORING；校验成功后同时轮换服务历史和存储副本身份，进入 RECOVERING。reconcile 的参数必须是**由空间管理者确认、独立保存且包含最新撤销记录的权威数据库**，不能使用被恢复的旧备份充当见证。程序校验实例、账本前缀和后续签名，无法单独判定运维提供的见证是否为最新。没有可信见证时保持隔离。授权完成后再切换挂载，启动并检查健康、设备权限和实际同步。
- 升级前保留当前程序、配置和完整恢复集；停止旧进程后由单个新进程迁移，核对健康和读写再开放。失败则恢复与原二进制匹配的备份并核对最新授权，不对升级后的卷直接降级。服务器不主动回收尚未证明安全的历史。
