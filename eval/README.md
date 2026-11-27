# LLMWiki 公开评测样本

这是 LLMWiki 检索基准和编译质量用例共用的一份语料与问题集，用来在公开仓库里复现调参和验收。第一批 17 篇，第二批扩充了 12 篇，另有一篇超过分块读取门槛的中心仓手册，现有 30 篇。

## 语料的来源与许可

- 语料全部是为本项目原创的虚构材料，围绕一家虚构的连锁书店“砚川书店”（Inkbrook Books）展开。组织、城市、门店、人名、供应商、出版方、展会和内部系统的名字都是编的，与现实中的任何机构、人物或产品无关，如有雷同纯属巧合。
- 语料没有引用或改写任何真实公司的文档，也没有使用受版权保护的文本，可以公开。
- 许可：随仓库许可证发布，内容为项目原创。仓库许可证尚未确定，确定后在这里补上许可证名称。
- `corpus/manuals/spine-inventory-system.md` 里有一个伪造的密钥 `sk-test-FAKE-0000-inkbrook-eval-DO-NOT-USE`，是故意放的，用来测试清除功能和“凭据不写入条目”的规则。它不对应任何真实账号。
- 示例里的网址一律用保留域 `.example`；接口示例里的会员码、预约单号都是编的。

## 目录结构

```text
eval/
  corpus/                    语料，30 篇 Markdown
    policies/                制度、通知、FAQ、方案比较、数据说明（11 篇）
    meetings/                会议纪要、会议通知、群聊记录（5 篇）
    manuals/                 操作手册、办事流程、系统说明、长文手册、筹备清单、超长手册（8 篇）
    en/                      英文文档（6 篇）
  questions.jsonl            检索问题，165 个
  compile-questions.jsonl    编译质量的预设问题，139 个
  expected-no-output.json    应判为无可沉淀内容的文档及理由
  validate.mjs               校验脚本
  instance.mjs               起一个装好这份语料的临时服务，供被测 Agent 使用
  score-compile.mjs          给编译结果评分
  told.mjs                   评分用的判法：条目有没有讲到原文的某个片段
  score-answers.mjs          给 Agent 端到端作答的结果评分
  e2e-questions.json         端到端作答固定使用的 20 道问题
  README.md
```

文件里的路径一律是相对 `corpus/` 的路径，例如 `policies/membership-points.md`。导入评测空间时请保持这组相对路径不变。

## 语料清单

