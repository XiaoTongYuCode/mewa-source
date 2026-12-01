"""Bounded, local-file-only Docling conversion in a disposable child process."""
from __future__ import annotations

from datetime import date, datetime, time
from decimal import Decimal
from importlib.metadata import version
from io import BytesIO
import json
import os
from pathlib import Path, PurePosixPath
import sys
import zipfile

from defusedxml import ElementTree

MAX_BYTES = 3 * 1024 * 1024
MAX_PAGES = 40
MAX_OUTPUT = 8 * 1024 * 1024
MAX_TEXT = 2_000_000
MAX_CHUNKS = 1000
MAX_CELLS = 20_000
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".xlsx", ".pptx"}


class DocumentRejected(ValueError):
    pass


def inspect_office(data: bytes, extension: str) -> None:
    """Validate OOXML before any library expands ZIP members or parses XML."""
    with zipfile.ZipFile(BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) > 1500 or sum(item.file_size for item in entries) > 32 * 1024 * 1024:
            raise DocumentRejected("Office archive is too large after decompression")
        names = {item.filename for item in entries}
        expected = {".docx": "word/document.xml", ".xlsx": "xl/workbook.xml", ".pptx": "ppt/presentation.xml"}[extension]
        if expected not in names or "[Content_Types].xml" not in names:
            raise DocumentRejected("File is not the declared Office format")
        for item in entries:
            path = PurePosixPath(item.filename)
            if path.is_absolute() or ".." in path.parts or "\\" in item.filename or item.flag_bits & 1:
                raise DocumentRejected("Unsafe or encrypted Office archive")
            if item.file_size > 8 * 1024 * 1024 or (item.file_size > 512_000 and item.file_size / max(item.compress_size, 1) > 100):
                raise DocumentRejected("Office archive member exceeds expansion limit")
            if item.filename.endswith((".xml", ".rels")):
                xml = archive.read(item)
                # defusedxml rejects DTD/entities; also validate relationship targets.
                root = ElementTree.fromstring(xml, forbid_dtd=True, forbid_entities=True, forbid_external=True)
                if item.filename.endswith(".rels"):
                    for rel in root:
                        # Office external hyperlinks are metadata, not executable resources.
                        # Reject all other external relationships, including external workbooks.
                        if rel.attrib.get("TargetMode", "").lower() == "external" and not rel.attrib.get("Type", "").endswith("/hyperlink"):
                            raise DocumentRejected("External Office resources are not supported")
        if extension == ".pptx" and len([name for name in names if name.startswith("ppt/slides/slide") and name.endswith(".xml")]) > MAX_PAGES:
            raise DocumentRejected("Presentation exceeds slide limit")
        if extension == ".xlsx":
            # Guard against dimensions that would expand a sparse worksheet into billions of cells.
            from openpyxl.utils.cell import range_boundaries, coordinate_from_string, column_index_from_string
            populated = 0
            for name in names:
                if not name.startswith("xl/worksheets/sheet") or not name.endswith(".xml"):
                    continue
                root = ElementTree.fromstring(archive.read(name), forbid_dtd=True)
                count = 0
                last_row, last_column = 0, 0
                for element in root.iter():
                    if element.tag.endswith("}c"):
                        if element.attrib.get("r"):
                            col, row = coordinate_from_string(element.attrib["r"])
                            column = column_index_from_string(col)
                            last_row, last_column = max(last_row, row), max(last_column, column)
                            if row > 50_000 or column > 1024 or last_row * last_column > 100_000:
                                raise DocumentRejected("Worksheet cell position exceeds limit")
                        count += 1
                        populated += 1
                        if count > MAX_CELLS or populated > MAX_CELLS:
                            raise DocumentRejected("Worksheet exceeds cell limit")
                    if element.tag.endswith("}dimension") and element.attrib.get("ref"):
                        low_col, low_row, high_col, high_row = range_boundaries(element.attrib["ref"])
                        if high_row > 50_000 or high_col > 1024 or (high_row - low_row + 1) * (high_col - low_col + 1) > 100_000:
                            raise DocumentRejected("Worksheet dimensions exceed limit")


