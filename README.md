# ai-dev-script

研发平台测试脚本仓库。通过插件 `quality-script-entry.mjs` 按用例编号定位、预览和运行。每条用例位于同名根目录，运行组由 `test-runtime.toml` 声明。Node 入口为 `<用例编号>/main.mjs`，公共实现位于 `shared/`。

## 本机准备 Review 回放材料

需要 Node.js 24、Git 和具备相应历史对象的本机源码仓库。在脚本仓库根目录直接运行时，将输出目录指定到脚本仓库之外。

```powershell
$caseCode = '用例编号'
node "./$caseCode/main.mjs" --help
node "./$caseCode/main.mjs" --source $sourceRepo --out $outputRoot
```

将 `$caseCode` 换成所选用例目录名，`$sourceRepo` 和 `$outputRoot` 分别设为源码仓库和材料父目录。每次生成新目录，包含一份历史漏检样本和一份修复对照。缺少准确 Git 对象时先补齐本机历史再重试。

每次由会话将 `reviewer-input` 下的一个样本目录分别交给需求和质量 Reviewer，按该目录的 `START-HERE.md` 独立检查。收齐报告后，主持人使用 `moderator-only/result-guide.md` 判定，用 `manifest.json` 核对准确用例版本、Git 提交和材料摘要。

材料准备只读取本机 Git 对象和写入本机输出，不产生平台试跑证据或正式轮次。