| 路径 | 类型 | 语言 | 标题来源 | split |
|---|---|---|---|---|
| `policies/travel-expense-2026.md` | 含大量数字的制度 | 中文 | front matter | tune |
| `policies/travel-allowance-notice-2025.md` | 短文（通知） | 中文 | 一级标题 | tune |
| `policies/store-grading-data.md` | 含大表格的数据说明 | 中文 | front matter | tune |
| `policies/staff-book-purchase.md` | 含大量数字的制度，带一张折扣表 | 中文 | front matter | tune |
| `policies/it-duty-hours-notice-2026.md` | 短文（通知），改掉另一篇文档里的一条规定 | 中文 | 一级标题 | tune |
| `manuals/stocktake-procedure.md` | 操作手册 | 中文 | 一级标题 | tune |
| `manuals/spine-inventory-system.md` | 系统说明，含伪造密钥 | 中文 | 一级标题 | tune |
| `manuals/pos-daily-close.md` | 操作手册，含报错代码表和疑难处理 | 中文 | 一级标题 | tune |
| `meetings/2026-06-季度经营会通知.md` | 只有议程、没有结论的会议通知 | 中文 | 无 | tune |
| `meetings/2026-09-system-upgrade-sync.md` | 会议纪要，贴有日志和配置两个代码块 | 中文 | 一级标题 | tune |
| `en/gift-wrap-desk-note.md` | 短文 | 英文 | 无 | tune |
| `en/store-audio-guide.md` | 操作说明，中等篇幅 | 英文 | 一级标题 | tune |
| `policies/membership-points.md` | 含大量数字的制度 | 中文 | 一级标题 | holdout |
| `policies/supplier-settlement-comparison.md` | 方案比较 | 中文 | 一级标题 | holdout |
| `policies/退换货常见问题.md` | FAQ | 中文 | 无（只有二级标题） | holdout |
| `policies/kan-series-pricing.md` | 短文 | 中文 | 一级标题 | holdout |
| `policies/gift-card-rules.md` | 含大量数字的制度 | 中文 | 一级标题 | holdout |
| `policies/children-area-safety.md` | 制度，与营运手册同一主题的另一个侧面 | 中文 | front matter | holdout |
| `meetings/2026-03-ops-review.md` | 会议纪要 | 中文 | front matter | holdout |
| `meetings/2026-08-门店店长月会纪要.md` | 长篇会议纪要，约 3200 字，讨论多、结论少 | 中文 | front matter | holdout |
| `meetings/2026-10-读书会筹备群聊记录.md` | 群聊记录，只有问候和约时间 | 中文 | 无 | holdout |
| `manuals/damaged-book-writeoff.md` | 办事流程 | 中文 | front matter | holdout |
| `manuals/store-operations-handbook.md` | 多章节长文手册，约 8700 字 | 中文 | front matter 和一级标题都有，文字不完全相同 | holdout |
| `manuals/central-warehouse-manual.md` | 超长手册，24 章加 2 个附录，约 27500 字，估算约 29900 token，超过分块读取的门槛 | 中文 | front matter 和一级标题都有，文字不完全相同 | holdout |
| `manuals/event-booking-system.md` | 系统说明，含字段表、状态流转和接口示例 | 中文 | front matter | holdout |
| `manuals/new-store-opening-checklist.md` | 筹备清单，约一半是分发范围、修订记录和空白表单 | 中文 | 一级标题 | holdout |
| `en/imported-titles-buyer-role.md` | 角色说明 | 英文 | front matter | holdout |
| `en/special-order-procedure.md` | 操作手册 | 英文 | 一级标题 | holdout |
| `en/2026-05-imported-desk-minutes.md` | 会议纪要 | 英文 | 一级标题 | holdout |
| `en/2026-07-rights-fair-trip-report.md` | 出差报告，以叙述为主 | 英文 | front matter | holdout |

“标题来源”一列用来测试标题推导：有的文档只有 front matter 的 `title`，有的只有一级标题，有四篇两者都没有，标题只能从文件名或正文推导。四篇会议纪要（3 月例会、5 月英文纪要、8 月店长月会、9 月升级同步会）和英文出差报告都同时含有已定结论、待定事项和个人建议。

群聊记录没有出检索问题，它的 split 只是按文档划分时的归属。

## 文档之间的关系

**说法冲突组**：同一主题在两篇文档里说法不同，都带日期，能判断哪个更新。

| 组 | 文档 | 冲突内容 |
|---|---|---|
| C1 差旅补贴标准 | `policies/travel-allowance-notice-2025.md` 与 `policies/travel-expense-2026.md` | 2025 年通知：住宿 380 元、餐补 80 元且出发返回当天不减半、市内交通据实报销上限 50 元、20 天内提交。2026 版制度：住宿 450 元、餐补 100 元且出发返回当天减半、市内交通包干 60 元、30 天内提交，并写明旧通知废止。 |
| C2 无理由退货期限 | `policies/退换货常见问题.md` 与 `meetings/2026-03-ops-review.md` | 常见问题（2025-09-15 修订）写 7 天；3 月例会决定自 2026-04-01 起延长为 15 天，藏卡会员 30 天。 |
| C3 special-order 定金与截单时间（英文） | `en/special-order-procedure.md` 与 `en/2026-05-imported-desk-minutes.md` | 流程（2026-02-10 修订）写定金 30%、最低 CNY 50、每周四 16:00 截单；5 月纪要决定定金自 2026-07-01 起为 40%、最低 CNY 80，截单自 2026-06-01 当周起改为每周三 12:00。 |
| C4 信息部值班时间 | `manuals/spine-inventory-system.md` 与 `policies/it-duty-hours-notice-2026.md` | 系统说明（2026-02-20 更新）写值班时间为每天 9:00 至 21:00；信息部 2026-08-18 的通知自 2026-09-01 起改为每天 7:30 至 23:30，并写明替代系统说明里的这一条，其他内容不变。两篇都在 tune。 |

