import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ImgHTMLAttributes, ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "@phosphor-icons/react/X";
import { useModalFocus } from "./useModalFocus.ts";
import { responsiveImageDimensions } from "./responsiveImages.ts";
import { useResponsiveImage } from "./useResponsiveImage.ts";

interface ZoomableImageProps {
  src?: string;
  alt?: string;
  caption?: ReactNode;
  showLightboxCaption?: boolean;
  className?: string;
  triggerClassName?: string;
  style?: CSSProperties;
  loading?: ImgHTMLAttributes<HTMLImageElement>["loading"];
  triggerContent?: ReactNode;
  triggerAriaLabel?: string;
  sizes?: string;
}

export function ZoomableImage({
  src,
  alt = "",
  caption,
  showLightboxCaption = true,
  className = "",
  triggerClassName = "",
  style,
  loading = "lazy",
  triggerContent,
  triggerAriaLabel,
  sizes,
}: ZoomableImageProps) {
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [failed, setFailed] = useState(false);
  const responsiveImage = useResponsiveImage(src, sizes);
  const dimensions = responsiveImageDimensions(src);
  const imageStyle: CSSProperties | undefined = dimensions
    ? {
      "--image-width": `${dimensions.width}px`,
      "--image-ratio": String(dimensions.width / dimensions.height),
      aspectRatio: `${dimensions.width} / ${dimensions.height}`,
      ...style,
    } as CSSProperties
    : style;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const openRef = useRef(false);
  const closingRef = useRef(false);
  useModalFocus(dialogRef, open, triggerRef);

  const closeLightbox = useCallback(() => {
    if (!openRef.current || closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    closeTimerRef.current = window.setTimeout(() => {
      openRef.current = false;
      closingRef.current = false;
      setOpen(false);
      setClosing(false);
    }, reducedMotion ? 0 : 280);
  }, []);
  useEffect(() => { setFailed(false); }, [src]);

  useEffect(() => {
    if (!open) return undefined;
    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeLightbox();
    };
    document.body.style.overflow = "hidden";
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", handleKeyDown);
      window.clearTimeout(closeTimerRef.current as number);
    };
  }, [open, closeLightbox]);

  return <>
    <button
      ref={triggerRef}
      type="button"
      className={`zoomable-image-trigger ${triggerClassName}${failed ? " is-broken" : ""}`.trim()}
      onClick={() => { if (!failed) { openRef.current = true; closingRef.current = false; setClosing(false); setOpen(true); } }}
      disabled={failed}
      aria-label={triggerAriaLabel || `放大查看${alt ? `：${alt}` : "图片"}`}
    >
      {triggerContent || (failed ? <span className="article-image-error">图片地址无效，请返回编辑区重新插入图片。</span> : <img className={className} {...responsiveImage} {...(dimensions ? { width: dimensions.width, height: dimensions.height } : {})} alt={alt} style={imageStyle} loading={loading} decoding="async" onError={() => setFailed(true)} />)}
      {caption && <span className="article-image-caption">{caption}</span>}
    </button>
    {open && createPortal(
      <div ref={dialogRef} tabIndex={-1} className={`image-lightbox${closing ? " is-closing" : ""}`} role="dialog" aria-modal="true" aria-label={alt || "图片放大预览"} onMouseDown={(event) => event.target === event.currentTarget && closeLightbox()}>
        <button type="button" className="image-lightbox-close" onClick={closeLightbox} aria-label="关闭图片预览"><X size={22} weight="bold" /></button>
        <figure>
          <img src={src} alt={alt} />
          {showLightboxCaption && (caption || alt) && <figcaption>{caption || alt}</figcaption>}
        </figure>
      </div>,
      document.body,
    )}
  </>;
}
