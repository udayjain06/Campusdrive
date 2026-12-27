import type { IncomingMessage, ServerResponse } from "node:http";

/** The Node request and response fields provided by Vercel Functions. */
export type VercelRequest = IncomingMessage & {
  query?: Record<string, string | string[] | undefined>;
  body?: unknown;
};
export type VercelResponse = ServerResponse;