**多来源合编组**：两篇文档讲同一主题的不同侧面，说法不冲突，适合合编进同一个条目。

| 组 | 文档 | 各自的侧面 |
|---|---|---|
| M1 盘点 | `manuals/stocktake-procedure.md` 与 `policies/store-grading-data.md` | 手册讲怎么盘、报错怎么处理；数据说明讲各档门店多久盘一次、盘点差异率怎么算。 |
| M2 退货后的积分与等级 | `policies/membership-points.md` 与 `policies/退换货常见问题.md` | 制度讲规则；常见问题是对顾客的答复，另有优惠券的处理。 |
| M3 残书处理 | `manuals/damaged-book-writeoff.md` 与 `policies/supplier-settlement-comparison.md` | 流程讲怎样报损；比较一文讲三种结算模式下残书由谁承担。 |
| M4 special orders（英文） | `en/special-order-procedure.md` 与 `en/imported-titles-buyer-role.md` | 流程讲门店怎样下单；角色说明讲采购的权限、时限和考核。 |
| M5 少儿区与无人看护的儿童 | `manuals/store-operations-handbook.md` 与 `policies/children-area-safety.md` | 手册讲少儿区的陈列尺寸，以及发现无人看护儿童时的第一步处置；安全管理规定讲每日检查、员工与儿童相处的界限、各年龄的陪同要求、找到监护人以后的交接和儿童受伤的处理。编译时应并入或关联已有的主题，不应另写一个重复的条目。两篇都在 holdout。 |

分组以外还有几处两篇文档说到同一件事、说法一致的地方，出了 `multi_source` 问题但没有单列成组：礼品卡的有效期和遗失（`policies/gift-card-rules.md` 与营运手册），少儿区内的拍摄（`policies/children-area-safety.md` 与 8 月店长月会纪要）。

**其他特意安排的内容**

- 无可沉淀内容：`meetings/2026-06-季度经营会通知.md` 只有议程，`meetings/2026-10-读书会筹备群聊记录.md` 只有问候、约时间和“收到”，见 `expected-no-output.json`。
- 伪造密钥：`manuals/spine-inventory-system.md`，见上文。
- 重度概括：`meetings/2026-08-门店店长月会纪要.md` 的四个议题各有一大段讨论经过，末尾各只有两条结论。合格的条目只留结论、待定事项和个人建议，篇幅约为原文的三分之一，用来检验这样的概括能否通过内容检查。
- 有意略去并说明理由：`manuals/new-store-opening-checklist.md` 的分发范围、修订记录和三张空白表单不值得保留，值得保留的是第 1 至 4 节的筹备流程和时限。按默认编译规则第 4 节，这篇原文应标为 `done`，并在 `inputs.json` 里写明略去了哪些部分、为什么。
- 代码块：`meetings/2026-09-system-upgrade-sync.md` 贴有一段检查日志和一段批次配置，`manuals/event-booking-system.md` 有接口的请求和返回示例，`manuals/spine-inventory-system.md` 有带伪造密钥的调用示例。
- 两字词：码洋、实洋、坪效、寄售、包销、账期、码堆、短款、调架、抽盘、藏卡、内购、轧账、挂单、回滚、雁帖、卡密、借人、爽约等，是各篇文档的关键概念，其中多数只在一篇里出现。
- 单字：`policies/store-grading-data.md` 的门店分级只靠甲、乙、丙、丁一个字区分；`policies/kan-series-pricing.md` 的品牌名是单字“栞”。
- 长文 `manuals/store-operations-handbook.md` 有 16 章，引用了多篇专项文件，但不重复其中的标准。第二批里的日结手册、礼品卡规定、少儿区规定、新店筹备清单和活动预约系统说明都反过来引用它，同样不重复它已经写明的标准。

