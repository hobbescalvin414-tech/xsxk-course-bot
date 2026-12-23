---
name: xsxk-course-selection
description: 使用 xsxk-course-bot 办理东南大学本科选课。适用于复用 Chrome 选课登录、恢复登录、测试或维持登录状态、核对主备教学班、按指定计划选课、跟踪结果或停止任务。
---

# 东南大学本科选课

在包含 `bin/xsxk.mjs` 的仓库根目录执行命令（本 skill 目录向上三级）。需要 Node.js 22 或以上。直接调用 Node，管理命令加 `--json`，需要逐行事件时改用 `--json-lines`。

仅查本机进度、报告或停止任务时直接执行对应命令。需要访问学校系统时先检查登录。用户只要求登录或保活时，完成对应步骤即可，无需准备课程计划。

## 获取登录态

用户说“我已经在 Chrome 登录了”时，先运行 `node bin/xsxk.mjs status --json`。仅查询登录状态时，报告结果即可。

- `credential.authenticated === true` 表示学校已验证本机保存的凭证，直接继续原任务。`--offline` 跳过验证，`credential.present` 只表示本机有凭证。
- 若 `service.reachable === false` 或 `credential.stage === "service_unreachable"`，先检查网络和校园网连接，恢复后重查。
- 服务可达且需要登录时，启动一次下方命令，保持进程运行并逐行读取输出。命令等待上限为 5 分钟，工具调用提前返回会话 ID 时继续轮询同一会话。

```powershell
node bin/xsxk.mjs login --timeout-ms 300000 --json-lines
```

CLI 先验证保存的登录，随后按需连接本机端口 `9222` 上的浏览器。若该端口没有可用浏览器，工具会打开独立的 Chrome 或 Edge 窗口。普通 Chrome 窗口的登录可能只在那个窗口有效。

