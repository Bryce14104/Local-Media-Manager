import { useState } from "react";
import { frameBackground } from "../../studio/catalog";

type FrameStillProps = {
  id: string;
  fileName: string;
  src: string | null | undefined;
  fit?: "cover" | "contain";
  className?: string;
  lazy?: boolean;
};

export function FrameStill({ id, fileName, src, fit = "cover", className, lazy = true }: FrameStillProps) {
  // Track which src failed rather than a bare boolean, so switching frames does
  // not flash the placeholder for one render.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (src && failedSrc !== src) {
    return (
      <img
        key={src}
        src={src}
        alt={fileName}
        loading={lazy ? "lazy" : "eager"}
        decoding="async"
        draggable={false}
        className={`h-full w-full ${fit === "cover" ? "object-cover" : "object-contain"} ${className ?? ""}`}
        onError={() => setFailedSrc(src)}
      />
    );
  }
  return <div className={`h-full w-full ${className ?? ""}`} style={{ background: frameBackground(id) }} />;
}
