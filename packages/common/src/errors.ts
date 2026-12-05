import type { FastifyReply, FastifyRequest } from "fastify";

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/**
 * Fastify error handler: ApiError -> {error, message} with its status,
 * everything else -> 500 {error: "internal_error", message}.
 * Register with: fastify.setErrorHandler(errorHandler)
 */
export function errorHandler(
  error: Error & { statusCode?: number },
  _request: FastifyRequest,
  reply: FastifyReply,
): void {
  if (error instanceof ApiError) {
    void reply.status(error.status).send({ error: httpErrorName(error.status), message: error.message });
    return;
  }
  // Fastify validation errors already carry a statusCode; surface them as 400.
  if (typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500) {
    void reply.status(error.statusCode).send({ error: httpErrorName(error.statusCode), message: error.message });
    return;
  }
  void reply.status(500).send({ error: "internal_error", message: "internal error" });
}

function httpErrorName(status: number): string {
  switch (status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 429:
      return "too_many_requests";
    default:
      return "error";
  }
}
