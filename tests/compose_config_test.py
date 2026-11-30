# 渲染正式 Compose 模板，验证上传配置能够到达对应服务；无需启动容器。
import json
import os
from pathlib import Path
import subprocess
import unittest


class ComposeConfigTest(unittest.TestCase):
    """验证部署模板在缺省和显式配置下的服务环境。"""

    def test_upload_limit(self) -> None:
        """检查 API 单文件字节上限与 Web 请求体上限分别生效。"""
        root = Path(__file__).resolve().parents[1]
        cases = [
            ({}, ("104857600", "110m")),
            ({"MAX_UPLOAD_BYTES": "4", "WEB_CLIENT_MAX_BODY_SIZE": "1m"}, ("4", "1m")),
        ]
        for override, expected in cases:
            with self.subTest(override=override):
                env = {k: os.environ[k] for k in ("PATH", "HOME", "USERPROFILE") if k in os.environ}
                result = subprocess.check_output(
                    ["docker", "compose", "--env-file", os.devnull, "-f", "compose.yaml", "config", "--format", "json"],
                    cwd=root, env={**env, **override}, timeout=20,
                )
                services = json.loads(result)["services"]
                self.assertEqual(services["api"]["environment"]["MAX_UPLOAD_BYTES"], expected[0])
                self.assertEqual(services["web"]["environment"]["WEB_CLIENT_MAX_BODY_SIZE"], expected[1])


if __name__ == "__main__":
    unittest.main()
