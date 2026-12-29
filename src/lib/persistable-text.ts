// SPDX-License-Identifier: Apache-2.0
/** JSON escapes can introduce NUL or lone surrogates after strict UTF-8 decoding.
 * PostgreSQL rejects NUL and a UTF-8 encoder replaces lone surrogates. The
 * Unicode flag makes a valid surrogate pair one code point outside this range.
 */
export function isPersistableText(value: unknown): value is string {
  return typeof value === "string" && !value.includes("\u0000") && !/[\ud800-\udfff]/u.test(value);
}
