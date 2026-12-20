import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRegistry } from '@jackwener/opencli/registry';

import './bibtex.js';
import './paper.js';
import './search.js';
import './since.js';

import {
    fetchArxivBibtex,
    normalizeArxivCategory,
    normalizeArxivId,
    normalizeArxivLimit,
    parseBibtexEntry,
    parseEntries,
    parseTotalResults,
    resolveSubmittedRange,
} from './utils.js';

const SAMPLE_ENTRY_XML = `<?xml version='1.0' encoding='UTF-8'?>
<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/"
      xmlns:arxiv="http://arxiv.org/schemas/atom"
      xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <title>Attention Is All You Need &amp; Friends</title>
    <updated>2023-08-02T00:41:18Z</updated>
    <link href="https://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
    <link href="https://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf" title="pdf"/>
    <summary>The dominant sequence transduction models are based on complex recurrent or convolutional neural networks. We propose a new simple network architecture, the Transformer, based solely on attention.</summary>
    <category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.LG" scheme="http://arxiv.org/schemas/atom"/>
    <published>2017-06-12T17:57:34Z</published>
    <arxiv:comment>15 pages, 5 figures</arxiv:comment>
    <arxiv:primary_category term="cs.CL"/>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <author><name>Niki Parmar</name></author>
    <author><name>Jakob Uszkoreit</name></author>
    <author><name>Llion Jones</name></author>
    <author><name>Aidan N. Gomez</name></author>
    <author><name>Lukasz Kaiser</name></author>
    <author><name>Illia Polosukhin</name></author>
  </entry>
</feed>`;

describe('arxiv adapter', () => {

  afterEach(() => vi.unstubAllGlobals());

  it.each(['v1', 'v7'])('paper keeps the abstract link on explicit revision %s', async (version) => {
    const entryId = `1706.03762${version}`;
    const response = SAMPLE_ENTRY_XML.replaceAll('1706.03762v7', entryId);
    const fetch = vi.fn(async () => new Response(response));
    vi.stubGlobal('fetch', fetch);

    const [entry] = await getRegistry().get('arxiv/paper').func({ id: entryId });

    expect(fetch).toHaveBeenCalledWith(`https://export.arxiv.org/api/query?id_list=${entryId}`, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(entry).toMatchObject({
      id: '1706.03762',
      url: `https://arxiv.org/abs/${entryId}`,
      pdf: `https://arxiv.org/pdf/${entryId}`,
    });
  });

  it.each(['1706.03762v1', '2001.00001'])('rejects a different item or revision for %s', async id => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(SAMPLE_ENTRY_XML)));
    await expect(getRegistry().get('arxiv/paper').func({ id })).rejects.toMatchObject({ code: 'COMMAND_EXEC' });
  });

  it('does not use a related link for an unrelated paper', () => {
    const xml = SAMPLE_ENTRY_XML.replace('https://arxiv.org/pdf/1706.03762v7', 'https://example.org/unrelated');
    expect(parseEntries(xml)[0].pdf).toBe('https://arxiv.org/pdf/1706.03762v7');
  });

  it.each(['<html>Service unavailable</html>', '<feed><entry><id>error</id></entry></feed>', '<feed><entry></feed>'])('rejects malformed Atom: %s', xml => {
    expect(() => parseEntries(xml)).toThrow(/arXiv/);
  });

  it('paper uses the explicit revision for a legacy ID even without a PDF link', async () => {
    const response = SAMPLE_ENTRY_XML
      .replaceAll('1706.03762v7', 'hep-th/9901001v2')
      .replace(/    <link [^\n]+\n/g, '');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(response)));

    const [entry] = await getRegistry().get('arxiv/paper').func({ id: 'hep-th/9901001v2' });

    expect(entry).toMatchObject({
      id: 'hep-th/9901001',
      url: 'https://arxiv.org/abs/hep-th/9901001v2',
      pdf: 'https://arxiv.org/pdf/hep-th/9901001v2',
    });
  });

  it('keeps a pinned PDF when the feed supplies an unversioned related link', async () => {
    const response = SAMPLE_ENTRY_XML.replace('pdf/1706.03762v7', 'pdf/1706.03762');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(response)));

    const [paper] = await getRegistry().get('arxiv/paper').func({ id: '1706.03762v7' });
    expect(paper.pdf).toBe('https://arxiv.org/pdf/1706.03762v7');
  });

  it('unversioned paper lookups and search retain unversioned abstract URLs', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(SAMPLE_ENTRY_XML)));
    const [paper] = await getRegistry().get('arxiv/paper').func({ id: '1706.03762' });
    const [search] = await getRegistry().get('arxiv/search').func({ query: 'attention' });

    for (const entry of [paper, search]) {
      expect(entry).toMatchObject({ id: '1706.03762', url: 'https://arxiv.org/abs/1706.03762' });
    }
  });

  it('parseEntries returns full abstract, all authors, pdf, primary category and comment', () => {
    const [entry] = parseEntries(SAMPLE_ENTRY_XML);

    expect(entry.id).toBe('1706.03762');
    expect(entry.title).toBe('Attention Is All You Need & Friends');
    // All 8 authors must be present — earlier impl truncated to 3.
    expect(entry.authors.split(', ')).toHaveLength(8);
    expect(entry.authors).toContain('Ashish Vaswani');
    expect(entry.authors).toContain('Illia Polosukhin');
    // Full abstract — earlier impl truncated at 200 chars.
    expect(entry.abstract.length).toBeGreaterThan(140);
    expect(entry.abstract.endsWith('...')).toBe(false);
    expect(entry.abstract).toContain('attention');
    expect(entry.published).toBe('2017-06-12');
    expect(entry.updated).toBe('2023-08-02');
    expect(entry.primary_category).toBe('cs.CL');
    expect(entry.categories).toBe('cs.CL, cs.LG');
    expect(entry.comment).toBe('15 pages, 5 figures');
    expect(entry.pdf).toBe('https://arxiv.org/pdf/1706.03762v7');
    expect(entry.url).toBe('https://arxiv.org/abs/1706.03762');
  });

  it('parseEntries returns an empty list for feeds with no entries', () => {
    expect(parseEntries('<feed></feed>')).toEqual([]);
  });

  it('category validation accepts real arXiv archive and subcategory forms', () => {
    expect(normalizeArxivCategory('cs.CL')).toBe('cs.CL');
    expect(normalizeArxivCategory('math')).toBe('math');
    expect(normalizeArxivCategory('physics.comp-ph')).toBe('physics.comp-ph');
    expect(normalizeArxivCategory('physics.data-an')).toBe('physics.data-an');
    expect(normalizeArxivCategory('cond-mat.soft')).toBe('cond-mat.soft');
    expect(normalizeArxivCategory('q-bio.NC')).toBe('q-bio.NC');
    expect(() => normalizeArxivCategory('not a category')).toThrow('Invalid arXiv category');
    expect(() => normalizeArxivCategory('cs/CL')).toThrow('Invalid arXiv category');
    expect(() => normalizeArxivCategory('')).toThrow('Invalid arXiv category');
  });

  it('limit validation rejects non-positive, non-integer and over-cap values', () => {
    expect(normalizeArxivLimit(10, 5, 25)).toBe(10);
    expect(normalizeArxivLimit(undefined, 5, 25)).toBe(5);
    expect(() => normalizeArxivLimit(0, 5, 25)).toThrow('positive integer');
    expect(() => normalizeArxivLimit(1.5, 5, 25)).toThrow('positive integer');
    expect(() => normalizeArxivLimit(26, 5, 25)).toThrow('<= 25');
  });
});

