/** Something the page can tell the person. The status says which kind: 403 not allowed, 404 gone or changed, 409 not certain. */
export class PageError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409, message: string) { super(message); }
}
