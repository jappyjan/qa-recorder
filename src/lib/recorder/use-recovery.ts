import { useEffect, useSyncExternalStore } from "react";
import {
  getRecoveryState,
  startRecoveryCoordinator,
  subscribeRecovery,
} from "@/lib/recorder/recovery";

/** Subscribes to the app-wide recovery state and ensures the coordinator is running. */
export function useRecovery() {
  const state = useSyncExternalStore(subscribeRecovery, getRecoveryState, getRecoveryState);
  useEffect(() => {
    startRecoveryCoordinator();
  }, []);
  return state;
}
