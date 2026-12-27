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

## Docker Compose 部署

推荐直接拉取 GHCR 预构建镜像，Docker 会自动选择 `linux/amd64` 或 `linux/arm64`。仓库发布对应 Release（推送 `v*` 标签）或手动运行 **Sync Server Image** 工作流并成功推送镜像后，才能拉取相应标签。手动运行时请选择默认分支以更新 `latest`。

在 **OrigRead-Desktop 仓库根目录**使用 Bash 和 Docker Compose v2 或更新版。拉取镜像无需安装 Node.js。示例为普通 Linux Docker（未启用用户命名空间重映射）。数据卷使用本机文件系统，不把 SQLite 放在 SMB/NFS 上。下面先完成公共步骤，再选一种入口。

### 首次部署：准备数据卷和凭据

`init` 只建立服务器实例。创建用户空间是稍后由客户端执行的另一步。旧版 `SYNC_SERVER_DB`、`SYNC_SERVER_BLOBS` 直连入口已移除，已有数据不要执行 `init`，更不要把旧原型数据库当作空卷。

```bash
# 在运行主机执行，路径在仓库外。首次部署前按需更改实例名，之后固定。
sudo install -d -m 0711 /srv/origread
sudo install -d -m 0700 -o 1000 -g 1000 /srv/origread/live
sudo install -d -m 0711 /srv/origread/secrets
sudo sh -c 'set -C; umask 077; openssl rand -hex 32 > /srv/origread/secrets/setup'
sudo chown 1000:1000 /srv/origread/secrets/setup
sudo chmod 0400 /srv/origread/secrets/setup
sudo tee /srv/origread/compose.env >/dev/null <<'ENV'
SYNC_SERVER_INSTANCE=reader-home
SYNC_SERVER_DATA=/srv/origread/live
SYNC_SERVER_SETUP_FILE=/srv/origread/secrets/setup
SYNC_HTTP_BIND=127.0.0.1
SYNC_HTTP_PORT=18787
ENV

# 新开终端时，回到仓库根目录重新定义 dc。
dc() { docker compose -p origread-sync --env-file /srv/origread/compose.env -f deploy/sync/compose.yaml "$@"; }
dc config --quiet
```

### 直接拉取 GHCR 预构建镜像（推荐）

默认镜像为 `ghcr.io/zgmfx01a/origread-sync:latest`。如需固定版本，在 `/srv/origread/compose.env` 中增加一行，例如标签 `v1.2.3` 对应 `SYNC_SERVER_IMAGE=ghcr.io/zgmfx01a/origread-sync:1.2.3`。请使用已发布的版本号。

```bash
dc pull sync
```

### 从源码本地构建镜像

选择本地构建时跳过上面的拉取步骤。在 `/srv/origread/compose.env` 中设置 `SYNC_SERVER_IMAGE=origread-sync:local`，避免覆盖拉取的镜像。使用 Node.js 24 在仓库根目录执行：

```bash
ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
npm run build:sync-server
dc build sync
```

若分开构建和部署，可将 `out/sync-server/cli.mjs` 和 `deploy/sync/` 按原相对路径复制到运行主机，在该主机执行 `dc build sync`。

### 首次初始化并启动

两种方式任选其一取得镜像后，检查容器权限并初始化空卷：

```bash
dc run --rm --no-deps --entrypoint sh sync -ec 'id; test -w /data; test -w /tmp; test -r /run/secrets/setup'
dc run --rm --no-deps sync init
dc up -d --wait
curl -fsS http://127.0.0.1:18787/healthz
```

应返回 HTTP 200 和 `{"ok":true,"protocol":"origread-sync-v1"}`。镜像基于 `node:24.24.0-bookworm-slim`，只复制编译好的程序。服务用 UID 1000 在容器内监听 `0.0.0.0:8787`；`/data` 挂载已有目录，`/tmp` 使用 tmpfs，根文件系统只读。SQLite 可以在临时文件系统上排序，不强制把所有临时表留在进程堆内。

