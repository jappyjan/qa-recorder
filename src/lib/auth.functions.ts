import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";

export interface ViewerInfo {
  userId: string;
  email: string;
}

/** The signed-in viewer, or null. Used by route guards before loading protected pages. */
export const getViewer = createServerFn({ method: "GET" }).handler(
  async (): Promise<ViewerInfo | null> => {
    const { viewerFromRequest } = await import("./auth.server");
    const request = getRequest();
    if (!request?.headers) return null;
    const viewer = await viewerFromRequest(request);
    return viewer ? { userId: viewer.userId, email: viewer.email } : null;
  },
);
