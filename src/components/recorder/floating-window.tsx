import { useCallback, useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

function copyStyles(target: Document) {
  document.querySelectorAll('link[rel="stylesheet"], style').forEach((node) => {
    const copy = node.cloneNode(true);
    // A blank window has no address of its own to resolve relative links against.
    if (copy instanceof HTMLLinkElement && node instanceof HTMLLinkElement) copy.href = node.href;
    target.head.append(copy);
  });
  target.documentElement.lang = document.documentElement.lang;
  target.title = "Snag";
}

/** A small window that stays above other apps, or a normal pop-up where that is unavailable. */
export function useFloatingWindow() {
  const [target, setTarget] = useState<Window | null>(null);

  const open = useCallback(async () => {
    let opened: Window | null = null;
    try {
      opened =
        (await window.documentPictureInPicture?.requestWindow({ width: 360, height: 520 })) ?? null;
    } catch (error) {
      console.warn("The floating window is unavailable, using a pop-up", error);
    }
    opened ??= window.open("", "snag-recorder", "popup,width=360,height=520");
    if (!opened) return false;
    copyStyles(opened.document);
    opened.addEventListener("pagehide", () => setTarget(null), { once: true });
    setTarget(opened);
    return true;
  }, []);

  const close = useCallback(() => {
    setTarget((current) => {
      current?.close();
      return null;
    });
  }, []);

  useEffect(() => () => target?.close(), [target]);

  const render = (children: ReactNode) =>
    target ? createPortal(children, target.document.body) : null;

  return { isOpen: target !== null, open, close, render };
}
