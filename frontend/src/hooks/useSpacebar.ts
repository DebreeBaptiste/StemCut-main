import { useEffect, useRef } from "react";

const TYPING = "textarea, select, [contenteditable=true], input:not([type=range])";

/**
 * Barre d'espace = lecture / pause, partout sauf dans un champ de saisie. Le
 * dernier bouton cliqué garde le focus : sans preventDefault, il se
 * redéclencherait (Entrée reste disponible pour l'activer au clavier).
 */
export function useSpacebar(toggle: () => void, enabled: boolean) {
  const latest = useRef(toggle);
  latest.current = toggle;

  useEffect(() => {
    if (!enabled) return;
    const isSpace = (e: KeyboardEvent) =>
      e.code === "Space" &&
      !e.metaKey && !e.ctrlKey && !e.altKey &&
      !(e.target instanceof Element && e.target.closest(TYPING));
    const onDown = (e: KeyboardEvent) => {
      if (!isSpace(e)) return;
      e.preventDefault();
      if (!e.repeat) latest.current();
    };
    // Un bouton est activé au relâchement de la touche.
    const onUp = (e: KeyboardEvent) => {
      if (isSpace(e)) e.preventDefault();
    };
    window.addEventListener("keydown", onDown);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onDown);
      window.removeEventListener("keyup", onUp);
    };
  }, [enabled]);
}
