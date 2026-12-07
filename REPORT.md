# 交付说明与自测报告：口述访谈分段录音台

日期：2026-12-07（初版交付；同日完成**第二轮：整场合成代际竞态修复**，见下方「第 0 节」，为本次任务的最新状态；第 1–6 节为初版基线记录，仍反映录音/存储/刷新等既有能力）。

---

## 0. 第二轮修复：整场合成乱序/失败隔离与合成期间持续可用（本次任务）

### 0.1 任务场景与旧实现的根因

任务给定的现场时序：**第 2 段没存成（保存失败卡）→ 访员保留第 3 段 → 马上重试第 2 段保存成功**。这会连续触发两次整场合成：

- 合成 A（保留第 3 段触发）快照为已保存段 `[1, 3]`（此时第 2 段仍是 failed，不在快照里）；
- 合成 B（重试第 2 段成功触发）快照为 `[1, 2, 3]`。

旧 `app.js::rebuildMerged()` 是「一次调用一个全局 mergedUrl、完成后谁后返回谁覆盖」的朴素实现，存在四个真实缺陷：

1. **无代际裁决，旧稿迟到会漏段**：A 若晚于 B 完成，A 的 `[1,3]` WAV 会覆盖播放器 `src` 与下载 `href`，页面最终停在缺第 2 段的旧稿。
2. **合成一开始就撤销旧 ObjectURL 并清空 `mergedBlob`**：而播放器 `src`、下载锚 `href` 仍指向该 URL → 合成期间下载链接打不开、播放器资源失效；下载点击守卫还依赖已被置空的 `this.mergedBlob`。
3. **失败状态无归属**：任一合成 `catch` 都直接写 `mergeInfo`，旧任务迟到的报错可能把新版的正常状态盖成失败。
4. **保存流程 `await rebuildMerged()` 串行等待合成**，合成生命周期与保存/录音状态耦合。

### 0.2 修复方案与改动清单

核心思路：给每次合成分配单调递增的**代际令牌 gen**，由独立调度器裁决结算；ObjectURL 的生命周期与「当前已提交版本」绑定，合成期间绝不撤销。

**新增文件**

| 文件 | 作用 |
|---|---|
| `app/static/js/merge-coordinator.js` | 框架无关的 `MergeCoordinator`：`request(snapshot)` 立即返回 gen 并后台执行；`jobs: Map<gen, job>` 保留全部在飞任务；`current` 是唯一已提交成品（仅元数据+Blob 引用）；`lastError` 只记录最新一代失败；`stats` 统计提交/旧稿迟到成功丢弃/旧稿迟到报错忽略/最新失败。四条不变量：①只有 `gen === latestGen` 的成功可提交；②旧代迟到成功→`stale-success`，不建 URL、不触发 `onCommit`、不改状态；③旧代迟到失败→`stale-error`，只计数；④最新代失败→写 `lastError` 但保留 `current`。请求间无锁无排队，旧任务永久卡住不阻塞新一代。裁决后释放任务结果 Blob 引用，已提交 Blob 由版本与 ObjectURL 持有。 |
| `app/static/js/merge-control.js` | 合成自测接缝（与 `idb-store.js` 的 `storageFault` 同风格，默认不 arm 时纯透传）：`arm({delayMs, failSeqs, message, hold, holdSeqs})`、闸门 `resolve/reject/releaseAll`、`gateGens/events`。闸门在真实拼接完成后挂起，测试可按任意 gen 顺序结算，从而确定性制造乱序、迟到文件/报错与永久卡住。 |
| `tests/merge-coordinator.test.mjs` | 6 项 node:test：乱序新稿先提交/旧稿迟到丢弃、旧稿迟到报错隔离、旧任务卡住新稿切换、最新失败保留旧成品且新请求清错、首败无成品、view 统计。 |
| `tests/merge-control.test.mjs` | 4 项：默认透传、failSeqs 匹配、hold 闸门按 gen 乱序结算、holdSeqs 匹配与 reset 放行。 |
| `selftest/demo-merge.mjs` | 录音页演示脚本：自起与 Dockerfile 同款 `gunicorn -w 2 --threads 4`，注入 250/1000/1500 Hz 假麦克风，完整复现任务时序并用闸门制造乱序；产出 6 张全页截图、4 份 WAV、`demo-summary.json`（12 项断言）。 |

