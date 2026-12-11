# 粮样离线收验台

收验员把本地仪器导出的检测帧录入指定账本，按样本追查原始帧和检测轮次。系统附带的政策值和样例均为合成演示数据，不是粮食收购质量标准。

## 开发和交接

冻结开发环境以 Node.js 22 和 npm 锁文件为准。使用 `npm test` 验证字节流、收验和凭证，`npm run build` 编译，`npm run demo` 看一次样本首检未过、复验合格的完整结果。

编译后入口为 `node dist/src/desk/cli.js`。运行命令支持：

- `fixture JSONL EXPORT BATCH` 从仪器事件逐行生成本地合成字节文件，标准输出是其交接声明。JSONL 中每行需含 meter、serial、lot、action，以及对应动作的字段。
- `ingest LEDGER EXPORT [DECLARATION]` 收验输出中的序号、结果和报错位置。带声明时完整比对原始长度和 SHA-256，并隔离未声明仪器。文件不完整时整次不入账。
- `list LEDGER` 列出样本和总数。用 `status LEDGER LOT`、`evidence LEDGER LOT`、`inspect LEDGER history LOT` 分别查当前状态、原始收验结论、历次检测和复验理由。
- `inspect LEDGER serial METER SERIAL` 查已收仪器记录，`inspect LEDGER compare LOT LOT` 比对两份样本，`inspect LEDGER boundary LOT MARGIN` 提取离政策边线以内指定范围的测项。
- `receipt LEDGER LOT` 导出当前合格凭证。用 `verify LEDGER RECEIPT` 查是否仍有效、已撤回、未入账、内容有变或并账暂缓（under-review）。凭证摘要用于完整性检查，不能替代数字签名。
- `stamp LEDGER ROLE`、`conflicts PRIMARY DR`、`merge PRIMARY DR OUTPUT [RESOLUTION]`、`holds LEDGER` 支持断网两台并账，详见下文“断网两台并账”。

## 仪器帧与收验规则

帧标记是 ASCII GLB1，后接单字节协议版本和动作号、网络序的四字节仪器号、四字节原始序号、四字节有效载荷长度，再接载荷和 CRC-32。校验范围从版本字节至载荷末尾。载荷前缀是一个 UTF-8 字节长度和样本编号。短字段、未知选项、错误 CRC、残尾和无帧字节各自报告。当前只接收版本 1。

动作号 1 开样，载荷在样本号后存品种枚举和四字节克重。动作号 2 测值，附两字节轮次、一字节指标、两字节测值基点。动作号 3 结论请求，附轮次。动作号 4 复验、5 撤回，附轮次和长度前缀的原因。品种顺序是 wheat、rice、maize。指标顺序是 moisture、foreignMatter、damaged。轮次从 1 起依次增加，所有事件须来自原开样仪器。三项齐全后才能作结论。只有未通过的已完成轮次可以申请复验。撤回后样本不得重新使用该编号。

相同仪器与序号重复出现时，完全相同的字节按第一次决定回报；内容不同时保留已有决定并报告冲突。传输损坏在字节层报错，无法形成有效检测记录。账本保存通过内容解码的决定及证据摘要，校验后重放可恢复状态。收验过程使用单写入排它锁和同目录原子替换。异常断电遗留的锁须由操作者确认其他进程退出后处理。

含交接声明的收验输出另列缺失与意外的开样、仪器号、序号间断和重复。间断仅指本文件观察到的首尾序号之间，不能证明仪器永久丢失了记录。工具适用于本地离线操作。

用 `handoff LEDGER MANIFEST [PREVIOUS_REPORT]` 核对收货批次。清单指定 name、lots 和 includeReceipts。输出逐项列出暂缓原因或可移交摘要，可选附凭证。提供过往报告时列出仍可交接、新增和应撤下的条目。复核依据当前账本和凭证证据。

## 断网两台并账

主台与灾备台在断网期间各持上一次交班账本的副本，并各自收验了新的仪器导出。网络恢复后用并账把两份冻结账本合成一份新账本，源账本不会被修改。冻结账本先用 `stamp LEDGER primary|disaster-recovery` 标注台站身份；身份写进账本后，并账结果只取决于内容与身份，与命令行参数的先后（先读哪一台）无关。

- `stamp LEDGER ROLE` 给冻结账本写入主台或灾备台身份。
- `conflicts PRIMARY DR` 只对照两台，列出同仪器号、同序号但帧内容不同的冲突，给出双方变体的原始坐标与摘要，不写任何账本。
- `merge PRIMARY DR OUTPUT [RESOLUTION]` 执行并账并写出新账本，标准输出是并账报告。`OUTPUT` 已存在时拒绝覆盖。可再传一份裁决文件。

并账把每个 `仪器号:序号` 分为三类：两台字节完全相同的重复交付记为 `confirmed-common`，只在一台出现的记为 `primary-only` 或 `disaster-recovery-only`，这些无争议记录按仪器号、序号的因果次序合并重放一次，原始文件坐标（meter、serial、digest）保持有效。同序号异内容绝不按先到先得采信，而是整条隔离并把关联样本与凭证挂起暂缓（hold），原因区分 `serial-conflict` 与 `divergent-evidence`。同一粮样跨台的开样与复验事件因按序号因果重放，能在两台分开运行后正确衔接。

裁决文件形如 `{"schema":1,"decisions":[{"meter":5,"serial":2,"resolution":"primary","reason":"…"}]}`，`resolution` 取 `primary`、`disaster-recovery` 或 `discard`。引用不存在的冲突键、重复裁决或命名了未持有该变体的台站都会被拒绝。操作者处理完分歧后带裁决重新并账：选定获胜台的帧进入重放，其余变体作为已解决的重复被抑制；同一份冻结输入与裁决重放结果字节一致，重复交出的已解决记录不会让冲突复现。仅当某样本的全部冲突都被裁定为某一获胜台时才解除暂缓，`discard` 与未裁决项继续挂起。

并账报告的 `receipts` 区分 `usable`（证据无争议、原凭证仍可用）与 `recheck`（资格需复查，状态为 `held-under-review` 或 `recheck-required`）。暂缓样本在合并账本中不能新开凭证，原凭证校验返回 `under-review`，交班清单也会以 `under-review` 挂起。`holds LEDGER` 查看合并账本上仍在暂缓的样本及其冲突坐标。合并账本是带摘要的重放日志（version 2 可携带台站身份与暂缓记录），重新解析时逐条重放校验。
