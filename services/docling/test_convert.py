"""Real Docling Office conversion + rejection tests; PDF/OCR live smoke is optional."""
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
import unittest
import zipfile

from convert import DocumentRejected, MAX_PAGES, convert_document, inspect_input, inspect_office, spreadsheet_cells


def zip_bytes(entries):
    result = BytesIO()
    with zipfile.ZipFile(result, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, text in entries.items():
            archive.writestr(name, text)
    return result.getvalue()


class InputTests(unittest.TestCase):
    def test_rejects_urls_bad_signatures_and_extensions(self):
        for data, filename in [(b"https://localhost/secret", "file.pdf"), (b"file", "file.exe"), (b"", "file.docx")]:
            with self.assertRaises(DocumentRejected):
                inspect_input(data, filename, "auto")

    def test_rejects_entity_traversal_expansion_and_external_resources(self):
        base = {"[Content_Types].xml": "<Types/>", "word/document.xml": "<doc/>"}
        unsafe = [
            {"word/document.xml": '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><doc>&xxe;</doc>'},
            {"../escape": "no"},
            {"bomb.bin": "x" * 600_000},
            {"word/_rels/document.xml.rels": '<Relationships><Relationship Type="https://schemas/image" TargetMode="External" Target="http://internal/secret"/></Relationships>'},
        ]
        for addition in unsafe:
            with self.assertRaises(Exception):
                inspect_office(zip_bytes({**base, **addition}), ".docx")

    def test_pdf_page_limit_and_auto_ocr_are_explicit(self):
        from pypdf import PdfWriter
        writer = PdfWriter()
        writer.add_blank_page(width=100, height=100)
        data = BytesIO(); writer.write(data)
        self.assertTrue(inspect_input(data.getvalue(), "blank.pdf", "auto")["ocrEnabled"])
        self.assertFalse(inspect_input(data.getvalue(), "blank.pdf", "never")["ocrEnabled"])
        for _ in range(MAX_PAGES):
            writer.add_blank_page(width=100, height=100)
        data = BytesIO(); writer.write(data)
        with self.assertRaises(DocumentRejected):
            inspect_input(data.getvalue(), "large.pdf", "auto")

    def test_sparse_workbook_dimension_limit(self):
        from openpyxl import Workbook
        workbook = Workbook(); workbook.active["A1000000"] = "too sparse"
        output = BytesIO(); workbook.save(output)
        with self.assertRaises(DocumentRejected):
            inspect_input(output.getvalue(), "sparse.xlsx", "auto")


class RealDoclingOfficeTests(unittest.TestCase):
    def test_docx_body_and_table(self):
        from docx import Document
        document = Document(); document.add_heading("Mewa source", 1)
        document.add_paragraph("Persisted document content, not a mock parser.")
        table = document.add_table(rows=1, cols=2); table.cell(0, 0).text = "Apples"; table.cell(0, 1).text = "17"
        output = BytesIO(); document.save(output)
        result = convert_document(output.getvalue(), "real.docx")
        text = "\n".join(chunk["text"] for chunk in result["chunks"])
        self.assertIn("Persisted document content", text)
        self.assertIn("Apples", text)
        self.assertTrue(result["tables"])
        self.assertTrue(result["parserVersion"])
        self.assertFalse(result["ocrEnabled"])
        self.assertTrue(all("ref" in chunk["locator"] for chunk in result["chunks"]))

    def test_xlsx_saved_values_formula_and_absent_cache(self):
        from openpyxl import Workbook
        workbook = Workbook(); sheet = workbook.active; sheet.title = "Sales"
        sheet["A1"] = "Amount"; sheet["B1"] = 17; sheet["B2"] = "=B1*2"
        output = BytesIO(); workbook.save(output)
        result = convert_document(output.getvalue(), "real.xlsx")
        cells = {cell["address"]: cell for cell in result["sheets"][0]["cells"]}
        self.assertEqual(cells["B1"]["value"], 17)
        self.assertEqual(cells["B2"]["formula"], "=B1*2")
        self.assertIsNone(cells["B2"]["cachedValue"])
        self.assertIn("not recalculated", result["warnings"][-1])
        self.assertTrue(result["chunks"])

    def test_pptx_slide_provenance(self):
        from pptx import Presentation
        from pptx.util import Inches
        deck = Presentation()
        for text in ["First slide evidence", "Second slide evidence"]:
            slide = deck.slides.add_slide(deck.slide_layouts[6])
            slide.shapes.add_textbox(Inches(1), Inches(1), Inches(6), Inches(1)).text = text
        output = BytesIO(); deck.save(output)
        result = convert_document(output.getvalue(), "real.pptx")
        self.assertIn("Second slide evidence", "\n".join(chunk["text"] for chunk in result["chunks"]))
        pages = {prov["page"] for chunk in result["chunks"] for prov in chunk["locator"].get("provenance", [])}
        self.assertEqual(pages, {1, 2})

    @unittest.skipUnless(os.environ.get("MEWA_DOCLING_TEST_PDF"), "Set MEWA_DOCLING_TEST_PDF to a local PDF; requires prefetched models/Tesseract")
    def test_real_pdf_optional(self):
        path = Path(os.environ["MEWA_DOCLING_TEST_PDF"])
        result = convert_document(path.read_bytes(), path.name, os.environ.get("MEWA_DOCLING_TEST_OCR", "auto"))
        self.assertTrue(result["chunks"])
        self.assertTrue(result["pageCount"])


if __name__ == "__main__":
    unittest.main()
