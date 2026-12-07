FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

# 先装依赖，利用 Docker 层缓存
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

# 仅拷贝 Flask 应用与页面资源；录音音频从不经过容器
COPY app ./app

EXPOSE 8000

# 容器内直接运行与本项目自测一致的 WSGI 入口
CMD ["gunicorn", "-w", "2", "--threads", "4", "-b", "0.0.0.0:8000", "--timeout", "60", "app.server:app"]