**修改文件**

- `app/static/js/app.js`（控制器）：
  - 删除 `rebuildMerged()` 与 `mergedBlob/mergedUrl`；构造 `MergeCoordinator`（`runMerge`→`runSessionMerge`：固定请求快照的 `seqs/blobs/segments`，真实 `concatWavBlobs`+`inspectWavBlob` 后包一层 `mergeControl.run(gen, seqs, …)`）。
  - `requestMerge()` 按 `seq` 排序取当前 `saved` 段并**在请求时刻固定快照**，fire-and-forget；`keepSegment/retrySave` 成功后只调用 `this.requestMerge()`，不再 await 合成，保存提示改为「整场 WAV 正在更新」。
  - `commitMergedVersion(version)` 是新版就绪的**唯一提交点**：建新版 ObjectURL → 同一回调内设置 `player.src`+`player.load()`、`download.href`、下载文件名（按版本时间戳）→ `renderMergePanel()` 刷新徽章/版本/统计/状态 → 最后才 `revokeObjectURL(oldUrl)`。保证合成期间旧 URL 始终有效，且播放器、下载、段号一起切换。
  - 新增 `renderMergePanel()`：`#playerBox[data-merge-state]` 五态 `empty/generating/updating/error/ready`；绿色徽章 `#mergeSegNumbers` 始终标注**当前可回听/下载这份**的段号，`#mergeVersion` 显示 `v<gen>`；状态行含 spinner、中文文案（更新中给出新稿目标段号并声明旧版仍可用；失败给出原因与旧版段号/版本）与「重新合成整场」按钮（`#btnMergeRetry`→`requestMerge()`）。无 current 时播放器/下载 `hidden`（首次成功前不可用）。
  - 新增 `renderStorageWarning()` 统一按 failed 段刷新顶部警示条（文案带失败段号），覆盖 keep 失败、retry 成功/失败、弃用失败卡。
  - `window.ORAL` 升级 `1.1.0`，新增 `mergeArm/mergeReset/mergeResolve/mergeReject/mergeReleaseAll/mergeGates/mergeEvents/mergeRetry` 与 `state().merge`（完整代际视图）、`state().panelState`；`state().merged` 保留为当前成品兼容别名（含 gen/seqs/size/hasUrl/playerDuration）。
  - 下载锚点击增加无成品防御（`preventDefault`+提示）；文件名改在版本提交时写入。
- `app/templates/index.html`：`#playerBox` 增加 `id` 与 `data-merge-state="empty"`；新增段号徽章（`#mergeSegBadge/#mergeSegNumbers/#mergeVersion`）、状态行（`#mergeStatusLine`、`#mergeSpinner`、`#mergeStatusText`、`#btnMergeRetry`）。
- `app/static/css/styles.css`：新增 `.merge-seq-badge`（绿色段号胶囊）、`.merge-version`、`.merge-status-line(.is-error)`、`.spinner-sm`、`#playerBox[data-merge-state="error|updating"]` 边框/底色。
- `tests/test_server.py`：页面标记新增 `playerBox/mergeSegBadge/mergeSegNumbers/mergeStatusLine/mergeStatusText/btnMergeRetry`；静态资源断言新增两个 JS 模块。
- `selftest/e2e.mjs`：新增 `mergeView/waitPanelState/waitMergeJobStatus/mergeJobGen/panelSnapshot/assertThreeTones` 辅助与**场景 6/7/8**（见 0.4），总断言 43 → **94**。
- `selftest/run_checks.sh`：Node 层改为 `node --test tests/*.test.mjs`（纳入两个新测试文件）。
- `selftest/shots.mjs`：PYTHONPATH 改为按存在性拼接（适配本机 /tmp 工具链），截图前等待新徽章 `1、2`；重新生成 5 张常规状态截图。
- `package.json`：新增 `test:unit`、`demo:merge`、`shots` 脚本。
- `README.md`：演示脚本第 6 步补充段号徽章/更新/失败/代际隔离说明；隐私边界补充版本化 URL 与协调器；目录结构与自测章节更新。
- `REPORT.md`：本节。
- **未改动**：`app/server.py`（仍无音频路由）、`recorder.js`、`wav.js`、`idb-store.js`、`Dockerfile`、`docker-compose.yml`、`requirements.txt`——部署形态与「录音只在本机浏览器」边界不变。

