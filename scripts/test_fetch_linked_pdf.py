import io
import unittest
from unittest.mock import patch

from fetch_linked_pdf import PDFLocation, download, public_address, response_filename


class PublicPDFTests(unittest.TestCase):
    def test_publisher_filename(self):
        self.assertEqual(response_filename("attachment; filename=fallback.pdf; filename*=UTF-8''M%C3%A9moire.pdf"), 'Mémoire.pdf')
        self.assertEqual(response_filename('attachment; filename="Field report.pdf"'), 'Field report.pdf')
        self.assertIsNone(response_filename(None))

    def test_repository_landing_page_uses_an_unambiguous_pdf_location(self):
        page = PDFLocation()
        page.feed('<base href="/files/"><link rel="alternate" type="application/pdf" href="draft.pdf">'
                  '<meta name="citation_pdf_url" content="published.pdf">')
        self.assertEqual(page.target('https://archive.example/items/123'), 'https://archive.example/files/published.pdf')
        ambiguous = PDFLocation()
        ambiguous.feed('<link rel="alternate" type="application/pdf" href="one.pdf">'
                       '<link rel="alternate" type="application/pdf" href="two.pdf">')
        with self.assertRaises(ValueError):
            ambiguous.target('https://archive.example/')

    def test_public_networks(self):
        for address in ('127.0.0.1', '10.1.2.3', '100.64.0.1', '169.254.169.254', '224.0.0.1',
                        '::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', 'fe80::1', '2002:7f00:1::'):
            self.assertFalse(public_address(address), address)
        self.assertTrue(public_address('1.1.1.1'))
        self.assertTrue(public_address('2606:4700:4700::1111'))

    def test_embedded_article_ignores_body_metadata_and_ambiguous_viewers(self):
        page = PDFLocation()
        page.feed('<body><meta name="citation_pdf_url" content="other.pdf"><iframe src="/article.pdf"></iframe>')
        self.assertEqual(page.target('https://publisher.example/article'), 'https://publisher.example/article.pdf')
        page.feed('<object type="application/pdf" data="/supplement"></object>')
        with self.assertRaises(ValueError):
            page.target('https://publisher.example/article')

    def test_download_labels_require_one_article_and_skip_supplement_labels(self):
        page = PDFLocation()
        page.feed('<a href="notes.pdf">Supplementary PDF</a><a href="paper"><span>Download</span> PDF</a>')
        self.assertEqual(page.target('https://publisher.example/article'), 'https://publisher.example/paper')
        page.feed('<a href="appendix" aria-label="View PDF"></a>')
        with self.assertRaises(ValueError):
            page.target('https://publisher.example/article')

    @patch('fetch_linked_pdf.http.client.HTTPSConnection')
    @patch('fetch_linked_pdf.socket.getaddrinfo')
    def test_redirect_requires_new_public_address(self, resolve, connect):
        resolve.side_effect = [[(None, None, None, None, ('1.1.1.1', 443))],
                               [(None, None, None, None, ('127.0.0.1', 443))]]
        reply = connect.return_value.getresponse.return_value
        reply.status = 302
        reply.getheader.return_value = 'https://internal.example/file.pdf'
        with self.assertRaisesRegex(ValueError, 'not public'):
            download('https://publisher.example/article.pdf')
        self.assertEqual(connect.call_count, 1)

    @patch('fetch_linked_pdf.sys.stdout')
    @patch('fetch_linked_pdf.http.client.HTTPSConnection')
    @patch('fetch_linked_pdf.socket.getaddrinfo')
    def test_download_requires_complete_response(self, resolve, connect, stdout):
        resolve.return_value = [(None, None, None, None, ('1.1.1.1', 443))]
        response = connect.return_value.getresponse.return_value
        response.status = 200
        response.getheader.return_value = '1000'
        response.read.side_effect = [b'%PDF-1.7', b'']
        stdout.buffer = io.BytesIO()
        with self.assertRaisesRegex(ValueError, 'Incomplete'):
            download('https://publisher.example/article.pdf')
