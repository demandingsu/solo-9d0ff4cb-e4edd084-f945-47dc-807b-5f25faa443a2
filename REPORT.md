# 交付说明与自测报告：口述访谈分段录音台

日期：2026-12-07

## 1. 任务要求与实现对照

| 要求 | 实现 | 验证 |
|---|---|---|
| Flask 提供网页 | `app/server.py` 提供 `/`（录音页）、`/healthz`，并加 CSP 等安全头；无音频接口 | `tests/test_server.py` 5 项通过；curl 实测 200 与响应头 |
| 录音只留在本机浏览器 | 音频在浏览器内采集/编码，仅在点「保留」后写入 IndexedDB；服务器不接收音频（无上传路由） | 路由断言 `test_no_audio_upload_routes`；E2E 全程 0 个页面错误 |
| 麦克风分段录 | `getUserMedia` + Web Audio 分块 PCM，统一 16 kHz/单声道/16-bit WAV；计时与电平表 | E2E 真实 Chromium 采集到音频块（chunkCount=6/7，contextRate=16000） |
| 按停就能弃用 | 录制中「✕ 停止并弃用」一键结束并丢弃，不编码、不入库 | 场景 1：seq1 弃用后状态 `discarded`，开始按钮立即恢复 |
| 收音结束后试听再保留 | 「■ 停止并试听」→ 黄色确认卡含原生播放器 →「保留本段」/「弃用本段」 | 场景 1/3：review 卡与音频元素均出现，保留后变 saved |
| 弃用后可接着录 | 每次录制新建独立采集器；开始门控只看当前无 live/无待确认 | 场景 1：弃 seq1 后录 seq2 成功 |
| 旧段晚到数据不串进新段 | 每段独立 `SegmentCapture`（独立 stream/AudioContext/processor/闭包缓冲）；`dead` 守卫把停止后晚到事件计数丢弃；控制器归属校验 | 向旧段注入晚到块（计数 1→2）；频谱证明新段 P1000/P250 ≈ 2.97×10⁷，无旧段 250 Hz 串音 |
| 页面显示能否开录 | 顶栏徽标 + 环境明细：安全上下文、API 支持、麦克风权限状态、音频输入设备数；不可用时禁用开始按钮并给中文原因 | 场景 1 徽标「可以开录」；场景 4 拒绝态禁用按钮并提示 |
| 保存失败不进整场，可重试/弃用 | IDB 写入失败 → `failed` 卡片（原因 + 重试保存/弃用本段）；合并只取 `saved` | 场景 2：故障注入后 player/download 均 hidden；重试成功后进入整场；失败段弃用后整场大小不变 |
| 刷新只恢复已确认且保存成功的段 | 仅「保留/重试成功」才 `put` 进 IndexedDB；加载时 `getAll` 按 seq 恢复 | 场景 3 恢复 2 段；场景 5：未保留的 review 段、保存失败段刷新后均为 0 段 |
| 按录制顺序连续回听 | 单个 `<audio>` 播放按 seq 排序、PCM 首尾拼接的同一份合并 WAV | 场景 3：播放器 currentTime 实际前进；频率跟踪前段 250 Hz、后段 1000 Hz，顺序正确 |
| 下载同一份 WAV | 合并 Blob 生成一个 ObjectURL，同时赋给播放器 `src` 与下载锚 `href`；文件名带时间戳 | 刷新前/后两次下载字节完全相同（65580 = 65580，`equals` true） |
| 段间不补静音 | `concatWavBlobs` 直接拼接各段 `data` PCM 字节并重写一个 44 字节头，不插入采样 | Node 单测：直流正负两段分界点精确翻转、零采样数=0；E2E：合并时长=各段 WAV 时长之和（2.048=1.024+1.024） |
| Docker Compose 启动 | `Dockerfile`（python:3.12-slim + gunicorn）、`docker-compose.yml`（端口 8000、healthcheck、无数据卷） | YAML 解析通过；Compose 的启动命令 `gunicorn app.server:app` 被 E2E 与 curl 实测 |
| 自测弃段后续录、刷新后导出 | Playwright 五场景 43 项断言全绿 | 见第 4 节 |