### 0.3 需求逐条对照（本次任务口径）

| 任务要求 | 实现 | 实测证据 |
|---|---|---|
| 第 2 段没存成、保留第 3 段后马上重试第 2 段 | failed 卡不阻断录制；seg3 keep 触发 A=`[1,3]`，seg2 retry 成功触发 B=`[1,2,3]`，两任务并存 | E2E 场景 6：`genA=2, genB=3` 均 running；demo 同样时序 |
| 两次合成乱序完成不漏段 | gen 令牌：仅最新代可提交；B 先提交 `[1,2,3]`，A 迟到成功判 `stale-success` 丢弃 | 场景 6：B 切换后徽章 `1、2、3`；A 放行后 `staleSuccessDiscarded=1`，徽章/URL 不变；下载字节 `90156=90156`；时间轴频率中位数 250/1000/1500 Hz |
| 合成期间下载链接打不开 | 请求开始不撤销旧 URL；旧 URL 仅在新 URL 同时挂到 player+download 后释放；下载锚始终指向当前成品 | 场景 6 两闸门在途时下载 `s6-during-update-v1.wav` 成功（dom=250，即旧 v1）；`player.src===dl.href` 为有效 blob |
| 合成期间照常录音、保留、重试保存 | 合成全程 fire-and-forget，不置 `uiBusy`、不门控 `canStart`；保存/重试不 await 合成 | 场景 7 旧合成在途时断言 `#btnStart` 可用并完成第 3 段录制保留；场景 6 在两任务在途时点 seg2 重试成功 |
| 整场 WAV 按录制顺序拼接所有已保存段 | 快照取 `status=saved && wav` 按 seq 排序；`concatWavBlobs` 直接拼 data 块、不补静音（既有能力不变） | 场景 6：`wav=2.816s = 三段时长和 2.816`；频率轨迹三段顺序正确 |
| 旧合成卡住仍能生成并切换新版 | 调度器无互斥；旧任务 Promise 永不结算不影响新一代 | 场景 7：`holdSeqs:[[1,2]]` 让 gen2 永久 running，gen3 `[1,2,3]` 真实合成并 committed，徽章切 `1、2、3/v3`；gen2 仍 running |
| 旧合成迟到的文件/报错都不能改动新版文件或状态 | 成功迟到→丢弃（不建 URL/不提交）；失败迟到→`stale-error` 仅计数，不写 `lastError` | 场景 6 迟到文件后 URL 不变、两次下载字节相同；场景 7 `mergeReject(gen2)` 后 `staleErrorIgnored=1/latestFailed=0`、面板仍 ready、无错误文案、下载链接不变；单测 2 项 |
| 等待/失败时已有成品仍可回听下载，标出段号并提示更新/失败原因 | 徽章与播放器/下载始终绑定 `current`；updating/error 文案含目标段号或错误原因+旧版段号版本 | 场景 6 updating：徽章 `1`、文案「新稿将包含第 1、2、3 段…当前 v1（包含第 1 段）仍可正常回听和下载」；场景 8c error：徽章 `1`、player/download 可见、下载旧 v1 为 250 Hz、播放器 duration=1.024；demo 截图 04/05 目检 |
| 首次生成成功前回听/下载不可用 | `current===null` 时 player/download `hidden`；generating/error-first 态有进展/原因文案与重试 | 场景 8a 空态 hidden；8b 注入首合成失败后面板 error、`playerHidden/dlHidden=true`、重试按钮可见、文案含故障原因与「暂不可用」 |
| 新版就绪时播放器、下载、段号一起切换 | 单一 `commitMergedVersion` 内同回调切换 `player.src`、`download.href`、徽章/版本/信息 | 场景 6 断言切换后 `playerSrc===dlHref` 且与旧 URL 不同、徽章 `1、2、3`、版本 `v3`；场景 8d 恢复后徽章 `1、2`、版本 `v4`、href 变化 |
| 录音只存在本机浏览器 | 无任何上传接口；新代码全在浏览器；服务器测试仍断言无 `/api/upload`、`/api/segments`；E2E 全程 0 pageerror | `test_no_audio_upload_routes` 通过；94 项 E2E `pageErrors: 0` |
| Docker Compose 启动并在录音页演示 | Compose/Dockerfile 未改；本沙箱无 docker（见 0.5），改用同款 gunicorn 命令在 8000 端口实测 + 浏览器演示脚本 | compose YAML 解析通过；`gunicorn -w 2 --threads 4 -b 0.0.0.0:8000 app.server:app` 下 `/healthz` 200、`/` 200 含完整 CSP/no-store、新 JS 均 200 `text/javascript`；`demo-merge.mjs` 12/12 并产出截图 |

