import { Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent, ReactNode } from "react";
import { X } from "@phosphor-icons/react/X";
import { lockPageScroll } from "../lockPageScroll.ts";
import { prefersReducedMotion } from "../navigation.ts";
import { useModalFocus } from "../useModalFocus.ts";
import { RouteErrorBoundary } from "./AppErrorBoundary.tsx";

export type DialogKind = "search" | "settings" | "account";
type FrameCallback = () => void;

const DIALOG_CLOSE_DELAYS: Record<DialogKind, number> = { search: 240, settings: 260, account: 240 };

function DialogSkeleton({ kind, onShown }: { kind: DialogKind; onShown: () => void }) {
  useEffect(() => { onShown(); }, [onShown]);
  return <div className={`dialog-skeleton-content dialog-skeleton-content--${kind}`} aria-hidden="true">
    <span className="dialog-skeleton-line dialog-skeleton-line--title" />
    <span className="dialog-skeleton-line dialog-skeleton-line--wide" />
    <span className="dialog-skeleton-line dialog-skeleton-line--medium" />
    <span className="dialog-skeleton-block" />
  </div>;
}

export function DialogFrame({ kind, open, onClose, label, children }: {
  kind: DialogKind;
  open: boolean;
  onClose: () => void;
  label: string;
  children: (requestClose: (callback?: FrameCallback | MouseEvent<HTMLButtonElement>) => void) => ReactNode;
}) {
  const [closing, setClosing] = useState(false);
  const [loadingShown, setLoadingShown] = useState(false);
  const closeTimer = useRef(0);
  const afterClose = useRef<FrameCallback | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(open);
  const externalClosePending = wasOpen.current && !open && !closing;
  const visible = open || closing || externalClosePending;
  useModalFocus(dialogRef, visible);
  useLayoutEffect(() => {
    if (open) {
      wasOpen.current = true;
      if (closing) setClosing(false);
      return;
    }
    if (wasOpen.current && !closing) setClosing(true);
    wasOpen.current = false;
  }, [closing, open]);
  useEffect(() => {
    window.clearTimeout(closeTimer.current);
    if (!closing) {
      if (open) afterClose.current = null;
      return undefined;
    }
    const delay = kind === "account" && prefersReducedMotion() ? 0 : DIALOG_CLOSE_DELAYS[kind];
    closeTimer.current = window.setTimeout(() => {
      setClosing(false);
      setLoadingShown(false);
      const callback = afterClose.current;
      afterClose.current = null;
      if (callback) window.requestAnimationFrame(callback);
    }, delay);
    return () => window.clearTimeout(closeTimer.current);
  }, [closing, kind, open]);
  useLayoutEffect(() => visible ? lockPageScroll() : undefined, [visible]);
  const requestClose = useCallback((callback?: FrameCallback | MouseEvent<HTMLButtonElement>) => {
    if (!open || closing) return;
    afterClose.current = typeof callback === "function" ? callback : null;
    setClosing(true);
    onClose();
  }, [closing, onClose, open]);
  const markLoadingShown = useCallback(() => setLoadingShown(true), []);
  useEffect(() => {
    if (!open) return undefined;
    const closeOnEscape = (event: KeyboardEvent) => event.key === "Escape" && requestClose();
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [kind, open, requestClose]);
  if (!visible) return null;
  const account = kind === "account";
  const backdropClass = account
    ? `account-backdrop${closing ? " is-closing" : ""}`
    : `dialog-backdrop ${kind}-backdrop${closing ? " is-closing" : ""}`;
  return <div className={backdropClass} onMouseDown={(event) => event.target === event.currentTarget && requestClose()}>
    <section ref={dialogRef} tabIndex={-1} className={`${kind}-dialog${loadingShown ? " had-loading" : ""}`} role="dialog" aria-modal="true" aria-label={label}>
      {account && <button className="account-dialog-close" type="button" aria-label="关闭" onClick={() => requestClose()}><X size={19} /></button>}
      <Suspense fallback={<DialogSkeleton kind={kind} onShown={markLoadingShown} />}>
        <RouteErrorBoundary>{children(requestClose)}</RouteErrorBoundary>
      </Suspense>
    </section>
  </div>;
}
