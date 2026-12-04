# 价格估算

## Goal

用户看不到一轮对话、一个会话花了多少钱。模型元数据里已有 models.dev（及用户覆写）的单价，把它和每轮 usage 乘起来，以美元展示。

## Scope

- In：助手消息的单轮金额（用量条 + 悬停卡片明细）；会话累计金额。
- Out：全局/按天/按模型统计页；旧消息回填；上下文压缩摘要、文件理解等插件内部模型调用、图片生成的花费；币种换算。

## Decisions

1. 金额在服务端于一轮结束时按当时 `metadata_resolved.cost` 计算，冻结写进 `usage.cost`，之后不再重算。
   Why：改价、删模型、重新匹配都不应改写历史；与「已发出内容冻结」的方向一致。
   Rejected：前端按当前单价实时算 — 历史金额会随价格变动漂移。
2. 旧消息没有 `usage.cost` 就不显示金额，不回填、不估算。
   Why：用户选择纯冻结方案。
3. 逐次往返（step）计价再求和，step 的分档按该 step 的输入 token 数选：`tiers` 取输入数超过其 `size` 的最高档，否则输入超过 200k 用 `context_over_200k`，否则基础价。档内缺的字段回落到基础价。
   Why：分层价按单次请求的上下文长度计费，一轮里的多次往返长度不同。
4. 计价公式（单价为每百万 token 美元）：
   - 未缓存输入 = prompt − cached − cache_write，按 `input`
   - cached 按 `cache_read`，缺省按 `input`
   - cache_write 按 `cache_write`，缺省按 `input`
   - 输出按 `output`；若有 `reasoning` 单价，思考 token 按它、其余输出按 `output`
   Why：AI SDK 的 inputTokens 含缓存读写；models.dev 缺字段时按原价计是保守估计。
5. 缺 `input` 或 `output` 单价、或模型 `cost` 为 null 时，不产生 `usage.cost`；单价为 0 时金额为 0。
   Why：「未知」和「免费」不能混为一谈，与 usage 里 undefined/0 的约定一致。
6. 新记录缓存写入 token：Usage 与 StepUsage 增加 `cache_write`，来自 AI SDK `inputTokenDetails.cacheWriteTokens`。
   Why：Anthropic 等写缓存按 1.25 倍计价，不记就无法计价。
7. 存储形状：`usage.cost = { total, input, cache_read, cache_write, output }`（美元，各类为全部 step 之和），每个 step 另存 `cost`（该 step 总额）。
   Why：悬停卡片需要分类明细和逐往返金额；只存数字、不存单价快照，够用即止。
8. 会话累计 = 该会话所有助手消息 `usage.cost.total` 之和，包含其他分支，不含压缩检查点（其 usage 是未计价的摘要调用）；显示在会话顶部上下文用量指示器旁。另列当前分支（根到当前叶的路径）的花费；圆环旁显示当前分支，弹层另列会话总花费。有消息缺金额时数字后标「+」表示不完整。
   Why：重试和其他分支同样是已花的钱；外显当前分支，因为后续回复在它上面累加。
9. 单价只来自模型解析后的元数据（models.dev 目录 + 用户覆写），不解析中转站自己的 `/models` 价格。没关联运营商、或运营商条目未命中的模型，价格回退到该模型所属 Lab 的官方价（经 Lab 条目或全局匹配找到），其他运营商相关字段仍不回退。UI 标注「仅供估算，可能与实际计费不符」。
   Why：金额只为聊天时心里有数，实际账单看中转站日志；CPA 这类订阅转 API 的网关没有运营商价格，按官方价估算即可。models.dev 已收录 OpenRouter、ZenMux 等平台价，按端点关联即可拿到。
   Rejected：服务商级「按官方价估算」开关 — 只为价格开合并特例，实现别扭；估算场景不值得。
10. 缓存写入一律按 `cache_write`（5 分钟 TTL 价）计，不区分 1 小时缓存。
   Why：本项目只发不带 ttl 的 ephemeral 缓存，即 5 分钟；中转改写 TTL 属少数情况。
11. 金额格式：≥ $1 保留两位小数；< $1 保留三位有效数字（如 `$0.0123`）；0 显示 `$0`。
   Why：单轮金额常在分厘级，固定两位小数会全是 $0.00。

## Acceptance

- 带价格的模型生成一轮后，用量条显示金额，悬停卡片显示输入/缓存读/缓存写/输出四类金额及每次往返金额，刷新后数值不变。
- 修改该模型价格覆写后，已有消息金额不变，新消息按新价格。
- 无价格模型、旧消息不显示金额，不显示 $0。
- 会话顶部显示累计金额，切换分支不改变累计值；有缺金额的消息时带「+」。
- 计价函数单测覆盖：分层/200k 档选择、缺 cache_read/cache_write 单价回落、reasoning 单价、缺 input/output 返回空。
