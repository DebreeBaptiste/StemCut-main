import type { Config } from 'tailwindcss'

const shades = (name: string, ...steps: number[]) =>
  Object.fromEntries(steps.map((n) => [n, `rgb(var(--${name}-${n}) / <alpha-value>)`]))

const config: Config = {
  content: ['./index.html', './src/**/*.{js,ts,jsx,tsx}'],
  theme: {
    extend: {
      // Fenêtre peu haute : l'accueil se resserre pour tenir sans défiler.
      screens: {
        short: { raw: '(max-height: 799px)' },
        tiny: { raw: '(max-height: 699px)' },
      },
      // Valeurs dans globals.css, une par thème.
      colors: {
        bg: 'var(--bg)',
        surface: 'var(--surface)',
        hover: 'var(--hover)',
        control: 'var(--control)',
        line: 'var(--line)',
        ink: 'var(--ink)',
        gray: shades('gray', 300, 400, 500, 600),
        violet: shades('violet', 300, 400),
        fuchsia: shades('fuchsia', 400),
        green: shades('green', 300, 400),
        red: shades('red', 300, 400),
        yellow: shades('yellow', 400),
        amber: shades('amber', 300, 400),
      },
    },
  },
}

export default config
