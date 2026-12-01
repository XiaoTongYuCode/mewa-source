"""Private Docling HTTP worker. No URL conversion and no user-controlled paths."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import hmac
from importlib.metadata import version
import json
import os
from pathlib import Path
import signal
import sys
import tempfile

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from convert import ALLOWED_EXTENSIONS, MAX_BYTES, MAX_OUTPUT

API_KEY = os.environ.get("MEWA_DOCLING_API_KEY", "")
TIMEOUT = min(max(int(os.environ.get("DOCLING_TIMEOUT_SECONDS", "180")), 10), 300)
slot = asyncio.Semaphore(1)


@asynccontextmanager
async def lifespan(_app):
    if len(API_KEY) < 24:
        raise RuntimeError("MEWA_DOCLING_API_KEY must contain at least 24 characters")
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
async def health():
    return {"ok": True, "parser": "docling", "version": version("docling"), "concurrency": 1}


async def run_converter(source: Path, output: Path, filename: str, ocr: str):
    process = await asyncio.create_subprocess_exec(sys.executable, str(Path(__file__).with_name("convert.py")),
        str(source), str(output), filename, ocr, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        start_new_session=True)
    try:
        await asyncio.wait_for(process.wait(), timeout=TIMEOUT)
    except (TimeoutError, asyncio.CancelledError):
        if process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass  # The child may have exited between the timeout and kill.
        await process.wait()
        raise
    if process.returncode != 0:
        raise HTTPException(422, "Document conversion failed or exceeded supported limits")
    if not output.exists() or output.stat().st_size > MAX_OUTPUT:
        raise HTTPException(422, "Document output exceeds limit")
    return json.loads(output.read_text(encoding="utf-8"))


async def convert_until_disconnected(request: Request, source: Path, output: Path, filename: str, ocr: str):
    async def watch_disconnect():
        while not await request.is_disconnected():
            await asyncio.sleep(0.25)
    conversion = asyncio.create_task(run_converter(source, output, filename, ocr))
    disconnect = asyncio.create_task(watch_disconnect())
    try:
        done, _pending = await asyncio.wait({conversion, disconnect}, return_when=asyncio.FIRST_COMPLETED)
        if conversion in done:
            return await conversion
        raise HTTPException(499, "Document request was cancelled")
    finally:
        for task in (conversion, disconnect):
            if not task.done():
                task.cancel()
        await asyncio.gather(conversion, disconnect, return_exceptions=True)


@app.post("/convert")
async def convert(request: Request, filename: str, ocr: str = "auto"):
    if not API_KEY or not hmac.compare_digest(request.headers.get("authorization", "").encode(), ("Bearer " + API_KEY).encode()):
        raise HTTPException(401, "Invalid worker credentials")
    if len(filename) > 250 or Path(filename).suffix.lower() not in ALLOWED_EXTENSIONS or ocr not in {"auto", "never", "always"}:
        raise HTTPException(400, "Unsupported filename or OCR mode")
    try:
        size = int(request.headers.get("content-length", "0"))
    except ValueError:
        raise HTTPException(400, "Invalid content length")
    if size > MAX_BYTES:
        raise HTTPException(413, "Document exceeds 3 MiB")
    # Reject immediately while the single shared conversion slot is occupied. pg-boss retries.
    if slot.locked():
        raise HTTPException(503, "Document worker is busy", headers={"Retry-After": "10"})
    async with slot:
        data = bytearray()
        try:
            async with asyncio.timeout(30):
                async for chunk in request.stream():
                    data.extend(chunk)
                    if len(data) > MAX_BYTES:
                        raise HTTPException(413, "Document exceeds 3 MiB")
        except TimeoutError:
            raise HTTPException(408, "Document upload timed out")
        if not data:
            raise HTTPException(400, "Empty document")
        with tempfile.TemporaryDirectory(prefix="mewa-document-") as directory:
            source, output = Path(directory) / "input.bin", Path(directory) / "output.json"
            source.write_bytes(data)
            try:
                result = await convert_until_disconnected(request, source, output, "document" + Path(filename).suffix.lower(), ocr)
            except TimeoutError:
                raise HTTPException(504, "Document conversion timed out")
            return JSONResponse(result, headers={"Cache-Control": "no-store"})