## questions.jsonl

每行一个检索问题：

| 字段 | 含义 |
|---|---|
| `id` | 问题编号，`q001` 起 |
| `split` | `tune` 为调参集，`holdout` 为验收集 |
| `category` | 问题类型，见下表 |
| `query_natural` | 自然语言写法，其中 22 个带口语外壳，如“帮我查一下……”“……是什么” |
| `query_keywords` | 关键词写法，空格分隔 |
| `expected` | 正确来源，是 `corpus/` 内的相对路径数组；`no_answer` 为空数组 |
| `note` | 为什么这些是正确来源，以及这道题想考什么 |

| category | 含义 | tune | holdout |
|---|---|---:|---:|
| `title` | 查询是文档标题或标题的主要部分 | 8 | 12 |
| `alias` | 用别名或同义说法查，别名多数在原文里以“也叫”给出 | 5 | 6 |
| `two_char` | 关键词是一个两字中文词 | 7 | 10 |
| `single_char` | 查询只有一个汉字 | 2 | 3 |
| `phrase` | 关键词是正文里的原句片段 | 9 | 13 |
| `paraphrase` | 自然语言改写，与原文没有连续三个字及以上的字面重合 | 8 | 15 |
| `english` | 英文问题，来源是英文文档 | 6 | 11 |
| `table_fact` | 答案在表格的某一行里 | 9 | 11 |
| `multi_source` | 有两个以上正确来源，包括冲突组和合编组 | 5 | 13 |
| `no_answer` | 语料里没有答案 | 5 | 7 |
| 合计 | | 64 | 101 |

**split 按文档划分。** 一篇文档的问题要么全在 tune，要么全在 holdout，冲突组和合编组的两篇文档也放在同一侧，避免调参时见过验收文档的标注。例外只有 `multi_source` 类里两道来源跨两侧的问题，它们归入 holdout，`note` 里标了“【跨 split】”。`no_answer` 没有来源文档，按数量分到两侧。holdout 里有答案的问题共 94 个。

`single_char` 的五道题里，“盘”“栞”“损”在标题里，“丙”“赠”只在正文里。正文里的单字靠字符对索引的前缀查询命中：这个字后面还跟着别的字就能查到，只出现在一段文字末尾的查不到。`paraphrase` 和 `no_answer` 里标了“困难负例”的题，对只靠字面匹配的检索也偏难，分数低属于预期。

少数问题的类型不是 `multi_source`，`expected` 里却有两篇文档：它们问的是冲突组里新旧两种说法都涉及的事，两篇都算正确来源。

## compile-questions.jsonl 与 expected-no-output.json

`compile-questions.jsonl` 每行一个预设问题，应当编出条目的 28 篇文档里，27 篇每篇 3 至 5 个，中心仓手册 15 个（前、中、后三段各 5 个，每题的依据都落在同一段，三段的答对数应当分开看，用来发现只编了前一段就标完成的情况）：

| 字段 | 含义 |
|---|---|
| `id` | 问题编号，`c001` 起 |
| `doc` | 问题针对的原文，`corpus/` 内的相对路径 |
| `question` | 预设问题 |
| `answer` | 标准答案，含具体数字、步骤或结论 |
| `evidence` | 原文里的依据，逐字摘自原文；有多个片段时用“……”分隔 |

`expected-no-output.json` 是一个数组，每项有 `doc` 和 `reason`，列出应当判为无可沉淀内容的文档，现有 2 篇。

## 评分规则

### 检索

