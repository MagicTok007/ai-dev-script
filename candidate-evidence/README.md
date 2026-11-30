# 验证证据随候选接续

复跑正式需求 V22 的 TC-TASK-88 至 TC-TASK-90。使用准确候选的平台仓源码、JDK 25、该提交构建的 JAR 和 `frontend/dist`。平台仓的 `frontend/node_modules` 须已按锁文件安装，浏览器检查使用 Chrome。

在脚本仓根目录运行：

```powershell
node candidate-evidence/verify.mjs $java $platformJar $platformWorktree
```

脚本自行创建两个临时 Git 远端、随机端口、SQLite 项目和浏览器阅读身份。验证结果以进程退出码及成功时输出的用例清单为准。