## 2. 实现说明

### 2.1 运行架构与数据边界

```
浏览器（录音页，http://localhost:8000）
  麦克风 → getUserMedia → AudioContext(16k) → ScriptProcessor(4096)
        → 每段独立 Float32 分块缓冲 → 线性重采样 → PCM16 WAV Blob
  停止并试听：内存 ObjectURL 试听
  保留：IndexedDB(oral-interview-recorder/segments) 持久化 WAV Blob
  整场：按 seq 取 saved 段 → 解析 WAV → 拼接 data 块 → 一个合并 WAV Blob
        → 同一 ObjectURL 供 <audio> 回听与 <a download> 下载
Flask（容器/本机）
  GET /            渲染 templates/index.html
  GET /static/**  css/js
  GET /healthz     健康检查（Compose healthcheck 使用）
  无任何音频上传/接收接口
```

音频数据的生命周期完全在浏览器内；Flask 只分发静态页面。Compose 不挂载数据卷，容器磁盘上不存在录音文件。

### 2.2 关键机制

- **分段隔离（防串段）**：`app/static/js/recorder.js` 的 `SegmentCapture` 每段一个实例，拥有独立 `MediaStream`、`AudioContext`、`ScriptProcessorNode`、零增益监听节点和自己的 `chunks` 数组。音频回调是实例闭包，不访问任何「当前段」共享缓冲。`stop()` 先置 `dead=true`，再 disconnect、停轨道、`ctx.close()`；停止后到达的 `onaudioprocess` 只增加 `lateChunksAfterStop` 并丢弃。控制器另用 `this.live.capture === capture` 校验电平回调归属，并用 `captures: Map<seq, capture>` 保留统计/注入句柄。
- **两条结束路径**：`onStopToReview()`（停采→编码 WAV→建 ObjectURL→`review` 卡）与 `onStopAndDiscard()`（停采→不编码→`discarded` 行→释放分块）。review 未处理时开始按钮禁用，保证同一时刻只有一段待决；保存失败的 `failed` 卡不阻断继续录制。
- **保存状态机**：`recording → review → saving → saved`；任一持久化失败 → `failed`（带中文错误），可 `retrySave`（含极端情况下从保留的采集分块重新编码）或 `discardFailed`。`discarded` 行仅存在于当前页面内存，可一键清空。
- **持久化与刷新恢复**：`idb-store.js` 封装 IndexedDB；存储记录为 `{id, seq, startedAt, endedAt, durationMs, sampleRate, channels, encoding, size, wav: Blob, savedAt}`。只有显式「保留/重试成功」才 `put`。页面初始化 `getAll` 后按 `seq` 排序重建卡片与 ObjectURL，`attemptSeq` 取历史最大号，保证新段序号不回退。
- **无缝整场 WAV**：所有段在编码时统一为 16 kHz/单声道/16-bit PCM（采集上下文若为 48k 则线性重采样），因此 `wav.js::concatWavBlobs` 可校验格式后直接拼接 `data` 区间并生成单个标准头；不做任何静音填充。合并 Blob 的 URL 同时绑定播放器与下载锚，确保「同一份 WAV」。
- **能力提示**：`checkCapabilities()` 检查 `window.isSecureContext`、`navigator.mediaDevices.getUserMedia`、`navigator.permissions.query({name:'microphone'})`、`enumerateDevices()`；徽标三态（检测中/可开录/不能开录），不可用时禁用开始按钮并在明细中给出可操作原因（localhost、权限重置、设备连接、占用等）。
- **安全响应头**：严格 CSP（`default-src 'self'`，`media-src 'self' blob:`，无内联脚本/样式）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、HTML `Cache-Control: no-store`。Playwright 实测 `waitForFunction` 的字符串 eval 会被 CSP 拒绝，反证 CSP 生效；应用自身不使用 eval。
- **容器化**：`Dockerfile` 基于 `python:3.12-slim`，先装 `requirements.txt`（Flask 3.0.3、gunicorn 23.0.0）再拷贝 `app/`，CMD 为 `gunicorn -w 2 --threads 4 -b 0.0.0.0:8000 app.server:app`；`docker-compose.yml` 映射 `8000:8000`、`restart: unless-stopped`、`healthcheck` 访问 `/healthz`；`.dockerignore` 排除 `.git`、自测目录、产物与文档。

