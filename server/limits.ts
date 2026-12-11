/** The most pages one manual may hold. `/api/status` reports this cap. */
export const MAX_PAGES = 8000;

export function overPageLimit(pages: number): Error {
  return new Error(
    `This manual needs ${pages} pages. The limit is ${MAX_PAGES} pages. ` +
      "Build a smaller book, or split the workshop manual and the wiring diagrams."
  );
}
