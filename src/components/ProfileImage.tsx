import { useState, type ImgHTMLAttributes, type ReactNode } from 'react';

/** Keep the fallback local to this image and retry when its source changes. */
export function ProfileImage({ src, fallback, ...props }: Omit<ImgHTMLAttributes<HTMLImageElement>, 'src' | 'onError'> & { src?: string; fallback: ReactNode }) {
  const [failedSource, setFailedSource] = useState<string>();
  return src && src !== failedSource
    ? <img {...props} src={src} referrerPolicy="no-referrer" decoding="async" onError={() => setFailedSource(src)} />
    : fallback;
}
