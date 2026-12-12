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
    @staticmethod
    def doi_document(*pages):
        return Document([Page([(20, 40 + i*16, 10, text) for i, text in enumerate(lines)]) for lines in pages])

    def test_doi_discovery_ranks_article_imprint_above_stale_and_ambiguous_metadata(self):
        doc = self.doi_document(['DOI: https://doi.org/10.5555/Actual.2024', 'Abstract'])
        doc.metadata = {'subject': 'Publisher | DOI: 10.5555/Other', 'keywords': 'doi:10.5555/actual.2024'}
        doc.get_xml_metadata = lambda: """<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
            xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:p="http://prismstandard.org/namespaces/basic/2.0/">
            <rdf:Description p:doi="10.5555/Stale"><dc:identifier><rdf:Bag>
            <rdf:li>ISSN 0000-0000</rdf:li><rdf:li>doi:10.5555/Actual.2024</rdf:li>
            </rdf:Bag></dc:identifier><dc:relation>10.5555/irrelevant</dc:relation></rdf:Description></rdf:RDF>"""
        result = extract(doc)
        self.assertEqual(result['doiCandidates'], ['10.5555/actual.2024', '10.5555/stale', '10.5555/other'])
        self.assertNotIn('DOI', result['fields'])
        self.assertFalse(result['structuredDOI'])
        self.assertNotIn('labelledDOI', result)

    def test_sole_explicit_title_page_imprint_marks_a_doi_for_manual_review(self):
        for lines in [['DOI: 10.5555/COAST.'], ['Digital Object Identifier 10.5555/Coast'],
                      ['Article DOI: https://doi.org/10.5555/Coast'], ['DOI: 10.5555/', 'Coast'],
                      ['https://dx.doi.org/10.5555/COAST?source=pdf']]:
            with self.subTest(lines=lines):
                result = extract(self.doi_document([*lines, 'Abstract']))
                self.assertEqual(result['labelledDOI'], '10.5555/coast')
                self.assertEqual(result['doiCandidates'], ['10.5555/coast'])
                self.assertFalse(result['structuredDOI'])
                self.assertNotIn('title', result['fields'])

    def test_lookup_hints_and_embedded_dois_are_not_title_page_labels(self):
        for lines in [['10.5555/coast'], ['DOI: 10.5555/coast was cited here.'],
                      ['See related work:', 'https://doi.org/10.5555/coast'],
                      ['Abstract', 'Digital Object Identifier 10.5555/coast'],
                      ['Citation: previous edition DOI: 10.5555/coast']]:
            with self.subTest(lines=lines):
                result = extract(self.doi_document(lines))
                self.assertEqual(result['doiCandidates'], ['10.5555/coast'])
                self.assertNotIn('labelledDOI', result)
        doc = self.doi_document(['Repository cover'])
        doc.metadata = {'title':'DOI: 10.5555/coast', 'keywords':'https://doi.org/10.5555/coast'}
        self.assertNotIn('labelledDOI', extract(doc))
        doc[0].get_links = lambda: [{'uri': 'https://doi.org/10.5555/coast'}]
        self.assertNotIn('labelledDOI', extract(doc))
        doc.append(Page([(20, 50, 10, 'DOI: 10.5555/coast')]))
        self.assertNotIn('labelledDOI', extract(doc))
        doc = self.doi_document(['DOI: 10.5555/coast'], ['DOI: 10.5555/other'])
        self.assertNotIn('labelledDOI', extract(doc))

    def test_identifier_resource_and_custom_pdf_info_are_lookup_only(self):
        doc = self.doi_document(['Repository cover'])
        doc.get_xml_metadata = lambda: """<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
            xmlns:dc="http://purl.org/dc/terms/">
            <rdf:Description><dc:identifier rdf:resource="https://doi.org/10.1234%2FCoast%2E2"/>
            </rdf:Description></rdf:RDF>"""
        doc.xref_get_key = lambda index, key: {(-1, 'Info'): ('xref', '3 0 R'),
            (3, 'DOI'): ('string', 'doi:10.1234/Coast.2')}.get((index, key), ('null', 'null'))
        doc.metadata = {'keywords':'10.1111/Keywords', 'author':'10.1111/Username', 'subject':'Related work: 10.1111/other'}
        result = extract(doc)
        self.assertEqual(result['doiCandidates'], ['10.1234/coast.2', '10.1111/keywords'])
        self.assertFalse(result['structuredDOI'])
        self.assertNotIn('DOI', result['fields'])

    def test_compatible_xmp_remains_structured_but_a_conflicting_imprint_does_not(self):
        doc = self.doi_document(['DOI: 10.5555/','Coastal.3'])
        for name in ('Coastal.3', 'Stale'):
            doc.get_xml_metadata = lambda: f"""<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
                xmlns:p="http://prismstandard.org/namespaces/basic/2.0/">
                <rdf:Description p:doi="10.5555/{name}"/></rdf:RDF>"""
            result = extract(doc)
            self.assertEqual(result['doiCandidates'][0], '10.5555/coastal.3')
            self.assertEqual(result['structuredDOI'], name == 'Coastal.3')
            self.assertEqual(result['fields'].get('DOI'), '10.5555/Coastal.3' if name == 'Coastal.3' else None)

    def test_split_resolver_links_and_wrapped_suffixes_do_not_assert_fragments(self):
        for lines, doi in [
            (['doi:10.5555/Library-', 'Methods.22'], '10.5555/library-methods.22'),
            (['Digital Object Identifier: 10.1234 /', 'Study.2(3).'], '10.1234/study.2(3)'),
            (['DOI: 10.1000', '/AB-02'], '10.1000/ab-02'),
            (['DOI: 10.123', '45/AB-02'], '10.12345/ab-02'),
            (['https://doi.org/10.1080/01234567.2024.20', '123456'], '10.1080/01234567.2024.20123456'),
            (['https://dx.doi.org/', '10.1234/SHARED\u00adLIBRARY'], '10.1234/sharedlibrary'),
            (['https://doi.org/10.5555%2FStudy%2E2026?track=1'], '10.5555/study.2026'),
            (['To cite this article: Smith et al. (2020), DOI: 10.1234/Study.'], '10.1234/study'),
            (['(DOI: 10.9999/Section(2)).'], '10.9999/section(2)'),
        ]:
            with self.subTest(lines=lines):
                result = extract(self.doi_document(lines))
                self.assertEqual(result['doiCandidates'], [doi])
                self.assertFalse(result['structuredDOI'])
                if 'DOI' in result['fields']:
                    self.assertEqual(result['fields']['DOI'], doi)

    def test_doi_discovery_is_bounded_and_stops_at_reference_headings(self):
        doc = self.doi_document(['Repository cover'], ['Copyright notices'], ['Conditions of use'],
                                ['DOI: 10.1234/Article'], ['4. References:', 'DOI: 10.1234/Cited'],
                                ['DOI: 10.1234/Outside'])
        self.assertEqual(extract(doc)['doiCandidates'], ['10.1234/article'])
        doc[4].lines.clear()
        self.assertEqual(extract(doc)['doiCandidates'], ['10.1234/article'])
        doc[0].lines = [(50, 45, 12, 'DOI: ' + ';'.join('10.1000/Study'+str(n) for n in range(40)))]
        result = extract(doc)
        self.assertEqual(result['doiCandidates'], ['10.1000/study'+str(n) for n in range(8)])
        self.assertNotIn('DOI', result['fields'])

    def test_doi_links_above_bibliography_are_lookup_only(self):
        doc = self.doi_document(['Article DOI', 'Abstract', 'Bibliography'])
        doc[0].get_links = lambda: [
            {'from': (20, 40, 80, 50), 'uri': 'https://doi.org/10.1234/Article?source=pdf'},
            {'from': (20, 120, 80, 130), 'uri': 'https://doi.org/10.1234/cited'},
            {'from': (20, 40, 80, 50), 'uri': 'https://example.org/10.1234/other'}]
        result = extract(doc)
        self.assertEqual(result['doiCandidates'], ['10.1234/article'])
        self.assertFalse(result['structuredDOI'])
        self.assertNotIn('DOI', result['fields'])

    def test_prose_and_citation_lists_are_not_lookup_candidates(self):
        doc = self.doi_document(['Our findings build on another paper at doi:10.1234/prior',
                                 'Supplementary data DOI: 10.1234/appendix',
                                 'Abstract', 'The earlier analysis appears at https://doi.org/10.1234/other',
                                 'Works cited', 'https://doi.org/10.1234/reference'], ['DOI: 10.1234/third'])
        doc[0].get_links = lambda: [{'uri': 'https://doi.org/10.1234/prior', 'from': (20, 40, 60, 50)}]
        result = extract(doc)
        self.assertEqual(result['doiCandidates'], [])
        self.assertNotIn('DOI', result['fields'])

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
