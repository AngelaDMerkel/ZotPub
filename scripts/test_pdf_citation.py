import unittest
from io import BytesIO

from snapshot_citation import extract_snapshot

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
    def test_multiline_title_with_parallel_names_and_affiliation_before_abstract(self):
        lines = [(75, 100, 14.35, 'A comparison of techniques for coastal'),
                 (245, 118, 14.35, 'mapping'),
                 (120, 151, 11.95, 'Ada J. Chen'), (248, 151, 11.95, 'Erin Lee'),
                 (350, 151, 11.95, 'Paulo Diaz'), (155, 179, 11.95, 'Coastal Research Laboratory'),
                 (170, 195, 11.95, 'Example University'), (180, 220, 11.95, '{achen, elee, pdiaz}@example.org'),
                 (280, 263, 14.35, 'Abstract'), (84, 287, 11, 'We compare several methods of esti-'),
                 (84, 301, 11, 'mating the change in the length of a coastline from a sequence of images.'),
                 (72, 462, 14, '1'), (94, 462, 14, 'Introduction'), (72, 493, 11, 'Further text.')]
        read = lambda: extract(Document([Page(lines)]))
        result = read()
        self.assertTrue(result['confirmedByline'])
        self.assertEqual(result['fields'], {
            'title': 'A comparison of techniques for coastal mapping',
            'authors': ['Chen, Ada J.', 'Lee, Erin', 'Diaz, Paulo'],
            'abstractNote': 'We compare several methods of estimating the change in the length of a coastline from a sequence of images.'})
        lines[7] = (120, 220, 11.95, 'support@example.org')
        self.assertFalse(read()['confirmedByline'])
        del lines[2:5]
        self.assertNotIn('authors', read()['fields'])
        self.assertNotIn('title', read()['fields'])

    def test_jstor_chapter_labels_identify_the_work_and_credit_book_authors(self):
        lines = ['Chapter Title: Sharing Libraries', 'Across Borders', 'Book Title: Library Networks',
                 'Book Subtitle: A History', 'Chapter Author(s): Alex Chen', 'Book Author(s): Maria J. Diaz',
                 'Published by: Scholarly Press. (2021)', 'Stable URL: https://www.jstor.org/stable/10.5555/j.ctvabc.5']
        def read(cover):
            return extract(Document([Page([(20, 20+i*18, 12, line) for i, line in enumerate(cover)])]))
        result = read(lines)
        self.assertEqual(result['itemType'], 'bookSection')
        self.assertEqual(result['fields']['title'], 'Sharing Libraries Across Borders')
        self.assertEqual(result['fields']['bookTitle'], 'Library Networks: A History')
        self.assertEqual(result['fields']['creators'], [
            {'creatorType':'author','firstName':'Alex','lastName':'Chen'},
            {'creatorType':'bookAuthor','firstName':'Maria J.','lastName':'Diaz'}])
        self.assertEqual(result['fields']['DOI'], '10.5555/j.ctvabc.5')
        self.assertEqual(result['fields']['publisher'], 'Scholarly Press')
        self.assertNotEqual(read(lines[:-1]).get('itemType'), 'bookSection')

    def test_jstor_cover_keeps_compatible_embedded_chapter_fields(self):
        def read(stable, doi, title='The History of Libraries'):
            lines = ['Chapter Title: The History of Libraries', 'Book Title: Library Networks',
                     'Published by: Scholarly Press. (2021)', 'Stable URL: https://www.jstor.org/stable/' + stable]
            doc = Document([Page([(20, 20+i*18, 12, line) for i, line in enumerate(lines)])])
            doc.get_xml_metadata = lambda: f"""<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
                xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:p="http://prismstandard.org/namespaces/basic/2.0/">
                <rdf:Description><dc:title>{title}</dc:title><p:doi>{doi}</p:doi>
                <p:startingPage>10</p:startingPage><p:endingPage>20</p:endingPage>
                <p:publicationDate>2020-12-01</p:publicationDate></rdf:Description></rdf:RDF>"""
            return extract(doc)

        doi = '10.5555/j.ctvabc.5'
        result = read('j.ctvabc.5', doi)
        self.assertTrue(result['structuredDOI'])
        self.assertEqual(result['fields']['DOI'], doi)
        self.assertEqual(result['fields']['pages'], '10-20')
        self.assertEqual(result['fields']['date'], '2021')
        self.assertEqual(read(doi, doi)['fields']['pages'], '10-20')
        stale = read(doi, '10.5555/j.ctvabc.6')
        self.assertEqual(stale['fields']['DOI'], doi)
        self.assertNotIn('pages', stale['fields'])
        unrelated = read('j.ctvabc.5', '10.5555/j.ctvabc.6', 'Different chapter')
        self.assertFalse(unrelated['structuredDOI'])
        self.assertNotIn('pages', unrelated['fields'])

    def test_jstor_separates_full_names_and_preserves_inverted_credits(self):
        def authors(credit):
            lines = ['Chapter Title: A History', 'Book Title: Libraries', 'Chapter Author(s): ' + credit,
                     'Book Editor(s): Diaz, Maria J.', 'Stable URL: https://www.jstor.org/stable/j.ctvabc.5']
            doc = Document([Page([(20, 20+i*18, 12, line) for i, line in enumerate(lines)])])
            creators = extract(doc)['fields']['creators']
            self.assertEqual(creators[-1], {'creatorType':'editor','firstName':'Maria J.','lastName':'Diaz'})
            return [(c['firstName'], c['lastName']) for c in creators if c['creatorType'] == 'author']

        pair = [('Ana', 'Ruiz'), ('David', 'Lee')]
        self.assertEqual(authors('Ana Ruiz, David Lee'), pair)
        self.assertEqual(authors('Ana Ruiz and David Lee'), pair)
        self.assertEqual(authors('Ruiz, Ana; Lee, David'), pair)
        self.assertEqual(authors('van Dijk, Ada Marie; de la Cruz, María Elena'),
                         [('Ada Marie', 'van Dijk'), ('María Elena', 'de la Cruz')])
        self.assertEqual(authors('Ana Ruiz, David Lee, and Erin van Dijk'), pair + [('Erin', 'van Dijk')])

    def test_snapshot_reads_bibliographic_head_only_and_rejects_ambiguous_identity(self):
        head = b'<meta name="dc.title" content="Shared collections"><meta name="dc.date" content="2002-08-01Z">'
        doi = b'<meta name="dc.identifier" content="10.5555/example">'
        body = b'<body><meta name="citation_doi" content="10.5555/irrelevant"></body>'
        result = extract_snapshot(BytesIO(b'<head>'+head+doi+b'</head>'+body))
        self.assertEqual(result['fields'], {'title':'Shared collections','date':'2002-08-01','DOI':'10.5555/example'})
        self.assertEqual(extract_snapshot(BytesIO(head+doi+doi.replace(b'example',b'other')+body))['fields'], {})
        link = b'<meta name="citation_pdf_url" content="/article.pdf">'
        self.assertEqual(extract_snapshot(BytesIO(head+link))['pdfURL'], '/article.pdf')
        self.assertNotIn('pdfURL', extract_snapshot(BytesIO(head+link+link.replace(b'article',b'other'))))
        self.assertNotIn('pdfURL', extract_snapshot(BytesIO(link)))

    def test_printed_issue_imprint_after_repository_cover(self):
        doc = Document([Page([(8, 20, 12, 'Repository cover')]), Page([
            (20, 60, 22, 'Shared coasts and changing climates'), (20, 620, 8, '2014'),
            (20, 630, 8, 'N.º 137'), (200, 630, 10, '100'), (330, 630, 10, 'Ocean Studies'),
            (20, 640, 8, 'pp. 100–117')])])
        self.assertEqual(extract(doc)['fields'], extract(doc, 'Shared coasts and changing climates')['fields'])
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

    def test_standalone_title_above_byline_beats_larger_masthead(self):
        doc=Document([Page([(20,30,36,'Safety Solutions Workplace Culture'),(20,130,10,'CONTACT HOURS'),
                            (20,220,30,'Rebuilding trust in just culture'),(20,278,10,'By Linda Paradiso, DNP, RN')])])
        self.assertEqual(extract(doc)['fields']['title'],'Rebuilding trust in just culture')
        self.assertEqual(extract(doc)['fields']['authors'], ['Paradiso, Linda'])

    def test_title_on_repository_slip_and_printed_working_paper_series(self):
        doc=Document([Page([(20,30,24,'University of Virginia School of Law'),(20,60,12,'Legal Theory Paper Series 2020-49'),
                            (20,95,14,'May 2020'),(20,302,22,'Coding the Law of Armed Conflict: First Steps'),
                            (20,352,10,'By'),(20,379,18,'Ashley Deeks')])])
        result=extract(doc)['fields']
        self.assertEqual(result['title'],'Coding the Law of Armed Conflict: First Steps')
        self.assertEqual((result['reportNumber'],result['date']),('2020-49','May 2020'))
        self.assertEqual(result['authors'], ['Deeks, Ashley'])

    def test_only_credit_the_selected_heading(self):
        labelled = [(20, 50, 18, 'Migration across a changing coast'), (44, 85, 12, 'By Jane Rivera and Anna Zhou'),
                    (30, 108, 11, 'Example University'), (40, 130, 12, 'Abstract')]
        self.assertEqual(extract(Document([Page(labelled)]))['fields']['authors'], ['Rivera, Jane', 'Zhou, Anna'])
        lines = [(10, 30, 24, 'Lessons from a coastal community'), (10, 70, 12, 'By Jane Rivera and Ada van Dijk')]
        self.assertEqual(extract(Document([Page(lines)]))['fields']['authors'], ['Rivera, Jane', 'van Dijk, Ada'])
        other = [(10, 30, 24, 'Lessons from a coastal community'), (10, 60, 11, 'Abstract'),
                 (10, 95, 12, 'By Jane Rivera')]
        self.assertNotIn('authors', extract(Document([Page(other)]))['fields'])
        ambiguous = [lines[0], (10, 70, 12, 'By Jane Rivera, Ada Smith')]
        self.assertNotIn('authors', extract(Document([Page(ambiguous)]))['fields'])

    def test_short_verified_title_page_survives_a_second_page_heading(self):
        doc = Document([Page([(10, 60, 16, 'Tidal zones')]),
                        Page([(10, 60, 18, 'Methods and results of fieldwork')])])
        doc.metadata = {'title':'Tidal zones'}
        self.assertEqual(extract(doc)['fields']['title'], 'Tidal zones')

    def test_identified_author_can_corroborate_a_small_title(self):
        doc=Document([Page([(20,55,12,'Change Management Interventions: Taking Stock'),(20,100,10,'Christina Hagl1')])])
        doc.metadata={'author':'Hagl, Christina'}
        self.assertEqual(extract(doc)['fields']['title'],'Change Management Interventions: Taking Stock')

    def test_jstor_cover_retains_imprint_and_checks_next_pages_subtitle(self):
        doc=Document([Page([(20,35,12,'Deconstructing Wonderland'),(20,64,12,'Author(s): Joseph Craig'),
                            (20,100,12,'Source: Law Journal, 2017, Vol. 32'),(20,160,12,'Stable URL: https://www.jstor.org/stable/123')]),
                      Page([(20,62,18,'DECONSTRUCTING WONDERLAND: MAKING SENSE'),(20,84,18,'OF SOFTWARE PATENTS')])])
        doc.metadata={'title':'Deconstructing Wonderland'}
        result=extract(doc)['fields']
        self.assertEqual(result['title'],'DECONSTRUCTING WONDERLAND: MAKING SENSE OF SOFTWARE PATENTS')
        self.assertEqual((result['authors'],result['volume']),(['Joseph Craig'],'32'))

    def test_pre_abstract_imprint_year_is_preserved_separately_from_registry_date(self):
        doc=Document([Page([(25,40,20,'Library methods for research practice'),(25,85,14,'Dana Chen'),
                            (25,120,14,'2012'),(25,160,12,'Abstract'),(25,190,11,'Research findings from 2017')])])
        self.assertEqual(extract(doc)['fields']['date'],'2012')
        doc[0].lines.insert(2,(25,100,14,'Received 2011'))
        doc[0].lines[3]=(25,120,14,'© 2012')
        self.assertNotIn('date',extract(doc)['fields'])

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