def inspect_input(data: bytes, filename: str, ocr: str) -> dict:
    if not data or len(data) > MAX_BYTES:
        raise DocumentRejected("File must be between 1 byte and 3 MiB")
    extension = Path(filename).suffix.lower()
    if extension not in ALLOWED_EXTENSIONS or ocr not in {"auto", "never", "always"}:
        raise DocumentRejected("Unsupported document format or OCR mode")
    page_count = None
    ocr_enabled = False
    if extension == ".pdf":
        if not data.startswith(b"%PDF-"):
            raise DocumentRejected("Invalid PDF signature")
        from pypdf import PdfReader
        pdf = PdfReader(BytesIO(data), strict=False)
        if pdf.is_encrypted:
            raise DocumentRejected("Encrypted PDFs are not supported")
        page_count = len(pdf.pages)
        if page_count < 1 or page_count > MAX_PAGES:
            raise DocumentRejected("PDF exceeds page limit")
        # A conservative, explicitly documented heuristic; not a guarantee of scan detection.
        ocr_enabled = ocr == "always" or (ocr == "auto" and any(len((page.extract_text() or "").strip()) < 20 for page in pdf.pages))
    else:
        inspect_office(data, extension)
    return {"extension": extension, "pageCount": page_count, "ocrEnabled": ocr_enabled, "ocrMode": ocr}


def json_value(value):
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    if value is None or isinstance(value, (bool, str, int, float)):
        return value
    return str(value)


def spreadsheet_cells(data: bytes) -> list[dict]:
    from openpyxl import load_workbook
    formulas = load_workbook(BytesIO(data), read_only=True, data_only=False, keep_links=False)
    values = load_workbook(BytesIO(data), read_only=True, data_only=True, keep_links=False)
    result = []
    count = 0
    try:
        if len(formulas.worksheets) > MAX_PAGES:
            raise DocumentRejected("Workbook exceeds sheet limit")
        for sheet in formulas.worksheets:
            cached = values[sheet.title]
            cells = []
            # Read both streams in parallel; repeated cached[coordinate] would rescan XML per cell.
            for formula_row, value_row in zip(sheet.iter_rows(), cached.iter_rows()):
                for cell, value_cell in zip(formula_row, value_row):
                    if cell.value is None:
                        continue
                    count += 1
                    if count > MAX_CELLS:
                        raise DocumentRejected("Workbook exceeds populated cell limit")
                    is_formula = cell.data_type == "f"
                    formula = cell.value if is_formula and isinstance(cell.value, str) else (getattr(cell.value, "text", None) if is_formula else None)
                    formula_metadata = {key: json_value(value) for key, value in vars(cell.value).items()} if is_formula and not isinstance(cell.value, str) else None
                    cells.append({"address": cell.coordinate, "row": cell.row, "column": cell.column,
                                  "type": cell.data_type, "value": None if is_formula else json_value(cell.value),
                                  "formula": formula, "formulaMetadata": formula_metadata,
                                  "cachedValue": json_value(value_cell.value) if is_formula else None})
            result.append({"name": sheet.title, "rows": sheet.max_row or 0, "columns": sheet.max_column or 0, "cells": cells})
    finally:
        formulas.close()
        values.close()
    return result


