# ai-dev-script

## 双 Review 历史回放

使用 Node.js 20+、Git，以及具备相应历史对象的本机 `ai-dev-platform` 仓库。命令在本仓库执行，路径换成自己的目录。

```powershell
node review-replay/prepare.mjs --source "E:/工作/项目/公司交付平台" --out "E:/工作/项目/公司交付平台/.development/work/review-replay-runs" --case all --rules "本轮实际采用的规则版本或摘要"
```

`--case 04` 或 `--case 11` 只准备对应一组，`--rules` 可省略。每组有历史漏检样本和修复对照，始终相对于原 Review 的同一个基线提取。每次生成新目录。缺少准确 Git 对象时先补齐本机历史再重试。

1. 从 `reviewer-input` 选一个样本目录，按其中的 `START-HERE.md` 把同一份材料分别交给需求与质量 Reviewer。各自按本轮规则检查，先独立提交原报告。样本只提供业务预期、当时的验证范围、指定差异和对应源码。
2. 按其余样本重复派发。每次只提供那个样本目录，主持人依据和原始历史报告留在主会话。
3. 收齐后打开 `moderator-only/result-guide.md`，按角色记命中、漏检、证据不足或对照误报。`manifest.json` 保留准确文字版本、原候选、提交、报告标识和派发文件 SHA-256，便于下轮比较。

此入口只生成材料。实际派发、报告对照由会话完成。准备过程读取本机 Git 对象，不执行历史代码、启动服务或登记平台测试结果。