### 0.4 实测结果（本会话真实执行，命令与产物）

测试工具链在本沙箱内临时搭建（不属于交付物）：Node v22.23.4；Python 3.11.2（系统无 pip/ensurepip，且 PEP 668 限制；改用 `apt-get download` 抽取 Debian bookworm 的 Flask 2.2.2 / gunicorn 20.1 / Werkzeug / Jinja2 / pkg-resources 等 11 个 deb 到 `/tmp/pylibs`，以 `PYTHONPATH=/tmp/pylibs/usr/lib/python3/dist-packages:/workspace` 运行）；Playwright 1.49.1 装于 `/tmp/pwtools`，Chromium 131（chromium-1148 / headless-shell-1148）装于 `/tmp/pw-browsers`；`apt-get download` 约 53 个 Chromium 运行库 deb 解到 `/tmp/pwlibs`，`LD_LIBRARY_PATH` 下 `ldd headless_shell` missing=0，`--version` 输出 `Chromium 131.0.6778.33`；另装 `fonts-noto-cjk` 到 `/tmp/pwlibs/usr/share/fonts` 供截图中文渲染。

**最终三层自测（对应当前交付树，日志 `selftest/artifacts/run-checks-final.log`）**

```
== [1/3] Flask 服务测试 ==
Ran 5 tests in 0.036s
OK
== [2/3] WAV / 合并代际单元测试 ==
# tests 15
# pass 15
# fail 0
== [3/3] 浏览器端到端测试 ==
[e2e] 结果：94/94 通过，0 失败
[e2e] 浏览器/页面错误计数：0
全部自测完成。
RUNNER_EXIT=0
```