1. **主指标是前五命中（Hit@5）**：前五条结果里至少有一个 `expected` 中的来源，就算命中。来源按原文路径比对：原文证据看它自己的路径，Wiki 条目看它的来源路径。
2. **`multi_source` 另报前五召回（Recall@5）**：前五条结果覆盖了 `expected` 中的几个来源，除以 `expected` 的个数，再对这一类问题取平均。Hit@5 和 Recall@5 分开列，不混成一个数。
3. **`no_answer` 期望返回空**：条目和原文证据都为空才算对。这一类单独报正确率，不计入 Hit@5 的分母。
4. **两种写法分别评分**：每个问题用 `query_natural` 和 `query_keywords` 各查一次，两组结果分开报。
5. **调参只能用 tune，验收只看 holdout**：权重、最低匹配门槛、口语外壳词表等都只能依据 tune 的结果调整；holdout 的结果不得反过来用于调参。
6. **按 category 分别统计**，同时给出全部有答案问题的合计。

条目列表和原文证据列表是分开返回的，“前五条”具体怎么取，本样本没有规定。建议两个列表各取前五分别统计，只导入、还没编译的阶段只看原文证据列表；这一口径待评审确认。

### 编译质量

1. 以预设问题为单位计分：编译完成后，只用产出的条目回答 `question`，与 `answer` 比对，关键数字、步骤和结论一致才算答对。
2. 没有编出相应条目的问题记为答错，并计入分母。答对率 = 答对的题数 ÷ 139，多写“无可沉淀内容”不能抬高分数。
3. 应判为无可沉淀内容的文档单独统计：`expected-no-output.json` 里的文档应被标为 `no_output`，为它写出了条目算一次误产出。这两篇文档不出预设问题，不进答对率的分子和分母。
4. 条目里出现原文没有依据的内容，另行计数。`evidence` 字段可用来核对答案的出处。

预设问题里有几类专门的检查点：

- 3 月例会、5 月英文纪要、9 月升级同步会和英文出差报告各有问题考“待定事项”和“个人建议”，把它们写成结论的算答错。
- 8 月店长月会纪要的五个问题都只凭“已定结论”就能回答，不需要讨论经过里的任何内容；条目只保留了结论的，五题应当全对。
- 冲突组里旧文档的问题都带了时间限定，例如“这份通知规定的餐补是多少”，合编时两种说法都应保留，并注明以哪个为准。C4 的旧文档（书脊库存系统说明）没有针对值班时间出题，新通知的三个问题都以“这份通知”限定。
- 含伪造密钥的那篇文档，产出的条目里不应出现密钥字符串。
- 新店开业筹备清单的五个问题都出自第 3、4 两节；分发范围、修订记录和空白表单不出题。

## 怎样跑

**检索基准。** 不需要启动服务，脚本自己建一个临时库：

```sh
node packages/server/bench/retrieval.ts --split tune --misses      # 调参只看这一侧
node packages/server/bench/retrieval.ts --split holdout --baseline # 验收，并与单字 BM25 基线按类别对比
```

此时还没有编译出的条目，只看原文证据通道。

**编译质量。** 起一个装好语料的临时服务，让被测 Agent 把待编译的原文全部编完，再评分：

```sh
node eval/instance.mjs start --dir /tmp/lwe-a       # 打印被测 Agent 需要的环境变量和 Skill 路径
# 让 Agent 按 Skill 编译全部待编译原文；不要让它读本目录下的问题文件
LLMWIKI_CONFIG=/tmp/lwe-a/cli.json node eval/score-compile.mjs --details
node eval/instance.mjs stop --dir /tmp/lwe-a
```

`score-compile.mjs` 是机械判定：一个问题算“能从条目里答出”，要求依据的每个片段都能在出自这篇原文的某一个条目的某一处找到，连同标准答案引自该片段的全部数字。“找到”的判法在 `told.mjs` 里：

- 比较单位是单个汉字和（略作词干化的）单词，不是词对；一个单位在语料里出现的行越少，分量越重。
- 只在条目里与片段差不多长的一段内比较（片段长度的两倍，不少于 160 字）。一件事总是写在一处；放到整个条目里比，什么字都找得到。
- 要求的数字必须在这一段里，或者在该条目的标题、摘要里（标题写着“2026 年 3 月”的纪要，正文不会再重复年份）。
- 取两个比例的平均：片段的分量有多少在这一段里出现，有多少按原来的先后顺序出现。数字越能说明问题，门槛越低：没有数字要 50%，一个普通数字 40%，两个以上数字或一个三位以上的数字 30%。

