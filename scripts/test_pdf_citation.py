import unittest

from pdf_citation import extract, xmp_fields


class Page:
    def __init__(self, lines):
        self.lines = lines
        self.rect = type('Rect', (), {'height': 700})()

    def get_text(self, *_args, **_kwargs):
        return {'blocks': [{'lines': [
            {'bbox': (x, y, x+50, y+size), 'spans': [{'text': text, 'size': size}]}
            for x, y, size, text in self.lines]}]}


class Document(list):
    needs_pass = False
    is_pdf = True
    metadata = {'creationDate': 'D:20251201000000'}

    def get_xml_metadata(self):
        return ''


class CitationTests(unittest.TestCase):
    def test_printed_issue_imprint_after_repository_cover(self):
        doc = Document([Page([(8, 20, 12, 'Repository cover')]), Page([
            (20, 60, 22, 'Shared coasts and changing climates'), (20, 620, 8, '2014'),
            (20, 630, 8, 'N.º 137'), (200, 630, 10, '100'), (330, 630, 10, 'Ocean Studies'),
            (20, 640, 8, 'pp. 100–117')])])
        self.assertEqual(extract(doc, 'Shared coasts and changing climates')['fields'], {
            'title': 'Shared coasts and changing climates', 'date': '2014', 'issue': '137',
            'pages': '100–117', 'publicationTitle': 'Ocean Studies'})

    def test_institutional_report_cover_and_alternate_embedded_title(self):
        doc = Document([Page([
            (20, 30, 12, 'ABC (17) 56'), (20, 130, 22, 'Council guidelines on network access'),
            (20, 159, 22, '2016/2286'), (20, 187, 22, '(Retail networks)'),
            (20, 610, 14, '27 March 2017')])])
        doc.metadata = {'title':'Council guidelines on network access in Europe', 'author':'Council',
                        'subject':'Guidelines;ABC (17) 56;2017.03.27', 'creationDate':'D:20240701000000'}
        evidence = extract(doc)
        self.assertEqual(evidence['fields']['reportNumber'], 'ABC (17) 56')
        self.assertEqual(evidence['fields']['authors'], ['Council'])
        self.assertEqual(evidence['fields']['date'], '27 March 2017')
        self.assertEqual(evidence['titles'], [
            {'source':'PDF cover', 'value':'Council guidelines on network access 2016/2286 (Retail networks)'},
            {'source':'Embedded metadata', 'value':doc.metadata['title']}])

    def test_title_below_masthead_and_citation_in_the_body(self):
        title = 'Coastal response to changing tides'
        doc = Document([Page([(10, 20, 24, 'Institutional research series'),
                              (10, 140, 21, title), (10, 170, 12, 'Published: 2017')])])
        self.assertEqual(extract(doc, title)['fields']['title'], title)
        background = Document([Page([(10, 30, 21, 'Inland trade across national borders'),
                                     (10, 150, 12, title)])])
        self.assertEqual(extract(background, title)['fields']['title'], 'Inland trade across national borders')

    def test_xmp_namespaces_properties_and_attribute_forms(self):
        xml = """<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
            xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:p="http://prismstandard.org/namespaces/basic/2.0/">
            <rdf:Description p:publicationName="Ocean Studies" p:volume="7"><dc:creator><rdf:Seq>
            <rdf:li>Chen, Mei</rdf:li></rdf:Seq></dc:creator><p:doi>doi:10.1234/ocean</p:doi>
            <p:startingPage>10</p:startingPage><p:endingPage>23</p:endingPage></rdf:Description></rdf:RDF>"""
        self.assertEqual(xmp_fields(xml), {'publicationTitle':'Ocean Studies', 'volume':'7',
                         'authors':['Chen, Mei'], 'DOI':'10.1234/ocean', 'pages':'10-23'})

    def test_download_year_and_reference_list_are_not_publication_evidence(self):
        doc = Document([Page([(10, 10, 10, 'Downloaded January 2017'), (10, 50, 10, 'References'),
                              (10, 78, 10, 'https://doi.org/10.1234/cited')])])
        self.assertEqual(extract(doc)['fields'], {})


if __name__ == '__main__':
    unittest.main()
