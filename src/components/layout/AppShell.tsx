'use client'

import { useState } from 'react'
import { usePathname } from 'next/navigation'
import Sidebar from './Sidebar'
import TopNav from './TopNav'
import QuickMemoPanel from '@/components/memo/QuickMemoPanel'
import MobileMemoSheet from '@/components/memo/MobileMemoSheet'
import GlobalSearch from '@/components/GlobalSearch'
import GlobalEscBlur from '@/components/GlobalEscBlur'
import RecentHistoryPanel from '@/components/RecentHistoryPanel'

export default function AppShell({ children }: { children: React.ReactNode }) {
  const [collapsed, setCollapsed] = useState(false)
  const compactPage = usePathname().startsWith('/work-report')

  return (
    <div className="theme-transition w-full h-screen overflow-hidden flex relative" style={{ background: 'var(--bg-page)' }}>
      {/* Ambient Light — neutral white, 2.5%, top-left, 120vw ellipse.
          Users should not consciously notice this. They should only feel depth. */}
      <div className="pointer-events-none absolute inset-0 z-0"
        style={{ background: 'radial-gradient(ellipse 120vw 65vh at -8% -18%, rgba(255,255,255,0.025), transparent 70%)' }} />

      {/* ── 데스크톱 사이드바 ── */}
      <div className="hidden md:block flex-shrink-0 relative z-10">
        <Sidebar collapsed={collapsed} onToggle={() => setCollapsed(p => !p)} />
      </div>

      {/* ── 메인 콘텐츠 ── */}
      <div className="flex-1 flex flex-col min-h-0 min-w-0 relative z-10">
        {/* 모바일 전용 TopNav */}
        <div className="md:hidden flex-shrink-0">
          <TopNav />
        </div>

        {/* pb: 모바일은 fixed BottomNav(높이 + safe-area)에 콘텐츠가 가려지지 않도록 여유 확보,
            데스크톱은 기존 pb-3 그대로 유지 */}
        {/* 업무보고는 좁은 화면에서 위·옆 여백을 줄여 작성 칸을 넓게(2026-12-01) */}
        <main className={`flex-1 min-h-0 overflow-y-auto scrollbar-hide ${compactPage ? 'px-2 pt-1 md:px-6 md:pt-5' : 'px-6 pt-5'} pb-[calc(5rem+env(safe-area-inset-bottom))] md:pb-3`}>
          {children}
        </main>
      </div>

      <QuickMemoPanel />
      <MobileMemoSheet />
      <GlobalSearch />
      <GlobalEscBlur />
      <RecentHistoryPanel />
    </div>
  )
}