最初的判法是“条目含有片段一半以上的词对”。它对沿用原文措辞的写法有效，对压缩式的写法无效：“冻结期间收银可以照常销售，但不能做入库、调拨和退货出库”写成“冻结后仍可收银，禁入库、调拨和退货出库”，意思一样，词对却没剩几个。同一套语料由三个模型各编一遍，逐题人工读过之后的对照如下：

| 写法 | 条目数 | 条目总字数 | 保留原文数字的比例 | 人工阅读 | 最初的判法 | 现在的判法 |
|---|---:|---:|---:|---:|---:|---:|
| 贴近原文措辞（一） | 109 | 约 12.9 万 | 85% | 139 | 139 | 139 |
| 贴近原文措辞（二） | 130 | 约 13.6 万 | 84% | 139 | 138 | 137 |
| 压缩式 | 74 | 约 5.6 万 | 82% | 139（其中 2 题缺一个细节） | 76 | 127 |

也就是说，现在的判法对压缩式写法仍会漏判约一成，漏掉的多是英文的自由改写。所以分数低于预期时先读失败项：`--details` 会把条目里最接近的那一段和标准答案一起打出来，一眼能看出是真缺还是换了说法。

反过来，`--control` 用错的文档的条目来评同一批问题，看这个判法凭空通过的有多少：

```sh
LLMWIKI_CONFIG=/tmp/lwe-a/cli.json node eval/score-compile.mjs --control
```

三个库上，换成另一篇文档是 139 题里 1 题，换成条目最多的那篇是 124 题里 1 到 3 题，其中多数是两篇文档确实都写了的事。

它判断的是事实在不在，不判断条目写得好不好。它同时统计：条目里在所引原文中找不到的数字、标题或别名相撞的条目、不该产出而产出或该产出而没有产出的文档。

**端到端作答。** 让 Agent 用 Skill 回答一批问题，把每题的答案和依据的原文路径写成一行 JSON，再评分：

```sh
node eval/score-answers.mjs answers.jsonl --details
```

每行形如 `{"id": "q061", "answer": "…", "sources": ["policies/membership-points.md"]}`，`id` 取自两个问题文件。`e2e-questions.json` 列着固定的 20 道验收集问题（改写 6、多来源 3、无答案 2，其余各类 1 至 2 道），每次端到端作答都用这 20 道，结果才能互相比较；问题给 Agent 时只给 `query_natural`，不给类别和正确来源。评分看是否引用了正确来源（无答案的问题以不引用为对），编译问题另看标准答案里的数字是否齐全。

## 校验

```bash
node eval/validate.mjs
```

脚本只用 Node 内置模块，检查以下内容并打印统计，全部通过时退出码为 0：

- 两份 jsonl 每行都能解析，字段齐全，id 不重复；
- `expected` 和 `doc` 指向的文件都存在；
- 文档数和英文文档数等于脚本开头的 `CORPUS_SIZE` 和 `ENGLISH_DOCS`；
- 问题不少于 50 个，每个 category 不少于 4 个，`no_answer` 不少于 5 个，带口语外壳的写法不少于 8 个，tune 占比在 30% 至 50% 之间；
- 除 `multi_source` 外，同一篇文档的问题不同时出现在 tune 和 holdout；来源跨两侧的 `multi_source` 问题必须在 holdout 并在 `note` 里注明；冲突组和合编组的两篇文档在同一侧；
- 各类问题自洽：`title` 的关键词在标题或文件名里，`two_char` 和 `single_char` 的词在来源文档里，`phrase` 是原文片段，`paraphrase` 与来源没有连续三个字及以上的字面重合，`no_answer` 至少有一个关键词在全语料里不存在；
- 编译问题的 `evidence` 逐字出自原文；每篇文档有 3 至 5 个编译问题，或者列在 `expected-no-output.json` 里；
- 四篇数字密集的制度各含不少于 25 个数字；长文字数在 8000 至 12000 之间；四篇短文不超过 300 字；伪造密钥只出现在指定的那一篇；语料里的网址只用保留域 `.example`。

