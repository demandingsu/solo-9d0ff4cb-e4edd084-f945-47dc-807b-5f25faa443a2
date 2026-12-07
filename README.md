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
7. 刷新（F5）页面：绿色横幅提示恢复了 N 个已保存段落，顺序与 WAV 内容和刷新前一致；未试听确认、已弃用、保存失败的段落不会恢复。

## 隐私与数据边界

- Flask 仅提供 HTML/CSS/JS 与 `/healthz`；**没有任何音频上传接口**（见 `tests/test_server.py::test_no_audio_upload_routes`）。
- 采集在浏览器内完成：`getUserMedia` → Web Audio 分块 PCM → 重采样到 16 kHz 单声道 → 编码 WAV。
- 点「保留」时 WAV Blob 才写入浏览器 IndexedDB（库 `oral-interview-recorder` / store `segments`）。清除浏览器站点数据会删除这些段落。
- 整场 WAV 在浏览器内由各段 WAV 的 `data` 块拼接生成，播放器的 `src` 与下载链接指向同一个 Blob URL，保证「回听的」和「下载的」是同一份文件。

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
    app.js                 # 状态机、渲染、能力检测、刷新恢复、整场合并
tests/
  test_server.py           # Flask 路由/安全头/无上传路由测试（unittest）
  wav.test.mjs             # WAV 编码/拼接/顺序/格式拒绝测试（node:test）
selftest/
  e2e.mjs                  # Playwright 端到端：5 大场景 43 项断言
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

- Python 层：`PYTHONPATH` 含 Flask 时 `python3 -m unittest tests.test_server -v`
- WAV 层：`node --test tests/wav.test.mjs`
- 浏览器 E2E：`node selftest/e2e.mjs`（脚本会自行启动 gunicorn；默认使用本机 Playwright，也可用 `PLAYWRIGHT_MODULE` / `CHROME_BIN` / `E2E_PORT` 覆盖）。E2E 用注入的多频率正弦「假麦克风」区分段落内容，并注入保存故障与晚到音频块，覆盖：弃段后续录与串音隔离、保存失败重试/弃用、刷新恢复、刷新前后导出字节一致、权限拒绝态。

详细实测结果见 [REPORT.md](REPORT.md)。
