/** The first line of a page of results: how many, and whether to ask for the next page. */
export function pageNote(count: number, pageSize: number, noun: string): string {
  return count === pageSize
    ? `Found ${count} ${noun}. That fills the page (${pageSize}), so there may be more: call again with the next page and the same filters.`
    : `Found ${count} ${noun}:`;
}
