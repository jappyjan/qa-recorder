// Chrome and Edge capture features that TypeScript's DOM library does not describe yet.
interface DocumentPictureInPicture extends EventTarget {
  requestWindow(options?: { width?: number; height?: number }): Promise<Window>;
  readonly window: Window | null;
}
interface Window {
  readonly documentPictureInPicture?: DocumentPictureInPicture;
}

interface DisplayMediaStreamOptions {
  systemAudio?: "include" | "exclude";
  windowAudio?: "exclude" | "window" | "system";
  surfaceSwitching?: "include" | "exclude";
  selfBrowserSurface?: "include" | "exclude";
  monitorTypeSurfaces?: "include" | "exclude";
}
interface MediaTrackConstraintSet {
  suppressLocalAudioPlayback?: boolean;
  restrictOwnAudio?: boolean;
}
interface MediaRecorderOptions {
  videoKeyFrameIntervalDuration?: number;
}
