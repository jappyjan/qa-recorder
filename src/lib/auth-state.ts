import { useSyncExternalStore } from "react";
import type { ViewerInfo } from "./auth.functions";
import type { ViewerResolution } from "./viewer-resolver";

export const AUTH_RESTORED_EVENT = "snag:auth-restored";

export interface AuthUiState {
  status: "unknown" | "authenticated" | "signed-out";
  source: "server" | "cache" | null;
  offline: boolean;
  expired: boolean;
  viewer: ViewerInfo | null;
}

const initialState: AuthUiState = {
  status: "unknown",
  source: null,
  offline: false,
  expired: false,
  viewer: null,
};

let state: AuthUiState = initialState;
const listeners = new Set<() => void>();

export function getAuthUiState(): AuthUiState {
  return state;
}

export function subscribeAuthUi(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function sameState(left: AuthUiState, right: AuthUiState): boolean {
  return (
    left.status === right.status &&
    left.source === right.source &&
    left.offline === right.offline &&
    left.expired === right.expired &&
    left.viewer?.userId === right.viewer?.userId &&
    left.viewer?.email === right.viewer?.email
  );
}

export function setAuthUiState(next: AuthUiState): void {
  if (sameState(state, next)) return;
  state = next;
  listeners.forEach((listener) => listener());
}

export function resetAuthUiState(): void {
  setAuthUiState(initialState);
}

export function authUiStateFromResolution(resolution: ViewerResolution): AuthUiState {
  if (resolution.status === "authenticated") {
    return {
      status: "authenticated",
      source: resolution.source,
      offline: resolution.offline,
      expired: false,
      viewer: resolution.viewer,
    };
  }
  if (resolution.status === "signed-out") {
    return {
      status: "signed-out",
      source: null,
      offline: resolution.offline,
      expired: resolution.expired,
      viewer: null,
    };
  }
  return {
    status: "signed-out",
    source: null,
    offline: true,
    expired: false,
    viewer: null,
  };
}

export function useAuthUiState(): AuthUiState {
  return useSyncExternalStore(subscribeAuthUi, getAuthUiState, getAuthUiState);
}
