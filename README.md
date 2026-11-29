# 现场装车标签的写入预算与出闸资格

batteryWrites 为可保证的写区数。mounted 表示实际挂载。reader 本身只报告 tagId 和实际读到的字段。 只有领取并启用新码表后，短码 8 才代表 b。实际出闸只根据当前读头、码表和已挂载标签。

资料目录 inputs 包含 tags.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
