// application/problem+json errors. Every problem carries a stable `code` and,
// where one exists, a `try` line with the command that fixes it.
export interface ProblemExtra {
  missing?: string[];
  invalid?: { path: string; message: string }[];
  hint?: string;
  try?: string;
  exits?: string;
  [k: string]: unknown;
}

export class Problem extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    title: string,
    public readonly extra: ProblemExtra = {},
  ) {
    super(title);
  }

  toJSON(requestId?: string): Record<string, unknown> {
    return {
      type: `https://usemue.com/problems/${this.code}`,
      title: this.message,
      status: this.status,
      code: this.code,
      ...this.extra,
      ...(requestId ? { request_id: requestId } : {}),
    };
  }
}

export const notFound = (what = "resource") => new Problem(404, "not_found", `${what} not found`);
export const forbidden = (why = "not permitted") => new Problem(403, "forbidden", why);
export const conflict = (code: string, title: string, extra?: ProblemExtra) => new Problem(409, code, title, extra);
export const invalid = (code: string, title: string, extra?: ProblemExtra) => new Problem(422, code, title, extra);