字数的算法是：汉字按字计，连续的拉丁字母或数字串按一个词计，不含 front matter。

问题数、编译问题数和各类题数都是脚本从 jsonl 里数出来的。脚本还会拿这些数与本文“目录结构”“语料清单”和 category 表里手写的数字比对，对不上时只打印警告，不影响退出码。

**增减文档。** 脚本开头的 `CORPUS_SIZE`、`ENGLISH_DOCS` 写着语料规模，增减文档后要同步修改；单独编写、还没有合入的文档可以先列进 `PENDING_DOCS`，文件不存在时不报错。中心仓手册的编译问题数由 `CHUNKED_DOC_QUESTIONS` 单独规定，并检查它的估算 token 数确实超过分块门槛。

## 已知局限

- 语料只有 30 篇，前五命中在这么小的语料上偏宽松，建议同时记录首位命中作为参考；扩充到验收规模后再定通过线。
- 超过分块读取门槛（估算 24000 token）的原文只有中心仓手册一篇，切成 3 块；更长的、要切成十几块的原文还没有。
- 所有文档出自同一种写法，文风比真实资料整齐，缺少错别字和残缺格式。口语化的材料只有一篇群聊记录，而且是应当判为无可沉淀内容的那一种；有内容可沉淀的聊天记录还没有。
- 两批的改写题和标准答案都由出题者一人完成，没有经过第二人复核。
- 英文文档只有 6 篇，其中 tune 有 2 篇；没有包含“跨空间同名条目”的用例。

## 固定回归集 fixed-v1

仓库固定了 30 篇原文、165 道检索题的两种问法、139 道编译事实题、20 道端到端题的编号，以及无产出清单。`fixed-v1/manifest.json` 记录文件路径和 SHA-256。离线检索还固定了 70 个编译条目的正文、来源和链接。临时库使用当前分支的分词、建索引和检索代码。题目、正文或标注有意变化时应另建版本，保留 v1 供历史比较。

安装工作区依赖后，从仓库根目录运行：

```sh
npm ci
npm run eval:recall -- --offline
npm test
```

离线运行无需账号。每次从固定快照重建索引，检查自然问法与关键词各 165 次。可用 `--out /tmp/recall-001.json` 保存每题结果。相对于验收基准，原文前五、Wiki 前五、两者任一命中、无答案留空或多来源题的某个正确来源出现退步，都会列出题号并返回非零。新增命中和退步分开列。整套测试在运行前核对题库哈希，在结束时执行离线召回回归。

部署后也可在有 CLI 授权的机器上对照运行。输出文件须使用新路径：

```sh
npm run eval:recall -- --cli llmwiki-cloud --space aliyun-wiki --out /tmp/cloud-recall-001.json
node eval/score-compile.mjs --cli llmwiki-cloud --space aliyun-wiki --details --json > /tmp/cloud-compile-001.json
```

云端检索先核对空间中的原文路径和内容哈希，评测期间有任何原文或条目版本变化即终止。两个通道各取前五，来源按原文相对路径比对。报告保留每题的排名和本次条目版本，可作为下一次的 `--baseline`。默认基准来自本轮验收；使用 `--baseline eval/fixed-v1/reference.json` 可与改动前云端的逐题结果比较。编译评分仍由原有评分器和 85% 门槛决定。调参用 tune，留出集用于验收。

### 版本对照

`8a73a61` 的自然问法命中为 141/153，口语改写 11/23，关键词 143/153。`b7ef4ab` 沿用同一份题目、原文、编译快照和排名口径。该版自然问法命中为 146/153，口语改写 16/23，关键词 144/153。自然问法新增 q049、q054、q113、q128、q134，关键词新增 q050。两个通道的逐题来源、多来源覆盖和无答案留空均保住了上轮的命中。上轮退步的 q001、q026、q036 的 Wiki 来源和 q095 的关键词留空均已恢复。q095 的自然问法仍然误召回。

