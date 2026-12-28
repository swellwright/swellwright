// What the server log may keep of an unexpected error: the name of its class and its Prisma code, each only in its own
// form. Never its message, stack or details: a driver's text can name hosts, tables, statements or stored values.

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const PRISMA_CODE = /^P\d{4}$/u;

/** `PrismaClientKnownRequestError P2002`, `Error`, or `unknown` for a value that is not an error. */
export function errorKind(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  const name = error.constructor.name;
  let kind = NAME.test(name) ? name : 'Error';
  const code: unknown = (error as { code?: unknown }).code;
  if (typeof code === 'string' && PRISMA_CODE.test(code)) {
    kind = `${kind} ${code}`;
  }
  return kind;
}