const BIBTEX_SAMPLE = [
  '@misc{vaswani2023attentionneed,',
  '      title={Attention Is All You Need}, ',
  '      author={Ashish Vaswani and Noam Shazeer},',
  '      year={2023},',
  '      eprint={1706.03762},',
  '      archivePrefix={arXiv},',
  '      primaryClass={cs.CL},',
  '      url={https://arxiv.org/abs/1706.03762}, ',
  '}',
].join('\n');

describe('arxiv since / bibtex', () => {
  it('resolveSubmittedRange defaults to the last 7 calendar days including today', () => {
    const range = resolveSubmittedRange({ now: Date.parse('2026-09-28T13:00:00Z') });
    expect(range.from).toBe('202609220000');
    expect(range.to).toBe('202609282359');
    expect(range.fromDate).toBe('2026-09-22');
    expect(range.toDate).toBe('2026-09-28');
    expect(range.range).toBe('submittedDate:[202609220000 TO 202609282359]');
  });

  it('resolveSubmittedRange counts --days 1 as today only', () => {
    const range = resolveSubmittedRange({ days: 1, now: Date.parse('2026-09-28T00:30:00Z') });
    expect(range.from).toBe('202609280000');
    expect(range.to).toBe('202609282359');
  });

  it('resolveSubmittedRange honours an explicit --from/--to window', () => {
    const range = resolveSubmittedRange({
      from: '2026-09-20',
      to: '2026-09-27',
      now: Date.parse('2026-09-28T00:00:00Z'),
    });
    expect(range.from).toBe('202609200000');
    expect(range.to).toBe('202609272359');
  });

  it('resolveSubmittedRange treats a lone --to as that single day', () => {
    const range = resolveSubmittedRange({ to: '2026-09-25', now: Date.parse('2026-09-28T00:00:00Z') });
    expect(range.from).toBe('202609250000');
    expect(range.to).toBe('202609252359');
  });

  it('resolveSubmittedRange rejects conflicting or impossible windows', () => {
    expect(() => resolveSubmittedRange({ days: 3, from: '2026-09-01' })).toThrow('not both');
    expect(() => resolveSubmittedRange({ from: '2026-09-27', to: '2026-09-20' })).toThrow('must not be after');
    expect(() => resolveSubmittedRange({ from: '2026/09/20' })).toThrow('YYYY-MM-DD');
    expect(() => resolveSubmittedRange({ from: '2026-02-31' })).toThrow('not a real calendar date');
    expect(() => resolveSubmittedRange({ days: 0 })).toThrow('positive integer');
  });

  afterEach(() => vi.unstubAllGlobals());

  it('normalizeArxivId accepts new, versioned, uppercase V, and legacy IDs while rejecting v0 and junk', () => {
    expect(normalizeArxivId('1706.03762')).toBe('1706.03762');
    expect(normalizeArxivId('1706.03762v7')).toBe('1706.03762v7');
    expect(normalizeArxivId('1706.03762V1')).toBe('1706.03762v1');
    expect(normalizeArxivId('cs/0701001')).toBe('cs/0701001');
    expect(normalizeArxivId('cs/0701001V2')).toBe('cs/0701001v2');
    expect(normalizeArxivId('hep-th/9901001')).toBe('hep-th/9901001');
    expect(() => normalizeArxivId('1706.03762v0')).toThrow('Invalid arXiv ID');
    expect(() => normalizeArxivId('1706.03762V0')).toThrow('Invalid arXiv ID');
    expect(() => normalizeArxivId('cs/0701001v0')).toThrow('Invalid arXiv ID');
    expect(() => normalizeArxivId('not-an-id')).toThrow('Invalid arXiv ID');
    expect(() => normalizeArxivId('')).toThrow('Invalid arXiv ID');
  });

  it('parseTotalResults reads the opensearch match count', () => {
    expect(parseTotalResults('<feed><opensearch:totalResults>1980</opensearch:totalResults></feed>')).toBe(1980);
    expect(parseTotalResults('<feed></feed>')).toBe(0);
  });

  it('parseBibtexEntry returns the cite key and normalised fields', () => {
    const parsed = parseBibtexEntry(BIBTEX_SAMPLE);
    expect(parsed.entryType).toBe('misc');
    expect(parsed.citeKey).toBe('vaswani2023attentionneed');
    expect(parsed.fields.eprint).toBe('1706.03762');
    expect(parsed.fields.primaryclass).toBe('cs.CL');
    expect(parsed.fields.author).toContain('Ashish Vaswani');
    expect(parseBibtexEntry('not bibtex at all')).toBeNull();
  });

  it('parseBibtexEntry handles nested braces across lines, escaped braces, quotes, and unbraced numbers', () => {
    const complex = [
      '@article{legacy2007foo,',
      '  title={Foo {Bar}',
      '         and {Baz \\{Qux\\}}},',
      '  author="Jane {Doe} and John Smith",',
      '  year=2023,',
      '  eprint={cs/0701001},',
      '  primaryClass={cs.AI}',
      '}',
    ].join('\n');

    const parsed = parseBibtexEntry(complex);
    expect(parsed).toEqual({
      entryType: 'article',
      citeKey: 'legacy2007foo',
      fields: {
        title: 'Foo {Bar} and {Baz \\{Qux\\}}',
        author: 'Jane {Doe} and John Smith',
        year: '2023',
        eprint: 'cs/0701001',
        primaryclass: 'cs.AI',
      },
    });
    expect(parseBibtexEntry('@misc{unclosed, title={Foo {Bar}')).toBeNull();
    expect(parseBibtexEntry('@misc{missing_end, title={Foo}')).toBeNull();
  });

  it('fetchArxivBibtex and bibtex command keep slash in legacy IDs and attach an AbortSignal', async () => {
    const legacyBibtex = [
      '@misc{doe2007legacy,',
      '  title={Legacy {ID}\n    Paper},',
      '  author={Jane Doe},',
      '  year=2007,',
      '  eprint={cs/0701001},',
      '  primaryClass={cs.AI},',
      '}',
    ].join('\n');
    const fetchMock = vi.fn(async () => new Response(legacyBibtex, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const direct = await fetchArxivBibtex('cs/0701001');
    expect(direct.url).toBe('https://arxiv.org/bibtex/cs/0701001');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://arxiv.org/bibtex/cs/0701001',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    const [row] = await getRegistry().get('arxiv/bibtex').func({ id: 'cs/0701001V1' });
    expect(fetchMock).toHaveBeenLastCalledWith(
      'https://arxiv.org/bibtex/cs/0701001v1',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(row).toMatchObject({
      id: 'cs/0701001',
      cite_key: 'doe2007legacy',
      title: 'Legacy {ID} Paper',
      authors: 'Jane Doe',
      year: '2007',
      primary_class: 'cs.AI',
      url: 'https://arxiv.org/abs/cs/0701001',
    });
  });
});

