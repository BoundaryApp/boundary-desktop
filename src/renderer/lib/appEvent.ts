import { useEffect, useRef } from 'react';

export interface AppEvent<T> {
  /** Fire the event on `window` with `detail`. */
  send: (detail: T) => void;
  /** Call `handler` with each event's detail while the calling component is mounted. */
  useListener: (handler: (detail: T) => void) => void;
}

/**
 * A renderer-wide request carried by a `window` CustomEvent named `name`, such as "open
 * Settings" from a chat note. The listener always calls the handler from the latest render.
 */
export function createAppEvent<T>(name: string): AppEvent<T> {
  return {
    send: (detail) => {
      window.dispatchEvent(new CustomEvent<T>(name, { detail }));
    },
    useListener: (handler) => {
      const handlerRef = useRef(handler);
      handlerRef.current = handler;
      useEffect(() => {
        const listener = (event: Event) => handlerRef.current((event as CustomEvent<T>).detail);
        window.addEventListener(name, listener);
        return () => window.removeEventListener(name, listener);
      }, []);
    },
  };
}