| 输出事件 | Agent 的动作 |
| --- | --- |
| `credential_reused` 或 `credential_captured` | 等到 `type=result` 且 `ok=true`，直接继续原任务。`source=file` 表示复用本机凭证，`source=browser` 表示从浏览器取得。 |
| `browser_connected` | 先等几秒让工具读取已有登录。若仍在等待，提示用户在已连接的窗口打开[选课页](https://newxk.urp.seu.edu.cn/xsxk/profile/index.html)，登录后选择轮次，停留在选课页面。 |
| `browser_launched` | 提示用户在新打开的窗口完成登录并进入轮次。密码和验证码由用户在网页填写，Agent 持续等待同一命令返回。 |
| `credential_pending` | 学校尚未验证通过，继续等结果。 |
| 退出码 3，`LOGIN_TIMEOUT` | 检查用户是否在工具连接的窗口进入轮次。若有多个选课标签页，提醒用户保留目标登录对应的页面，确认网络可达后再试。 |

CLI 从选课页面取得登录令牌和轮次编号，向学校验证后保存至 `%TEMP%\xsxk-credentials.json`。由 CLI 管理凭证，避免读取或输出文件内容、索要令牌或让用户粘贴浏览器存储数据。用户明确要求使用刚切换的登录时给 `login` 加 `--force`，跳过旧凭证。已知浏览器在运行且希望避免另开窗口时加 `--no-launch`。使用自定义 `--port` 或 `--credentials` 时，相关命令沿用相同设置。

## 保活与恢复

- Windows 系统对时由计划的 `options.syncWindowsTime` 控制，公开示例默认关闭。开启后，提前提醒用户在距开放 60 秒时留意 Windows 授权提示。程序仅为启动时间服务和同步系统时间申请权限，用户需在 10 秒内确认。错过或取消后跳过首门试选，正常调度继续。
- 距开放 20 秒时开始最后一轮服务器校时，距开放 15 秒时截止。用离线状态里的 `process.progress.systemClock` 和 `process.progress.serverClock` 查看对时结果。服务器领先超过 `firstCourseLeadMs`（默认 100 毫秒）才有首门试选窗口。首门入队就放行其余课程，继续跟踪最终结果。正式调度中收到“尚未开始”时，各门课独立等待 `notOpenRetryMs`（默认 400 毫秒）再重试。

- 已启动 `run` 时，默认每 60 秒查询一次已选列表，按校准后的服务器时间在开选前 40 秒做最后一次保活。此后到开放前只校时，回显连接保留心跳。监看用 `status --offline --json`，避免额外触发登录验证和课表查询。独立 `keepalive` 不按开选时间自动停止。

- 先看 `status`。若 `running=true`，选课进程自行保活。若 `keepalive.active=true`，沿用已有保活进程。只测一次可用 `node bin/xsxk.mjs keepalive --once --json`。
- 持续保活用 `node bin/xsxk.mjs keepalive --detach --json`，记录 PID 和启动时间。默认立即查询一次已选列表，此后每次请求结束约 60 秒再查一次。观察期间用 `node bin/xsxk.mjs status --offline --json` 检查同一个 PID 的 `keepalive.heartbeats` 是否持续增长、`failures` 是否增加，并核对 `lastOkAt`、`lastCode` 和 `lastError`。只看 `healthy` 可能漏掉最近一次失败。
- 遇到 `reauthenticating` 或 `authentication_required`，按上面的登录流程恢复。已有进程会监听浏览器更新并在认证失败后重读凭证。等待下一次成功心跳或任务进度恢复，避免重复启动。遇到 `degraded` 先看错误码和网络。
- 定时测试按实际经过时间观察，结束后报告持续时间、成功和失败次数、最近成功时间。仅为测试新开的保活进程，结束时核对 PID 后执行 `node bin/xsxk.mjs stop keepalive --json`，再离线确认。用户要求继续保活或任务原本已在运行时保留进程。

## 找到用户要选的班

### 优先级窗口

用户想查看或手动调整优先级时，在仓库根目录运行 `Start-Process -FilePath pythonw.exe -ArgumentList 'bin/priorities.pyw' -WorkingDirectory (Get-Location).Path`。也可双击 `选课优先级.cmd`。窗口依赖 PyQt5，只读取本机状态。拖动课程或点击上下箭头，点击「保存顺序」后写入当前计划。独立保活期间可以编辑。

用户说“按窗口顺序选”或“按当前计划选”时，先重新读取 `status --offline --json` 的 `plan`，以最后保存的顺序为准。直接使用 `node bin/xsxk.mjs check --json` 和 `node bin/xsxk.mjs run --detach --json`，沿用当前计划。重新导入推荐文件或传入旧的 `--config` 会覆盖或绕过用户的排序。仅查看、调序和保存均不授权启动选课。

### 课程范围

先运行 `node bin/xsxk.mjs status --offline --json`，查看 `running`、`plan.path` 和计划摘要。CLI 优先使用命令行指定的 `--config`，其次使用上次导入的计划，最后才使用 `config/recommended.json`。按需读取计划文件，核对轮次、课程和主备顺序。若用户只要其中一门，准备仅含该目标的计划；后面的检查和执行都显式传同一个文件。

每个 `targets` 元素代表一门要选的课，含 `id`、`name`、`priority` 和 `candidates`。优先级数字越小越优先；同一门的候选按主选、第一备选、第二备选排列，选中其一即可。用实际教学班号填 `clazzId`，用选课页签类别填 `clazzType`。用户只接受指定老师或班级时，只保留符合条件的候选。实验子班按需填 `extraFields.testClazzId`。

计划格式可参考仓库内的 `config/recommended.json`。示例中的课程和班号均为虚构数据。将示例另存为 `plan.json`，按实际开课数据填写并核对学期和轮次。检查时间冲突要同时比较教学周、星期和节次。用户要求把文件设为以后默认计划时，运行 `node bin/xsxk.mjs import ./plan.json --json`。

## 只读核对

以下示例中的 `./plan.json` 替换成此次选定的实际路径。

运行 `node bin/xsxk.mjs check --config ./plan.json --json`。核对返回的轮次、开放时间和各候选。退出码 2 且 `missingCount` 大于零时，从 `targets[].candidates` 找出目录中缺失或缺少提交参数的教学班。报告涉及的主选或备选，按用户给定的选择修正后重新检查。`check` 通过表示候选存在且有 `secretVal`，实验子班要求、余量和课表冲突需单独判断。

若请求是查课或核对计划，到这里返回相应结果。只有用户明确要求执行、且本次计划范围与授权一致时，才启动下面的选课任务。

## 执行与收尾

- **启动**　按当前计划运行 `node bin/xsxk.mjs run --detach --json`。仅当本次指定了其他文件时追加 `--config ./plan.json`。自动接管独立保活，等到开放时间并按计划提交。已有任务时直接跟踪。进程从启动到结束（包括等待开放）锁定优先级，`process.plan` 是本次实际执行的计划。
- **跟踪**　启动或接手后立即开始监看，直到结束、到达用户指定的截止时间或用户叫停。记录启动时间和 PID，定期运行 `node bin/xsxk.mjs status --offline --json`。等待开放时约每 30 秒检查一次，提交期间每 2–5 秒查看 `process.progress.targets`，汇报选中、切换备选、登录异常等重要变化。窗口关闭后仍需跟踪。后台启动成功或请求进入队列都只是中间状态。登录失效时按前述方式恢复登录，让已有任务继续。
- **结束**　进程结束后运行 `node bin/xsxk.mjs report --json`。对照 `savedAt`、目标课程及本次启动时间确认是本次报告。逐门列出实际选中的教学班，区分本次选中（`selected`）、此前已选（`already_selected`）和未完成项。若进程消失且没有本次报告，使用同一计划重新 `check` 核对已选状态，再决定下一步。
- **停止**　用户叫停选课或到达其指定截止时间时执行 `node bin/xsxk.mjs stop run --json`，再查离线状态。单独停止保活用 `stop keepalive`。停止只终止后续尝试，已选课程会保留。
