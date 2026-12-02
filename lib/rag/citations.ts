export interface DocumentCitation {
  document_id?: string | null;
  filename?: string | null;
  page?: number | null;
}

export interface GroupedDocumentCitation {
  document_id?: string | null;
  filename: string;
  pages: number[];
}

export function groupDocumentCitations(
  citations: DocumentCitation[],
  maxPagesPerDocument = 5,
): GroupedDocumentCitation[] {
  const groups = new Map<string, GroupedDocumentCitation>();

  for (const citation of citations) {
    const filename = citation.filename?.trim();
    if (!filename || filename.toLowerCase() === 'unknown') continue;

    const key = citation.document_id || filename.toLocaleLowerCase();
    let group = groups.get(key);
    if (!group) {
      group = { document_id: citation.document_id, filename, pages: [] };
      groups.set(key, group);
    }

    const page = citation.page;
    if (typeof page === 'number' && Number.isInteger(page) && page > 0
      && !group.pages.includes(page) && group.pages.length < maxPagesPerDocument) {
      group.pages.push(page);
    }
  }

  return [...groups.values()].map((group) => ({
    ...group,
    pages: group.pages.sort((a, b) => a - b),
  }));
}

export function formatGroupedDocumentCitation(citation: GroupedDocumentCitation): string {
  if (!citation.pages.length) return `From “${citation.filename}”.`;
  const pageLabel = citation.pages.length === 1 ? 'PDF page' : 'PDF pages';
  return `From “${citation.filename}” on ${pageLabel} ${citation.pages.join(', ')}.`;
}

export function formatDocumentCitation(citation: DocumentCitation): string {
  const filename = citation.filename?.trim();
  if (!filename || filename.toLowerCase() === 'unknown') {
    return 'Document source unavailable';
  }

  const page = citation.page;
  return typeof page === 'number' && Number.isInteger(page) && page > 0
    ? `From “${filename}” on PDF page ${page}.`
    : `From “${filename}”.`;
}