### 2.3 自测设计

- `tests/test_server.py`（unittest + Flask test client）：页面关键文案/元素、健康检查、五个静态资源、安全头与 no-store、不存在音频上传路由。
- `tests/wav.test.mjs`（node:test）：WAV 头字段、48k→16k 重采样长度/过零率、两段直流信号拼接分界精确且无零采样、三段顺序可辨、异格式拒绝拼接。
- `selftest/e2e.mjs`（Playwright + 本机 Chromium 131 headless shell）：脚本自行启动 gunicorn；通过 `addInitScript` 把 `getUserMedia` 替换为「每段不同频率正弦」的 `MediaStreamDestination`（场景用 250/1000 Hz 标记），从而可用 Goertzel 频谱客观证明段落内容归属；另有故障注入开关 `ORAL.armSaveFault()` 模拟 IndexedDB 写入失败、`ORAL.fireLateCallback(seq)` 投递伪造晚到音频事件。五个场景共 43 项断言，并收集 `pageerror/console.error`（要求为 0）。
- `selftest/analyze-wav.mjs`：WAV 解析、Goertzel 频率能量、20 ms 窗 RMS 静音间隙、过零率频率轨迹。
- `selftest/shots.mjs`：生成初始/录制中/试听卡/已保存整场/刷新恢复五张全页截图（`selftest/artifacts/shots/`），用于人工核对中文界面。

## 3. 实测环境

- 工作目录 `/workspace`（Debian 12 容器，uid 1001，**无 root、无 docker CLI/daemon、无 `/var/run/docker.sock`**）。
- Python 3.11.2；因系统无 pip/ensurepip，用官方 get-pip 引导到 `PYTHONUSERBASE=/tmp/pyuser`，安装 Flask 3.0.3、gunicorn 23.0.0、PyYAML（仅校验 compose）。
- Node v22.23.4；在 `/tmp/pwtools` 安装 Playwright 1.49.1，下载 Chromium 131（chromium-1148 / headless-shell-1148）。系统缺 Chromium 依赖库，用 `apt-get download` 拉取约 80 个 bookworm deb 解压到 `/tmp/pwlibs`，以 `LD_LIBRARY_PATH` 运行；另下载 `fonts-noto-cjk` 供截图渲染中文。
- 被测服务以 Compose 中完全相同的命令启动：`python3 -m gunicorn app.server:app -b 127.0.0.1:<port>`。

以上 `/tmp` 工具链不属于交付物；`selftest/e2e.mjs` 已做可移植处理：标准环境 `npm install playwright && npx playwright install chromium` 后可直接 `node selftest/e2e.mjs`，也可用 `PLAYWRIGHT_MODULE`、`CHROME_BIN`、`E2E_PORT` 覆盖。

## 4. 实测结果（均为本会话真实执行）

### 4.1 单元/服务层

```
$ PYTHONPATH=/tmp/pyuser/lib/python3.11/site-packages python3 -m unittest tests.test_server -v
Ran 5 tests in 0.036s
OK

$ node --test tests/wav.test.mjs
# tests 5
# pass 5
# fail 0
```

覆盖：页面 8 个关键标记、`/healthz` JSON、5 个静态资源 200、CSP/nosniff/no-store、无 `/api/upload`、`/api/segments` 路由。

### 4.2 一键 runner

```
$ PYTHONPATH=/tmp/pyuser/lib/python3.11/site-packages bash selftest/run_checks.sh
== [1/3] Flask 服务测试 ==   Ran 5 tests ... OK
== [2/3] WAV 单元测试 ==     # tests 5 / pass 5 / fail 0
== [3/3] 浏览器端到端测试 ==  [e2e] 结果：43/43 通过，0 失败
RUNNER_EXIT=0
```