def document_result(document, metadata: dict, sheets: list[dict]) -> dict:
    """Keep Docling's real reading order and provenance; never invent DOCX page numbers."""
    structured = document.export_to_dict()
    chunks = []
    text_size = 0
    tables = []
    for item, _level in document.iterate_items():
        label = str(getattr(item, "label", "text"))
        if "." in label:
            label = label.rsplit(".", 1)[-1].lower()
        locator = {"ref": str(getattr(item, "self_ref", ""))}
        provenance = []
        for prov in getattr(item, "prov", []):
            loc = {"page": prov.page_no}
            if getattr(prov, "bbox", None):
                loc["bbox"] = prov.bbox.model_dump(mode="json")
            provenance.append(loc)
        if provenance:
            locator["provenance"] = provenance
        if label == "table":
            text = item.export_to_markdown(doc=document)
            table_data = item.data.model_dump(mode="json")
            tables.append({"locator": locator, "data": table_data})
        else:
            text = getattr(item, "text", "") or ""
        if not text.strip():
            continue
        text_size += len(text)
        if text_size > MAX_TEXT:
            raise DocumentRejected("Extracted text exceeds limit")
        for offset in range(0, len(text), 4000):
            chunks.append({"index": len(chunks), "text": text[offset:offset + 4000], "label": label,
                           "locator": {**locator, "offset": offset}})
            if len(chunks) > MAX_CHUNKS:
                raise DocumentRejected("Document exceeds chunk limit")
    # export_to_dict() establishes lossless structure, but images and duplicate text are not persisted.
    # Persist the structural body tree, actual tables and page geometry alongside bounded text chunks.
    return {"schemaVersion": 1, "parserVersion": version("docling"), "format": metadata["extension"][1:],
            "pageCount": metadata["pageCount"] if metadata["pageCount"] is not None else (len(structured.get("pages", {})) or None),
            "ocrEnabled": metadata["ocrEnabled"], "ocrMode": metadata["ocrMode"],
            "chunks": chunks, "tables": tables, "sheets": sheets,
            "structure": {"body": structured.get("body"), "groups": structured.get("groups", []),
                          "pages": {str(key): {"page_no": value.get("page_no"), "size": value.get("size")} for key, value in structured.get("pages", {}).items()}},
            "warnings": (["PDF auto OCR uses a text-density heuristic; use always for scans missed by detection."] if metadata["extension"] == ".pdf" and metadata["ocrMode"] == "auto" else [])
                        + (["Formula values are Excel's saved cache, may be absent or stale, and are not recalculated."] if sheets else [])}


def convert_document(data: bytes, filename: str, ocr: str = "auto") -> dict:
    metadata = inspect_input(data, filename, ocr)
    from docling.datamodel.base_models import DocumentStream, InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions, TesseractCliOcrOptions, AcceleratorOptions, AcceleratorDevice
    from docling.document_converter import DocumentConverter, PdfFormatOption
    pipeline = PdfPipelineOptions(do_ocr=metadata["ocrEnabled"], do_table_structure=True,
                                  enable_remote_services=False, allow_external_plugins=False,
                                  generate_page_images=False, generate_picture_images=False,
                                  artifacts_path=os.environ.get("DOCLING_ARTIFACTS_PATH") or None,
                                  accelerator_options=AcceleratorOptions(num_threads=2, device=AcceleratorDevice.CPU))
    pipeline.ocr_options = TesseractCliOcrOptions(lang=["eng", "chi_sim"])
    converter = DocumentConverter(allowed_formats=[InputFormat.PDF, InputFormat.DOCX, InputFormat.XLSX, InputFormat.PPTX],
                                  format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=pipeline)})
    converted = converter.convert(DocumentStream(name="document" + metadata["extension"], stream=BytesIO(data)),
                                  max_num_pages=MAX_PAGES, max_file_size=MAX_BYTES)
    status = getattr(converted.status, "value", str(converted.status))
    if status != "success":
        raise DocumentRejected("Docling did not completely convert the document")
    result = document_result(converted.document, metadata,
                             spreadsheet_cells(data) if metadata["extension"] == ".xlsx" else [])
    if len(json.dumps(result, ensure_ascii=False, allow_nan=False).encode()) > MAX_OUTPUT:
        raise DocumentRejected("Structured output exceeds limit")
    return result


if __name__ == "__main__":
    # Parent supplies fixed temporary paths, never a user-selected filesystem destination or URL.
    try:
        source, destination, filename, mode = sys.argv[1:]
        converted = convert_document(Path(source).read_bytes(), filename, mode)
        Path(destination).write_text(json.dumps(converted, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    except Exception as error:
        # Do not include uploaded document text, paths or arbitrary exception strings in HTTP responses.
        print(type(error).__name__, file=sys.stderr)
        sys.exit(1)
