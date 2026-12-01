import { useEffect, useState } from 'react';

export const COMPACT_MEDIA = '(max-width: 700px), (max-height: 500px) and (pointer: coarse)';
export function useCompactLayout() {
  const [compact, setCompact] = useState(() => window.matchMedia(COMPACT_MEDIA).matches);
  useEffect(() => {
    const query = window.matchMedia(COMPACT_MEDIA);
    const update = () => setCompact(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return compact;
}