完整日志：`selftest/artifacts/run-checks.log`、`e2e-final.log`/`e2e-refactor.log`；机器可读明细：`selftest/artifacts/e2e-summary.json`。

### 4.3 两个指定自测场景的关键证据

**A. 弃段后续录 + 晚到数据隔离（场景 1，18 项断言全部 PASS）**

- 页面初始徽标：`可以开录（麦克风权限已授予）`；能力检测阶段 `__toneStub.calls=0`（不提前占用麦克风）。
- 第 1 段（250 Hz 标记音）录制 1.5 s 后点「停止并弃用」→ 状态 `discarded`；弃用后 `#btnStart` 立即 `disabled=false` 且可见。
- 旧段采集统计 `chunkCount=6, rawSamples=24576, contextRate=16000, capturedMs=1536`（确有真实音频）。
- 两次向 seq1 旧采集器注入晚到块：`lateChunksAfterStop` 从 1 增至 2，均被死守卫丢弃；seq2 录制期间当前归属始终为 seq2。
- 第 2 段（1000 Hz）停止→试听→保留→下载 `s1-kept-seg2.wav`（41004 B）。分析：16 kHz/mono/s16，时长 1.54 s，`dominantFreq=1000`，`P1000/P250=29,735,414.7`——旧段 250 Hz 内容没有串入新段/整场。

**B. 刷新后导出（场景 3，全部 PASS）**

- 录两段（各约 1.0–1.2 s 墙钟，受 4096 帧/256 ms 分块量化，实际 WAV 各 1.024 s）并分别保留；合并播放器 `duration=2.048`。
- 刷新前下载 `before-refresh.wav`（65580 B）；`page.reload()` 后绿色横幅显示「恢复 2 个…」，状态中两段均 `restored=true`、顺序 `[1,2]`。
- 刷新后下载 `after-refresh.wav`（65580 B）；Node `Buffer.equals` 比对：**两份文件字节完全相同**。
- 时长核对：分析文件 `durationSec=2.048`，页内 `ORAL.segmentWavInfo()` 返回两段 `[1.024, 1.024]`，`|merged − sum| < 0.002`（拼接不补样）；刷新恢复后的合并时长同样等于恢复段之和。
- 频谱：250 Hz 与 1000 Hz 能量占比各 0.50；过零率频率轨迹中位数前段 250 Hz、后段 1000 Hz；播放器实测 `play()` 后 0.9 s 内 `currentTime=0.73~0.84`、`paused=false`、`readyState=4`（可连续播放）。

其余场景：场景 2（保存故障→红卡与警示条、整场隐藏；解除故障重试成功，`s2-seq1-retry.wav` 主频 250；再制造 seq2 失败后弃用，整场大小保持 32812 B 不变、警示条消失）；场景 4（权限 denied 时徽标「当前不能开录」、开始按钮禁用、明细含恢复指引）；场景 5（review 未保留刷新后 0 段；保存失败后刷新仍 0 段、无恢复横幅）。

**浏览器错误计数：0**（无 `pageerror`、无 `console.error`；gunicorn 日志全部 `200/304`，无 4xx/5xx/Traceback）。

### 4.4 HTTP / 容器编排核对

- 对 Compose 同款命令起服务后 curl：`/healthz` → `200 application/json`；`/` → `200 text/html; charset=utf-8`，含完整 CSP 与 `Cache-Control: no-store`；`/static/js/app.js` → `200 text/javascript; charset=utf-8`、`Content-Length: 28662`（模块 MIME 正确，浏览器实际执行成功）。
- `docker-compose.yml` 经 PyYAML 解析：服务 `oral-recorder`、`build.context=.`、`ports=['8000:8000']`、healthcheck 命令正确。
- 界面截图（真实 Chromium 渲染，已目检）：`selftest/artifacts/shots/01-initial.png`（仅开始按钮、徽标可开录）、`02-recording.png`（红态计时/电平/双停止钮/列表「录制中」标签）、`03-review.png`（黄色试听卡+播放器+保留/弃用+Toast）、`04-saved-session.png`（整场播放器 0:02、下载钮、合并信息、两张已保存卡）、`05-after-refresh.png`（恢复横幅+「刷新恢复」标记）。截图过程中发现并修复了两个真实 UI 缺陷：`[hidden]` 被类 `display` 覆盖导致隐藏按钮/下载钮误显示（已加 `[hidden]{display:none!important}`）；录制卡状态标签回退为英文 `recording`（已补中文「录制中」与样式）。

