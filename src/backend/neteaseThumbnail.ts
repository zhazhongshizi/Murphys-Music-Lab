import { useEffect, useRef, useState } from "react";

// The suffix is a presentation-only cache variant, never a persisted track key.
export function thumbnailKey(key: string) {
  return /^ne_[a-f0-9]{64}$/.test(key) ? `${key}_300` : key;
}

export function useListCover<T extends HTMLElement>(key: string | undefined, compact = true) {
  const element = useRef<T>(null);
  const [visible, setVisible] = useState<string>();
  const variant = compact && key ? thumbnailKey(key) : key;
  const defer = variant !== key && typeof IntersectionObserver !== "undefined";
  useEffect(() => {
    if (!defer || !element.current || visible === variant) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisible(variant);
        observer.disconnect();
      }
    }, { rootMargin: "120px 0px" });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, [defer, variant, visible]);
  return { element, imageKey: defer && visible !== variant ? undefined : variant };
}