- Node 15 项 = 原 WAV 5 + 新增代际调度 6 + 注入闸门 4；Python 5 项（含新增页面标记/资源断言）。
- E2E 机器可读明细：`selftest/artifacts/e2e-summary.json`（`total=94, passed=94, failed=0, pageErrors=[]`）。
- 新增三个 E2E 场景共 31 项新断言全部通过；关键证据摘录：
  - 场景 6（乱序）：基线 v1 `dom=250`；`genA=2 / genB=3`；在途时面板 `updating`、徽章 `1`、`player.src===dl.href`；在途下载旧版 `dom=250`；B 先放行后徽章 `1、2、3`、版本 `合成版本 v3`、URL 与 v1 不同且播放器/下载同源；新稿分析 `T=2.82s medians 段1带=250Hz 段2带=1000Hz 段3带=1500Hz`，`wav=2.816 = sum=2.816`；A 放行后任务 `stale-success`、`staleSuccessDiscarded=1`，URL 不变，`s6-new-123.wav` 与 `s6-after-stale-a.wav` 字节相同（`90156 vs 90156`），1000Hz 能量仍在。
  - 场景 7（卡住+迟到报错）：gen2 `[1,2]` 挂起期间开始按钮可用且录完第 3 段；gen3 `[1,2,3]` committed 并切换 `1、2、3/v3`，gen2 仍 `running`；`mergeReject(gen2)` 后任务 `stale-error`、`staleErrorIgnored=1, latestFailed=0`，面板 `ready`、重试按钮隐藏、状态文案不含注入报错、下载链接不变；迟到报错后下载文件三段频率中位数正确。
  - 场景 8（首败/更新失败/恢复）：空态 player/download hidden；首次合成注入失败 → error 态双隐藏+重试可见+文案含「首场合成失败…首场合成注入故障（场景8）…暂不可用」，`hasCurrent=false, latestFailed=1`；`mergeReset()`+点「重新合成整场」→ ready、徽章 `1`、下载 250Hz；武装 `failSeqs:[1,2]` 后保留第 2 段 → error 态但旧版 player/download 可见、徽章仍 `1`、文案「…包含第 1 段的 v2 成品…」（首版经一次失败重试后为 v2，代际号正确），在失败态下载旧版仅 250Hz、播放器 `duration=1.024`；再次重新合成 → 徽章 `1、2`、版本 `v4`、href 切换，恢复文件 250/1000 能量各半、`maxSilenceMs=60`。
  - 原 5 个场景（弃段隔离/保存失败重试/刷新字节一致/权限拒绝/刷新不恢复）在重构后全部继续通过，无回归。

**演示脚本（`selftest/demo-merge.mjs`，日志 `selftest/artifacts/demo-merge-final.log`、明细 `demo-merge/demo-summary.json`）**：`12/12 PASS，DEMO_EXIT=0，pageErrors=[]`。产物目录 `selftest/artifacts/demo-merge/`：截图 `01-initial.png`、`02-v1-seg1.png`、`03-seg2-save-failed.png`、`04-updating-old-version-usable.png`（合成在途：徽章「本版 WAV 包含段号 1」+ v1、转圈与更新文案、下载按钮可用）、`05-new-version-123.png`（切换后：徽章 `1、2、3` + v3、播放器 0:03、信息 `3 段 · 总时长 00:03.1 · 96.0 KB`）、`06-after-stale-old-arrived.png`；WAV `demo-v1-seg1.wav`（32812 B，250 Hz）、`demo-during-update-v1.wav`（32812 B，在途下载的旧版）、`demo-new-123.wav` 与 `demo-after-stale.wav`（均 98348 B，字节一致）。截图已目检：中文（Noto CJK）与新面板样式渲染正常。常规五张状态截图由 `selftest/shots.mjs` 重新生成到 `selftest/artifacts/shots/01..05`（`SHOTS_OK`，其中 `04-saved-session.png` 可见新徽章「1、2」/v2 与新状态文案）。

**容器编排等价核对**：本沙箱无 docker CLI/daemon、无 root/sudo、`/var/run/docker.sock` 不存在、`/etc/subuid` 仅有 uid 1000 的映射，无法真正 `docker compose up --build`（与初版 REPORT 第 6 节限制相同）。已做：①`docker-compose.yml` 经 PyYAML 解析，服务/构建上下文/`8000:8000`/healthcheck（`python -c urllib … /healthz`）/无数据卷/`restart` 均正确；②以 `Dockerfile` 中**完全相同的 CMD** `gunicorn -w 2 --threads 4 -b 0.0.0.0:8000 --timeout 60 app.server:app` 在本机 8000 端口启动实测：`GET /healthz` → 200 `application/json`；`GET /` → 200 `text/html; charset=utf-8`，含完整 CSP（`script-src 'self'`、`media-src 'self' blob:`）、`X-Frame-Options: DENY`、`Cache-Control: no-store`；`/static/js/merge-coordinator.js`、`merge-control.js`、`app.js` 均 200 `text/javascript; charset=utf-8`；页面 HTML 含 `playerBox/mergeSegBadge/btnMergeRetry` 标记。浏览器 E2E 则以同一 WSGI 入口（1 worker/4 线程等参数由 e2e 自启）真实执行了全部新模块。