## 5. 改动核对

- 交付文件全部位于 `/workspace`（初始提交仅含平台归档，工作区原有文件未被修改）；新增：`Dockerfile`、`docker-compose.yml`、`.dockerignore`、`.gitignore`、`requirements.txt`、`package.json`、`README.md`、`REPORT.md`、`app/`（Flask + 模板 + 4 个 JS 模块 + CSS）、`tests/`（2 个测试文件）、`selftest/`（e2e、分析器、截图、runner、smoke）。
- 已删除测试运行产生的 `__pycache__`；`selftest/artifacts/`（WAV/日志/JSON/截图）由 `.gitignore` 忽略，作为本机实测证据保留。
- 最终状态：三层自测全部通过（5 + 5 + 43），E2E 退出码 0。未执行 git commit（用户未要求提交）；如需提交，建议信息：`feat: 口述访谈分段录音台（Flask + 本机 IndexedDB + Docker Compose）`。

## 6. 未完成项 / 限制（如实说明）

1. **本环境无法实际 `docker compose up`**：沙箱内没有 docker CLI/容器守护进程，也无 root 安装；因此 Compose/Dockerfile 只做了 YAML 解析与「同款 gunicorn 命令 + HTTP」实测，未在真正的 Docker 构建/容器中跑过。Dockerfile 为标准 python:3.12-slim 写法，预期在有 Docker 的环境 `docker compose up --build` 即可；这是当前环境最大的未验证项。
2. **未做真人/真机麦克风访谈演示**：E2E 用 Playwright + 注入的合成频率音源（及一次权限拒绝模拟）验证了全部逻辑与音频数据链路；没有接真实麦克风由真人朗读。真实设备上的回声/降噪约束（代码显式关闭了 AEC/NS/AGC 以保留原声）、不同浏览器（Firefox/Safari）的 ScriptProcessor/AudioContext 行为未在本机逐一实测；代码含 `webkitAudioContext` 回退与错误中文提示。
3. **合成音源下观察到每段开头约 60 ms 采集启动零前缀**（桩音源跨 AudioContext 起图所致；真实麦克风通常无此量级）。这是采集内容的一部分，**合并逻辑不新增任何采样**（单测与时长求和已证明段间零补白）；未做首尾静音裁剪，以免误删访谈语音。若后续需要「自动去头/尾静音」，应做成可审阅的可选功能。
4. **存储依赖 IndexedDB**：隐私模式/配额耗尽等场景已给出失败卡与重试/弃用路径，但未在真实浏览器配额耗尽下实测（用故障注入等价覆盖了写入失败分支）。清除站点数据会丢失本机段落；未提供「导出各段 WAV / 导出清单」之外的云端或多设备同步（符合「录音只留在本机浏览器」的约束，故刻意不做）。
5. `ScriptProcessorNode` 属已废弃 API（仍被 Chrome/Edge/Firefox/Safari 支持）；若未来目标浏览器移除它，可平滑替换为 AudioWorklet（PCM 分块与归属守卫逻辑不变，需新增 worklet 静态文件）。
6. 自测脚本依赖较新的 Node 与 Playwright Chromium；在极简环境运行 E2E 需先按 README 安装 Playwright 浏览器与系统依赖。截图中的中文显示依赖测试环境额外解压的 Noto CJK 字体（用户本机通常已有中文字体，页面字体栈含 PingFang/微软雅黑/Noto Sans CJK）。
