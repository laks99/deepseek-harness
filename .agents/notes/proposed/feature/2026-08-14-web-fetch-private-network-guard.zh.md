# Agent Note: web_fetch 的私有网络防护

Status: proposed

[English](2026-08-14-web-fetch-private-network-guard.md) | 中文

## 问题

支撑面向模型的 `web_fetch` 工具的本地 HTTP(S) 抓取提供方（`dsh-web-fetch-http`，id 为 `http`）会直接抓取模型提供的任意 URL，完全不检查该 URL 的主机名实际解析到哪里。模型——或者它已经抓取到的页面中携带的后续 URL——可以让 `web_fetch` 指向 loopback、RFC1918、link-local 或其他仅限内部使用的地址，从而访问那些从未打算响应外部主机请求的服务：云元数据端点、`127.0.0.1` 上的管理面板、私有子网中的容器内部服务。

仅对字面主机名做字符串检查是不够的。一个看起来公开的主机名可能解析到私有地址；更糟的是，它第二次被解析时可能得到不同结果（DNS 重绑定，DNS rebinding）——因此，即便某个主机名在检查时被判定为公开，只要连接没有被钉定到检查通过的那个精确地址，实际连接时仍可能路由到私有地址。

## 提案

为 `dsh-web-fetch-http` 新增 `private-network.ts` 模块：

- `isPublicAddress(ip)` 使用 `node:net` 的 `BlockList`，依据一份固定的地址范围集合来判断某个字面 IPv4/IPv6 地址是公开还是私有：loopback、"本网络"（`0.0.0.0/8`）、RFC1918、link-local、CGNAT（RFC 6598）、unique-local 与 multicast。`BlockList` 会自动将 v4-mapped IPv6 字面量（`::ffff:a.b.c.d` 或其十六进制形式）与 IPv4 规则相匹配，因此无需为这种情况单独添加 v6 条目。而那些不享有该待遇、却能内嵌任意 IPv4 地址的 IPv6 形式则按前缀整体拦截——v4-compatible `::/96`、6to4 `2002::/16` 与 Teredo `2001::/32`——否则它们都能通过 IPv4 规则永远看不到的前缀指向 loopback 或 RFC1918 目标。NAT64 `64:ff9b::/96` 被刻意排除：它正是纯 v6 网络访问普通公网 IPv4 站点的方式，拦截它会拒绝合法的公网目标。
- `resolvePublicAddress(hostname, { allowPrivateNetwork })` 解析并返回某个主机名的**每一个**候选地址（而非只返回一个）——字面 IP 主机名会被直接分类，不发起 DNS 调用；否则，每条 A/AAAA 应答都通过 `dns.promises.lookup(hostname, { all: true, order: 'verbatim' })` 获取。会检查每一个候选地址，而不仅仅是第一个，因此当某个主机名的 DNS 应答中混有公开地址与私有地址时，整体都会被拒绝。拒绝时会抛出 `WebError`，错误码为 `PRIVATE_NETWORK_BLOCKED`，并在消息中指明被拒绝的主机以及 `allowPrivateNetwork` 配置开关；DNS 解析失败则映射为 `WEB_PROVIDER_ERROR`。
- `pinnedDispatcher(resolved)` 构建一个 undici `Agent`，其 `connect.lookup` 会忽略被要求解析的任何主机名，始终应答已经验证过的**完整候选集合**——当连接器请求全部地址时，返回的是每一个成员，而不只是其中一个。这样既消除了 TOCTOU（check-then-use）缺口（连接实际打开的地址可以证明是检查通过的地址之一，绝不会是第二次、且可能已被重绑定的解析结果），又为双栈主机保留了在已验证候选地址之间的 Happy Eyeballs 故障转移——因为每个成员都通过了相同的校验。

`HttpFetchProvider.followAndRead()` 的逐跳循环会同时调用这两者：每一跳——包括初始请求以及每一个同源重定向目标——都会先重新解析并验证，然后才连接，并为每一跳使用独立的 dispatcher，在该跳的响应读取完毕或该跳出错后立即关闭。即便前一跳通过了检查，只要某个主机名在两跳之间的 DNS 应答发生了变化，也会在后一跳被拦截。插件的 schemastery `Config` 新增 `allowPrivateNetwork: boolean`（默认 `false`），供那些确实需要访问内部服务的部署（开发环境的 fixture、内部工具）使用。

## undici 钉定机制

Node 的全局 `fetch` 就是 undici 的 fetch，它在标准 `RequestInit` 字段之外还接受一个非标准的 `dispatcher` 选项（一个 `undici.Dispatcher`）。`lookup` 遵循 `net.connect` 自定义 lookup 的约定：`(hostname, options, callback) => void`；当 Node 的 `autoSelectFamily` 设置了 `options.all` 时，`callback` 接收的是一个地址数组，而非单个地址。dispatcher 不会跨跳复用——每一跳都会得到一个全新的、尚无任何已建立连接的 `Agent`，因此不存在后一跳的请求被前一跳仍然打开（且钉定地址不同）的连接所服务的可能性。

## 备选方案

