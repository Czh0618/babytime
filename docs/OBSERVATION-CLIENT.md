# 可选观察事件上报客户端

这个命令接收已有的结构化声音分类或心跳事件，先写入本机 SQLite，再尝试投递到现有观察接口。它不采音、不运行后台任务，也不会自行定时重试；采集器或使用者需要显式运行命令。声音事件不是照护记录，仍需在家庭端核对。

## 前提与配置

- 使用支持直接执行 TypeScript 和 `node:sqlite` 的 Node.js；本项目已在 Node.js 26 验证。
- 在家庭界面创建设备，保存设备 ID、绑定版本及**设备凭证**。心跳需要设备已设置心跳间隔。设备凭证不是家庭密钥。
- 准备仅当前用户可访问的本地目录，数据库路径必须是绝对路径。新建数据库文件默认权限为 `0600`；已有文件、父目录和备份权限由操作者负责。数据库含事件时间和分类，未加密，按家庭隐私数据管理。
- 非本机服务仅接受 HTTPS，要求正常证书验证。HTTP 只允许 `localhost`、`127.0.0.1`、`[::1]` 等回环地址；地址只填写源地址，不能带路径、查询、片段或用户名密码。不能经 HTTP 访问局域网其他主机。

在项目根目录的交互式 shell 中配置示例（将占位值换成实际信息）：

```bash
umask 077
mkdir -p "$HOME/.local/share/babytime-observations"
export OBSERVATION_DB="$HOME/.local/share/babytime-observations/nursery.sqlite"
export OBSERVATION_SERVER="https://your-babytime.example"
export OBSERVATION_DEVICE_ID="your-device-id"
export OBSERVATION_BINDING_VERSION="1"
read -rs 'OBSERVATION_TOKEN?设备凭证：'
export OBSERVATION_TOKEN
```

设备凭证只从环境变量读取，不写入队列、命令参数或程序日志；队列保存凭证的 SHA-256 摘要用于身份校验。避免将凭证写入 shell 历史、脚本、共享环境或版本库；环境变量仍可能被有权限访问该进程的用户读取。使用结束后可执行 `unset OBSERVATION_TOKEN`。

## 发送与补传

将单个 JSON 对象通过标准输入交给 `enqueue`，它会先入队并尝试投递：

```bash
printf '%s\n' '{"eventId":"nursery-20261212-001","kind":"sound","occurredAt":"2026-12-12T11:59:00Z","timeZone":"Asia/Shanghai","data":{"sound":"cry"}}' \
  | node scripts/observation-client.ts enqueue
```

`kind` 为 `sound` 或 `heartbeat`；声音的 `data.sound` 可为 `cry` 或 `other`，心跳不得携带非空 `data`。`timeZone` 为有效的 IANA 时区；时间必须是带时区的 ISO 时间，不能晚于服务端当前时间。可省略 `eventId` 和 `occurredAt`，客户端分别在入队时生成 UUID 和当前时间；如果上游可能重复调用，建议由上游提供稳定的事件编号和发生时间。不要传音频、录音内容或其他字段。

心跳示例：

```bash
printf '%s\n' '{"kind":"heartbeat","timeZone":"Asia/Shanghai"}' \
  | node scripts/observation-client.ts enqueue
```

断网或重启后，使用完全相同的配置手动补传：

```bash
node scripts/observation-client.ts flush
```

输出如 `{"sent":1,"pending":0}`，有待发送事件时退出码为 1，全部送达为 0。投递按入队顺序进行，遇到第一个失败即停止；单次请求超时 10 秒，任何网络错误、重定向、非 200/201 或缺少非空字符串 `id` 的回执都会保留事件。重复请求沿用原事件编号、时间和内容；服务端按设备和事件编号去重，因此服务器已处理但回执丢失时可以安全重试。注意服务端会拒绝未来时间、未启用心跳、撤销的凭证和已变更的绑定：需要检查设备状态、时钟和配置后再处理。

数据库固定绑定规范化服务地址、设备 ID、绑定版本和凭证摘要。更换服务、设备、绑定版本或凭证后，原数据库会拒绝打开，不能把积压事件用新身份重发。应先在原身份仍有效时完成补传；否则保留旧数据库供人工检查，并为新绑定指定新的数据库路径。旧身份已经失效时，不要修改数据库身份或复制队列绕过保护；旧事件可能无法继续投递。删除数据库会永久丢失未送达事件。

## 安全本地模拟验证

无需真实设备、凭证或外部网络，在项目根目录运行：

```bash
node --test tests/observation-client.test.ts
```

测试使用临时 SQLite、虚构凭证、注入的传输以及仅绑定 `127.0.0.1` 的临时 HTTP 服务，覆盖离线重启补传、真实观察路由幂等、回执丢失、错误回执、身份隔离、日期验证、命令行进程重启及拒绝重定向。测试不会采音或连接外部服务器。运行结果以测试命令的实际输出为准。

定向测试和全量验收结果见 [验证记录](VALIDATION.md)。
