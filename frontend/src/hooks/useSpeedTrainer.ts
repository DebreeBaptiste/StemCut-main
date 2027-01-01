import { useCallback, useEffect, useRef, useState } from "react";

/** Vitesses en % de l'original. */
export interface TrainerSettings {
  from: number;
  to: number;
  step: number;
  /** Nombre de passages avant chaque augmentation. */
  every: number;
}

const range = (min: number, max: number) =>
  Array.from({ length: (max - min) / 5 + 1 }, (_, i) => min + i * 5);

export const TRAINER_OPTIONS: Record<keyof TrainerSettings, number[]> = {
  from: range(50, 95),
  to: range(55, 125),
  step: [1, 2, 5, 10],
  every: [1, 2, 3, 4, 5, 8],
};

const DEFAULTS: TrainerSettings = { from: 60, to: 100, step: 5, every: 2 };
const STORAGE_KEY = "stemcut.speedTrainer";

function loadSettings(): TrainerSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    const s = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS) as (keyof TrainerSettings)[]) {
      if (TRAINER_OPTIONS[key].includes(saved?.[key])) s[key] = saved[key];
    }
    return s.from < s.to ? s : DEFAULTS;
  } catch {
    return DEFAULTS;
  }
}

/**
 * Vitesse progressive : accélère un passage en boucle tous les `every` passages,
 * de `from` à `to`.
 *
 * @param passage  - identifie le passage en boucle ; en changer repart de `from`
 * @param speed    - vitesse de lecture actuelle (1 = originale)
 * @param setSpeed - applique une vitesse (référence stable attendue)
 */
export function useSpeedTrainer(
  passage: string | null,
  speed: number,
  setSpeed: (speed: number) => void,
) {
  const [enabled, setEnabled] = useState(false);
  const [settings, setSettings] = useState(loadSettings);
  const [progress, setProgress] = useState({ speed: settings.from, passes: 0 });
  const speedBefore = useRef(1);

  const apply = useCallback(
    (next: { speed: number; passes: number }) => {
      setProgress(next);
      setSpeed(next.speed / 100);
    },
    [setSpeed],
  );

  useEffect(() => {
    if (enabled) apply({ speed: settings.from, passes: 0 });
  }, [enabled, settings.from, passage, apply]);

  /** À appeler à chaque passage joué en entier. */
  const passDone = () => {
    if (!enabled || progress.speed >= settings.to) return;
    const passes = progress.passes + 1;
    if (passes < settings.every) setProgress({ ...progress, passes });
    else apply({ speed: Math.min(settings.to, progress.speed + settings.step), passes: 0 });
  };

  const start = () => {
    speedBefore.current = speed;
    setEnabled(true);
  };

  /** Arrête et revient à la vitesse d'avant, ou à celle demandée. */
  const stop = (nextSpeed = speedBefore.current) => {
    if (!enabled) return;
    setEnabled(false);
    setSpeed(nextSpeed);
  };

  const change = (key: keyof TrainerSettings, value: number) => {
    const next = { ...settings, [key]: value };
    if (next.from >= next.to) next.to = 100;
    setSettings(next);
    if (enabled && progress.speed > next.to) apply({ speed: next.to, passes: 0 });
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* stockage indisponible : le choix vaut pour la session */
    }
  };

  return {
    enabled,
    settings,
    speed: progress.speed,
    pass: Math.min(progress.passes + 1, settings.every),
    reached: progress.speed >= settings.to,
    start,
    stop,
    change,
    passDone,
  };
}
