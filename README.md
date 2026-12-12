# 离线观星教学记录

核对虚构观测站、教室和教师的独立教学材料。所有记录只作离线演示，工具没有设备连接。

```sh
npm ci
npm test
npm run acceptance
node dist/src/main.js --help
```

每个来源是一个由 log 包住的 UTF-8 文件。记录可以跨越任意读取边界。解析支持课程时段、天气窗口、独立观测、教师授权和审核、座位预订。坏片段留下真实字节范围，其余可解析记录按来源和业务身份归档。完整审核依次核对观测是否匹配课程及天气、审查所需证据和实际报名。

到达检查时点后，完整课程可以生成回执和按字节额度交付的学习材料，双方都可以依据真实原件复核。回执包含位置，另有仅含必要材料的教学转交包。

## 多组课堂批量签出

`batch` 一次处理若干小组（会话标识），输入仍是 `id=路径` 的观测站文件，读取块大小就是第一个 `CHUNK` 参数（任意分片、任意字节边界）：

```sh
node dist/src/main.js batch 4 180 200 training cw --out out --bytes 20000 \
  session=/path/session.xml field=/path/field.xml teacher=/path/teacher.xml
```

- 审核通过、证据独立可复查的小组写出 `<session>.receipt.json`（正式回执）与 `<session>.packet.xml`（仅含必要记录的转交包）；
- 未收完或存在缺口的小组不产生回执，改写 `<session>.gaps.json`，其中每条缺口带稳定代码、业务时间区间和可查回的 `origin/ordinal/from/to/canonical` 原件引用；
- `batch-report.json` 含 `totals`（`signed/pending/unknown/gaps/diagnostics/sources`）、至多 200 条物理诊断行与真实的 `omittedDiagnostics`，以及对整份报告规范化后计算的 `digest`。诊断行有上限，故障总数与缺口总数始终全额计数；
- 尾部未闭合（含半字符 UTF-8 截尾）只产生带真实字节范围的诊断，未闭合记录不会进入归档条目，更不会进入回执；补发的相同/同指纹记录按来源与序号去重并保留全部见证，不同变体进入冲突而不能互相平均。

同一批原始字节无论按 1 字节、4 字节还是更大分片读取，或调整会话参数顺序，报告 `digest` 与每张回执的摘要都可重放：

```sh
node dist/src/main.js batch-verify 4 out/batch-report.json session=... field=... teacher=...
npm run batch-demo   # 演示“截尾流 + 补发确认流 + 真实天气缺口”的完整场景与跨分片重放
```

资源边界：单次处理的原始输入总量与单条来源流均为 16 MiB（`limits.stream` / `limits.collection`），诊断展示上限 200 条（`limits.diagnostics`）；解析器内部另有标签/文本长度、每来源 8192 条记录等防过载上限，超出部分按既有测试锁定的口径计入拒绝数。