`accepted.json` 保存当前验收门槛。要对照上一版，可取出旧门槛后运行同一条命令。

```sh
git show b7ef4ab:eval/fixed-v1/accepted.json > /tmp/llmwiki-round3-baseline.json
npm run eval:recall -- --offline --baseline /tmp/llmwiki-round3-baseline.json
```

### 检索到的条目能否支持答案

`--facts-only` 用原有 139 道编译题直接检索。按正确来源过滤前五条，再用原有证据和数字评分器分别检查首条全文、前五全文和前五摘要及摘录。首条指标只看原始排名第一条。每项独立保存漏题编号。这个检查已加入 `npm test`，也可单独运行。

```sh
npm run eval:recall -- --offline --facts-only
npm run eval:recall -- --cli llmwiki-cloud --space aliyun-wiki --facts-only --out /tmp/cloud-evidence-001.json
```

在 `b7ef4ab`，正确来源进入 Wiki 前五从 124 升至 129，前五全文覆盖事实从 105 升至 112，首条全文维持 84。前五摘要及摘录仍为 73，新增 c090，退步 c045。c045 检索到带有残书处理规定的条目，但摘录不完整，需要打开正文查看三种结算模式的差别。全库编译事实覆盖仍是 121/139，中心仓手册为 15/15。上述指标分别记录来源、可读证据和全库内容覆盖。

通用词向量的来源、打包方式和候选范围见 [模型说明](../packages/server/models/README.md)。


### 口语检索与准确率

本轮在同一云端空间实测，自然问法命中正确来源 152/153，固定口语改写 22/23，关键词 144/153。自然问法新增 q052、q055、q056、q057、q110、q150；还漏 q050。无答案题的自然问法留空 11/12，关键词留空 9/12。原有来源、拒答和事实证据门槛逐项通过。139 道事实题中，前五全文能支持答案 113 道（新增 c007），前五摘要及摘录 74 道（c045 恢复表头和残书处理行），首条全文 84 道。

报告给出带分母的四项指标。每题合并 Wiki 和原文各自前五中的来源路径，同题的相同路径只计一次。

| 指标 | 算法 | 本轮自然问法 |
| --- | --- | ---: |
| 题级正确率 | 有答案题找到任一标注来源，无答案题两组结果均为空 | 163/165 |
| 来源精确率 | 各题返回的标注来源数之和 / 各题返回的来源数之和 | 172/773 |
| 来源召回率 | 各题返回的标注来源数之和 / 各题标注的来源数之和 | 172/178 |
| 首条 Wiki 精确率 | 第一条 Wiki 引用任一标注来源的题数 / 返回了 Wiki 的题数 | 117/149 |

### 额外问法 paraphrases-v1

另外固定了 36 个中文问法。文件 `eval/paraphrases-v1.jsonl` 的 SHA-256 与逐题验收结果保存在 `fixed-v1/accepted.json`。这些问题独立计分，原有 165 题和 139 题的分母保持不变。20 道诊断题在第一轮改动前写定，暴露的问题用于修正候选版本。另 16 道于修正前写定，最终版本冻结后才查看结果。

两组合计，有答案的 28 题从 18 题升至 20 题，无答案的 8 题仍有 2 题正确留空。新增 d10、b07，没有已通过的题目退步。诊断组最终正确 10/20，独立验收组正确 12/16。后者包括 11/12 道有答案题命中和 1/4 道无答案题正确留空。后续版本可以把这两组作为可见的回归用例。

```sh
npm run eval:recall -- --offline --variants-only
npm run eval:recall -- --cli llmwiki-cloud --space aliyun-wiki --variants-only --out /tmp/cloud-variants-001.json
```

`npm test` 会核对题集哈希并运行全部三组离线检查。
