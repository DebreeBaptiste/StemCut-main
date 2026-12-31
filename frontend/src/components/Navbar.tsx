import { useState } from 'react'
import { Link } from 'react-router'
import { FileMusic, Library, Settings } from 'lucide-react'
import { useTranslations } from 'use-intl'
import SettingsModal from './SettingsModal'
import LanguageSelector from './LanguageSelector'

export default function Navbar() {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const t = useTranslations('nav')

  return (
    <>
      <nav className="fixed top-[40px] left-0 right-0 z-50 flex items-center justify-between px-8 py-4">
        <Link to="/" className="no-drag text-xl font-bold text-violet-400 tracking-tight">
          StemCut
        </Link>

        <div className="flex items-center gap-4">
          <LanguageSelector />

          <Link
            to="/tablatures"
            className="no-drag flex items-center gap-2 text-sm text-gray-400 hover:text-ink transition-colors"
          >
            <FileMusic size={16} />
            {t('tabs')}
          </Link>

          <Link
            to="/bibliotheque"
            className="no-drag flex items-center gap-2 text-sm text-gray-400 hover:text-ink transition-colors"
          >
            <Library size={16} />
            {t('library')}
          </Link>

          <button
            onClick={() => setSettingsOpen(true)}
            className="no-drag w-8 h-8 rounded-lg flex items-center justify-center text-gray-400 hover:text-ink transition-all"
            style={{ background: 'var(--tint)' }}
            title={t('settings')}
          >
            <Settings size={15} />
          </button>
        </div>
      </nav>

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </>
  )
}
