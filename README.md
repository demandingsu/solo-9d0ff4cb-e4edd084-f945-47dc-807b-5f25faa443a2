# 口述访谈分段录音台

给口述访谈访员使用的分段录音工具：用 Flask 提供网页，**录音音频只留在访员本机浏览器**（IndexedDB 持久化），服务器不接收、不存储任何音频。访员用麦克风分段录制；中途闲谈或受访者要求略去的段落可一键弃用；每段收音结束后可先试听再决定保留；已确认保存的段落按录制顺序首尾相接，合成同一份 WAV 供整场连续回听与下载（段间不补静音），刷新页面后只恢复这些已保存成功的段落。

## 快速开始（Docker Compose，推荐）

```bash
docker compose up --build
```

启动后用本机浏览器打开：

- 录音页：<http://localhost:8000/>
- 健康检查：<http://localhost:8000/healthz>

容器内运行 `gunicorn app.server:app`（见 `Dockerfile`、`docker-compose.yml`），带健康检查；不需要数据卷——音频从不进入容器。

> 麦克风要求**安全上下文**：`localhost` / `127.0.0.1` 与 HTTPS 可用。若用局域网 IP（如 `http://192.168.x.x:8000`）打开，浏览器会禁用麦克风，页面顶部会明确提示原因与解决办法。

停止：`docker compose down`。

## 本地直接运行（不用 Docker）

需要 Python 3.10+：

```bash
pip install -r requirements.txt

# 方式 A：gunicorn（与容器相同的 WSGI 入口，Linux）
gunicorn -w 2 -b 0.0.0.0:8000 app.server:app

# 方式 B：Flask 开发服务器
python -m flask --app app.server run --host 0.0.0.0 --port 8000

# 方式 C：直接运行
python app/server.py
```

然后打开 <http://localhost:8000/>。

## 从录音页演示（建议脚本）

1. 打开页面，右上角徽标显示 **「可以开录（麦克风权限已授予 / 首次会请求权限）」**；若权限被拒或环境不安全，徽标变红并说明原因，「开始录制」禁用。
2. 点 **● 开始录制**，授权麦克风；计时与电平表工作，出现两个结束按钮。
3. 录一段正常访谈后，点 **■ 停止并试听**：右侧出现黄色「待试听确认」卡片，内嵌播放器可回放；满意点 **保留本段（保存到本机）**，卡片变为绿色「已保存到本机」，上方整场播放器与「下载整场 WAV」按钮出现。
4. 遇到闲谈或受访者要求略去的内容：录制中点 **✕ 停止并弃用**（或在试听卡片上点 **弃用本段**）。该段不保存、不进整场；「开始录制」立即恢复，可接着录下一段。
5. 若本机存储写入失败（如配额/隐私模式），卡片变为红色「保存失败」，提供 **重试保存** / **弃用本段**；失败段不计入整场回听与下载。
6. 多段保留后，右侧「整场回听与导出」只有一个播放器，按 `第 1 段 → 第 2 段 …` 顺序连续播放；点 **⬇ 下载整场 WAV（与回听同一份）** 得到一个 `口述访谈整场_时间戳.wav`（16 kHz / 单声道 / 16-bit PCM，各段 PCM 直接拼接，无段间静音）。
   - 面板上的绿色徽章实时标出**当前这份可回听/下载的 WAV 包含的段号**（如 `1、2、3`）与合成版本号 `vN`。
   - 保存/重试成功后整场在后台重新合成，**不阻断录音、保留与重试**：合成中面板显示「正在更新…（新稿将包含第 a、b、c 段）」，旧成品的播放器与下载链接始终可用；失败时红字给出原因，旧成品仍可回听/下载，并提供「重新合成整场」。
   - 多次合成按代际（gen）裁决：只有最新一代的成功结果能切换播放器/下载/段号；旧合成迟到的文件会被丢弃、迟到的报错会被忽略，都不能改动新版；旧合成即使卡住也不影响新稿生成与切换。首次合成成功前，整场回听与下载保持不可用并显示进展/原因。
7. 刷新（F5）页面：绿色横幅提示恢复了 N 个已保存段落，顺序与 WAV 内容和刷新前一致；未试听确认、已弃用、保存失败的段落不会恢复。

## 隐私与数据边界

