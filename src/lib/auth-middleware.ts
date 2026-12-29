import { createMiddleware } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

export interface RequestUser {
  id: string;
  email: string;
}

/**
 * Requires a valid signed session cookie on a server function and exposes
 * `context.user`. All data access is scoped explicitly by this user id.
 */
export const requireUser = createMiddleware({ type: "function" }).server(async ({ next }) => {
  const request = getRequest();
  const { viewerFromRequest } = await import("./auth.server");
  const viewer = request?.headers ? await viewerFromRequest(request) : null;
  if (!viewer) {
    throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
  }
  const user: RequestUser = { id: viewer.userId, email: viewer.email };
  return next({ context: { user } });
});
