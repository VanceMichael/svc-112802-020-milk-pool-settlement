# 来源资料

每个资料类型对应 `fixtures/` 下同名的 UTF-8 JSON 文件。顶层是记录数组，`id` 是这份来源资料内的行号。
文件中的时间字符串如果含 `Z` 则使用 UTC，其他完整时刻含本地偏移。资料保留各来源分别报告的事实，某个来源版本可能先于另一个来源取得。
不同来源的业务字段按下表对应。空值表示该记录未提供该字段。

| 文件 | 字段说明 |
| --- | --- |
| `load.json` | supplier 是独立牧场，intakeKg 为奶站称重，grade 为合同适用等级 |
| `compartment.json` | partition 表示物理舱，shares 给出各场交奶进入该舱的重量 |
| `lab.json` | sampleScope 为源样或混合样，takingAt 是实际取样，decision 是合格、搁置或更正。reportedAt 是奶站收到通知的时刻，revises 引用同一取样记录的早先结论。 |
| `factory.json` | receivedKg 为端点实际接收，claimRef 可引用该签收分段提出复检请求。corrects 引用工厂先前的同一舱回执。 |
| `contract.json` | perKgCents 是该场通过接收的每千克合同价，advanceCents 为奶站支付的周转款，后者不是最终应付 |
