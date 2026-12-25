/** Something the page can tell the person. The status says which kind: 403 not allowed, 404 gone or
 * changed, 409 not certain, 410 its files have to be sent again, 413 too large, 422 it holds a password or key. */
export class PageError extends Error {
  constructor(readonly status: 400 | 403 | 404 | 409 | 410 | 413 | 422, message: string) { super(message); }
}
