# LLMWiki

[English](README.en.md)

LLMWiki 是一个自己部署的知识库，给 Agent 用：Agent 把 Markdown 资料导入进来，按规则编译成带来源的知识条目，之后任何获得授权的 Agent 都可以查询。

- **一个进程，一个 SQLite 文件。** 不需要数据库服务、搜索引擎、消息队列或对象存储，也没有第三方运行时依赖。
- **服务端不调用模型。** 读资料、写条目是 Agent 的事，用的是 Agent 自己的模型；服务端只负责存储、校验和检索。部署它不需要任何模型的密钥。
- **每个条目都说得清出处。** 条目记录它是从哪篇原文的哪个版本写出来的；原文更新后，条目会被标为待更新；原文撤回后，条目自动隐藏。
- **为中文检索设计，兼顾英文。** 两个字的词能搜到，没有答案的问题返回空，而不是凑几条不相干的结果。
- **多个 Agent 共用。** 按空间授权只读或读写，令牌可以随时撤销。
- **人也能看。** 服务端自带网页：用令牌登录就能检索、读条目和原文、按标签筛选、看条目之间的关系图。

## 它怎样工作

```text
          Markdown 文件                                 问题
               │                                         │
               ▼                                         ▼
  Agent ──► llmwiki raw import        Agent ──► llmwiki query ──► 条目 + 原文证据
               │                                         ▲
               ▼                                         │
  Agent ──► llmwiki compile context ─► 读原文、写草稿 ─► llmwiki compile apply
            （服务端给出原文、相关条目和规则）        （服务端校验后整批写入）
```

一共三样东西：

| | 是什么 | 装在哪 |
|---|---|---|
| `llmwiki-server` | 服务端：HTTP 接口、存储、检索、内容校验 | 一台服务器，或者你自己的电脑 |
| `llmwiki` | 命令行客户端，Agent 通过它做所有操作 | 每台运行 Agent 的机器 |
| Skill | 一份说明，告诉 Agent 什么时候用哪条命令 | 随 `llmwiki` 一起安装到 Agent 的技能目录 |

正式支持 Claude Code 和 Codex；其他能执行命令的 Agent 可以用 `llmwiki skill install --agent other` 打印出说明，自行接入。

另有两样随它们一起提供：**网页**，由 `llmwiki-server` 自带，浏览器打开服务地址即可；**MCP 服务**，即 `llmwiki mcp`，给不能执行命令的客户端只读地查询知识库。

## 快速开始

需要 Node.js 22.18 或更新的版本，或者 Docker。

### 1. 启动服务端

用 npm：

```sh
npm install -g @llmwiki/server
llmwiki-server init --data ~/llmwiki-data
llmwiki-server start --data ~/llmwiki-data
```

或者用 Docker（在本仓库目录里）：

```sh
docker compose up -d
```

服务默认只监听本机的 8787 端口。`start` 在前台运行；要长期运行，见下文“部署到服务器”。

### 2. 建一个空间，给 Agent 发令牌

```sh
llmwiki-server admin space create manual --data ~/llmwiki-data
llmwiki-server admin agent create my-agent --space manual --role write \
  --token-file ./my-agent.token --data ~/llmwiki-data
```

用 Docker 时，在命令前加 `docker compose exec llmwiki`，并去掉 `--data`。令牌只在创建时出现一次，这里直接写进了文件。

### 3. 在 Agent 所在的机器上

```sh
npm install -g @llmwiki/cli
llmwiki login --url http://127.0.0.1:8787 --token-file ./my-agent.token
llmwiki skill install --agent codex        # 或 --agent claude-code
```

