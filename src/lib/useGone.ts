import { type RefObject, useEffect, useRef } from "react";

/** True once the component has left the page. An answer that arrives after that must not change anything or move the person. */
export function useGone(): RefObject<boolean> {
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => { gone.current = true; };
  }, []);
  return gone;
}