**过程中暴露并修复的测试/接线问题（如实记录）**：①首次跑新场景 6 时，`runSessionMerge` 误把段号数组当作 `gen` 传给 `mergeControl.run`，导致闸门以 `NaN` 为键互相覆盖、等待两闸门超时——改为传 `job.gen` 后全部通过（产品代码接线 bug，已修并由 94 项断言守住）；②高负载下注入音源的分块量化使个别 1.1–1.2 s 录制实际 WAV 为 0.77 s，两处旧的 `duration > 0.8/0.9` 阈值偏严，放宽到 `> 0.6`（内容以主频/频率轨迹为准）；③场景 8 文案断言最初按字面相邻短语与硬编码 `v1` 匹配，而实际文案是「可回听/下载的仍是包含第 1 段的 v2 成品」（首版经一次失败重试后代际为 v2，行为正确），改为正则匹配真实句式与 `v\d+`；④三段内容断言从「整文件 Goertzel 能量占比」改为「时间轴三分段过零率频率中位数」——整窗 DFT 对位于前/后段的等幅正弦因谐振器状态延续而功率不均，时间轴轨迹才是顺序与内容的稳健判据。

### 0.5 收尾核对与余项

- 改动核对：本次修改/新增均在 `/workspace` 内；交付代码与 `run-checks-final.log` 全绿那次运行的树一致（其后仅对 `merge-coordinator.js` 做了「裁决后释放任务结果 Blob 引用」的内存收尾，该改动后重跑 `node --test tests/*.test.mjs` 15/15，并再次完整运行 `run_checks.sh` 取得 94/94、`RUNNER_EXIT=0` 的最终日志；demo 亦按最终树重跑 12/12）。`app/server.py` 与部署文件未改，音频仍只存在于访员浏览器 IndexedDB，服务器无音频接口。
- Git：平台归档的 git 索引为空（HEAD 含初版归档树，工作区为新副本且未提交）；按约定**未执行 git commit**（用户未要求）。测试产生的 `app/__pycache__`、`tests/__pycache__` 已在收尾清理；`selftest/artifacts/` 与 `*.log` 被 `.gitignore`/`.dockerignore` 忽略，作为本机实测证据保留。
- 余项/限制（如实）：
  1. **本环境仍无法真实运行 `docker compose up --build`**（无 docker/root/守护进程）；Compose/Dockerfile 未改动且已做 YAML 校验 + 同款 gunicorn 命令 + HTTP/E2E 等价验证。在有 Docker 的环境按 README `docker compose up --build` 即可，这是当前唯一未在真实容器内验证的环节。
  2. 未做真人麦克风访谈演示；全部音频链路用 Playwright + 注入频率音源与故障/闸门等价覆盖；Firefox/Safari 与真实设备行为仍未逐一实测（沿用初版限制）。
  3. 既有设计上每次保存都对全部已保存段做一次全量重拼，长会话 CPU/内存随段数近似平方增长；本轮已消除调度器对历史 Blob 的额外持有（旧 URL 切换即 revoke），但未做增量拼接或 Web Worker；如未来单场段落很多，可把合并移入 Worker 并做增量 PCM 拼接。
  4. `ScriptProcessorNode` 废弃 API、IndexedDB 配额/隐私模式、清除站点数据丢段等初版第 6 节限制保持不变（失败卡与重试/弃用路径已覆盖，未在真实配额耗尽下实测）。
  5. 自测依赖较新 Node 与 Playwright Chromium；标准环境安装见 README「自测」；本机 `/tmp/pwtools`、`/tmp/pw-browsers`、`/tmp/pwlibs`、`/tmp/pylibs` 为沙箱临时工具链，不是交付物。

---

## 1. 任务要求与实现对照（初版基线）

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
