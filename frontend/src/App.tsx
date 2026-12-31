import { useEffect } from 'react'
import { HashRouter, Routes, Route, useNavigate } from 'react-router'
import { LocaleProvider } from '@/lib/locale'
import HomePage from '@/pages/Home'
import BibliothequePage from '@/pages/Library'
import MixerPage from '@/pages/Mixer'
import TabsPage from '@/pages/Tabs'

/** Tablature ouverte par un double-clic : amène sur la page qui sait la lire. */
function GoToOpenedTabs() {
  const navigate = useNavigate()
  useEffect(() => {
    const go = () => navigate('/tablatures')
    window.electronAPI?.hasTabsToOpen?.().then((some) => some && go()).catch(() => {})
    return window.electronAPI?.onTabsToOpen?.(go)
  }, [navigate])
  return null
}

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
          <GoToOpenedTabs />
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
