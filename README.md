# 导译代办中的双人会话与独立交易确认

`lab/` 提供本地资料接口，`data/` 保存各来源的合成记录。运行使用 Linux 和 Node.js 22。资料不含真实客户账户或联系方式。服务器只监听回环地址，默认端口为 4190，可通过 `PORT` 修改。设置 `LAB_PORT` 时优先使用它。`GET /health` 检查资料服务是否已就绪。

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm start
```

`npm test` 核对资料接口、合成签名以及适用的身份提供方交互。`GET /sources` 查询可用资料源。`GET /sources/{id}/key` 返回该次服务实例的公开 JWK，`GET /sources/{id}/records` 返回全部登记记录，附加记录编号可查询单条。编号的作用范围是资料源。响应是以数组封装的签认数据，`payload` 是含 `issuer` 的原始 JSON 的 Base64URL 编码，`signature` 是对 `payload` 的 ASCII 字节作的 Ed25519 签名。资料服务不接受写入。给出的时刻使用 UTC，时刻字段按各自来源解释。资料服务重启会更新演练密钥。

## 资料来源

- `appointment`。预约系统提供的合成取件档案。`desk` 是领取点。`phone` 只是预约里的合成字段。其值永远不用于证明登录身份。`customer` 为已登记的顾客身份。
- `staff`。导译分配和语言范围。`canSuggest` 是可帮助填写的项目。`locale` 是导译负责的语言，`until` 为分配结束。
- `pickup`。取件预约端回执样本。`submission` 是调用方的本次提交引用，回执的 `receivedAt` 和调用方发现结果的 `observedAt` 可以相隔较久。演练客户端可按提交引用读取下游既有回执。
- `customers`。顾客身份提供方的本地会话记录，供模拟顾客验证、修改及确认。`who` 与预约登记的 `customer` 对应。
- `draft-inputs`。预约端保存的合成编辑记录。`scope` 指作者身份，`proposal` 引用导译建议，`confirmation` 表示客户现场确认的引用。这里保存交互事实。
