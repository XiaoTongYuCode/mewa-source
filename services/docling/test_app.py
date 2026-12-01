"""ASGI checks and an actual Docling conversion through the subprocess worker."""
import asyncio
from io import BytesIO
from pathlib import Path
import tempfile
import os
import unittest

os.environ.setdefault("MEWA_DOCLING_API_KEY", "worker-test-key-not-for-production-00001")
from httpx import ASGITransport, AsyncClient
import app as worker


class WorkerApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.lifespan = worker.app.router.lifespan_context(worker.app)
        await self.lifespan.__aenter__()
        self.client = AsyncClient(transport=ASGITransport(app=worker.app), base_url="http://test-worker")
        self.headers = {"Authorization": "Bearer " + worker.API_KEY}

    async def asyncTearDown(self):
        await self.client.aclose()
        await self.lifespan.__aexit__(None, None, None)

    async def test_auth_limits_busy_and_no_url_input(self):
        self.assertEqual((await self.client.post("/convert?filename=test.pdf", content=b"pdf")).status_code, 401)
        self.assertEqual((await self.client.post("/convert?filename=test.exe", headers=self.headers, content=b"bad")).status_code, 400)
        self.assertEqual((await self.client.post("/convert?filename=test.pdf", headers={**self.headers, "Content-Length": "9999999"}, content=b"bad")).status_code, 413)
        self.assertEqual((await self.client.post("/convert?url=http://internal/secret", headers=self.headers)).status_code, 422)
        async with worker.slot:
            self.assertEqual((await self.client.post("/convert?filename=test.pdf", headers=self.headers, content=b"pdf")).status_code, 503)

    async def test_cancelled_client_releases_conversion_process(self):
        class Disconnected:
            async def is_disconnected(self):
                await asyncio.sleep(0.05)
                return True
        with tempfile.TemporaryDirectory() as directory:
            source, output = Path(directory) / "source", Path(directory) / "result"
            from docx import Document
            document = Document(); document.add_paragraph("Cancel this document conversion.")
            content = BytesIO(); document.save(content)
            source.write_bytes(content.getvalue())
            with self.assertRaises(worker.HTTPException) as caught:
                await worker.convert_until_disconnected(Disconnected(), source, output, "test.docx", "auto")
            self.assertEqual(caught.exception.status_code, 499)

    async def test_real_docx_via_http_and_child_process(self):
        from docx import Document
        document = Document(); document.add_paragraph("Mewa end-to-end private Docling worker verification.")
        content = BytesIO(); document.save(content)
        result = await self.client.post("/convert?filename=actual.docx&ocr=auto", headers=self.headers, content=content.getvalue())
        self.assertEqual(result.status_code, 200, result.text)
        body = result.json()
        self.assertIn("end-to-end private Docling", body["chunks"][0]["text"])
        self.assertEqual(body["format"], "docx")
        self.assertFalse(body["ocrEnabled"])
        self.assertEqual(result.headers["cache-control"], "no-store")


if __name__ == "__main__":
    unittest.main()
