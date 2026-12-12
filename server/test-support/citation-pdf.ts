import { execFileSync, spawnSync } from 'node:child_process';

export const needsParser = {
  skip: spawnSync('python3', ['-c', 'import fitz']).status === 0 ? false : 'Requires python3-fitz from the ZotPub image',
};

export function citationPDF(doi: string, heading: string) {
  return execFileSync('python3', ['-c', `import fitz,sys
doc=fitz.open()
page=doc.new_page()
page.insert_text((42,72),sys.argv[1],fontsize=20)
page.insert_text((42,112),'Ada Lee',fontsize=13)
page.insert_text((42,148),'DOI: '+sys.argv[2])
page.insert_text((42,190),'Abstract')
sys.stdout.buffer.write(doc.tobytes())`, heading, doi]);
}
