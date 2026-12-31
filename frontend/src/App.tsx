import { HashRouter, Routes, Route } from 'react-router'
import { LocaleProvider } from '@/lib/locale'
import HomePage from '@/pages/Home'
import BibliothequePage from '@/pages/Library'
import MixerPage from '@/pages/Mixer'
import TabsPage from '@/pages/Tabs'

// HashRouter : l'app est chargée depuis un protocole custom (app://) dans
// Electron, sans serveur pour réécrire les URLs → le routing reste dans le hash.
export default function App() {
  return (
    <>
      {/* Zone drag Electron — safe area macOS traffic lights */}
      <div
        className="titlebar fixed top-0 left-0 right-0 z-[9999]"
        style={{ height: '40px', background: 'transparent' }}
      />
      <LocaleProvider>
        <HashRouter>
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="/bibliotheque" element={<BibliothequePage />} />
            <Route path="/tablatures" element={<TabsPage />} />
            <Route path="/mixer/:jobId" element={<MixerPage />} />
          </Routes>
        </HashRouter>
      </LocaleProvider>
    </>
  )
}
