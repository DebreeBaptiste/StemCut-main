// Nom localisé d'une tonalité à partir de sa tonique (classe de hauteur 0-11,
// 0 = do) et de son mode. Chaque langue a ses conventions (solfège, notation
// allemande avec H et « -is/-es », notation japonaise iroha), d'où ce module
// plutôt que de simples chaînes de traduction.
import type { Locale } from "./locale";

export type KeyMode = "major" | "minor";

// Orthographe usuelle de chaque tonique : [indice de la lettre (do=0…si=6),
// altération (-1 bémol, 0, +1 dièse)]. Ex. si♭ majeur plutôt que la♯ majeur.
const MAJOR_SPELLING: [number, number][] = [
  [0, 0], [1, -1], [1, 0], [2, -1], [2, 0], [3, 0],
  [3, 1], [4, 0], [5, -1], [5, 0], [6, -1], [6, 0],
];
const MINOR_SPELLING: [number, number][] = [
  [0, 0], [0, 1], [1, 0], [2, -1], [2, 0], [3, 0],
  [3, 1], [4, 0], [4, 1], [5, 0], [6, -1], [6, 0],
];

const ACCIDENTAL: Record<number, string> = { [-1]: "♭", 0: "", 1: "♯" };

type Formatter = (letter: number, accidental: number, mode: KeyMode) => string;

function latin(names: string[], major: string, minor: string): Formatter {
  return (letter, acc, mode) =>
    `${names[letter]}${ACCIDENTAL[acc]} ${mode === "major" ? major : minor}`;
}

// Notation allemande : H = si, B = si♭, dièse « -is », bémol « -es » ;
// majeur en capitale (« B-Dur »), mineur en minuscule (« fis-Moll »).
const germanName = (letter: number, acc: number): string => {
  const base = ["C", "D", "E", "F", "G", "A", "H"][letter];
  if (acc === 1) return `${base}is`;
  if (acc === -1) {
    if (base === "H") return "B";
    if (base === "E" || base === "A") return `${base}s`; // Es, As
    return `${base}es`; // Des, Ges, Ces, Fes
  }
  return base;
};

const FORMATTERS: Record<Locale, Formatter> = {
  en: latin(["C", "D", "E", "F", "G", "A", "B"], "major", "minor"),
  fr: latin(["Do", "Ré", "Mi", "Fa", "Sol", "La", "Si"], "majeur", "mineur"),
  es: latin(["Do", "Re", "Mi", "Fa", "Sol", "La", "Si"], "mayor", "menor"),
  "pt-BR": latin(["Dó", "Ré", "Mi", "Fá", "Sol", "Lá", "Si"], "maior", "menor"),
  de: (letter, acc, mode) => {
    const name = germanName(letter, acc);
    return mode === "major" ? `${name}-Dur` : `${name.toLowerCase()}-Moll`;
  },
  it: latin(["Do", "Re", "Mi", "Fa", "Sol", "La", "Si"], "maggiore", "minore"),
  // Notation polonaise : mêmes noms qu'en allemand (H, B, -is, -es),
  // « dur » et « moll » en minuscules (« B-dur », « fis-moll »).
  pl: (letter, acc, mode) => {
    const name = germanName(letter, acc);
    return mode === "major" ? `${name}-dur` : `${name.toLowerCase()}-moll`;
  },
  // Notation iroha : ハ長調 (do majeur), 嬰ヘ短調 (fa♯ mineur), 変ロ長調 (si♭ majeur).
  ja: (letter, acc, mode) => {
    const name = ["ハ", "ニ", "ホ", "ヘ", "ト", "イ", "ロ"][letter];
    const prefix = acc === 1 ? "嬰" : acc === -1 ? "変" : "";
    return `${prefix}${name}${mode === "major" ? "長調" : "短調"}`;
  },
  // Notation coréenne : 다장조 (do majeur), 올림바단조 (fa♯ mineur),
  // 내림나장조 (si♭ majeur).
  ko: (letter, acc, mode) => {
    const name = ["다", "라", "마", "바", "사", "가", "나"][letter];
    const prefix = acc === 1 ? "올림" : acc === -1 ? "내림" : "";
    return `${prefix}${name}${mode === "major" ? "장조" : "단조"}`;
  },
};

export function formatKey(tonic: number, mode: KeyMode, locale: Locale): string {
  const spelling = mode === "major" ? MAJOR_SPELLING : MINOR_SPELLING;
  const [letter, acc] = spelling[((tonic % 12) + 12) % 12];
  return (FORMATTERS[locale] ?? FORMATTERS.en)(letter, acc, mode);
}