- Flask 仅提供 HTML/CSS/JS 与 `/healthz`；**没有任何音频上传接口**（见 `tests/test_server.py::test_no_audio_upload_routes`）。
- 采集在浏览器内完成：`getUserMedia` → Web Audio 分块 PCM → 重采样到 16 kHz 单声道 → 编码 WAV。
- 点「保留」时 WAV Blob 才写入浏览器 IndexedDB（库 `oral-interview-recorder` / store `segments`）。清除浏览器站点数据会删除这些段落。
- 整场 WAV 在浏览器内由各段 WAV 的 `data` 块拼接生成；每个**已提交版本**生成一个 ObjectURL，播放器的 `src` 与下载锚的 `href` 始终指向同一个 Blob URL，保证「回听的」和「下载的」是同一份文件。新版本就绪时三者（播放器、下载链接、段号徽章）在同一提交点一起切换，旧 URL 仅在新引用全部挂载后释放；合成期间旧版本 URL 一直有效。
- 整场合成由 `merge-coordinator.js` 的代际调度器管理：每次保存/重试触发一个单调递增 gen 的合成任务，快照固定当时的已保存段；只有最新一代成功结果可提交，旧代迟到结果/报错按 gen 隔离（详见 `tests/merge-coordinator.test.mjs` 与 `selftest/e2e.mjs` 场景 6–8）。

## 目录结构

```
app/
  server.py                # Flask 应用：/ 、/healthz、安全响应头
  templates/index.html     # 录音页（无内联脚本/样式，CSP 严格）
  static/css/styles.css    # 界面样式
  static/js/
    wav.js                 # 16k mono PCM16 编码、WAV 解析、无缝拼接
    idb-store.js           # IndexedDB 保存/读取/删除 + 存储错误中文说明
    recorder.js            # 单段采集器：独立上下文/缓冲 + dead 守卫隔离晚到数据
    merge-coordinator.js   # 整场合成代际调度：gen 令牌、乱序裁决、旧稿迟到隔离
    merge-control.js       # 合成故障/延迟/挂起闸门自测接缝（默认透传真实合成）
    app.js                 # 状态机、渲染、能力检测、刷新恢复、整场版本切换
tests/
  test_server.py           # Flask 路由/安全头/无上传路由测试（unittest）
  wav.test.mjs            # WAV 编码/拼接/顺序/格式拒绝测试（node:test）
  merge-coordinator.test.mjs  # 代际乱序/旧稿迟到/失败保留/卡住不阻塞单测
  merge-control.test.mjs  # 合成注入闸门（按 gen 顺序放行/拒绝）单测
selftest/
  e2e.mjs                  # Playwright 端到端：8 大场景（含合成乱序/失败）
  demo-merge.mjs           # 复现“第2段失败→保留第3段→重试第2段”的演示脚本+截图
  analyze-wav.mjs          # WAV 频谱/时长/静音间隙分析
  shots.mjs                # 生成各状态截图到 selftest/artifacts/shots/
  run_checks.sh            # 一键运行三层自测
Dockerfile / docker-compose.yml / requirements.txt
REPORT.md                  # 实现说明、实测结果、未完成项
```

## 自测

```bash
bash selftest/run_checks.sh
```

- Python 层：`PYTHONPATH` 含 Flask 时 `python3 -m unittest tests.test_server -v`（5 项）
- WAV/代际层：`node --test tests/*.test.mjs`（WAV 编解码拼接 5 项 + 合成代际调度 6 项 + 注入闸门 4 项）
- 浏览器 E2E：`node selftest/e2e.mjs`（脚本会自行启动 gunicorn；默认使用本机 Playwright，也可用 `PLAYWRIGHT_MODULE` / `CHROME_BIN` / `E2E_PORT` 覆盖）。E2E 用注入的多频率正弦「假麦克风」区分段落内容，并注入保存故障、晚到音频块、**整场合成延迟/挂起/失败与闸门乱序结算**，共 8 大场景 94 项断言，重点覆盖：
  - 弃段后续录与串音隔离、保存失败重试/弃用、刷新恢复、刷新前后导出字节一致、权限拒绝态；
  - 场景 6：复现「第 2 段保存失败 → 保留第 3 段 → 立即重试第 2 段」，让旧稿 `[1,3]` 先挂起、新稿 `[1,2,3]` 先完成切换，再放行旧稿迟到文件——断言徽章/播放器/下载一起切到 `1、2、3`、合成期间旧版可下载、旧稿迟到后 URL 与下载字节不变；
  - 场景 7：旧合成永久卡住时新稿照常提交；旧稿迟到报错被忽略、不弹错误态；
  - 场景 8：首次合成失败前回听/下载不可用并显示原因；更新失败时旧版仍可回听下载且段号标注正确；「重新合成整场」恢复并一起切换。
- 演示脚本（自动起同款 gunicorn 并截图/留 WAV）：`node selftest/demo-merge.mjs`，产物在 `selftest/artifacts/demo-merge/`；常规状态截图：`node selftest/shots.mjs`。

详细实测结果见 [REPORT.md](REPORT.md)。
