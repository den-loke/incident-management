// Phone numbers for paging: one clean-up and one check, shared by the on-call
// rotation and the Drill teams (#747).

/** Drop what people type or paste between the digits: spaces, brackets, dashes, invisible marks. */
export function cleanPhone(v: string): string {
  return v.replace(/[\s()\p{Pd}\p{Cf}]/gu, "");
}

/** E.164, the only form a reply's sender number can be matched to. */
export function isPhone(v: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(v);
}
