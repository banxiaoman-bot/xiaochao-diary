# 小抄日记

私密日记、每日计划与指定好友分享的微信小程序。

## 当前版本

- 今日任务、完成进度、逾期与全部计划。
- 日记编辑、自动草稿、草稿恢复、图片选择/预览/排序/删除。
- 今日小记、工作复盘、三件小事三个快捷模板。
- 每篇日记的私密/指定用户权限及分享确认。
- 回收站30天、恢复私密、彻底删除。
- 微信云开发备份。备份日记、草稿、计划、回收站记录和照片，并可用同一微信账号恢复。
- 语音日记。手机录音，经配置的语音识别服务转写后可以校对并保存成私密草稿。
- 云端服务边界：日记与任务归属、指定好友访问、重复提交防护、提醒定时扫描。

平时读写保存在本机，可离线使用。自动备份默认关闭，可在单台设备开启。联网打开小程序时检查有无改动，每天最多自动备份一次，也可手动备份。单次重要计划可订阅微信到点提醒。已收藏的日记可以把标题和正文分享给一位指定好友。

## 运行

1. 安装微信开发者工具稳定版。
2. 在微信开发者工具中导入仓库根目录，使用项目中的 TypeScript 编译配置。
3. 只测试本地日记和计划时，可在导入时选择测试号。使用云功能时，选择自己的小程序 AppID，并在该小程序下创建或关联云开发环境。

### 云功能配置

- 将自己的环境 ID 填入 [cloud.ts](miniprogram/config/cloud.ts) 的 `CLOUD_ENV_ID`。如需使用微信聊天工具打开会话卡片，也在独立分包 [cloud-config.ts](miniprogram/share-chat/cloud-config.ts) 中填写同一个 `CLOUD_ENV_ID`。
- 在 `diaryShare`、`diaryVoice` 和 `reminderService` 的云函数环境变量中设置 `ALLOWED_APPID`，值为自己的小程序 AppID。
- 启用微信到点提醒时，将自己的订阅模板 ID 填入 [cloud.ts](miniprogram/config/cloud.ts) 的 `REMINDER_TEMPLATE_ID`，并在 `reminderService` 的环境变量中配置同一个值。模板需要包含 `thing1` 和 `time2` 两个字段。
- 在云函数控制台设置语音服务凭证。小米 MiMo 使用 `MIMO_API_KEY`，腾讯云语音识别可使用云函数运行角色或 `ASR_SECRET_ID` 和 `ASR_SECRET_KEY`。凭证只保存在服务端环境变量中。

### 本地检查

```sh
npm ci
npm run check
npm test
```

## 云端备份接入

1. 使用当前小程序 AppID 在微信开发者工具中关联一个传统模式的微信云开发环境。
2. 在云数据库创建 `diaryBackups` 集合，使用 [数据库规则](cloudfunctions/diaryBackup/database.rules.json) 禁止客户端直连。首次使用数据量较大时，为 `owner`、`backupId`、`partIndex` 建立联合索引。
3. 云存储设为仅创建者可读写。专用环境可以直接应用 [存储规则](cloudfunctions/diaryBackup/storage.rules.json)。已有其他业务文件时，把备份目录的规则合并到已有设置。
4. 将 [diaryBackup](cloudfunctions/diaryBackup) 上传到同一云环境，在云端安装依赖。把环境 ID 写入 [cloud.ts](miniprogram/config/cloud.ts) 的 `CLOUD_ENV_ID`。
5. 真机打开「我的 → 安全与数据 → 云端备份」，用测试内容验证备份与恢复。每次备份生成一个新的云端副本，全部上传成功后才替换此前的备份。恢复保留本机已有的同 ID 记录，回收站记录仍按原删除日期计算保留期。

## 微信日记分享卡片

1. 在当前微信云开发环境创建 `diaryShares` 集合，按 [数据库规则](cloudfunctions/diaryShare/database.rules.json) 禁止客户端直接读写。
2. 向同一环境部署 [diaryShare](cloudfunctions/diaryShare)，在云端安装依赖。
3. 打开已收藏的日记，点「分享日记」，直接在微信面板选好友或群聊发送。卡片自动包含已保存的文字和照片，收件人打开尚在上传的卡片时会等待准备。照片分享为压缩副本，原图保存在本机日记中。
4. 用能打开同一测试版本的微信账号验证文字、照片、预览和转发。作者可以直接在日记列表点「撤回分享」。分享文字和照片随同一个卡片失效，旧版受限分享仍按原范围查看。

## 语音日记接入

1. 将 [diaryVoice](cloudfunctions/diaryVoice) 部署至当前微信云开发环境，由云端安装依赖。在「云函数 → diaryVoice 的版本与配置 → 配置 → 高级配置」将执行超时设为 20 秒。
2. 在「高级配置 → 环境变量」中配置语音识别服务（二选一，优先使用 MiMo ASR）：
   - **方式一（推荐）：小米 MiMo ASR（`mimo-v2.5-asr`）**：设置 `MIMO_API_KEY`（服务端密钥，切勿写入前端代码）和 `MIMO_BASE_URL`（如 `https://token-plan-cn.xiaomimimo.com/v1` 或 `https://api.xiaomimimo.com/v1`）；可选设置 `MIMO_ASR_MODEL`（默认 `mimo-v2.5-asr`）、`MIMO_ASR_LANGUAGE`（默认 `auto`）。
   - **方式二：腾讯云语音识别**：开通 [语音识别](https://console.cloud.tencent.com/asr)（试用时确认关闭后付费），为云函数配置仅允许 `name/asr:SentenceRecognition` 的 [云函数运行角色](https://cloud.tencent.com/document/product/583/38176)，或在环境变量中设置 `ASR_SECRET_ID` 和 `ASR_SECRET_KEY`。
3. 在小程序后台的用户隐私保护指引中声明麦克风用途。在手机里点底栏「语音」，录一小段话，确认转写后可直接珍藏为日记或存为草稿。

录音单段最多 60 秒。云函数将音频转写为文字，小程序的日记和云备份只保存用户确认的文字。

## 微信到点提醒

1. 在当前微信云开发环境保留 `reminderAuthorizations` 集合，使用 [数据库规则](cloudfunctions/reminderService/database.rules.json)（「所有用户不可读写」），并为 `status`、`dueAt` 建立联合索引。
2. 在微信开发者工具部署 `cloudfunctions/reminderService`，由云端安装依赖，在高级配置中将执行超时设为 20 秒，再右键「上传触发器」。函数配置声明了 `subscribeMessage.send` 权限，触发器每分钟检查到期计划。
3. 在手机创建一条有未来具体时间的单次重要计划。从计划卡片打开「提醒」，可分别管理手机日历和微信服务通知。点「微信到点提醒」，允许后看到「微信到点提醒已设置」。到点在微信「服务通知」查收「待办事项提醒」，点消息打开对应计划，标为完成后可再次打开确认状态。
4. 改期时联网更新排队中的提醒，沿用原授权。提醒已发送时，可为新时间重新授权。完成或删除计划时取消仍在排队的提醒。
5. 授权被拒绝或失效时，在提醒面板重新授权，或先打开授权设置。时间已过时，先改期再设置。发送结果待确认时，在微信「服务通知」查看收件情况。

原型位于 `prototype/index.html`，可直接用浏览器打开。

## 许可证

源码采用 [MIT 许可证](LICENSE)。