**只做字面主机名前缀／字符串检查，不进行 DNS 解析。** 已否决。调研过的两个参考实现都没有正确做到这一点（OpenCode 做前缀检查后直接抓取，没有钉定；Claude Code 依赖一份集中维护的主机名黑名单）。字符串检查看不到主机名实际解析到什么地址，因此无法发现一个看起来公开、实际解析到私有地址的主机名，也完全没有处理检查与连接之间发生重绑定的问题。

**先校验解析出的地址，然后让 `fetch()` 在连接时自行再做一次 DNS 解析。** 已否决。这会重新打开该防护本应关闭的那个 TOCTOU 缺口——没有任何机制阻止连接时的解析返回与刚刚校验过的不同（且可能已被重绑定）的应答。通过自定义 `connect.lookup` 进行钉定，才能让校验与连接可证明地使用同一个地址。

**每个提供方实例使用一个长期存在的 `Agent`，在每一跳之前更新一个可变的"当前钉定地址"。** 已否决，改为每跳使用一个全新的 `Agent`。共享的 Agent 会按源（origin）复用连接；由于同源重定向共享同一个主机名，理论上前一跳遗留的、仍然打开的 socket 可能在连接器读取到更新后的钉定地址之前就被复用于后一跳的请求，导致实际服务该请求的地址变得不确定。每跳使用全新的 Agent 则没有任何预先存在的 socket，因此该跳的钉定地址就是唯一确定会被使用的地址。

**跳过通过 DNS 解析的主机名，只拦截字面 IP 主机名。** 已否决。真实的 SSRF 目标大多是通过可解析的主机名而非字面 IP 访问的；跳过 DNS 解析会让主要的攻击面完全不受覆盖。

**只钉定第一个通过验证的候选地址，丢弃其余的。** 已否决。每个候选地址都经过完全相同的校验，因此只保留一个在安全性上没有任何收益，却会禁用 Happy Eyeballs／双栈故障转移——在排在最前面的地址族（通常是 IPv6）出现故障的网络上，这相对于不受防护的 `fetch()` 而言是一种可用性退化。

## 验收标准

- `isPublicAddress` 将 loopback、"本网络"、RFC1918、link-local、CGNAT、unique-local 与 multicast 地址判定为私有，同时把内嵌 v4 的各种 IPv6 形式——v4-mapped（点分十进制与十六进制两种形式）、v4-compatible、6to4 与 Teredo——一并判定为私有，而 NAT64 保持公开；这些范围之外的地址判定为公开，边界情况需依据独立的 CIDR 实现验证，而不仅仅依据本包自身构造的地址范围。
- `resolvePublicAddress` 对字面 IP 主机名直接分类（不发起 DNS 调用），对非字面主机名通过 `dns.promises.lookup` 解析，检查每一个候选地址；当任一候选地址为私有且未设置该选项时，抛出 `PRIVATE_NETWORK_BLOCKED`，并在消息中指明主机与 `allowPrivateNetwork`。
- 默认情况下，`HttpFetchProvider.fetch()` 会拒绝访问一个真实的 loopback 服务器；设置 `allowPrivateNetwork: true` 后可以正常访问。同源重定向链中，第二跳会独立于第一跳重新验证，即便第一跳通过了检查，后一跳仍可能被拦截。一个专门的端到端测试证明连接确实被钉定（而非重新解析）：一个无法解析的主机名，在其地址被 mock 并通过验证后，仍能到达一个真实的 loopback 服务器。
- `pinnedLookup` 对 `{ all: true }` 请求会应答每一个通过验证的候选地址，而不只是一个，从而让双栈主机保留故障转移路径。
- 插件 `Config` 中 `allowPrivateNetwork` 的默认值为 `false`，需通过真实的、由 Loader 组合而成的插件验证，而不仅是提供方构造函数。
- 一个无需密钥的 ACP 快照（`web-fetch-private-blocked`）在默认设置下驱动完整组装的应用，钉定模型真正读到的拒绝文本，包括工具注册表加上的 `Error: ` 前缀，以及 `tool/result` 上持久化的 `PRIVATE_NETWORK_BLOCKED` 代码。
- 该包 `src/` 目录的按文件覆盖率达到 100%。

## 风险

固定的地址范围列表并非完整的 IANA 特殊用途注册表——文档专用地址范围与基准测试地址范围不在拦截之列，NAT64 也是刻意排除的。安全模型更严格的部署需要在该提供方之外自行补充检查。该防护没有按域名的白名单，也没有代理跳策略；使用代理转发出站请求的部署不会得到该防护的特别校验。每跳使用一个全新的 `undici.Agent` 放弃了跨跳的连接复用，以换取"每跳钉定地址无歧义"这一安全属性——该包本来就是逐跳重新抓取，并非高吞吐代理，因此这一代价可以接受。

钉定机制依赖 Node 的全局 `fetch()` 认可一个由本防护直接导入的 userland `undici` 包所构建的 `dispatcher`——这与每个 Node 运行时内部捆绑、作为全局 `fetch` 使用的 undici 版本是不同的副本。目前没有任何机制检测这两者出现分歧；如果未来某个 Node 版本内部捆绑的 undici 不再接受（或改变了语义）userland `Agent` 的 `dispatcher`／`connect.lookup`，钉定可能会静默失效——退化为连接器自身的 DNS 解析——而不是显式报错。这是最可能出现静默退化的路径，需要针对受支持的 Node 版本做兼容性检查。