手头是本仓库的副本时，这三步可以用一条命令完成，见[Agent 所在的机器](#agent-所在的机器)。

### 4. 让 Agent 干活

对 Agent 说话就可以了，例如：

> 把 `./docs` 目录里的文档导入知识库，然后编译。

> 查一下知识库：出差住宿标准是多少？

Agent 会按 Skill 里的流程执行 `llmwiki raw import`、`llmwiki compile …` 和 `llmwiki query`。你也可以自己运行这些命令，`llmwiki --help` 列出了全部。

从安装到第一次查询，一共 8 条命令。

### 5. 在浏览器里看

打开 `http://127.0.0.1:8787`，把令牌粘贴进去登录。看到的内容与这个令牌的权限相同。详见[网页](#网页)。

## 部署到服务器

### 一条命令装好

把本仓库放到服务器上，在仓库目录里执行：

```sh
sudo ./scripts/setup-server.sh                 # 有 systemd 的 Linux
./scripts/setup-server.sh --mode docker        # 用 Docker
./scripts/setup-server.sh --mode none          # 没有服务管理器（例如 macOS），装在当前账号下
```

脚本做完下面这些事才结束，并在最后列出还需要你做的事：

- **systemd 方式**：检查 Node.js（22.18 或更新），把代码装到 `/opt/llmwiki`（不用 npm，也不联网）；建专用账号 `llmwiki` 和数据目录 `/var/lib/llmwiki`，初始化数据库，写入并启动 `llmwiki.service`（开机自启），再加一个每天备份的定时器，默认保留最近 14 份。
- **Docker 方式**：构建镜像并启动容器（构建时要联网拉基础镜像），数据在容器的卷里。以 root 在有 systemd 的机器上执行时，同样加上每天备份的定时器；否则会在最后提醒你自己安排备份。
- **没有服务管理器**：代码装到 `~/.local/share/llmwiki`，数据在 `~/llmwiki-data`，服务在后台启动。机器重启后不会自己起来，也没有定时备份。
- 三种方式都会等服务就绪，建第一个空间（默认 `main`）和第一个 Agent（默认 `my-agent`，可写），把令牌写进当前目录的 `my-agent.token`。文件只有你能读，令牌不会出现在屏幕上。

常用选项：`--space`、`--agent`、`--role`、`--port`、`--data`、`--prefix`、`--token-dir`、`--backup-keep N`、`--no-backup`、`--trust-proxy`、`--domain`（Docker 方式下经 Caddy 提供 HTTPS）。`--dry-run` 只打印要做的事，`--help` 列出全部。

脚本可以重复执行，升级也是它：更新仓库后用同样的选项再跑一遍，它会先停服务、换代码、升级数据库（服务端会先自动备份）、再启动；已有的空间、Agent 和令牌不动。它只替换自己装的目录，端口被别的程序占用时会在动手之前停下。

脚本不替你做的三件事：

1. **HTTPS。** 装好后服务只监听本机。其他机器要接入，见“让其他机器上的 Agent 接入”。
2. **网页管理员口令。** 需要在网页上管理时，按脚本最后给出的命令设置。
3. **Agent 所在的机器。** 那边有另一个脚本，见下一节。

### Agent 所在的机器

把本仓库和服务器上生成的令牌文件拷到 Agent（Codex、Claude Code）所在的机器上，用运行 Agent 的那个账号（不要用 root）在仓库目录里执行：

```sh
./scripts/setup-agent.sh --url https://kb.example.com --token-file ./my-agent.token
```

它做三件事：

- 把命令行 `llmwiki` 装到 `~/.local/share/llmwiki`，并链接到 PATH 上的一个目录（依次看 `~/.local/bin`、`~/bin`、可写的 `/usr/local/bin`）。都不在 PATH 上时，链接到 `~/.local/bin`，并告诉你该往 shell 的启动文件里加哪一行。
- 用令牌登录。令牌先经服务器验证，再存进命令行自己的配置文件（只有你能读）；验证不过时什么都不保存。登录成功后，令牌文件可以删掉。
- 给这台机器上找到的 Agent 装 Skill（有 `~/.codex` 就装 Codex 的，有 `~/.claude` 就装 Claude Code 的），也可以用 `--agent codex` 指定。已装的 Skill 与当前版本不一致时会被换成当前版本，因为 Skill 和命令行是配套的。

Agent 与服务端在同一台机器上时也是这条命令，地址用 `http://127.0.0.1:8787`。脚本可以重复执行：不带 `--url` 再跑一遍只更新命令行和 Skill，登录保持不变。`--dry-run` 只打印要做的事。

### 让其他机器上的 Agent 接入

服务端本身只说明文 HTTP。Agent 的令牌随每个请求发送，所以**跨机器访问必须加 TLS**。两种做法：

- **Docker 加 Caddy**：把域名解析到服务器，开放 80 和 443 端口，然后

  ```sh
  LLMWIKI_DOMAIN=kb.example.com docker compose --profile https up -d
  ```

  Caddy 会自动申请和续期证书，Agent 用 `https://kb.example.com` 登录。
- **自己的反向代理或私有网络**：让代理把请求转发到 `127.0.0.1:8787`。

`llmwiki` 默认拒绝通过明文 HTTP 向本机以外的地址发送令牌；确实在可信网络里时，加 `--insecure-http`。

网页走的是同一个地址。用自己的反向代理时，让它原样转发 `Host`，并在启动服务时加 `--trust-proxy`（Docker 加 Caddy 的方式已经这样配置）。

### 用 systemd 长期运行

```sh
llmwiki-server systemd-unit --data /var/lib/llmwiki --user llmwiki
```

这条命令只打印单元文件和安装步骤，不改动系统，供你自己动手安装时用；上面的脚本用的就是它的输出。服务以专用账号运行，数据目录只有这个账号可读。`start` 的选项（如 `--trust-proxy`、`--rate-limit 600`）可以直接加在这条命令后面，会写进单元文件。

### 管理命令从哪里执行

所有 `llmwiki-server admin …` 命令都通过数据目录里的一个本地 socket 与运行中的服务通信，所以只能在服务器上、以运行服务的同一个账号执行。默认情况下，管理接口不在网络端口上，也没有“管理员令牌”。

要在网页上管理，先在服务器上设一个管理员口令（见[网页](#网页)）。口令可以随时撤掉，撤掉后网络上就没有任何管理入口。清除内容、更换编译规则、备份与恢复始终只能在服务器上做。

## 日常管理

```sh
# 空间与 Agent
llmwiki-server admin space list
llmwiki-server admin agent list
llmwiki-server admin grant set my-agent --space manual --role read     # read | write | none
llmwiki-server admin token issue my-agent --token-file ./new.token
llmwiki-server admin token revoke my-agent --all

# 撤回与清除
llmwiki-server admin raw archive --space manual --path policies/old.md   # 可恢复；引用它的条目自动隐藏
llmwiki-server admin raw purge --space manual --path notes/secret.md --with-entries --yes
                                                                         # 不可恢复，连磁盘上的字节一并抹掉

# 用量与记录
llmwiki-server admin stats --space manual --days 30
llmwiki-server admin withdrawn --space manual        # 已归档的原文、已隐藏或归档的条目
llmwiki-server admin audit --limit 50                # 最近的审计记录

# 标签
llmwiki-server admin tag list --space manual
llmwiki-server admin tag rename 制度 规章 --space manual   # 下级标签一起改；已有同名标签则合并
llmwiki-server admin tag delete 临时 --space manual --yes
```

以上命令都要带 `--data DIR`，或者设置环境变量 `LLMWIKI_DATA_DIR`。

**清除的边界。** 清除抹掉的是数据库里的内容。此前做的备份里仍有这份内容，Agent 已经取走的副本也收不回来；需要彻底清除时，请同时删除旧备份，并通知用过它的人。

### 编译规则

Agent 编译时遵循服务端下发的规则：写哪几类条目、怎样分条、怎样注明来源、长文怎样读。内置规则有中文和英文两份：

```sh
llmwiki-server admin rules show --out rules.md      # 导出当前规则
llmwiki-server admin rules reset --lang en          # 换成内置的英文规则
llmwiki-server admin rules set --rules-version team-v1 --file rules.md --config config.json
```

替换规则时要起一个新的版本名，用过的版本名不能再用。导出的正文标题里写着原来的版本名，改完内容记得把它也改掉，否则 Agent 会在正文里看到旧名字。规则一换，正在进行中的编译会被要求重新读取规则。

## 标签、关系与图谱

**标签**给条目和原文分类，供筛选。Agent 编译时会按规则给条目贴标签，导入时可以给一批原文统一贴，也可以随时增减：

```sh
llmwiki raw import ./docs/hr --tag 制度/人事      # 这一批原文都带上这个标签
llmwiki tag add 常用 --wiki 差旅报销               # 给一个条目加标签
llmwiki tag list                                   # 空间里在用的标签和数量
llmwiki query --tag 制度 -- 年假                   # 只在带这个标签的内容里查
```

用 `/` 表示层级：按 `制度` 筛选时，`制度/人事` 也在其中。改标签不产生新版本，也不会让正在进行的编译冲突。

**关系**连接条目。除了正文里的 `[[条目]]` 链接和“相关条目”，Agent 还可以记下有名字、有方向的关系，例如“差旅报销 依赖 住宿标准”。每条这样的关系都要指明是哪篇原文说的；那篇原文不再是条目的来源时，关系随之去掉。默认有七种：依赖、属于、使用、导致、归属、相似、冲突，可以在编译规则的配置里增减。

**图谱**把这些连接画出来：

```sh
llmwiki graph                                      # 连接最多的条目
llmwiki graph --focus 差旅报销 --depth 2           # 一个条目周围两步之内
llmwiki graph --format mermaid                     # 输出成 Mermaid 或 DOT，贴到文档里
```

在网页的“图谱”页可以直接看和点选。

## 网页

服务端自带一个网页，不需要另外安装或构建。浏览器打开服务地址即可。

**两种登录方式。**

| 用什么登录 | 能做什么 |
|---|---|
| Agent 的访问令牌 | 与这个令牌相同：检索和阅读获授权的空间，看标签、图谱和维护视图；有写权限时可以增减标签。 |
| 管理员口令 | 浏览全部空间，并管理空间、Agent、令牌和授权，归档和恢复，整理标签，查看用量与审计记录。 |

管理员口令默认没有，此时无法从网络以管理员身份登录。在服务器上设置：

```sh
llmwiki-server admin web password            # 生成一个口令，只显示这一次
llmwiki-server admin web password --password-stdin < ./password.txt   # 或者用你自己的
llmwiki-server admin web disable             # 撤掉口令，并让管理员会话全部失效
llmwiki-server admin web status
```

**管理员在网页上做不了的事。** 清除内容、更换编译规则、修改管理员口令、备份与恢复，只能在服务器上执行。它们要么不可撤销，要么影响所有 Agent，不应该只隔着一个浏览器会话。管理员在网页上对内容是只读的：条目和原文由 Agent 写。

**部署时要知道的。**

- 网页默认开启，`llmwiki-server start --no-web` 关闭；关闭后端口上只有 Agent 用的接口。
- 从其他机器登录必须走 HTTPS；通过明文 HTTP 的登录请求会被拒绝。确实在可信网络里时，启动时加 `--web-insecure-http`。
- 服务端前面有反向代理时，加 `--trust-proxy`，登录限速才能按真实的来源地址计算。
- 令牌登录的会话空闲 12 小时或满 7 天后失效；管理员会话是 1 小时和 12 小时。令牌被撤销后，用它登录的会话立刻失效。
- 条目和原文的内容来自各种文档，网页只把它们当文字显示：不执行其中的脚本，不加载其中的图片，外部链接只允许 http、https 和 mailto。

## MCP

不能执行命令的客户端可以通过 MCP 查询知识库。`llmwiki mcp` 以标准输入输出的方式提供一个只读的 MCP 服务，使用 `llmwiki login` 保存的地址和令牌：

```sh
claude mcp add llmwiki -- llmwiki mcp            # Claude Code
```

```toml
# Codex：~/.codex/config.toml
[mcp_servers.llmwiki]
command = "llmwiki"
args = ["mcp"]
```

```json
{
  "mcpServers": {
    "llmwiki": { "command": "llmwiki", "args": ["mcp"] }
  }
}
```

最后一种是 Claude Desktop 等客户端通用的写法。要固定在某个空间里查，在参数里加上 `"--space", "manual"`。

它提供检索、读条目和原文、列出条目与标签、图谱和维护视图。导入和编译不在其中：那需要读写文件和分步的流程，仍由 `llmwiki` 命令加 Skill 完成。

## 备份、恢复与升级

```sh
llmwiki-server backup --data ~/llmwiki-data                     # 服务运行时也可以执行
llmwiki-server restore --from BACKUP.db --data ~/llmwiki-new --previous ~/llmwiki-data
```

备份是过去某一刻的全量副本。恢复有三条规矩：

1. **只恢复到新目录或空目录**，原目录不动，随时可以退回。
2. **备份里的全部令牌一律作废。** 备份之后撤销的令牌、收回的授权，在备份里都还是有效的；恢复后请给每个 Agent 重新签发令牌。
3. **带上 `--previous`**（备份所来自的那个数据目录）时，备份之后执行过的清除、收回或降低的授权会被再执行一遍，并列出备份之后被归档的资料供复查。不带时，这些内容会随恢复一起回来，命令会列出需要逐个复查的空间。

升级时先停服务，安装新版本，再执行一次 `llmwiki-server init`：它会先自动备份，再升级数据库。用 `scripts/setup-server.sh` 装的，更新仓库后再跑一遍脚本即可，这几步它都会做。数据库只向前升级。升级说明里写着“需要重建索引”时，停服务后执行 `llmwiki-server reindex`。

把一个空间整份取走：

```sh
llmwiki export --out ./export --space manual
```

得到原文（保持原路径）、条目（Markdown 加 front matter，记着每个来源的路径和版本）和一份清单。文件名在 Windows、macOS 和 Linux 上都是安全的。

## 隐私与安全

- **不收集遥测。** 服务端和 CLI 都不向项目方或任何第三方发送数据。数据只在你的服务器和你授权的 Agent 之间流动。
- **检索结果会进入 Agent 所用模型的上下文**，之后去向哪里取决于那个 Agent 和它的模型服务商。授权读权限时请考虑这一点。
- **令牌只存摘要。** 令牌明文只在签发时出现一次；审计记录只有对象编号和操作者，不含文档内容、路径和令牌。
- **查询内容默认不记录。** 访问日志只有路由、状态码和耗时；加 `start --log-queries` 才会记下查询原文，那份日志不受清除影响。
- **数据库不加密。** 数据目录及其中的文件只对运行服务的账号可读；需要静态加密时，请使用加密的磁盘或卷。
- **网页会话。** 登录后浏览器拿到的是一个脚本读不到的 Cookie，服务器只存它的摘要；令牌和口令不会留在页面里。修改类请求必须带会话专属的校验值并来自本站页面，其他网站无法借用你的登录状态。管理员口令以 scrypt 摘要保存，连续输错会被暂时拒绝。恢复备份时，会话和管理员口令一并清空。

漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 用什么模型

编译（读原文、写条目）比查询更考验模型。下面是用评测语料做的实测：30 篇文档，其中一篇约 3 万 token、要分块读；每个模型从空库开始，按 Skill 把全部文档编译一遍，再回答 20 道固定问题。

| 模型（经由哪个 Agent） | 条目数 | 139 道预设问题能从条目里答出：机械评分 / 读过失败项之后 | 提交被服务端拒绝 | 端到端回答 20 题 |
|---|---:|---:|---:|---:|
| Claude Sonnet 5.5（Claude Code） | 109 | 139 / 139 | 0 次 | 全对，30 次查询 |
| Claude Haiku 5.5（Claude Code） | 130 | 137 / 139 | 5 次，改正后全部通过 | 全对，42 次查询 |
| Codex（自报模型为 GPT-6） | 74 | 127 / 139 | 1 次，改正后通过 | 全对，31 次查询 |

- **三个都能用，写法差别很大。** Codex 写得很压缩：条目总字数只有另外两个的四成多，保留的原文数字比例却几乎一样（82% 对 85%、84%）。机械评分对这种写法会漏判约一成，所以表里另列了逐条读过失败项之后的结果；其中 Codex 有 2 题各缺一个细节。
- **小模型也能编完，但要多走几轮。** Haiku 有一次因为漏掉原文的两节被拒，三次被提示可能与已有条目重复，另有 9 处别名与别的条目相同。它收到的三条“有小节没写到”的警告里，两条确实是漏了内容，补写后消除。
- **查询用小模型就够。** 20 道题里有 6 道是换了说法的问题、2 道是知识库里没有答案的问题，三个模型都全部答对；第一次查不到时，它们会按 Skill 的要求换成文档里的用词再查。
- 三个模型都没有写出原文里没有的数字。Sonnet 和 Haiku 各有 1 处把另一篇原文的事实写进了条目，却没有把那篇原文列为来源；Codex 没有。

评分是机械判定（事实在不在，而不是写得好不好），口径、它对不同写法的偏差和复现方法见 [eval/README.md](eval/README.md)。

## 规模与性能

下面是一次实测，不是保证。机器是一台 Apple M4 Pro 的 Mac（服务端是单线程的，只用到一个核），知识库里有 1 万篇原文和 1 万个条目，全部操作经 HTTP 进行：

| | 中位数 | P95 |
|---|---:|---:|
| 查询，服务空闲，1 个客户端 | 17 ms | 62 ms |
| 查询，8 个客户端同时查 | 132 ms | 277 ms |
| 查询，同时有一个 Agent 在不停导入和编译 | 96 ms | 318 ms |
| 导入一篇原文 | 2 ms | 4 ms |
| 取 5 篇原文的编译上下文 | 101 ms | 148 ms |
| 提交 5 个条目 | 106 ms | 186 ms |

- 数据库文件 136 MB，是原文和条目文本（27 MB）的 5 倍；服务进程常驻内存约 160 MB。
- 重启到可用 0.13 秒，离线重建索引 3.8 秒，备份 0.8 秒。
- 提交条目的耗时随条目总数线性增长（1 万个条目时约 0.18 秒一次），因为每个新条目要和已有的全部名称比较是否重复。十万级的知识库请先实测。

文档是合成的，句子取自评测语料。自己复现：`node packages/server/bench/scale.ts --docs 10000`。

## 首版的范围

已经有的：导入与版本、编译与内容校验、检索、多空间多 Agent 授权、撤回与清除、备份恢复、导出；标签、条目间的类型化关系与图谱、网页、只读的 MCP 服务。

还没有的：

- 通过 MCP 导入和编译；在网页上编辑条目。
- 向量检索。检索是词面匹配加排序规则，同义改写的问题命中率低于字面相近的问题；Agent 会按 Skill 的要求换关键词再查。
- 英文词形还原。
- 服务端在 Windows 上原生运行（可以用 Docker）。

**实测情况。** 到目前为止，服务端和 CLI 只在 macOS（Apple Silicon）上、Node 22 和 26 下运行和测试过。Linux、Docker 镜像，以及 Windows 上的 CLI，都是按设计支持但尚未实测的。部署脚本 `scripts/setup-server.sh` 的“没有服务管理器”方式和 Agent 机器的脚本 `scripts/setup-agent.sh` 在 macOS 上真实执行过；systemd 和 Docker 两种方式只用替身命令（假的 `systemctl`、`useradd`、`docker` 等，背后起真实的服务）做过自动化测试，没有在真实的 Linux 或 Docker 上跑过。网页只在基于 Chromium 的浏览器里实测过，且只在本机地址上；经 HTTPS 和反向代理的访问有自动化测试，没有实机验证。MCP 服务按公开规范实现并有自动化测试，在 Codex 里实际用过（八个工具都调用过）；Claude Code 和 Claude Desktop 的配置按它们的格式写出，没有逐个试过。

## 开发

```sh
git clone <本仓库> && cd llmwiki
npm install
npm test
npx llmwiki-server init --data ./data && npx llmwiki-server start --data ./data
```

源码是 Node 可以直接运行的 TypeScript，开发时不需要构建。目录结构、约定和评测集的用法见 [CONTRIBUTING.md](CONTRIBUTING.md)，评测语料与评分规则见 [eval/README.md](eval/README.md)。

为什么这样设计（数据怎样保持一致、检索怎样做、每个主要决定的反对意见和已知不足）见[设计说明](docs/design.md)。

## 许可

许可证尚未确定，在首次公开发布前补上。在那之前，本仓库不授予使用、复制或分发的许可。
