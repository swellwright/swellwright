/** A UUID in any letter case; the server reads only the lower-case form (anything else is the same 404 as an unknown run). */
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * The ID of a run as the person typed or pasted it, in the form the server reads, or `null` when it is not an ID.
 * Surrounding spaces and the letter case are not part of an ID, so they are dropped here; nothing else is repaired.
 * A value that is not an ID never becomes a request: the screen says so and asks nothing.
 */
export function parseRunId(text: string | null | undefined): string | null {
  const value = (text ?? '').trim();
  return RUN_ID.test(value) ? value.toLowerCase() : null;
}