本机 Compose 的[文件型 secrets](https://docs.docker.com/compose/how-tos/use-secrets/) 使用绑定挂载，不能靠容器内声明的属主替代宿主机权限。示例中的 UID 1000 和 101 必须是可信身份；rootless Docker 或 UID 重映射环境按实际映射授权，用上面的容器内检查确认。不要将令牌或私钥改为全员可读。两项服务均采用 [`unless-stopped`](https://docs.docker.com/engine/containers/start-containers-automatically/)；手动停掉的服务需主动启动，单独的 unhealthy 状态不等于进程退出。

### 入口 A：可信局域网 HTTP

把下面的 IP 换成 **宿主机的局域网地址**。端口默认 18787，需改端口时同步修改环境文件和设备地址。只向可信网段放行。

```bash
LAN_IP=192.168.1.10
sudo sed -i "s/^SYNC_HTTP_BIND=.*/SYNC_HTTP_BIND=$LAN_IP/" /srv/origread/compose.env
dc up -d --wait
curl -fsS "http://$LAN_IP:18787/healthz"
```

两端填 `http://192.168.1.10:18787`。HTTP 会暴露同步内容和代理令牌。非回环 HTTP 初始化只发送与本次请求正文绑定的 `OrigRead-Setup` HMAC-SHA256 证明；HTTPS 和回环地址使用 Bearer。初始化失败不会自动降低协议。

### 入口 B：宿主机 Nginx 的 HTTPS 子路径

保留后端绑定 `127.0.0.1:18787`。已有 HTTPS 站点且 `/origread-sync/` 未占用时，安装[路由片段](../deploy/sync/origread-sync.location.conf)：

```bash
sudo install -D -m 0644 deploy/sync/origread-sync.location.conf /etc/nginx/snippets/origread-sync.conf
```

在目标站点的现有 `server { ... }` 内加入一行，不要新建重复监听：

```nginx
include /etc/nginx/snippets/origread-sync.conf;
```

```bash
sudo nginx -t && sudo systemctl reload nginx
curl -fsS https://reader.example.org/origread-sync/healthz
curl -sS -o /dev/null -w '%{http_code}\n' https://reader.example.org/origread-sync/v1/spaces/check/state
```

替换示例域名，两端填 **`https://reader.example.org/origread-sync`**。直通服务时未签名的第二个请求应返回 401。片段只剥离站点前缀；若换端口，修改片段里的上游地址。保留原始转义、参数顺序、Authorization、Range、签名头和请求体，禁用缓存与重定向。

### 入口 C：独立域名 HTTPS

使用可信的完整证书链及未加密 PEM 私钥，保留 HTTP 后端回环绑定。示例假设域名已解析至此主机、TCP 443 空闲且已放行。替换域名和证书来源；只复制专用副本，不更改原证书仓库的权限。

```bash
DOMAIN=sync.example.org
sudo install -o 101 -g 101 -m 0400 "/etc/letsencrypt/live/$DOMAIN/fullchain.pem" /srv/origread/secrets/fullchain.pem
sudo install -o 101 -g 101 -m 0400 "/etc/letsencrypt/live/$DOMAIN/privkey.pem" /srv/origread/secrets/key.pem
sudo tee /srv/origread/https.env >/dev/null <<'ENV'
SYNC_HTTPS_CHAIN=/srv/origread/secrets/fullchain.pem
SYNC_HTTPS_KEY=/srv/origread/secrets/key.pem
SYNC_HTTPS_BIND=0.0.0.0
SYNC_HTTPS_PORT=443
ENV
tls() { docker compose -p origread-sync --env-file /srv/origread/compose.env --env-file /srv/origread/https.env -f deploy/sync/compose.yaml -f deploy/sync/compose.https.yaml "$@"; }
tls config --quiet
tls up -d --wait
tls exec -T https nginx -t
curl -fsS "https://$DOMAIN/healthz"
```

两端填 **`https://sync.example.org`**。独立 [Nginx](../deploy/sync/nginx.conf) 以 UID 101 监听容器内 8443；省略 HTTPS 绑定变量时仅发布到宿主机 `127.0.0.1:18443`。非标准端口需要在地址中写明。换证后重新复制证书并执行 `tls up -d --force-recreate --no-deps https`，随后复查 HTTPS。

## 连接设备

1. 双端选择 **Local → 设置 → 多端同步**。决定哪台设备保留自己的空间（OWNER）。Android 简洁模式自动准备本地空间；桌面首次点「创建同步空间」。有既有空间时，由**要加入的设备**向 OWNER 发起配对，两端核对相同的安全码再确认。配对后以 OWNER 的空间 ID 为准，不能各自初始化同一组数据。
2. OWNER 在 Android「配置同步服务器」或桌面「云同步」填上面选定的地址。**服务器初始化令牌**来自 `/srv/origread/secrets/setup`，仅首次为该空间初始化空服务器时填写，通过安全渠道交给创建者。Android 点「保存」再点「立即同步」，桌面点「连接并同步」。先确认 OWNER 同步成功，成员授权才能到达服务端。
3. 已配对设备填同一地址，**不填初始化令牌**。如果先配置云端、再配对新成员，先让 OWNER 再同步一次。两台 Android 也可直接按此流程使用，无需桌面。输入地址不要带账号、密码、查询参数、片段或 `/healthz`。省略协议表示 HTTPS；手机上的 localhost 不是电脑。
4. **代理令牌（可选）**只用于要求 Bearer 认证的反代。Android 在表单内填写；桌面展开「代理令牌（可选）」填写。只填令牌值，不带 `Bearer `。两个令牌共用 Authorization 头：首次 `PUT /v1/spaces/{space}/members/{owner}` 需将初始化凭据原样交给服务端，不能要求该请求再携带代理 Bearer。普通同步才用各端保存的代理令牌，设备签名仍必需。初始化令牌不保存到客户端，服务器端文件不会在使用后自动作废。
5. 验证云链路时先关两端 LAN，在一端收藏并同步，再到另一端同步、核对并改为已读。Android 简洁模式点垃圾桶、桌面点「移除云端连接」只删除本机连接；撤销设备需由 OWNER 签名。

如果反代强制所有路径都使用代理 Bearer，不能在同一请求上再发送初始化凭据。由 OWNER 先通过受信任的直连地址初始化并完成一次同步，再移除这条本机连接，改用反代地址，只填代理令牌。不要把初始化令牌配置成反代密码。

桌面应用运行时合并短时间的本地变更，在约 1.5 秒后尝试上传。空轮或连续失败时各端点分别按 2、4、8、15 分钟退避，由分钟时钟检查。手动同步或联网恢复可重置等待，授权失败仍需处理凭据或权限。Android 使用 WorkManager，受网络和省电策略约束。**v1 单包快照以整个 JSON 的 UTF-8 大小计算，最多 64 MiB**。超限时客户端会在发送前提示；可用 LAN 分页同步大库。加大代理限制不能突破服务上限，LAN 传输成功也不保证云端单包能放下。

## 一致备份、恢复与升级

先停写。Compose 部署可在宿主机创建专用备份父目录，离线备份后升级。子目录由 CLI 新建，不能预先创建。保留旧版程序和配置，失败时停止切换。以下在仓库根目录执行，沿用前面的 `dc` 函数；独立 HTTPS 的启停使用 `tls`。

```bash
sudo install -d -o 1000 -g 1000 -m 0700 /srv/origread/backups
cut="before-$(date +%Y%m%d-%H%M%S)"
dc stop sync
dc run --rm --no-deps -v /srv/origread/backups:/backup sync backup "/backup/$cut"
sudo test -s "/srv/origread/backups/$cut/manifest.json"
# 核验备份并保留旧版程序后再更新。固定版本时先修改 compose.env 中的标签。
# 本地构建用户用上面的源码构建步骤代替下一行。不要再次 init。
dc pull sync
dc up -d --wait
```

按所选入口复查健康、未签名业务请求及已授权设备。直接运行 Node 的示例见 [systemd 单元](../deploy/sync/origread-sync.service)。以下是独立的备份和恢复示例，使用同版 Node 24.24.0、有权读写卷的账户和绝对路径；先停止服务，备份父目录须存在，恢复目录须预先创建且为空。不要直接复制运行中的 SQLite 文件。

```sh
export SYNC_SERVER_ROOT=/srv/origread/live
export SYNC_SERVER_INSTANCE=reader-home
node out/sync-server/cli.mjs backup /backup/origread/cut-001
export SYNC_SERVER_ROOT=/srv/origread/recovered
node out/sync-server/cli.mjs restore /backup/origread/cut-001
# 至此禁止启动，只有核实原实例最新授权库仍可信时才执行：
node out/sync-server/cli.mjs reconcile /srv/origread/live/sync-server.db
```

- 备份通过 SQLite 固定 cut，校验数据库、快照、受托管引用和文件内容，最后写 manifest.json。清单记录备份编号、schema、运行时、实例、历史代次、AUTH 序列、快照根和所有完整附件。部分上传需要重传。备份完成后将完整目录另存到独立介质，设备恢复秘密不要放在服务卷内。
- 恢复先进入 RESTORING；校验成功后同时轮换服务历史和存储副本身份，进入 RECOVERING。reconcile 的参数必须是**由空间管理者确认、独立保存且包含最新撤销记录的权威数据库**，不能使用被恢复的旧备份充当见证。程序校验实例、账本前缀和后续签名，无法单独判定运维提供的见证是否为最新。没有可信见证时保持隔离。授权完成后再切换挂载，启动并检查健康、设备权限和实际同步。
- 升级前保留当前程序、配置和完整恢复集；停止旧进程后由单个新进程迁移，核对健康和读写再开放。失败则恢复与原二进制匹配的备份并核对最新授权，不对升级后的卷直接降级。服务器不主动回收尚未证明安全的历史。
