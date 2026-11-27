# 乳品合作社合舱退奶的质检与联供差额

合作社演练资料为模拟奶站、交奶量、分舱取样和乳厂签收。无真实产地、化验方法或企业地址。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run records -- lab LR-2
```

检索命令读取对应来源的合成资料，返回原始 JSON 记录。省略最后一个参数可查看该资料类型的全部记录。

[来源资料字段](docs/records.md)
