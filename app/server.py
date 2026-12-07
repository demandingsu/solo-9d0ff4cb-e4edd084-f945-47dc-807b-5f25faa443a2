"""Flask 服务：只负责提供录音页与静态资源。

设计约束（见 README / REPORT）：
- 录音音频始终留在访员本机浏览器（MediaRecorder 式 PCM 采集 + IndexedDB 持久化），
  服务器不接收、不存储任何音频；
- 因此本模块没有任何音频上传接口，只有页面、静态资源和健康检查。
"""

from __future__ import annotations

import os

from flask import Flask, jsonify, render_template

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def create_app() -> Flask:
    app = Flask(
        __name__,
        template_folder=os.path.join(BASE_DIR, "templates"),
        static_folder=os.path.join(BASE_DIR, "static"),
    )

    @app.after_request
    def add_security_headers(resp):  # noqa: ANN202
        # 页面无内联脚本/样式；blob: 用于本机 WAV 的试听与下载
        resp.headers.set(
            "Content-Security-Policy",
            (
                "default-src 'self'; "
                "script-src 'self'; "
                "style-src 'self'; "
                "img-src 'self' blob: data:; "
                "media-src 'self' blob:; "
                "connect-src 'self'; "
                "font-src 'self' data:; "
                "base-uri 'self'; "
                "form-action 'self'; "
                "frame-ancestors 'none'"
            ),
        )
        resp.headers.set("X-Content-Type-Options", "nosniff")
        resp.headers.set("Referrer-Policy", "no-referrer")
        resp.headers.set("X-Frame-Options", "DENY")
        # 录音页依赖实时采集，不做缓存，保证刷新拿到最新页面
        if resp.headers.get("Content-Type", "").startswith("text/html"):
            resp.headers["Cache-Control"] = "no-store"
        return resp

    @app.get("/")
    def index():  # noqa: ANN202
        return render_template("index.html")

    @app.get("/healthz")
    def healthz():  # noqa: ANN202
        return jsonify({"status": "ok", "service": "oral-interview-recorder"})

    return app


# 供 `gunicorn app.server:app` 与 `flask --app app.server run` 使用
app = create_app()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    app.run(host="0.0.0.0", port=port, debug=False)
