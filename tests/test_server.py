"""Flask 页面与健康检查的最小自测（python -m unittest tests.test_server）。"""

import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app.server import create_app  # noqa: E402


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app = create_app()
        cls.client = cls.app.test_client()

    def test_index_renders_recording_page(self):
        resp = self.client.get("/")
        self.assertEqual(resp.status_code, 200)
        html = resp.get_data(as_text=True)
        for marker in [
            "口述访谈分段录音台",
            "开始录制",
            "停止并试听",
            "停止并弃用",
            "整场回听与导出",
            "下载整场 WAV",
            "segmentList",
            "capBadge",
            "playerBox",
            "mergeSegBadge",
            "mergeSegNumbers",
            "mergeStatusLine",
            "mergeStatusText",
            "btnMergeRetry",
        ]:
            self.assertIn(marker, html, f"页面缺少关键元素：{marker}")

    def test_healthz(self):
        resp = self.client.get("/healthz")
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.get_json(), {"status": "ok", "service": "oral-interview-recorder"})

    def test_static_assets(self):
        for path in [
            "/static/css/styles.css",
            "/static/js/app.js",
            "/static/js/wav.js",
            "/static/js/idb-store.js",
            "/static/js/recorder.js",
            "/static/js/merge-coordinator.js",
            "/static/js/merge-control.js",
        ]:
            resp = self.client.get(path)
            self.assertEqual(resp.status_code, 200, path)
            self.assertGreater(len(resp.data), 100, path)

    def test_security_headers_and_no_cache_html(self):
        resp = self.client.get("/")
        csp = resp.headers.get("Content-Security-Policy", "")
        self.assertIn("default-src 'self'", csp)
        self.assertIn("media-src 'self' blob:", csp)
        self.assertEqual(resp.headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(resp.headers.get("Cache-Control"), "no-store")

    def test_no_audio_upload_routes(self):
        # 设计上音频不出浏览器：服务器不应存在音频上传/接收接口
        rules = sorted(str(r) for r in self.app.url_map.iter_rules())
        self.assertNotIn("/api/upload", rules)
        self.assertNotIn("/api/segments", rules)
        self.assertTrue(any(r == "/healthz" for r in rules))
        self.assertTrue(any(r == "/" for r in rules))


if __name__ == "__main__":
    unittest.main(verbosity=2)
