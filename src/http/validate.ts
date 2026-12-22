/// <reference types="@cloudflare/workers-types" />
// One way to read a web request body: a wrong-typed field is refused with a
// 400, never quietly dropped on the way to a default (#312, #330, #337, #303).
//
// Field readers throw `BadRequest`; the worker's fetch entry (src/index.ts)
// turns it into the response, so route code stays a straight line:
//
//   const b = await Body.from(request);
//   const name = b.string("name", "invalid_name", { trim: true, max: 200 });
//
// Conventions, shared by every reader:
//  - Absent or null → undefined ("not sent"). `oneOf`/`list` also treat "" as
//    not sent, since the web forms send "" for "not chosen".
//  - Present but the wrong type or shape → 400 `{ error: code }`.
//  - Longer than `max` (measured trimmed) → 400 `too_long` with field and max,
//    or `{ error: longCode }` when the route has its own code for it.
// Error codes stay per route: the web UI and agents key messages off them.

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The shared over-long body: which field, and its limit. */
export function tooLong(field: string, max: number): Response {
  return json({ error: "too_long", field, max, message: `${field} must be ${max} characters or fewer` }, 400);
}

export class BadRequest extends Error {
  constructor(readonly response: Response) {
    super("bad request");
  }
}

/** Stop the route with a 400 (or another status) carrying `error`. */
export function refuse(error: string, extra: Record<string, unknown> = {}, status = 400): never {
  throw new BadRequest(json({ error, ...extra }, status));
}

/**
 * URI-decode one raw path segment (a route's regex capture). A malformed
 * percent-escape (a bare `%`, `%zz`) would make decodeURIComponent throw a
 * URIError, which the Worker turned into an HTML 500 (#507); answer a JSON 400
 * `bad_path` instead.
 */
export function pathParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    refuse("bad_path", { message: "The path has a malformed percent-escape" });
  }
}

interface StringOpts {
  /** Return the value trimmed (the length limit is always measured trimmed). */
  trim?: boolean;
  max?: number;
  /** Error code for an over-long value, instead of the shared `too_long` body. */
  longCode?: string;
}

export class Body {
  constructor(readonly raw: Record<string, unknown>) {}

  /**
   * Read a JSON object body. An empty body reads as {} (every field "not
   * sent"); a body that is not valid JSON, or is JSON but not an object
   * (an array, a string, null), is refused with 400 `bad_json` (#428). It
   * used to read as {}, so a truncated post-mortem PUT saved an empty draft
   * and deleted every follow-up, and a broken action-item POST reopened it.
   */
  static async from(request: Request): Promise<Body> {
    let text: string;
    try {
      text = await request.text();
    } catch {
      refuse("bad_json");
    }
    if (!text.trim()) return new Body({});
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      refuse("bad_json");
    }
    if (typeof v !== "object" || v === null || Array.isArray(v)) refuse("bad_json");
    return new Body(v as Record<string, unknown>);
  }

  has(field: string): boolean {
    return field in this.raw;
  }

  /** Sent, and not null or "" (how the web forms say "not chosen"). */
  given(field: string): boolean {
    const v = this.raw[field];
    return v !== undefined && v !== null && v !== "";
  }

  string(field: string, code: string, opts: StringOpts = {}): string | undefined {
    const v = this.raw[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") refuse(code);
    const trimmed = v.trim();
    if (opts.max !== undefined && trimmed.length > opts.max) {
      if (opts.longCode) refuse(opts.longCode);
      throw new BadRequest(tooLong(field, opts.max));
    }
    return opts.trim ? trimmed : v;
  }

  /** Like `string`, but an explicit null is kept (it means "clear this"). */
  nullableString(field: string, code: string, opts: StringOpts = {}): string | null | undefined {
    return this.raw[field] === null ? null : this.string(field, code, opts);
  }

  boolean(field: string, code: string): boolean | undefined {
    const v = this.raw[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "boolean") refuse(code);
    return v;
  }

  /** One of a fixed set (severity, status, route…), checked by `is`. */
  oneOf<T>(field: string, is: (v: unknown) => v is T, code: string): T | undefined {
    if (!this.given(field)) return undefined;
    const v = this.raw[field];
    if (!is(v)) refuse(code);
    return v;
  }

  /** A list whose every item passes `is` (a bad item refuses the whole list). */
  list<T>(field: string, is: (v: unknown) => v is T, code: string): T[] | undefined {
    if (!this.given(field)) return undefined;
    const v = this.raw[field];
    if (!Array.isArray(v) || !v.every((x) => is(x))) refuse(code);
    return v as T[];
  }
}

export const isString = (v: unknown): v is string => typeof v === "string";
